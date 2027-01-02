// Copyright (c) 2027 Erik Fortune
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
 * Model availability probe: picks the best model on a ladder that this account can actually use.
 * @packageDocumentation
 */

import {
  type DetailedResult,
  fail,
  failWithDetail,
  type Logging,
  mapResults,
  type Result,
  type StringOneOf,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';

import { callProviderCompletion } from './completionClient';
import { type IAiCallFailure, type IAiProviderErrorBody } from './http';
import { type IAiProviderDescriptor, type ModelSpec, resolveModelAlias } from './model';
import { walkModelSpecCascade } from './modelSpecResolver';
import { type IAiVerifiedEndpoint, schemaWireProviderId } from './schemaKeywords';

// ============================================================================
// Vocabulary
// ============================================================================

/**
 * The ways a provider can say that a model is not available to the calling account.
 * @public
 */
export const unavailableModelOutcomes = ['not-found', 'permission-denied', 'policy-gated'] as const;

/**
 * One of {@link AiAssist.unavailableModelOutcomes}.
 * @public
 */
export type UnavailableModelOutcome = StringOneOf<typeof unavailableModelOutcomes>;

/**
 * What probing one candidate model found: it answered (`'available'`), or one of the
 * {@link AiAssist.unavailableModelOutcomes}.
 * @public
 */
export const modelProbeOutcomes = ['available', ...unavailableModelOutcomes] as const;

/**
 * One of {@link AiAssist.modelProbeOutcomes}.
 * @public
 */
export type ModelProbeOutcome = StringOneOf<typeof modelProbeOutcomes>;

/**
 * Why {@link AiAssist.selectAvailableModel} chose no model.
 *
 * @remarks
 * - `'transient'` — a network failure or a 408 / 409 / 429 / 5xx answer. Load never moves the probe
 *   down the ladder.
 * - `'aborted'` — the caller's signal fired, including a timeout the caller set as
 *   `AbortSignal.timeout(ms)`.
 * - `'unauthenticated'` — a 401; no other candidate would succeed either.
 * - `'rejected-request'` — the request was refused before the wire (the ladder or a candidate did
 *   not resolve, the endpoint was unusable), or the provider answered with an error no rule
 *   recognizes as "model unavailable". The latter is a defect in the request or a rule, never a
 *   reason to try a lower model.
 * - `'exhausted'` — every candidate was unavailable.
 * @public
 */
export const modelSelectionFailureReasons = [
  'transient',
  'aborted',
  'unauthenticated',
  'rejected-request',
  'exhausted'
] as const;

/**
 * One of {@link AiAssist.modelSelectionFailureReasons}.
 * @public
 */
export type ModelSelectionFailureReason = StringOneOf<typeof modelSelectionFailureReasons>;

/**
 * A provider error that means "this model is not available to this account", declared as data on
 * {@link AiAssist.IAiProviderDescriptor.unavailableModelErrors}.
 *
 * @remarks
 * A rule matches a non-2xx answer when `status` is equal and every other field it sets matches the
 * parsed error body ({@link AiAssist.IAiProviderErrorBody}): `type`, `code` and `errorCode` exactly,
 * `messageIncludes` as a substring of the body's message. A body that does not parse matches only
 * a rule that sets nothing but `status`. Each rule should cite the provider page or captured
 * response it came from, since an over-broad rule turns a real error into a silent downgrade.
 * @public
 */
export interface IAiUnavailableModelErrorRule {
  /** Identifies the rule in a probe trail. */
  readonly id: string;
  /** The HTTP status the rule applies to. */
  readonly status: number;
  /** Required `error.type`. */
  readonly type?: string;
  /** Required `error.code`. */
  readonly code?: string;
  /** Required `error.details.error_code`. */
  readonly errorCode?: string;
  /** A substring the error message must contain. */
  readonly messageIncludes?: string;
  /** What a match means. */
  readonly outcome: UnavailableModelOutcome;
}

/**
 * Candidate-model ladders keyed by fgv alias: the models an account might reach for that alias,
 * best first. See {@link AiAssist.IAiProviderDescriptor.modelLadders}.
 * @public
 */
export interface IModelLadderMap {
  /** The candidate model ids (or aliases) for `alias`, best first. */
  readonly [alias: string]: ReadonlyArray<string>;
}

/**
 * One candidate the probe tried.
 * @public
 */
export interface IModelProbeStep {
  /** The concrete model id. */
  readonly model: string;
  /** What the probe found. */
  readonly outcome: ModelProbeOutcome;
  /** The HTTP status of an unavailable answer. */
  readonly status?: number;
  /** The failure message of an unavailable answer. */
  readonly message?: string;
  /** The id of the {@link AiAssist.IAiUnavailableModelErrorRule} that matched. */
  readonly rule?: string;
}

/**
 * The model {@link AiAssist.selectAvailableModel} chose.
 * @public
 */
export interface IModelSelection {
  /** The first candidate that answered. */
  readonly model: string;
  /** The head of the ladder: the best model asked for. */
  readonly requested: string;
  /** Every candidate tried, in order, ending with the chosen one. */
  readonly trail: ReadonlyArray<IModelProbeStep>;
}

/**
 * Why {@link AiAssist.selectAvailableModel} chose no model.
 * @public
 */
export interface IModelSelectionFailure {
  /** The reason. */
  readonly reason: ModelSelectionFailureReason;
  /** The candidates passed over before the probe stopped. */
  readonly trail: ReadonlyArray<IModelProbeStep>;
  /** The candidate being probed when the probe stopped, if one was. */
  readonly candidate?: string;
  /** The call failure that stopped the probe, when the call reached the wire. */
  readonly call?: IAiCallFailure;
}

/**
 * Default output cap for a probe request.
 * @public
 */
export const MODEL_PROBE_MAX_TOKENS: number = 64;

/**
 * Parameters for {@link AiAssist.selectAvailableModel}.
 * @public
 */
export interface ISelectAvailableModelParams {
  /** The provider to probe. */
  readonly descriptor: IAiProviderDescriptor;
  /** The provider API key. */
  readonly apiKey: string;
  /** The quality tier whose cascade is the ladder, with the same meaning as a completion's `tier`. */
  readonly tier?: 'advanced' | 'frontier';
  /** A spec used in place of `descriptor.defaultModel`, with the same meaning as a completion's. */
  readonly modelOverride?: ModelSpec;
  /**
   * Explicit candidates, best first: model ids or fgv aliases, each resolved to one id. Replaces
   * the derived ladder, and is not expanded through `descriptor.modelLadders`.
   */
  readonly ladder?: ReadonlyArray<string>;
  /** Output cap for each probe request. Defaults to {@link AiAssist.MODEL_PROBE_MAX_TOKENS}. */
  readonly maxTokens?: number;
  /** Endpoint override, as for a completion. */
  readonly endpoint?: string;
  /** Asserts that `endpoint` is the provider's own, as for a completion. */
  readonly verifiedEndpoint?: IAiVerifiedEndpoint;
  /** Receives one `info` line per candidate. */
  readonly logger?: Logging.ILogger;
  /**
   * Cancels the probe, between candidates as well as during a call. A timeout is
   * `AbortSignal.timeout(ms)`, and ends the probe as `'aborted'`.
   */
  readonly signal?: AbortSignal;
}

/**
 * The rule every descriptor without its own rules gets, and the only one applied on an endpoint
 * not verified as the provider's own: a 404 means the model is unknown there.
 * @internal
 */
const GENERIC_UNAVAILABLE_MODEL_ERRORS: ReadonlyArray<IAiUnavailableModelErrorRule> = [
  { id: 'generic-404', status: 404, outcome: 'not-found' }
];

/**
 * The prompt a probe sends. Anything a model answers proves it is usable; the output cap keeps the
 * cost to a few tokens.
 * @internal
 */
const PROBE_PROMPT: string = 'Reply with OK.';

// ============================================================================
// Ladder
// ============================================================================

/**
 * Resolves one ladder entry to its concrete ids: an alias with a ladder expands to that ladder,
 * anything else resolves to one id.
 * @internal
 */
function expandLadderEntry(descriptor: IAiProviderDescriptor, entry: string): Result<ReadonlyArray<string>> {
  const ladders: IModelLadderMap = descriptor.modelLadders ?? {};
  // Own keys only: an entry such as `'constructor'` must not find an `Object.prototype` member.
  const ladder = Object.prototype.hasOwnProperty.call(ladders, entry) ? ladders[entry] : undefined;
  return ladder === undefined
    ? resolveModelAlias(descriptor, entry).onSuccess((id) => succeed([id]))
    : mapResults(ladder.map((id) => resolveModelAlias(descriptor, id)));
}

/**
 * The candidates a probe walks, best first, with repeats and empty ids dropped.
 *
 * @remarks
 * An explicit `ladder` resolves each entry to one id. Otherwise the ladder is derived from the spec
 * (`modelOverride`, else `descriptor.defaultModel`): every key the `tier` cascade falls back
 * through, in order, each alias expanded through `descriptor.modelLadders` where it has a ladder.
 * @internal
 */
export function resolveModelLadder(
  descriptor: IAiProviderDescriptor,
  params: Pick<ISelectAvailableModelParams, 'tier' | 'modelOverride' | 'ladder'>
): Result<ReadonlyArray<string>> {
  const expanded: Result<ReadonlyArray<ReadonlyArray<string>>> =
    params.ladder !== undefined
      ? mapResults(params.ladder.map((entry) => resolveModelAlias(descriptor, entry).onSuccess((id) => succeed([id]))))
      : walkModelSpecCascade(
          params.modelOverride ?? descriptor.defaultModel,
          params.tier,
          params.modelOverride !== undefined ? 'modelOverride' : 'defaultModel'
        ).onSuccess((values) => mapResults(values.map((value) => expandLadderEntry(descriptor, value))));
  return expanded
    .withErrorFormat((msg) => `provider "${descriptor.id}": ${msg}`)
    .onSuccess((groups) => {
      const ids = groups.flat().filter((id) => id.length > 0);
      const unique = ids.filter((id, index) => ids.indexOf(id) === index);
      return unique.length > 0
        ? succeed(unique)
        : fail<ReadonlyArray<string>>(`provider "${descriptor.id}": the model ladder is empty`);
    });
}

// ============================================================================
// Classification
// ============================================================================

/**
 * What one probe call means for the walk: the candidate's step, or a reason to stop.
 * @internal
 */
type ProbeVerdict =
  | { readonly kind: 'step'; readonly step: IModelProbeStep }
  | { readonly kind: 'stop'; readonly reason: ModelSelectionFailureReason; readonly call?: IAiCallFailure };

/**
 * Whether a rule matches a non-2xx answer.
 * @internal
 */
function ruleMatches(rule: IAiUnavailableModelErrorRule, failure: IAiCallFailure): boolean {
  // An unparsed body has no fields, so it can match only a status-only rule.
  const error: IAiProviderErrorBody = failure.error ?? {};
  return (
    rule.status === failure.status &&
    (rule.type === undefined || rule.type === error.type) &&
    (rule.code === undefined || rule.code === error.code) &&
    (rule.errorCode === undefined || rule.errorCode === error.errorCode) &&
    (rule.messageIncludes === undefined || (error.message?.includes(rule.messageIncludes) ?? false))
  );
}

/**
 * Statuses that mean "try again later", never "this model is unavailable".
 * @internal
 */
function isTransientStatus(status: number | undefined): boolean {
  return status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500);
}

/**
 * Classifies a failed probe call. Only a rule match passes a candidate over; anything unrecognized
 * stops the probe, so that an error in the request is never mistaken for an unavailable model.
 * @internal
 */
function classifyProbeFailure(
  model: string,
  message: string,
  failure: IAiCallFailure | undefined,
  rules: ReadonlyArray<IAiUnavailableModelErrorRule>
): ProbeVerdict {
  // No detail: refused before the wire.
  if (failure === undefined) {
    return { kind: 'stop', reason: 'rejected-request' };
  }
  switch (failure.kind) {
    case 'aborted':
      return { kind: 'stop', reason: 'aborted', call: failure };
    case 'network':
      return { kind: 'stop', reason: 'transient', call: failure };
    case 'invalid-body':
      // The provider served the request; a body the client could not read (a capped thinking model
      // returning no text, say) still proves the model is usable.
      return { kind: 'step', step: { model, outcome: 'available' } };
    default:
      break;
  }
  if (failure.status === 401) {
    return { kind: 'stop', reason: 'unauthenticated', call: failure };
  }
  if (isTransientStatus(failure.status)) {
    return { kind: 'stop', reason: 'transient', call: failure };
  }
  const rule = rules.find((candidate) => ruleMatches(candidate, failure));
  return rule === undefined
    ? { kind: 'stop', reason: 'rejected-request', call: failure }
    : {
        kind: 'step',
        step: { model, outcome: rule.outcome, status: failure.status, message, rule: rule.id }
      };
}

// ============================================================================
// Probe
// ============================================================================

/**
 * Picks the best model on a ladder that the calling account can actually use.
 *
 * @remarks
 * Walks the candidates in order, best first, sending each a minimal completion (`'Reply with OK.'`,
 * no thinking, no tools, `maxTokens` capped), and stops at the first that answers. A candidate is
 * passed over only when the provider's answer matches one of the descriptor's
 * {@link AiAssist.IAiProviderDescriptor.unavailableModelErrors} rules (a generic 404 rule where the
 * descriptor declares none, or where the endpoint is not verified as the provider's own). Any other
 * failure stops the probe: load never moves it down the ladder, and neither does a request error.
 *
 * Rejections that name an unavailable model happen before inference, so the only request that
 * costs output tokens is the one that succeeds. Candidates are probed one at a time, never in
 * parallel. The result is not cached: probe once, pin the chosen model, and probe again when the
 * configuration changes.
 *
 * The ladder is `params.ladder` when given; otherwise every model the `tier` cascade falls back
 * through, with each alias expanded through {@link AiAssist.IAiProviderDescriptor.modelLadders}.
 *
 * @param params - The provider, credentials, ladder source and call options.
 * @returns The chosen model and the trail of candidates tried, or an
 * {@link AiAssist.IModelSelectionFailure} detail saying why none was chosen.
 * @public
 */
export async function selectAvailableModel(
  params: ISelectAvailableModelParams
): Promise<DetailedResult<IModelSelection, IModelSelectionFailure>> {
  const { descriptor, endpoint, verifiedEndpoint, logger } = params;
  const ladderResult = resolveModelLadder(descriptor, params);
  if (ladderResult.isFailure()) {
    return failWithDetail(ladderResult.message, { reason: 'rejected-request', trail: [] });
  }
  const ladder = ladderResult.value;
  const rules =
    schemaWireProviderId(descriptor, endpoint, verifiedEndpoint) !== undefined
      ? descriptor.unavailableModelErrors ?? GENERIC_UNAVAILABLE_MODEL_ERRORS
      : GENERIC_UNAVAILABLE_MODEL_ERRORS;

  const trail: IModelProbeStep[] = [];
  for (const model of ladder) {
    if (params.signal?.aborted === true) {
      logger?.info(`model probe: aborted before ${model}`);
      return failWithDetail(`model probe: aborted before ${model}`, {
        reason: 'aborted',
        trail: [...trail],
        candidate: model
      });
    }
    // Sequential by design: a parallel walk would pay for answers from models that are not chosen.
    const result = await callProviderCompletion({
      descriptor,
      apiKey: params.apiKey,
      modelOverride: model,
      messages: [{ role: 'user', content: PROBE_PROMPT }],
      maxTokens: params.maxTokens ?? MODEL_PROBE_MAX_TOKENS,
      endpoint,
      verifiedEndpoint,
      logger,
      signal: params.signal
    });
    if (result.isSuccess()) {
      trail.push({ model, outcome: 'available' });
      logger?.info(`model probe: ${model} → available`);
      return succeedWithDetail({ model, requested: ladder[0], trail: [...trail] });
    }
    const verdict = classifyProbeFailure(model, result.message, result.detail, rules);
    if (verdict.kind === 'stop') {
      logger?.info(`model probe: ${model} → stopped (${verdict.reason})`);
      return failWithDetail(`model probe stopped at ${model} (${verdict.reason}): ${result.message}`, {
        reason: verdict.reason,
        trail: [...trail],
        candidate: model,
        ...(verdict.call !== undefined ? { call: verdict.call } : {})
      });
    }
    trail.push(verdict.step);
    logger?.info(`model probe: ${model} → ${verdict.step.outcome}`);
    if (verdict.step.outcome === 'available') {
      return succeedWithDetail({ model, requested: ladder[0], trail: [...trail] });
    }
    logger?.detail(`model probe: ${model} matched rule ${verdict.step.rule}`);
  }
  return failWithDetail(`model probe: no candidate is available (tried ${ladder.join(', ')})`, {
    reason: 'exhausted',
    trail: [...trail]
  });
}
