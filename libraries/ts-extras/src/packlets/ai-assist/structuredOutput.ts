/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import type { JsonObject, JsonSchema, JsonValue } from '@fgv/ts-json-base';
import { Result, fail, succeed } from '@fgv/ts-utils';
import type { AiServerToolConfig, IAiProviderDescriptor } from './model';
import { resolveStructuredOutputCapability } from './registry';
import type {
  AiStructuredOutputFormat,
  IAiStructuredOutputCapability,
  StructuredOutputEnforcement,
  StructuredOutputFallback,
  StructuredOutputRequest
} from './structuredOutputTypes';
import {
  type IAiVerifiedEndpoint,
  type ISchemaWireTarget,
  type SchemaWireFormat,
  adaptWireSchema,
  schemaKeywordsFor,
  schemaWireProviderId
} from './schemaKeywords';
import { toGeminiParameterSchema } from './toolFormats';

/**
 * The name the Anthropic forced-tool path gives its synthetic tool.
 *
 * @remarks
 * Used only by `'anthropic-tool-forced'`: that mechanism forces a tool, so a tool
 * must exist to be forced. (`'anthropic-output-format'` sends no tool at all.) The
 * name is fgv-owned and never reaches the caller — the structured-output resolver
 * re-serializes the tool's `input` back into `IAiCompletionResponse.content`, so a
 * caller's converter sees a JSON string exactly as it does on every other provider.
 * @public
 */
export const ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME: string = 'fgv_structured_output';

/**
 * A resolved structured-output decision: what will be enforced, and the wire
 * fields that enforce it.
 * @internal
 */
export interface IResolvedStructuredOutput {
  /** What to report on the response. */
  readonly enforcement: StructuredOutputEnforcement;
  /**
   * Fields to merge into the request, **at the location the format dictates** —
   * the request body for the OpenAI and Anthropic formats, `generationConfig` for
   * Gemini. Empty when `enforcement` is `'none'`.
   *
   * `'anthropic-output-format'` puts its field **inside** `output_config`, an object
   * the adaptive-thinking path also writes (`output_config.effort`). The Anthropic
   * adapter therefore merges that one key rather than assigning it; a plain
   * `Object.assign` would silently drop the caller's effort.
   */
  readonly wire: JsonObject;
}

/** The `'none'` decision: nothing sent, nothing enforced. @internal */
export const NO_STRUCTURED_OUTPUT: IResolvedStructuredOutput = { enforcement: 'none', wire: {} };

/**
 * Wire fields for a schema-constrained request. Every format can express this —
 * a structured-output capability that could not carry a schema would have nothing
 * to declare.
 * @internal
 */
function schemaWire(format: AiStructuredOutputFormat, raw: JsonValue): IResolvedStructuredOutput {
  switch (format) {
    case 'openai-json-schema':
      return {
        enforcement: 'schema',
        wire: {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'response', strict: true, schema: raw }
          }
        }
      };
    case 'openai-responses-format':
      // The Responses API nests the same choice under `text.format` and flattens the
      // schema onto the format object rather than a `json_schema` sub-object.
      return {
        enforcement: 'schema',
        wire: { text: { format: { type: 'json_schema', name: 'response', strict: true, schema: raw } } }
      };
    case 'gemini-response-schema':
      // Merged into `generationConfig`, not the body. Gemini's schema is an
      // OpenAPI-3.0 subset that REJECTS draft-07 keywords rather than ignoring them,
      // and `JsonSchema` is strict-by-default so `.toJson()` emits
      // `additionalProperties: false` on every object node — hence the same sanitizer
      // the tool path uses.
      return {
        enforcement: 'schema',
        wire: { responseMimeType: 'application/json', responseSchema: toGeminiParameterSchema(raw) }
      };
    case 'anthropic-output-format':
      // Anthropic's JSON outputs: `output_config.format` with `type: 'json_schema'`
      // (https://platform.claude.com/docs/en/build-with-claude/structured-outputs).
      // Constrained decoding against the schema, the reply in the text block — the
      // same guarantee the OpenAI and Gemini schema formats give, so `'schema'`, not
      // `'tool-forced'`. No `strict` flag: the constraint is the field's presence.
      return {
        enforcement: 'schema',
        wire: { output_config: { format: { type: 'json_schema', schema: raw } } }
      };
    case 'anthropic-tool-forced':
      // The forcing mechanism. The schema becomes a synthetic
      // tool's `input_schema` and `tool_choice` forces it, which is why this is a
      // distinct enforcement value rather than a spelling of `'schema'`: the reply
      // arrives in a `tool_use` block, not as text.
      return {
        enforcement: 'tool-forced',
        wire: {
          tools: [
            {
              name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
              description: 'Return the response as structured data matching the supplied schema.',
              input_schema: raw
            }
          ],
          tool_choice: { type: 'tool', name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME }
        }
      };
    /* c8 ignore next 4 - defensive: exhaustive switch guaranteed by TypeScript */
    default: {
      const _exhaustive: never = format;
      throw new Error(`unsupported structured-output format: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Wire fields for a bare JSON-object request, or `undefined` when the format
 * cannot express one.
 *
 * @remarks
 * The `undefined` return **is** the capability table — there is deliberately no
 * separate `supportsJsonObject` flag anywhere, because a second declaration of
 * what a format can do could only ever disagree with this function.
 * @internal
 */
function jsonObjectWire(format: AiStructuredOutputFormat): IResolvedStructuredOutput | undefined {
  switch (format) {
    case 'openai-json-schema':
      return { enforcement: 'json-mode', wire: { response_format: { type: 'json_object' } } };
    case 'openai-responses-format':
      return { enforcement: 'json-mode', wire: { text: { format: { type: 'json_object' } } } };
    case 'gemini-response-schema':
      return { enforcement: 'json-mode', wire: { responseMimeType: 'application/json' } };
    case 'anthropic-output-format':
      // `output_config.format.type` has one documented value, `'json_schema'`, and a
      // schema is required with it. There is no schema-less JSON mode to map to, and
      // a stand-in schema cannot be written: `additionalProperties` must be `false`,
      // so a bare `{ type: 'object' }` would constrain the reply to `{}`.
      return undefined;
    case 'anthropic-tool-forced':
      // A forced tool needs an input schema to be forced *to*, so there is no
      // schema-less form of this mechanism.
      return undefined;
    /* c8 ignore next 4 - defensive: exhaustive switch guaranteed by TypeScript */
    default: {
      const _exhaustive: never = format;
      throw new Error(`unsupported structured-output format: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Whether `raw` declares any object property that is absent from that object's
 * `required` list — at any depth.
 *
 * @remarks
 * **This is a hard constraint of OpenAI's strict structured output, not a style
 * preference.** `response_format: { type: 'json_schema', json_schema: { strict: true } }`
 * requires *every* key in `properties` to appear in `required`; a schema that omits
 * one is rejected with a 400 before the model ever runs. `JsonSchema.optional(...)`
 * produces exactly that shape, so an authored schema with one optional field is
 * unsendable to the two OpenAI strict formats.
 *
 * The three obvious repairs are all worse than refusing. Rewriting optional to
 * required-and-nullable changes what the model must emit (`null` rather than
 * omission), so the reply would no longer satisfy the caller's own validator —
 * breaking the one-object-cannot-drift property this whole surface exists for.
 * Dropping `strict` silently downgrades the guarantee while still reporting
 * `'schema'`, which is the lie the required report exists to prevent. And sending
 * it anyway just relocates the failure to an opaque provider 400.
 *
 * So this is treated as a **capability mismatch** and routed through the caller's
 * existing `onUnsupported` choice — degrade to unconstrained by default, fail loudly
 * on request. Gemini and Anthropic have no such rule and are unaffected.
 *
 * **One narrow exception, and it does not weaken the above.** The first repair is
 * unsafe *because the rewritten schema admits a reply the original rejects*. When
 * the optional property's node **already admits `null`**, as it does when authored
 * `optional(string({ nullable: true }))`, that is not true of it: it accepts `null`, so
 * listing the key in `required` only removes the model's option to omit it, and
 * every reply the emitted schema permits still satisfies the supplied one. That
 * case is hoisted by {@link hoistNullableOptionals} when the caller opts in via
 * `adaptOptionalToNullable`, **and this function is then re-run on the result** —
 * so a property that is genuinely not `null`-able still lands here and still
 * refuses. The condition is read off the schema, never asserted by the caller.
 * @internal
 */
export function hasOptionalProperties(raw: JsonValue): boolean {
  if (Array.isArray(raw)) {
    return raw.some(hasOptionalProperties);
  }
  if (raw === null || typeof raw !== 'object') {
    return false;
  }
  const properties = raw.properties;
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    const required: ReadonlyArray<JsonValue> = Array.isArray(raw.required) ? raw.required : [];
    for (const name of Object.keys(properties)) {
      if (!required.includes(name)) {
        return true;
      }
    }
  }
  return Object.values(raw).some(hasOptionalProperties);
}

/**
 * Whether a wire node certainly accepts `null`, in either nullable spelling: a `type` array
 * containing `'null'` (`type: ['string', 'null']`, what `JsonSchema` emits), or an `anyOf` / `oneOf`
 * with a branch that accepts `null` (`anyOf: [{ type: 'string', enum: [...] }, { type: 'null' }]`,
 * pydantic's `Optional[T]` and the Anthropic JSON-outputs respelling).
 *
 * @remarks
 * Errs only towards `false`, which leaves a property un-hoisted and so is always safe (see
 * `hoistNullableOptionals`). Every keyword on the node that can reject `null` is consulted, and a
 * node is `true` only when none of them does and at least one of `type`, `anyOf`, `oneOf` or `allOf`
 * states that `null` is accepted:
 * - `type` must be `'null'` or an array containing it;
 * - an `enum` must list `null`, and a `const` must be `null`;
 * - `anyOf` needs one branch that accepts `null`;
 * - `oneOf` needs exactly one, with every other branch certainly rejecting it — `oneOf` rejects a
 *   value two branches accept, so two `null`-accepting branches would reject `null`;
 * - `allOf` needs every branch to accept it.
 *
 * Any other keyword that could reject `null` (`not`, `$ref`, `if`) makes the node `false`, since
 * nothing here can tell what it does.
 * @internal
 */
function admitsNull(node: JsonValue): boolean {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return false;
  }
  if (['not', '$ref', 'if'].some((keyword) => keyword in node)) {
    return false;
  }
  const { type, anyOf, oneOf, allOf } = node;
  const stated: boolean[] = [];
  if (type !== undefined) {
    stated.push(type === 'null' || (Array.isArray(type) && type.includes('null')));
  }
  if (anyOf !== undefined) {
    stated.push(Array.isArray(anyOf) && anyOf.some(admitsNull));
  }
  if (oneOf !== undefined) {
    stated.push(
      Array.isArray(oneOf) &&
        oneOf.filter(admitsNull).length === 1 &&
        oneOf.every((branch) => admitsNull(branch) || _rejectsNull(branch))
    );
  }
  if (allOf !== undefined) {
    stated.push(Array.isArray(allOf) && allOf.every(admitsNull));
  }
  const others: boolean[] = [
    !('enum' in node) || (Array.isArray(node.enum) && node.enum.includes(null)),
    !('const' in node) || node.const === null
  ];
  return stated.length > 0 && stated.every((ok) => ok) && others.every((ok) => ok);
}

/**
 * Whether a wire node certainly rejects `null`: its `type` is stated and excludes `'null'`, its
 * `enum` omits `null`, or its `const` is something else. Errs towards `false`.
 */
function _rejectsNull(node: JsonValue): boolean {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return false;
  }
  const { type } = node;
  return (
    (typeof type === 'string' && type !== 'null') ||
    (Array.isArray(type) && !type.includes('null')) ||
    (Array.isArray(node.enum) && !node.enum.includes(null)) ||
    ('const' in node && node.const !== null)
  );
}

/**
 * Rewrites `raw` so that every optional property whose node already admits `null`
 * is listed in its parent's `required` array, at any depth.
 *
 * @remarks
 * The rewrite is deliberately **narrow, and its narrowness is the safety argument.**
 * `JsonSchema.optional(...)` emits its inner node verbatim, so a property authored
 * as `optional(string({ nullable: true }))` is already `['string', 'null']` on the
 * wire and differs from its required sibling only by absence from `required`.
 * Adding it there narrows the permitted replies from *absent-or-null-or-value* to
 * *null-or-value* — a strict subset of what the caller's own schema accepts. No
 * reply that satisfies the emitted schema can fail the supplied one.
 *
 * The same holds for the union spelling, `anyOf: [{ ... }, { type: 'null' }]`, which a
 * schema can reach the wire in (an authored raw schema, or a keyword table whose
 * `nullableEnum` respells a nullable enum as `anyOf`): the node accepts `null` either way,
 * and listing the key in `required` changes nothing about the node. What "admits `null`"
 * means is decided by `admitsNull`, which errs only towards `false` — a node it cannot
 * prove accepts `null` is left optional, so a wrong answer can only leave a property
 * un-hoisted, never hoist one the model then has no way to leave empty. The keyword
 * adaptation runs **before** this, so the node read here is the one actually sent.
 *
 * A property whose node does not admit `null` is left exactly as it was, which is
 * what makes this composable with the existing guard rather than a replacement for
 * it: {@link hasOptionalProperties} is re-run on the output, so any non-hoistable
 * optional still routes through `onUnsupported`. **The verification is the original
 * check, applied again** — there is no second notion of correctness to keep in sync.
 * @internal
 */
export function hoistNullableOptionals(raw: JsonValue): JsonValue {
  if (Array.isArray(raw)) {
    return raw.map(hoistNullableOptionals);
  }
  if (raw === null || typeof raw !== 'object') {
    return raw;
  }
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = hoistNullableOptionals(value);
  }

  const properties = out.properties;
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    const required: JsonValue[] = Array.isArray(out.required) ? [...out.required] : [];
    for (const [name, propSchema] of Object.entries(properties)) {
      if (!required.includes(name) && admitsNull(propSchema)) {
        required.push(name);
      }
    }
    if (required.length > 0) {
      out.required = required;
    }
  }
  return out;
}

/**
 * The keyword-capability table a structured-output format's schema is adapted with.
 *
 * @remarks
 * The forced-tool mechanism sends the schema as an ordinary (non-strict) tool's `input_schema`, so
 * it takes the Anthropic tools table, not the JSON-outputs one.
 * @internal
 */
function schemaWireFormatOf(format: AiStructuredOutputFormat): SchemaWireFormat {
  switch (format) {
    case 'openai-json-schema':
    case 'openai-responses-format':
      return 'openai-strict-output';
    case 'gemini-response-schema':
      return 'gemini';
    case 'anthropic-output-format':
      return 'anthropic-json-outputs';
    case 'anthropic-tool-forced':
      return 'anthropic-tools';
  }
}

/**
 * The keyword-capability table a structured-output schema is adapted with when it is sent to
 * `descriptor` for `model` — the structured-output sibling of `clientToolSchemaKeywords`.
 *
 * @remarks
 * The same table the request path uses. The wire follows the model's declared structured-output
 * format, so it can differ by model within one provider: an Anthropic model that takes JSON
 * outputs (`output_config.format`) gets that wire's table, and one that takes the forced-tool
 * mechanism gets the Anthropic tools table. The provider's own table applies only when the request
 * goes to its own endpoint — pass `endpoint` when the descriptor is pointed at a caller-supplied
 * one, and every keyword is then treated as unverified, as the request path does, unless
 * `verifiedEndpoint` asserts the endpoint is the provider itself (see
 * `IAiVerifiedEndpoint`).
 * @param descriptor - The provider the schema will be sent to.
 * @param options - The `model` (a concrete id or an `@provider:role` alias; an OpenAI fine-tuned
 * `ft:` model gets the conservative table), any caller-supplied `endpoint`, and any
 * `verifiedEndpoint` assertion about it.
 * @returns The keyword-capability table, or `undefined` when the model declares no structured-output
 * capability and the request would send no schema at all.
 * @public
 */
export function structuredOutputSchemaKeywords(
  descriptor: IAiProviderDescriptor,
  options: {
    readonly model: string;
    readonly endpoint?: string;
    readonly verifiedEndpoint?: IAiVerifiedEndpoint;
  }
): JsonSchema.SchemaKeywordCapabilities | undefined {
  const capability = resolveStructuredOutputCapability(descriptor, options.model);
  const providerId = schemaWireProviderId(descriptor, options.endpoint, options.verifiedEndpoint);
  return capability === undefined
    ? undefined
    : schemaKeywordsFor(schemaWireFormatOf(capability.format), {
        ...(providerId !== undefined && { providerId }),
        model: options.model
      });
}

/** The two formats that carry OpenAI's all-properties-required strict rule. @internal */
function isOpenAiStrictFormat(format: AiStructuredOutputFormat): boolean {
  return format === 'openai-json-schema' || format === 'openai-responses-format';
}

/**
 * Whether a resolved wire cannot be combined with server-side tools on the same
 * request.
 *
 * @remarks
 * Asked of the **resolved wire** rather than the declared format, because a format
 * that *would* conflict does not conflict when the request degraded to sending
 * nothing. Anthropic + `json-object` is exactly that case, on both Anthropic
 * formats: the mode has no expression there, so the wire is empty and there is
 * nothing to conflict with — rejecting it would refuse a request that was about to
 * become harmless.
 * @internal
 */
function conflictsWithServerTools(
  format: AiStructuredOutputFormat,
  resolved: IResolvedStructuredOutput
): boolean {
  return (
    resolved.enforcement !== 'none' &&
    (format === 'anthropic-tool-forced' ||
      format === 'anthropic-output-format' ||
      format === 'gemini-response-schema')
  );
}

/**
 * The wire format actually in force, given which OpenAI endpoint the dispatcher
 * will use.
 *
 * @remarks
 * **The OpenAI route is not a function of the model alone.** `callProviderCompletion`
 * sends a request to `/responses` when it carries server tools **or** when the model
 * is Responses-only, and to `/chat/completions` otherwise — so the same model takes
 * different endpoints on different calls, and those endpoints spell structured output
 * differently (`response_format` vs `text.format`). A capability declaration keyed on
 * the model therefore cannot name the right one by itself, and emitting
 * `response_format` into a `/responses` body would be silently ignored by the
 * provider: the request would look constrained and the reply would not be, with the
 * report confidently saying `'schema'`.
 *
 * The declaration still names each family's *support*; this is the one axis it cannot
 * carry, so it is supplied by the dispatcher that makes the routing decision.
 * @internal
 */
function effectiveFormat(
  declared: AiStructuredOutputFormat,
  usesResponsesApi: boolean
): AiStructuredOutputFormat {
  if (usesResponsesApi && declared === 'openai-json-schema') {
    return 'openai-responses-format';
  }
  return declared;
}

/**
 * Resolve a caller's structured-output request against the concrete model that
 * will serve it.
 *
 * @param descriptor - The provider descriptor.
 * @param model - The **concrete** model id, already through `resolveProviderModel`.
 * Passing an alias here would be a bug of the class `resolveImageCapability` once
 * had, where an unresolved alias fell through to a catch-all `modelPrefix: ''` and
 * returned a confidently wrong capability.
 * @param request - The caller's intent, or `undefined` for no request at all.
 * @param serverTools - Server-side tools on the same request, which conflict with
 * structured output on three of the five formats.
 * @param usesResponsesApi - Whether the dispatcher will send this request to the
 * OpenAI Responses API rather than Chat Completions. See {@link effectiveFormat} —
 * the route is not a function of the model alone, so the capability declaration
 * cannot carry it.
 * @param resolveCapability - Resolves the model's structured-output capability.
 * @param wireTarget - Who receives the schema, for its keyword-capability table: the provider id
 * only when the request goes to that provider's own endpoint, and the model.
 * @returns The decision, or `Failure` when the caller asked to fail rather than
 * degrade — or when the request conflicts with server tools, which is never
 * degradable because the caller asked for two things the provider cannot both do.
 * @internal
 */
export function resolveStructuredOutput(
  descriptor: IAiProviderDescriptor,
  model: string,
  request: StructuredOutputRequest | undefined,
  serverTools: ReadonlyArray<AiServerToolConfig> | undefined,
  usesResponsesApi: boolean,
  resolveCapability: (
    descriptor: IAiProviderDescriptor,
    model: string
  ) => IAiStructuredOutputCapability | undefined,
  wireTarget: ISchemaWireTarget
): Result<IResolvedStructuredOutput> {
  if (request === undefined) {
    return succeed(NO_STRUCTURED_OUTPUT);
  }
  const fallback: StructuredOutputFallback = request.onUnsupported ?? 'degrade';
  const capability = resolveCapability(descriptor, model);
  if (capability === undefined) {
    return fallback === 'fail'
      ? fail(
          `provider '${descriptor.id}' model '${model}' declares no structured-output capability; ` +
            `pass onUnsupported: 'degrade' to send the request unconstrained`
        )
      : succeed(NO_STRUCTURED_OUTPUT);
  }

  const format = effectiveFormat(capability.format, usesResponsesApi);

  // Resolve the wire FIRST, then judge conflicts against what it actually is.
  // Ordering matters: a format that would claim the tools channel does not claim
  // it when the request degraded to sending nothing.
  let resolved: IResolvedStructuredOutput | undefined;
  let unsupported: string | undefined;
  if (request.mode === 'schema') {
    // Hoist BEFORE the guard, then let the guard judge the result. The rewrite only
    // ever removes optionality that was safe to remove, so re-running the original
    // check is the whole verification — a schema that still trips it was not
    // adaptable, and refuses exactly as it did before the flag existed.
    // Gated on the format, not just the flag: hoisting narrows what the model may
    // send, so applying it where the all-required rule does not exist would change
    // a reply on a provider that never needed it changed.
    const strict: boolean = isOpenAiStrictFormat(format);
    const adapt: boolean = strict && request.adaptOptionalToNullable === true;
    // Constraint keywords are adapted FIRST: a folded `default` or `examples` is data that the
    // optional-property walkers below must not read as schema. Folding loosens only the wire —
    // the caller's schema still validates the reply — so the enforcement reported below stays
    // `'schema'` while a folded constraint is not provider-enforced.
    const raw: Result<JsonValue> = adaptWireSchema(
      request.schema.toJson(),
      schemaWireFormatOf(format),
      wireTarget
    ).onSuccess((json) => succeed(adapt ? hoistNullableOptionals(json) : json));
    if (raw.isFailure()) {
      // A node the format cannot carry — a schema with no `type` where the wire requires one. It
      // is never given a type (that would narrow the reply below what the validator accepts), so
      // the request is a capability mismatch, governed by `onUnsupported` like the one below.
      unsupported =
        `the supplied schema cannot be sent as ${format} structured output: ${raw.message}; ` +
        `pass onUnsupported: 'degrade' to send the request unconstrained`;
    } else if (strict && hasOptionalProperties(raw.value)) {
      // See `hasOptionalProperties` — a hard provider constraint, treated as a
      // capability mismatch rather than relocated into an opaque 400.
      unsupported =
        `the supplied schema declares optional properties, and OpenAI strict structured output ` +
        `requires every property to be required; ` +
        (adapt
          ? `adaptOptionalToNullable hoisted the ones that admit null, but at least one does not — ` +
            `author it as nullable (e.g. optional(string({ nullable: true }))) so null is an ` +
            `accepted reply, make it required, or pass `
          : `author them as required, adopt adaptOptionalToNullable if null is an accepted reply ` +
            `for each of them, or pass `) +
        `onUnsupported: 'degrade' to send the request unconstrained`;
    } else {
      resolved = schemaWire(format, raw.value);
    }
  } else {
    resolved = jsonObjectWire(format);
    if (resolved === undefined) {
      // Today this is only `'json-object'` on Anthropic: neither of its mechanisms
      // has a schema-less form (see `jsonObjectWire`).
      unsupported = `provider '${descriptor.id}' model '${model}' cannot enforce '${request.mode}' structured output`;
    }
  }

  if (resolved === undefined) {
    return fallback === 'fail' ? fail(`${unsupported}`) : succeed(NO_STRUCTURED_OUTPUT);
  }

  // Three formats cannot carry structured output and server-side tools at once, for
  // THREE DIFFERENT reasons — worth separating, because a reader who assumes one
  // mechanism will reason wrongly about the others.
  //
  //   anthropic-tool-forced: a wire-level clash. The constraint IS `tools` +
  //     `tool_choice`, so server tools would be overwritten (and `tool_choice`
  //     forces ours, which disables theirs anyway).
  //   gemini-response-schema: NOT a wire clash — `responseMimeType` /
  //     `responseSchema` live in `generationConfig`, nowhere near `tools`. It is
  //     an API-level mutual exclusivity Gemini enforces, the same restriction the
  //     client-tool path already pre-empts.
  //   anthropic-output-format: neither of those. `output_config.format` is nowhere
  //     near `tools`, and tools as such are compatible with it — Anthropic
  //     documents JSON outputs combined with (strict) tools in one request, and
  //     states the grammar applies only to Claude's direct output, not to tool
  //     calls or results. The clash is a FEATURE-level one, and it is specific to
  //     the only server tool this adapter sends (`web_search`): web search
  //     "always" returns citations, and Anthropic documents citations as
  //     incompatible with `output_config.format` — "citations require
  //     interleaving citation blocks with text output, which is incompatible with
  //     the strict JSON schema constraints". The documented 400 names citations on
  //     user-provided `document` / `search_result` blocks; the pages fetched for
  //     this format do not say whether web search's own citations trip the same
  //     400 or are dropped. Either outcome breaks one half of what the caller
  //     asked for, and the stated reason applies to both, so this is refused up
  //     front rather than relocated into an opaque provider 400. If a live run
  //     shows the combination accepted with citations intact, this arm — and only
  //     this arm — is the one to relax.
  //     (Sources, fetched 2026-09-25:
  //     https://platform.claude.com/docs/en/build-with-claude/structured-outputs
  //     § "Feature compatibility"; .../build-with-claude/citations;
  //     .../agents-and-tools/tool-use/web-search-tool § "Citations".)
  //
  // None is degradable: silently dropping either half would give the caller
  // something they did not ask for, and `onUnsupported` speaks to what a model can
  // enforce, not to a caller asking for two incompatible things.
  if (serverTools !== undefined && serverTools.length > 0 && conflictsWithServerTools(format, resolved)) {
    const why =
      format === 'anthropic-tool-forced'
        ? 'Anthropic enforces structured output by forcing a tool, so it cannot be combined with'
        : format === 'anthropic-output-format'
        ? 'Anthropic documents its JSON output format (output_config.format) as incompatible with ' +
          'citations, which web search always returns, so it cannot be combined with'
        : 'Gemini cannot combine a response schema with';
    return fail(
      `${why} server-side tools (${serverTools.map((t) => t.type).join(', ')}) in the same request; ` +
        `send one or the other`
    );
  }

  return succeed(resolved);
}

/**
 * Every valid `StructuredOutputEnforcement`, for the wire-shape guard below.
 *
 * @remarks
 * A **total** `Record`, not a `Set` built from an array literal — the same reasoning
 * as `SCHEMA_NODE_TYPES` in `@fgv/ts-json-base`. A `Set` catches a removed or
 * misspelled member but not an *added* one, so a new enforcement value would compile
 * fine here while this guard silently began rejecting it off a proxy response. The
 * `Record` makes that addition a compile error at this line.
 * @internal
 */
const ENFORCEMENTS: Readonly<Record<StructuredOutputEnforcement, true>> = {
  none: true,
  'json-mode': true,
  schema: true,
  'tool-forced': true
};

/**
 * Whether an untyped value off a proxy response is a valid
 * `StructuredOutputEnforcement`.
 * @internal
 */
export function isStructuredOutputEnforcement(value: unknown): value is StructuredOutputEnforcement {
  // Indexed read compared to `true`, NOT `in` — `in` walks the prototype chain, so a
  // proxy answering `structuredOutput: 'constructor'` would pass it.
  return typeof value === 'string' && ENFORCEMENTS[value as StructuredOutputEnforcement] === true;
}
