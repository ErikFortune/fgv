// Copyright (c) 2026 Erik Fortune
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Per-provider continuation message builders and the `executeClientToolTurn`
 * helper for orchestrating a single client-tool round-trip.
 *
 * Each provider requires a different wire format for the follow-up request:
 * - **Anthropic**: assistant turn reconstructed from the ordered accumulation
 *   buffer (thinking / redacted_thinking / text with its citations / tool_use / server_tool_use /
 *   web_search_tool_result in original stream order) + user turn with `tool_result` blocks. When thinking is active, the
 *   follow-up request must NOT set `tool_choice: { type: 'any' }` or
 *   `tool_choice: { type: 'tool', ... }` (E3 / §5.4 of b4-spike-findings).
 * - **OpenAI / xAI Responses API**: `function_call` input items +
 *   `function_call_output` input items.
 * - **Gemini**: model turn with `functionCall` parts + user turn with
 *   `functionResponse` parts (correlation by tool name).
 *
 * @packageDocumentation
 */

import { resolveAnthropicThinkingOffType } from '../anthropicThinkingOff';
import { resolveGeminiModelThinking } from '../geminiThinking';
import { checkSamplingParams, temperatureAcceptedWithThinking } from '../samplingParams';
import {
  captureAsyncResult,
  captureResult,
  fail,
  type Logging,
  mapResults,
  Result,
  succeed
} from '@fgv/ts-utils';
import { type JsonArray, type JsonObject } from '@fgv/ts-json-base';

import { type IAiCacheRequest } from '../cacheRequest';
import {
  type AiServerToolConfig,
  type AiToolConfig,
  type AiToolConflictPolicy,
  type IAiClientTool,
  type IAiClientToolContinuation,
  type IAiClientToolTurnResult,
  type IAiStreamEvent,
  type IChatRequest,
  type IAiProviderDescriptor,
  isAdaptiveThinkingModel,
  isThinkingRequiredModel,
  resolveProviderModel
} from '../model';
import { adaptClientToolParameters, resolveToolConflicts } from '../toolFormats';
import { type IAiVerifiedEndpoint, clientToolWireFormat, schemaWireProviderId } from '../schemaKeywords';
import type { IAiCompletionUsage } from '../usageTypes';
import {
  checkCallerGeminiThinking,
  checkTemperatureConflict,
  type IResolvedThinkingConfig,
  providerDiscriminatorForId
} from '../thinkingOptionsResolver';
import { splitChatRequest } from '../chatRequestBuilders';
import { resolveEffectiveBaseUrl } from '../endpoint';
import {
  type IAccumulatedBlock,
  type IAccumulatedServerToolUseBlock,
  type IAccumulatedToolUseBlock
} from './anthropic';
import { type IAccumulatedFunctionCall } from './openaiResponses';
import { type IAccumulatedGeminiFunctionCall } from './gemini';
import { callAnthropicStream } from './anthropic';
import { callOpenAiResponsesStream } from './openaiResponses';
import { callGeminiStream } from './gemini';
import { type IStreamApiConfig, jsonObjectValidator } from './common';
import {
  supportsCacheUsageReporting,
  supportsPromptCacheBreakpoints,
  supportsPromptCacheRouting
} from '../streamUsageCapability';

// ============================================================================
// Tool-result accumulation (internal)
// ============================================================================

/**
 * Accumulated result for a single tool call, collected during stream iteration.
 * @internal
 */
interface IToolCallResult {
  readonly toolName: string;
  readonly callId?: string;
  readonly args: JsonObject;
  readonly result: string;
  readonly isError: boolean;
  readonly durationMs: number;
}

/**
 * What deciding one client-tool call produced: the result text sent back to the model, whether it
 * is an error, and whether it ends the turn (only a failing gate does).
 * @internal
 */
interface IDispatchOutcome {
  readonly result: string;
  readonly isError: boolean;
  readonly fatal: boolean;
}

/**
 * The result reported for a call that was never dispatched because the turn's signal had aborted.
 * @internal
 */
function abortedOutcome(toolName: string, callId: string | undefined): IDispatchOutcome {
  return {
    result: `${toolName} (callId=${callId}): tool not run: the turn was aborted`,
    isError: true,
    fatal: false
  };
}

const defaultClock = (): number => performance.now();

/**
 * Reads the signal afresh. A function rather than an inline `signal?.aborted` so the compiler does
 * not carry a narrowing of `aborted` across an `await`, after which the signal may have changed.
 * @internal
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// ============================================================================
// Anthropic continuation builder
// ============================================================================

/**
 * Returns `true` when `id` is a usable correlation id — present and non-empty.
 *
 * `??` is NOT sufficient for this check: an empty string is a *bad* id (a
 * `tool_use_id: ''` is rejected by Anthropic as a "malformed identifier") but
 * `'' ?? fallback` yields `''`, silently passing the empty id through. Every id
 * correlation in this module must use this predicate, never `??`.
 *
 * @internal
 */
function isUsableId(id: string | undefined): id is string {
  return id !== undefined && id.length > 0;
}

/**
 * A buffered `server_tool_use` block as it streamed: its `content_block_start` object, with `input`
 * replaced by the parsed `input_json_delta` chunks when any arrived. Fails on unparseable chunks
 * rather than replaying an input the model never sent.
 */
function replayServerToolUse(block: IAccumulatedServerToolUseBlock): Result<JsonObject> {
  if (block.argsBuffer.length === 0) {
    return succeed(block.block);
  }
  return captureResult(() => JSON.parse(block.argsBuffer) as unknown)
    .onSuccess((parsed) => jsonObjectValidator.validate(parsed))
    .onSuccess((input) => succeed({ ...block.block, input }))
    .withErrorFormat(
      (msg) => `Anthropic continuation: server_tool_use block has an unreadable input (${msg})`
    );
}

/**
 * A buffered client `tool_use` block, with its input parsed from the accumulated chunks. Fails on a
 * block with no usable id, which no `tool_result` could reference.
 */
function replayToolUse(block: IAccumulatedToolUseBlock): Result<JsonObject> {
  // A buffered tool_use with an empty id can never be referenced by a valid
  // tool_result; emitting it would corrupt the assistant turn. Fail loud.
  if (!isUsableId(block.id)) {
    return fail(
      `Anthropic continuation: buffered tool_use block for tool '${block.name}' has an empty id; ` +
        `cannot build a valid continuation`
    );
  }
  // The adapter has already parsed these chunks before dispatching the call; a malformed or
  // non-object buffer is sent as an empty input, as the adapter dispatched it.
  const input = captureResult(() => JSON.parse(block.argsBuffer || '{}') as unknown)
    .onSuccess((parsed) => jsonObjectValidator.validate(parsed))
    .orDefault({});
  return succeed({ type: 'tool_use', id: block.id, name: block.name, input });
}

/**
 * One buffered block as it goes back in the assistant turn, or `undefined` for a block that is not
 * sent (an empty text block, which the API rejects on input). Text and thinking keep their
 * `content_block_start` object with the accumulated fields laid over it.
 */
function replayAnthropicBlock(block: IAccumulatedBlock): Result<JsonObject | undefined> {
  switch (block.type) {
    case 'thinking':
      return succeed({ ...block.block, thinking: block.thinking, signature: block.signature });
    case 'redacted_thinking':
      return succeed({ type: 'redacted_thinking', data: block.data });
    case 'text':
      return succeed(
        block.text.length === 0
          ? undefined
          : {
              ...block.block,
              text: block.text,
              ...(block.citations !== undefined ? { citations: block.citations } : {})
            }
      );
    case 'server_tool_use':
      return replayServerToolUse(block);
    case 'server_tool_result':
      return succeed(block.block);
    case 'tool_use':
      return replayToolUse(block);
  }
}

/**
 * Builds the Anthropic follow-up messages for a client-tool round-trip.
 *
 * Reconstructs the assistant turn from the ordered accumulation buffer
 * (all block types in original stream order) and appends a user turn
 * with `tool_result` blocks for each executed tool call.
 *
 * **Single source of truth for the id (id-correlation fix).** Each
 * `tool_result.tool_use_id` is drawn from — and validated against — the set of
 * assistant `tool_use.id`s actually present in the accumulation buffer. The id
 * is NEVER derived from the tool name: a tool name can never match a `toolu_*`
 * id, so a name fallback produces exactly the "malformed identifier" the
 * provider rejects. If any tool result cannot be correlated to a buffered
 * `tool_use` block with a non-empty id, the build fails loud (naming the tool)
 * rather than emitting a malformed continuation.
 *
 * **Constraint (E3):** The returned continuation does NOT include a forced
 * `tool_choice` field. When thinking is active, Anthropic rejects
 * `tool_choice: { type: 'any' }` and `tool_choice: { type: 'tool', ... }`
 * with an HTTP 400 error. Only `tool_choice: { type: 'auto' }` (the default,
 * i.e. omitted) is compatible with extended thinking.
 *
 * @internal
 */
export function buildAnthropicContinuation(
  accBuffer: Map<number, IAccumulatedBlock>,
  toolResults: IToolCallResult[],
  logger?: Logging.ILogger
): Result<IAiClientToolContinuation> {
  // Reconstruct the assistant turn from the ordered accumulation buffer, sorted by buffer key (SSE
  // index) to restore the original stream order.
  const blocks = Array.from(accBuffer.entries())
    .sort(([a], [b]) => a - b)
    .map(([, block]) => block);
  return mapResults(blocks.map((block) => replayAnthropicBlock(block))).onSuccess((replayed) => {
    const assistantContent: JsonArray = replayed.filter((b): b is JsonObject => b !== undefined);
    // The set of assistant tool_use ids — the single source of truth every
    // tool_result.tool_use_id must be drawn from.
    const bufferedToolUseIds = new Set(blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])));
    return buildAnthropicToolResultTurn(assistantContent, bufferedToolUseIds, toolResults, logger);
  });
}

/**
 * Builds the user turn of `tool_result` blocks for an Anthropic continuation and assembles the
 * continuation around the replayed assistant turn.
 */
function buildAnthropicToolResultTurn(
  assistantContent: JsonArray,
  bufferedToolUseIds: ReadonlySet<string>,
  toolResults: IToolCallResult[],
  logger?: Logging.ILogger
): Result<IAiClientToolContinuation> {
  // Build user turn with tool_result blocks for each tool call. Correlate each
  // result to a buffered tool_use id — the SAME id that keys the assistant
  // tool_use block — and fail loud on a missing / empty / mismatched id. A
  // missing callId is a bug to surface, not paper over with a name fallback.
  const userContent: JsonArray = [];
  for (const r of toolResults) {
    if (!isUsableId(r.callId)) {
      return fail(
        `Anthropic continuation: tool '${r.toolName}' result has no call id (missing or empty); ` +
          `cannot correlate it to an assistant tool_use block`
      );
    }
    if (!bufferedToolUseIds.has(r.callId)) {
      return fail(
        `Anthropic continuation: tool '${r.toolName}' call id '${r.callId}' does not match any ` +
          `buffered assistant tool_use block id`
      );
    }
    const block: JsonObject = {
      type: 'tool_result',
      // eslint-disable-next-line @typescript-eslint/naming-convention
      tool_use_id: r.callId,
      content: r.result
    };
    userContent.push(r.isError ? { ...block, is_error: true } : block);
  }

  // Decisive diagnostic: the tool_use.id ↔ tool_result.tool_use_id pairing for
  // the outgoing continuation. A failing turn is field-confirmable by capturing
  // this line (the pairing is by construction matched here — divergence fails
  // loud above, before reaching this point).
  if (logger) {
    const pairing = toolResults.map((r) => `${r.toolName}:${r.callId}`).join(', ');
    logger.detail(`ai-assist:anthropic-continuation tool_use.id↔tool_result.tool_use_id [${pairing}]`);
  }

  const assistantMessage: JsonObject = {
    role: 'assistant',
    content: assistantContent
  };
  const userMessage: JsonObject = {
    role: 'user',
    content: userContent
  };

  return succeed({
    messages: [assistantMessage, userMessage],
    toolCallsSummary: toolResults.map((r) => ({
      toolName: r.toolName,
      callId: r.callId,
      args: r.args,
      result: r.result,
      isError: r.isError,
      durationMs: r.durationMs
    }))
  });
}

// ============================================================================
// OpenAI / xAI Responses API continuation builder
// ============================================================================

/**
 * Builds the OpenAI / xAI Responses API follow-up input items for a
 * client-tool round-trip.
 *
 * Emits `function_call` items (the model's call) followed by
 * `function_call_output` items (the harness execution result), one pair
 * per executed tool call.
 *
 * **Single source of truth for the id (id-correlation fix).** Each
 * `function_call_output.call_id` is drawn from — and validated against — the
 * set of `function_call.call_id`s in the accumulation map. It is NEVER derived
 * from the tool name (the OpenAI parity of the Anthropic `tool_use_id` fix). A
 * missing / empty / unmatched call id fails the build loud rather than emitting
 * a continuation the provider would reject.
 *
 * @internal
 */
export function buildOpenAiContinuation(
  calls: Map<string, IAccumulatedFunctionCall>,
  toolResults: IToolCallResult[],
  logger?: Logging.ILogger
): Result<IAiClientToolContinuation> {
  const items: JsonObject[] = [];

  // Emit function_call items for each call (model's side). Per the Responses API spec
  // (ResponseFunctionToolCall), `call_id` is the required correlation field — it must
  // match the matching function_call_output's `call_id` below. The optional `id` field
  // is the output-item id (`fc_*`) used to reference the streamed item; we omit it
  // because it is not load-bearing for input items.
  const bufferedCallIds = new Set<string>();
  for (const [callId, call] of calls) {
    bufferedCallIds.add(callId);
    items.push({
      type: 'function_call',
      call_id: callId,
      name: call.name,
      arguments: call.argsBuffer
    });
  }

  // Emit function_call_output items (harness execution results). Correlate each
  // to a buffered function_call call_id — never the tool name — and fail loud on
  // a missing / empty / mismatched id.
  for (const r of toolResults) {
    if (!isUsableId(r.callId)) {
      return fail(
        `OpenAI continuation: tool '${r.toolName}' result has no call id (missing or empty); ` +
          `cannot correlate it to a function_call item`
      );
    }
    if (!bufferedCallIds.has(r.callId)) {
      return fail(
        `OpenAI continuation: tool '${r.toolName}' call id '${r.callId}' does not match any ` +
          `accumulated function_call call_id`
      );
    }
    items.push({
      type: 'function_call_output',
      call_id: r.callId,
      output: r.result
    });
  }

  // Decisive diagnostic: the function_call.call_id ↔ function_call_output.call_id
  // pairing for the outgoing continuation (matched by construction here).
  if (logger) {
    const pairing = toolResults.map((r) => `${r.toolName}:${r.callId}`).join(', ');
    logger.detail(`ai-assist:openai-continuation function_call.call_id↔output.call_id [${pairing}]`);
  }

  return succeed({
    messages: items,
    toolCallsSummary: toolResults.map((r) => ({
      toolName: r.toolName,
      callId: r.callId,
      args: r.args,
      result: r.result,
      isError: r.isError,
      durationMs: r.durationMs
    }))
  });
}

// ============================================================================
// Gemini continuation builder
// ============================================================================

/**
 * Builds the Gemini follow-up contents for a client-tool round-trip.
 *
 * Emits a model turn with `functionCall` parts (one per tool call) and a
 * user turn with `functionResponse` parts (correlation by tool name, since
 * Gemini does not assign call IDs).
 *
 * When thinking is enabled, Gemini stamps an opaque `thoughtSignature` on each
 * `functionCall` part and requires it echoed back, verbatim, as a sibling of
 * `functionCall` on the continuation's model turn — otherwise the follow-up is
 * rejected with "Function call is missing a thought_signature in functionCall
 * parts". The captured signature (see {@link IAccumulatedGeminiFunctionCall})
 * is replayed here only when present; the key is omitted entirely when thinking
 * was disabled. See https://ai.google.dev/gemini-api/docs/thought-signatures.
 *
 * @internal
 */
export function buildGeminiContinuation(
  calls: IAccumulatedGeminiFunctionCall[],
  toolResults: IToolCallResult[]
): IAiClientToolContinuation {
  // Model turn: functionCall parts for each call. Replay the part-level
  // thoughtSignature as a sibling of functionCall only when present.
  const modelParts: JsonArray = calls.map(
    (call): JsonObject => ({
      functionCall: {
        name: call.name,
        args: call.args
      },
      ...(call.thoughtSignature !== undefined ? { thoughtSignature: call.thoughtSignature } : {})
    })
  );

  // User turn: functionResponse parts for each executed result.
  // Correlation is by name since Gemini has no call IDs.
  const userParts: JsonArray = toolResults.map(
    (r): JsonObject => ({
      functionResponse: {
        name: r.toolName,
        response: {
          content: r.result,
          ...(r.isError ? { error: true } : {})
        }
      }
    })
  );

  const modelMessage: JsonObject = {
    role: 'model',
    parts: modelParts
  };
  const userMessage: JsonObject = {
    role: 'user',
    parts: userParts
  };

  return {
    messages: [modelMessage, userMessage],
    toolCallsSummary: toolResults.map((r) => ({
      toolName: r.toolName,
      callId: r.callId,
      args: r.args,
      result: r.result,
      isError: r.isError,
      durationMs: r.durationMs
    }))
  };
}

// ============================================================================
// executeClientToolTurn parameters
// ============================================================================

/**
 * Decision returned by an {@link IExecuteClientToolTurnParams.onBeforeToolExecute}
 * gate for a single client-tool call.
 *
 * @remarks
 * - `{ action: 'proceed' }` — run the tool's `execute` normally.
 * - `{ action: 'deny', reason }` — do NOT run `execute`; a synthesized tool-result
 *   carrying `reason` is fed into the continuation exactly like a normal result so
 *   the model can react, and a `client-tool-result` event is emitted for the call.
 *   The turn continues.
 *
 * A gate that wants to signal a hard error (as opposed to a deliberate deny) should
 * return `Result.fail` (or reject) from the callback. Note this is NOT the same as a
 * `tool.execute` failure: an `execute` failure yields an `isError` tool-result and the
 * **turn continues**, whereas a gate `fail`/reject **terminates the turn** — it fails
 * `nextTurn` (and emits an inline `error` event) rather than synthesizing a deny.
 *
 * @public
 */
export type IToolExecutionDecision =
  | { readonly action: 'proceed' }
  | { readonly action: 'deny'; readonly reason: string };

/**
 * Parameters for {@link AiAssist.executeClientToolTurn}.
 *
 * @remarks
 * Carries the unified {@link AiAssist.IChatRequest} shape (`system?` + ordered
 * `messages`): the last message is the current user turn and the preceding
 * messages are history, linearized before the current turn — identically to the
 * completion and streaming paths. {@link IExecuteClientToolTurnParams.continuationMessages}
 * remains a distinct post-current-turn axis (see below).
 *
 * @public
 */
export interface IExecuteClientToolTurnParams extends IChatRequest {
  /** The provider descriptor for routing (Anthropic / OpenAI / Gemini). */
  readonly descriptor: IAiProviderDescriptor;
  /** API key for authentication. */
  readonly apiKey: string;
  /**
   * The cumulative provider-native wire tail from the previous turn's
   * {@link AiAssist.IAiClientToolContinuation.messages}. Supply this as-is
   * each round — `messages` is already cumulative, so **replace** rather
   * than manually concatenate:
   *
   * ```ts
   * tail = outcome.continuation.messages; // replace — already cumulative
   * ```
   *
   * On the first turn this should be `undefined` (or omitted).
   *
   * Each provider applies its own shape guard to the supplied wire objects:
   * - Anthropic: projects each entry to `{ role, content }` (sufficient for
   *   thinking blocks and `tool_result` arrays).
   * - OpenAI / xAI Responses: passes each item verbatim (`function_call` /
   *   `function_call_output` items carry distinct fields per `type`); only
   *   guards that each entry is a JSON object.
   * - Gemini: projects each entry to `{ role, parts }`.
   *
   * Entries that fail their provider's shape check are silently skipped.
   * Do NOT place these objects in the `messages` parameter — the
   * normalized-message path strips provider-native fields.
   */
  readonly continuationMessages?: ReadonlyArray<JsonObject>;
  /**
   * Sampling temperature. Sent to the provider only when explicitly provided; omitted otherwise
   * so the provider's own default applies. Many current-gen models reject a non-default value;
   * a model on `IAiProviderDescriptor.samplingParamsRejectedModelPrefixes` still accepts the
   * descriptor's `samplingParamsAcceptedTemperature`, with or without thinking, and is refused
   * any other value before the wire; a model on
   * `IAiProviderDescriptor.samplingParamsRejectedWithThinkingModelPrefixes` applies the same rule
   * unless the request turns thinking off (effort `'none'`), when any value is sent. Beside a
   * `resolvedThinking` effort, a temperature the provider's thinking mode rejects is refused before
   * the wire too, as on the completion and streaming paths, rather than dropped.
   */
  readonly temperature?: number;
  /** Server-side tools to include. */
  readonly tools?: ReadonlyArray<AiServerToolConfig>;
  /** Client-defined tools available for the model to call. */
  readonly clientTools: ReadonlyArray<IAiClientTool>;
  /** Optional abort signal. */
  readonly signal?: AbortSignal;
  /**
   * Optional override of the descriptor's default base URL. Same semantics as
   * the non-streaming completion path and `callProviderCompletionStream`: a
   * well-formed `http`/`https` URL is substituted for `descriptor.baseUrl`
   * when composing the per-format request, with the per-format suffix appended
   * unchanged. Validated at the dispatcher; auth shape is unaffected. Use this
   * to point a client-tool turn at a local / LAN OpenAI-compatible server
   * (Ollama, LM Studio, llama.cpp).
   *
   * Schemas sent to an overridden endpoint — client-tool parameters and structured-output
   * schemas — are adapted with the conservative keyword table
   * (`JsonSchema.unverifiedWireSchemaKeywords`), since the provider's documentation describes its
   * own endpoint, unless `verifiedEndpoint` asserts this one is the provider itself.
   */
  readonly endpoint?: string;
  /**
   * The host's assertion that `endpoint` reaches the descriptor's own provider, so this request's
   * schemas are adapted with that provider's keyword table instead of the conservative one.
   * Ignored without `endpoint`, and honoured only as `IAiVerifiedEndpoint` describes.
   */
  readonly verifiedEndpoint?: IAiVerifiedEndpoint;
  /** Optional logger for diagnostics. */
  readonly logger?: Logging.ILogger;
  /**
   * Optional resolved thinking config (pre-resolved by the caller). Sent as built, except that a
   * thinking-off value aimed at a model in `thinkingRequiredModelPrefixes` — `anthropicThinkingDisabled`
   * with no `anthropicEffort`, an OpenAI-format `openAiEffort` / `xaiEffort` of `'none'`, or a Gemini
   * `geminiThinkingBudget` of `0` — is refused before the wire, since the provider rejects it. On
   * Gemini, a `geminiThinkingLevel` the model does not accept (one its level declaration does not
   * list, or any level on a model in `geminiThinkingLevelRejectedModelPrefixes`), and a level and a
   * budget together, are refused too.
   */
  readonly resolvedThinking?: IResolvedThinkingConfig;
  /** Resolved model string (pre-resolved by the caller). When omitted, uses the descriptor's default model. */
  readonly model?: string;
  /**
   * Optional host gate invoked for each client-tool call **after** the model's raw
   * args have been validated against the tool's `parametersSchema` and **before**
   * `tool.execute(...)` runs. The full `tool` (including `tool.config.annotations`)
   * and the validated `args` are passed so gate logic can key off a tool's behavior
   * annotations (e.g. deny a `destructiveHint` call pending confirmation).
   *
   * Returning `{ action: 'proceed' }` (or omitting the callback) runs `execute`
   * normally. Returning `{ action: 'deny', reason }` skips `execute` and synthesizes
   * a denial tool-result carrying `reason` into the continuation (the model sees the
   * denial and can react); **the turn continues**. A callback that returns `Result.fail`
   * or rejects is a hard error that **terminates the turn** (fails `nextTurn` + emits an
   * inline `error` event) — distinct from a `tool.execute` failure, which continues the
   * turn with an `isError` result. A deny must therefore be explicit.
   */
  readonly onBeforeToolExecute?: (
    tool: IAiClientTool,
    args: unknown
  ) => Promise<Result<IToolExecutionDecision>>;
  /**
   * Optional cap on generated output tokens, mapped to each provider's native field:
   * Anthropic `max_tokens`, OpenAI/xAI Responses `max_output_tokens` (client-tool turns always
   * route OpenAI through the Responses API), Gemini `generationConfig.maxOutputTokens`. When
   * unset, every provider except Anthropic omits the field and applies its own default;
   * Anthropic's Messages API requires the field, so it falls back to
   * `DEFAULT_ANTHROPIC_MAX_TOKENS`.
   */
  readonly maxTokens?: number;
  /**
   * What to do when this provider declares one of the requested server tools
   * mutually exclusive with client tools (see
   * {@link AiAssist.IAiProviderDescriptor.serverToolsExclusiveWithClientTools}). Defaults to
   * `'drop-server-tools'` — the client tools this host registered for the turn are
   * kept and the server tool is dropped.
   *
   * @remarks
   * Whatever the policy, the turn result's `toolConflicts` says what actually
   * happened, so a degraded turn is never a silent one. Pass `'fail'` for the
   * pre-policy behavior: a `Result.fail` up front, before any wire call.
   */
  readonly toolConflictPolicy?: AiToolConflictPolicy;
  /**
   * Prompt-caching plan for this request. Omitted, nothing cache-related is sent — the request
   * body is byte-identical to a build predating this feature. See {@link AiAssist.IAiCacheRequest}.
   *
   * @remarks
   * `executeClientToolTurn` represents a single round of a multi-round tool loop; a caller
   * driving several rounds passes this on **each** call, and it is validated against — and
   * applied to — that round's own `system` each time, never cached across rounds. Gated per
   * provider exactly as `IProviderCompletionParams.cache` is on the non-streaming path.
   */
  readonly cache?: IAiCacheRequest;
  /**
   * Monotonic clock in milliseconds that each call's `IAiClientToolCallSummary.durationMs` is
   * measured with. Defaults to
   * `performance.now`; inject one to make timing deterministic in tests.
   */
  readonly clock?: () => number;
}

/**
 * Return value of {@link AiAssist.executeClientToolTurn}.
 * @public
 */
export interface IExecuteClientToolTurnResult {
  /**
   * The unified-event iterable. Callers iterate this to drive the streaming UI.
   *
   * @remarks
   * Forwards every event the underlying adapter emits: `text-delta`,
   * `tool-event`, `done` and `error` come through from the provider stream, and
   * `client-tool-call-start`, `client-tool-call-done` and `client-tool-result`
   * are the tool-dispatch events this layer adds.
   *
   * The `done` event is the terminal one and carries
   * {@link AiAssist.IAiStreamDone.usage} when the provider reports it — this
   * iterable is not a text-only view. A caller that only wants the token counts
   * can read them off {@link AiAssist.IAiClientToolTurnResult.usage} instead of
   * matching on events — but it must still iterate this to completion, because
   * that is what drives `nextTurn` to resolve at all.
   *
   * (An earlier version of this comment listed only the five non-terminal
   * events. It was describing the tool-dispatch subset, but it read as the
   * complete set, and at least one consumer reasonably concluded from it that
   * usage never crossed the package boundary on this path. It always did.)
   */
  readonly events: AsyncIterable<IAiStreamEvent>;
  /**
   * Resolves when the stream terminates. On success, carries the
   * {@link AiAssist.IAiClientToolTurnResult} with the optional continuation for the
   * next round. On failure, carries the error message.
   *
   * @remarks
   * **You must drive `events` for this to resolve.** It is settled from inside
   * the generator backing `events`, and an async generator does not start until
   * something iterates it — so `await nextTurn` on its own waits forever, and
   * the response body is never drained. Iterate `events` to completion (ignore
   * the events if you do not want them) and then await this.
   */
  readonly nextTurn: Promise<Result<IAiClientToolTurnResult>>;
}

// ============================================================================
// executeClientToolTurn
// ============================================================================

/**
 * Orchestrates a single client-tool streaming turn for any supported provider.
 *
 * Starts a streaming request, iterates the underlying provider stream, and:
 * - Forwards `text-delta`, `tool-event`, `client-tool-call-start`, and
 *   `client-tool-call-done` events through to the consumer.
 * - For each `client-tool-call-done` event: validates the raw args against the
 *   tool's `parametersSchema`, consults `onBeforeToolExecute`, invokes
 *   `execute(typedArgs)`, and emits a `client-tool-result` event. The call's
 *   `durationMs` is measured around that dispatch.
 *
 * **No dispatch after abort.** `signal` is checked before the gate and again
 * before `execute`, so once it has aborted no tool starts: the call still gets
 * its `client-tool-call-done` / `client-tool-result` pair, with an `isError`
 * result saying the turn was aborted. A tool already running is handed the
 * signal and may stop early; one that ignores it runs to completion.
 *
 * **Tools run before the turn's outcome is known.** A tool is dispatched as soon as its call has
 * streamed in, which is before the provider reports the stop reason. If the turn then ends in a
 * stream `error` — for example Anthropic's `schema_enforcement_failed`, whose documented recovery
 * is to discard the response and not run its tool calls — `nextTurn` fails, but any tool already
 * dispatched has run. Make tools whose side effects matter idempotent, or gate them with
 * `onBeforeToolExecute`.
 * - After stream completion: builds the per-provider continuation (or
 *   `{ continuation: undefined }` when no tool calls occurred) and resolves
 *   `nextTurn`.
 *
 * **Anthropic constraint (E3):** The continuation for Anthropic does not set
 * a forced `tool_choice`. Only `tool_choice: 'auto'` (the default, i.e.
 * omitted) is compatible with extended thinking.
 *
 * **Provider tool exclusions:** when the descriptor declares a server tool
 * mutually exclusive with client tools (today only Gemini, for `web_search`),
 * `toolConflictPolicy` decides — by default the server tool is dropped and the
 * turn proceeds. The turn result's `toolConflicts` always says what happened, so
 * a host can tell the person that e.g. web search was unavailable this turn.
 * Pass `'fail'` to refuse the request up front instead.
 *
 * **Schema pre-flight:** every client tool offered this turn has its parameter schema adapted for
 * the target wire (`descriptor.apiFormat`, the model, and the endpoint as `endpoint` /
 * `verifiedEndpoint` describe it) before anything is sent. A schema that wire cannot carry — a
 * node with no `type` where the wire's table refuses one — makes this return a `Failure` naming the
 * tool, the JSON Pointer path and the wire, with no request made; it is never reported as a stream
 * `error` event.
 *
 * @param params - Turn parameters
 * @returns `{ events, nextTurn }` — stream iterable + completion promise, or a `Failure` when the
 * request is refused up front
 * @public
 */
export function executeClientToolTurn(
  params: IExecuteClientToolTurnParams
): Result<IExecuteClientToolTurnResult> {
  const {
    descriptor,
    apiKey,
    system,
    messages,
    continuationMessages,
    temperature,
    tools,
    clientTools,
    signal,
    logger,
    resolvedThinking,
    model,
    endpoint,
    verifiedEndpoint,
    onBeforeToolExecute,
    maxTokens,
    toolConflictPolicy,
    cache,
    clock = defaultClock
  } = params;

  const splitResult = splitChatRequest(system, messages);
  if (splitResult.isFailure()) {
    return fail(splitResult.message);
  }
  const { prompt, head } = splitResult.value;
  if (prompt.attachments.length > 0 && !descriptor.acceptsImageInput) {
    return fail(`provider "${descriptor.id}" does not accept image input`);
  }

  // Apply whatever server-tool/client-tool exclusions this provider declares. The
  // rule itself lives on the descriptor, so nothing here branches on provider
  // identity; under the default policy an exclusive server tool is dropped and the
  // turn proceeds, where it used to be refused outright. `'fail'` reproduces that
  // refusal for hosts that would rather choose for themselves.
  const conflictResult = resolveToolConflicts(descriptor, tools, clientTools, toolConflictPolicy);
  if (conflictResult.isFailure()) {
    return fail(`executeClientToolTurn: ${conflictResult.message}`);
  }
  const {
    serverTools: resolvedServerTools,
    clientTools: resolvedClientTools,
    report: toolConflicts
  } = conflictResult.value;

  // Fail fast on duplicate names — silently overwriting would cause one tool to
  // shadow another with no observable signal.
  //
  // Scanned over the caller's ORIGINAL list, not the post-conflict survivors. A
  // duplicate name is a defect in the host's tool registration, not a property of
  // this turn; reporting it only on the turns that happen to keep both tools would
  // make a deterministic bug look intermittent — it would go quiet exactly when a
  // policy dropped the colliding pair and reappear on the next provider.
  const seen = new Set<string>();
  for (const tool of clientTools) {
    if (seen.has(tool.config.name)) {
      return fail(`executeClientToolTurn: duplicate client tool name '${tool.config.name}'`);
    }
    seen.add(tool.config.name);
  }

  // The dispatch map holds only the tools actually offered this turn, so a tool a
  // policy dropped is genuinely unavailable rather than merely unadvertised.
  const toolsByName = new Map<string, IAiClientTool>(
    resolvedClientTools.map((tool) => [tool.config.name, tool])
  );

  // Merge server tools and client tool configs into a single array for the provider.
  // This is the fix for P1-1: client tools were never sent to the provider because
  // the adapters only received `tools` (server tools). Both must coexist per design §2.5.
  //
  // With no client tools to merge, pass the caller's own `tools` through when the
  // resolution changed nothing, so a caller who sent `undefined` still sends
  // `undefined` — an absent `tools` field and an empty one are not the same request
  // on every provider.
  let effectiveTools: ReadonlyArray<AiToolConfig> | undefined;
  if (resolvedClientTools.length > 0) {
    effectiveTools = [...resolvedServerTools, ...resolvedClientTools.map((t) => t.config)];
  } else if (tools === undefined) {
    effectiveTools = undefined;
  } else {
    effectiveTools = resolvedServerTools;
  }

  const modelResult = resolveProviderModel(descriptor, model);
  if (modelResult.isFailure()) {
    return fail(modelResult.message);
  }
  const resolvedModel = modelResult.value;
  // The same order as the completion and streaming paths: the thinking/temperature conflict, then the
  // model's own sampling rule. A caller-built resolvedThinking carries no degrade, so `noneDegraded`
  // is false. Without this a temperature beside an effort would reach the adapter and be dropped.
  const discriminator = providerDiscriminatorForId(descriptor.id);
  if (resolvedThinking !== undefined && discriminator !== undefined) {
    const conflictResult = checkTemperatureConflict(
      resolvedThinking,
      discriminator,
      temperature,
      false,
      temperatureAcceptedWithThinking(descriptor, resolvedModel)
    );
    if (conflictResult.isFailure()) {
      return fail(`executeClientToolTurn: ${conflictResult.message}`);
    }
  }
  const samplingResult = checkSamplingParams(descriptor, resolvedModel, temperature, resolvedThinking);
  if (samplingResult.isFailure()) {
    return fail(`executeClientToolTurn: ${samplingResult.message}`);
  }
  // A caller-built resolvedThinking skips the resolver that degrades or refuses 'none', so the
  // same rule is applied here: the flag would send the off value to a model that rejects it. Keyed on
  // the Anthropic wire, the only adapter that reads the flag. A
  // model with a per-model off value (anthropicThinkingOffTypes) is not thinking-required, so the
  // flag goes through and the adapter sends that value.
  if (
    descriptor.apiFormat === 'anthropic' &&
    resolvedThinking?.anthropicThinkingDisabled === true &&
    resolvedThinking.anthropicEffort === undefined &&
    isThinkingRequiredModel(descriptor, resolvedModel)
  ) {
    return fail(
      `executeClientToolTurn: ${resolvedModel} cannot run with thinking off: ` +
        `drop anthropicThinkingDisabled or set an anthropicEffort`
    );
  }
  // The same rule for the OpenAI-format wire, which sends `openAiEffort ?? xaiEffort` as the
  // reasoning effort: 'none' aimed at a model that cannot run with thinking off is a provider 400.
  // Keyed on the wire the descriptor speaks — another format's adapter never reads these fields.
  if (descriptor.apiFormat === 'openai' && isThinkingRequiredModel(descriptor, resolvedModel)) {
    const effortField = resolvedThinking?.openAiEffort !== undefined ? 'openAiEffort' : 'xaiEffort';
    if ((resolvedThinking?.openAiEffort ?? resolvedThinking?.xaiEffort) === 'none') {
      return fail(
        `executeClientToolTurn: ${resolvedModel} cannot run with thinking off: ` +
          `set ${effortField} to an effort other than 'none'`
      );
    }
  }
  // The same rule for the Gemini wire: budget 0 on a model that cannot run with thinking off, a level
  // the model does not accept, and a level beside a budget are each a provider 400.
  if (descriptor.apiFormat === 'gemini') {
    const geminiResult = checkCallerGeminiThinking(
      resolvedThinking,
      resolvedModel,
      isThinkingRequiredModel(descriptor, resolvedModel),
      resolveGeminiModelThinking(descriptor, resolvedModel)
    );
    if (geminiResult.isFailure()) {
      return fail(`executeClientToolTurn: ${geminiResult.message}`);
    }
  }
  const baseUrlResult = resolveEffectiveBaseUrl(descriptor, endpoint);
  if (baseUrlResult.isFailure()) {
    return fail(baseUrlResult.message);
  }
  const config: IStreamApiConfig = {
    baseUrl: baseUrlResult.value,
    apiKey,
    model: resolvedModel,
    // Trusted only on the provider's own endpoint — see `IAiApiConfig.providerId`.
    providerId: schemaWireProviderId(descriptor, endpoint, verifiedEndpoint)
  };

  // Pre-flight: adapt every client tool's parameter schema for the wire it is about to be sent on,
  // with the same table the adapter will use, so a schema that wire cannot carry fails here —
  // naming the tool, the path and the wire — before anything is sent, rather than as an `error`
  // event once the turn is driven.
  const preflight = mapResults(
    resolvedClientTools.map((tool) =>
      adaptClientToolParameters(tool.config, clientToolWireFormat(descriptor.apiFormat), config)
    )
  );
  if (preflight.isFailure()) {
    return fail(`executeClientToolTurn: ${preflight.message}`);
  }

  // Accumulation buffers — populated by the adapter, read by the builder.
  const anthropicBuffer = new Map<number, IAccumulatedBlock>();
  const openAiCallMap = new Map<string, IAccumulatedFunctionCall>();
  const geminiCalls: IAccumulatedGeminiFunctionCall[] = [];

  // Collected tool results, populated as each client-tool-call-done is processed.
  const toolResults: IToolCallResult[] = [];

  // Stream start: open the underlying adapter stream.
  const streamPromise: Promise<Result<AsyncIterable<IAiStreamEvent>>> = (() => {
    switch (descriptor.apiFormat) {
      case 'anthropic':
        return callAnthropicStream(
          config,
          prompt,
          head,
          temperature,
          effectiveTools,
          logger,
          signal,
          resolvedThinking,
          anthropicBuffer,
          continuationMessages,
          isAdaptiveThinkingModel(descriptor, config.model),
          maxTokens,
          cache,
          temperatureAcceptedWithThinking(descriptor, config.model),
          resolveAnthropicThinkingOffType(descriptor, config.model)
        );
      case 'openai': {
        // Same gating as callProviderCompletion's 'openai' case in completionClient.ts — see the
        // comment there for why breakpoints and the routing key are gated independently. Client-tool
        // turns always route OpenAI through the Responses API, which takes the routing key as a body
        // field on every supporting provider, so there is no chatCompletionsHeader to thread here.
        const routing = supportsPromptCacheRouting(descriptor);
        const breakpoints = supportsPromptCacheBreakpoints(descriptor) ? cache?.systemBreakpoints : undefined;
        const routedKey = routing !== undefined ? cache?.cacheKey : undefined;
        const gatedCache: IAiCacheRequest | undefined =
          breakpoints !== undefined || routedKey !== undefined
            ? { systemBreakpoints: breakpoints, cacheKey: routedKey }
            : undefined;
        return callOpenAiResponsesStream(
          config,
          prompt,
          /* c8 ignore next 1 - defensive: openai path requires tools; empty array fallback unreachable in practice */
          effectiveTools ?? [],
          head,
          temperature,
          logger,
          signal,
          resolvedThinking,
          openAiCallMap,
          continuationMessages,
          maxTokens,
          supportsCacheUsageReporting(descriptor),
          gatedCache
        );
      }
      case 'gemini':
        return callGeminiStream(
          config,
          prompt,
          head,
          temperature,
          effectiveTools,
          logger,
          signal,
          resolvedThinking,
          geminiCalls,
          continuationMessages,
          maxTokens
        );
      /* c8 ignore next 4 - defensive coding: exhaustive switch guaranteed by TypeScript */
      default: {
        const _exhaustive: never = descriptor.apiFormat;
        return Promise.resolve(fail(`unsupported API format: ${String(_exhaustive)}`));
      }
    }
  })();

  // Resolve controls for `nextTurn`.
  let resolveNextTurn!: (result: Result<IAiClientToolTurnResult>) => void;
  const nextTurn = new Promise<Result<IAiClientToolTurnResult>>((resolve) => {
    resolveNextTurn = resolve;
  });

  // Decides one call's result: validates its args, consults the gate, and runs the tool —
  // unless the turn's signal has aborted, which is re-checked after every `await` that precedes
  // `execute`, so a stopped turn never *starts* a tool. Never throws; a gate failure is the one
  // outcome that ends the turn (`fatal`).
  async function dispatchCall(
    toolName: string,
    callId: string | undefined,
    args: JsonObject
  ): Promise<IDispatchOutcome> {
    const tool = toolsByName.get(toolName);
    if (!tool) {
      // A model naming a tool the host never registered is a *model* error, and this
      // module's taxonomy (see IToolExecutionDecision's remarks) puts model errors on the
      // continue side: an arg-validation failure, an `execute` failure and a gate `deny`
      // all yield an isError tool-result and let the model react. Only host-machinery
      // errors — a gate `fail`/reject — terminate the turn. A model that emits one bad tool
      // name (for instance, reading a prose trailer in the prompt as a tool) is told and can
      // try again.
      //
      // Safe on the wire: both continuation builders correlate results by call id and
      // explicitly never by tool name, so an unrecognized name cannot malform the
      // continuation — the id is the one the model just emitted.
      return { result: `model called unknown tool: ${toolName}`, isError: true, fatal: false };
    }

    const validationResult = tool.config.parametersSchema.validate(args);
    if (validationResult.isFailure()) {
      return {
        result: `${toolName} (callId=${callId}): ${validationResult.message}`,
        isError: true,
        fatal: false
      };
    }

    if (isAborted(signal)) {
      return abortedOutcome(toolName, callId);
    }

    // Host gate: run after arg-validation, before execute. A `deny` decision
    // synthesizes a denial tool-result and continues the turn; a `fail`/reject
    // from the gate itself is a hard error (mirrors an execute failure), never
    // a silent deny.
    if (onBeforeToolExecute !== undefined) {
      const decisionResult: Result<IToolExecutionDecision> = (
        await captureAsyncResult(async () => onBeforeToolExecute(tool, validationResult.value))
      ).onSuccess((decision) => decision);

      if (decisionResult.isFailure()) {
        return {
          result: `${toolName} (callId=${callId}): ${decisionResult.message}`,
          isError: true,
          fatal: true
        };
      }

      if (decisionResult.value.action === 'deny') {
        return {
          result: `${toolName} (callId=${callId}): tool execution denied: ${decisionResult.value.reason}`,
          isError: true,
          fatal: false
        };
      }

      // The gate awaited; the turn may have been stopped while it decided.
      if (isAborted(signal)) {
        return abortedOutcome(toolName, callId);
      }
    }

    const executeResult = await captureAsyncResult(async () =>
      tool.execute(validationResult.value, { signal })
    );
    const executionResult: Result<unknown> = executeResult.isSuccess() ? executeResult.value : executeResult;

    if (executionResult.isFailure()) {
      return {
        result: `${toolName} (callId=${callId}): ${executionResult.message}`,
        isError: true,
        fatal: false
      };
    }

    // JSON.stringify can throw (circular references) or return undefined
    // (e.g. for a bare `undefined` value, or a value of type `function`).
    // Either outcome violates the client-tool-result event contract, so
    // report an isError result with diagnostic context instead.
    try {
      const stringified = JSON.stringify(executionResult.value);
      if (stringified === undefined) {
        return {
          result: `${toolName} (callId=${callId}): tool returned a non-serializable value (JSON.stringify produced undefined)`,
          isError: true,
          fatal: false
        };
      }
      return { result: stringified, isError: false, fatal: false };
    } catch (e) {
      return {
        result: `${toolName} (callId=${callId}): failed to serialize tool result: ${(e as Error).message}`,
        isError: true,
        fatal: false
      };
    }
  }

  // The unified-event generator: opens the stream, proxies events, executes tools.
  async function* eventGenerator(): AsyncGenerator<IAiStreamEvent> {
    const streamResult = await streamPromise;
    if (streamResult.isFailure()) {
      resolveNextTurn(fail(streamResult.message));
      yield { type: 'error', message: streamResult.message };
      return;
    }

    let truncated = false;
    let fullText = '';
    let usage: IAiCompletionUsage | undefined;
    let streamError: string | undefined;

    for await (const event of streamResult.value) {
      if (event.type === 'done') {
        truncated = event.truncated;
        fullText = event.fullText;
        // Absent when the provider reported nothing — carried through as absent
        // rather than defaulted, so a caller can tell "not reported" from zero.
        usage = event.usage;
        yield event;
        continue;
      }

      if (event.type === 'error') {
        streamError = event.message;
        yield event;
        continue;
      }

      if (event.type === 'text-delta') {
        yield event;
        continue;
      }

      if (event.type === 'tool-event') {
        yield event;
        continue;
      }

      if (event.type === 'client-tool-call-start') {
        yield event;
        continue;
      }

      if (event.type === 'client-tool-call-done') {
        yield event;

        const { toolName, callId, args } = event;
        // Timed from here, after the call-done has been handed to the consumer, so the time a
        // consumer spends between events is never charged to the tool.
        const startedAt = clock();
        const outcome = await dispatchCall(toolName, callId, args);
        const durationMs = Math.max(0, clock() - startedAt);
        yield {
          type: 'client-tool-result',
          toolName,
          callId,
          result: outcome.result,
          isError: outcome.isError
        };
        toolResults.push({
          toolName,
          callId,
          args,
          result: outcome.result,
          isError: outcome.isError,
          durationMs
        });
        if (outcome.fatal) {
          // Gate-fail is a hard, turn-terminating error (unlike a non-fatal `deny`, whose
          // generator continues). Emit an explicit `error` event so a consumer watching only
          // `events` sees the fatal failure inline and can distinguish it from a deny — matching
          // the stream-open / continuation hard-error paths.
          yield { type: 'error', message: outcome.result };
          resolveNextTurn(fail(outcome.result));
          return;
        }
        continue;
      }

      // client-tool-result events are emitted by this layer, not the adapters — no passthrough needed.
    }

    // Stream has ended. Build the continuation.
    if (streamError !== undefined) {
      resolveNextTurn(fail(streamError));
      return;
    }

    if (toolResults.length === 0) {
      resolveNextTurn(succeed({ continuation: undefined, truncated, fullText, toolConflicts, usage }));
      return;
    }

    let continuationResult: Result<IAiClientToolContinuation>;
    switch (descriptor.apiFormat) {
      case 'anthropic':
        continuationResult = buildAnthropicContinuation(anthropicBuffer, toolResults, logger);
        break;
      case 'openai':
        continuationResult = buildOpenAiContinuation(openAiCallMap, toolResults, logger);
        break;
      case 'gemini':
        // Gemini correlates by tool name by design (no call ids) — its builder
        // cannot mis-key and stays non-fallible.
        continuationResult = succeed(buildGeminiContinuation(geminiCalls, toolResults));
        break;
      /* c8 ignore next 5 - defensive coding: exhaustive switch guaranteed by TypeScript */
      default: {
        const _exhaustive: never = descriptor.apiFormat;
        resolveNextTurn(fail(`unsupported API format: ${String(_exhaustive)}`));
        return;
      }
    }

    // A bad id-correlation fails loud here rather than emitting a malformed
    // continuation the provider would reject as a "malformed identifier". Mirror
    // the stream-open-failure path above: surface an `error` event so a consumer
    // iterating `events` sees the failure inline, not only via `nextTurn`.
    if (continuationResult.isFailure()) {
      resolveNextTurn(fail(continuationResult.message));
      yield { type: 'error', message: continuationResult.message };
      return;
    }
    let continuation = continuationResult.value;

    // Prepend inbound continuationMessages so the returned continuation is cumulative.
    // A consumer that does `tail = outcome.continuation.messages` (replace) is then
    // correct for all N rounds — messages always contains the full wire tail from
    // round 1 through the current round. toolCallsSummary stays per-round (this
    // round's calls only); messages is the accumulated tail to re-send.
    if (continuationMessages && continuationMessages.length > 0) {
      continuation = { ...continuation, messages: [...continuationMessages, ...continuation.messages] };
    }

    resolveNextTurn(succeed({ continuation, truncated, fullText, toolConflicts, usage }));
  }

  return succeed({
    events: { [Symbol.asyncIterator]: () => eventGenerator() },
    nextTurn
  });
}
