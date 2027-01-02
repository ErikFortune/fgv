# Design — ai-assist `selectAvailableModel` (phase B)

Judged against `/home/user/fgv-overlap` at `23ee99a59` (branch `claude/inspiring-planck-tlf5ki`: main + the Opus 5.6 alias rotation `aace1a23d`). Paths are under `libraries/ts-extras/src/packlets/ai-assist/`. **This cites branch commits; re-cite against `main` once they land.**

## 1. Public surface (new file `modelSelection.ts`)

```ts
export const modelProbeOutcomes = ['available', 'not-found', 'permission-denied', 'policy-gated'] as const;
export type ModelProbeOutcome = StringOneOf<typeof modelProbeOutcomes>;
export const modelSelectionFailureReasons =
  ['transient', 'aborted', 'unauthenticated', 'rejected-request', 'exhausted', 'unsupported-path'] as const;
export type ModelSelectionFailureReason = StringOneOf<typeof modelSelectionFailureReasons>;

export interface IModelProbeStep { readonly model: string; readonly outcome: ModelProbeOutcome;
  readonly status?: number; readonly message?: string; readonly rule?: string /* rule id that matched */ }
export interface IModelSelection { readonly model: string; readonly requested: string;
  readonly trail: ReadonlyArray<IModelProbeStep> }
export interface IModelSelectionFailure { readonly reason: ModelSelectionFailureReason;
  readonly trail: ReadonlyArray<IModelProbeStep>; readonly candidate?: string; readonly call?: IAiCallFailure }

export interface ISelectAvailableModelParams {
  readonly descriptor: IAiProviderDescriptor; readonly apiKey: string;
  readonly tier?: 'advanced' | 'frontier';  // same meaning as IProviderCompletionParams.tier
  readonly modelOverride?: ModelSpec;       // same meaning as IProviderCompletionParams.modelOverride
  readonly ladder?: ReadonlyArray<string>;  // explicit candidates, best first; ids or @aliases; replaces derivation
  readonly maxTokens?: number;              // probe output cap, default MODEL_PROBE_MAX_TOKENS = 64
  readonly endpoint?: string; readonly verifiedEndpoint?: IAiVerifiedEndpoint;
  readonly logger?: Logging.ILogger; readonly signal?: AbortSignal;
}
export function selectAvailableModel(p: ISelectAvailableModelParams):
  Promise<DetailedResult<IModelSelection, IModelSelectionFailure>>;
```
`requested` = ladder head (concrete id). Walk is **sequential, best first, stop at first `available`** — never parallel (parallel spends tokens on models we won't use).

**Where the ladder comes from.** New descriptor field `modelLadders?: { readonly [alias: string]: ReadonlyArray<string> }` (beside `aliases`, `model.ts:~942`). Derivation when `ladder` is absent: resolve the spec branch order exactly as `walkModelSpec` does (`modelSpecResolver.ts:41` `TIER_FALLBACK`, `:80`) — but instead of taking the *first* present key, take *every* present key in cascade order; for each value that is an alias with a `modelLadders` entry, expand that ladder, else `resolveModelAlias` (`model.ts:397`) it to one id; dedupe preserving order. Export the key-order walk from `modelSpecResolver.ts` rather than re-implementing it. Registry invariant test: every ladder contains its alias's resolved target.

**Decision A (needs review) — may a ladder reach above its alias target?** Recommended: yes. Rule: *an alias target is the best model a default-configured account reaches; the ladder head is the best any account might reach.* So `@anthropic:opus → claude-opus-5-6` (standard retention qualifies) with ladder `['claude-opus-5-6','claude-opus-5-5']`; and for xAI add `frontier: '@xai-grok:frontier'` → `grok-4.7` with ladder `['grok-5-beta','grok-4.7']`. Non-probing frontier callers then keep today's result (frontier already cascades to grok-4.7, `registry.ts:~668`), while probing callers get Grok 5 when entitled. The alternative (alias → `grok-5-beta`) breaks every non-probing xAI frontier call for the majority of teams, which docs say "won't see the model".

## 2. Evidence: live probe only; list-models rejected (Decision B)

Research, per provider:
| provider | list doc wording | per-account? | pagination vs `listModelsClient.ts` |
|---|---|---|---|
| OpenAI | "Lists the models available to your organization" ([ref](https://developers.openai.com/api/reference/resources/models/methods/list)) | yes | limit default 10,000 — one page OK |
| xAI | "available to the authenticating API key" ([ref](https://docs.grok.com/developers/rest-api-reference/inference/models)) | yes | none documented |
| Anthropic | "used to determine which models are available for use" ([ref](https://platform.claude.com/docs/en/api/models/list)) | **not stated** | **default 20** — `callAnthropicListModels` (`:299`) sends no `limit`/`after_id`, so it truncates today |
| Google | "Lists the Models available through the Gemini API" ([ref](https://aistudio.google.com/api-reference/models/list-models)) | **not stated** (reads as global catalog) | **default 50**; `callGeminiListModels` (`:331`) ignores `nextPageToken` |
| Groq/Mistral/Ollama/openai-compat | not researched | — | — |

Why the probe doesn't use it: presence never proves usability (the retention 400 is invisible to any list), and the rejections it could pre-empt (404/403/policy 400) are refused before inference, so a live miss costs **zero tokens**. The only paid request is the one that succeeds, which list-models can't avoid. List-models would add a request and two untrustworthy providers for a latency saving. The Anthropic/Gemini pagination truncation is a real, separate defect — **file it as its own task**.

## 3. Minimal live probe — reuse `callProviderCompletion` unchanged

Per candidate: `callProviderCompletion({ descriptor, apiKey, modelOverride: candidateId, messages: [{ role:'user', content:'Reply with OK.' }], maxTokens, endpoint, verifiedEndpoint, logger, signal })` — no `thinking`, no `temperature`, no tools. That reuses every request builder and route: Responses-only routing (`completionClient.ts:939`), Anthropic adaptive shape, `max_completion_tokens` vs `max_tokens`, Gemini `maxOutputTokens`.
- **Thinking-required models:** omitting `thinking` sends the provider default, which every model accepts. Sending `effort:'none'` was rejected: it degrades on listed models, but a Gemini level model without `minimal` is **refused locally** (`thinkingOptionsResolver.ts:185-205`), failing the probe for a reason unrelated to availability.
- **Cost:** reasoning counts inside the cap on OpenAI/xAI (grok-5 guide: "`max_output_tokens` counts reasoning and tool calls") and Anthropic; so ≤ ~10 in + 64 out. Opus 5.6 ($20/MTok out) ≈ $0.0013; Gemini (whether thinking counts in `maxOutputTokens`) **unverified**.
- **A 2xx = available, whatever the body.** A capped thinking model may return no text (Anthropic `max_tokens` stop, Responses `incomplete`, empty Gemini parts); the response validators then fail *after* the 2xx. §4's detail separates that.
- Minimum caps: whether Anthropic adaptive / Gemini thinking accept 64 is **unverified**; OpenAI's Responses floor (I believe 16) **not found** in docs. If one rejects, it surfaces as `rejected-request` (loud), and the testbed run catches it.

## 4. Error classification

**Seam change (Decision C).** Today every non-2xx is flattened into a string at `http.ts:80-84` (`AI API returned <status>: <body>`) and re-flattened at `completionClient.ts:400, 503, 713, 806` (`return fail(jsonResult.message)`). Proposal:
1. `http.ts`: `_fetchAndParseJson`/`fetchJson`/`fetchGetJson`/`fetchMultipart` return `DetailedResult<JsonObject, IAiCallFailure>`, **messages byte-identical**:
   `aiCallFailureKinds = ['http-status','network','aborted','invalid-body'] as const`; `IAiCallFailure { kind; status?: number; body?: string; error?: IAiProviderErrorBody }`. `aborted` = `signal?.aborted` at catch time. `IAiProviderErrorBody { type?; code?; status?; errorCode?; message? }` is filled by a Converter over the known shapes (Anthropic/OpenAI `error.{type,code,message,details.error_code}`; Gemini `error.{code,status,message}`); failing to parse leaves it undefined; `body` always kept.
2. The four adapters propagate with `failWithDetail(msg, jsonResult.detail)`; a validator failure after a 2xx is tagged `{ kind:'invalid-body', status }`.
3. `callProviderCompletion` (`:854`) widens to `Promise<DetailedResult<IAiCompletionResponse, IAiCallFailure>>`. Pre-wire refusals stay detail-less (`failWithDetail(msg)`), which *means* "refused before the wire". `DetailedResult` is assignable to `Result`, so callers compile. **Known breakage:** `ts-app-shell/.../useAiAssist.test.ts:306` spies it and mocks with plain `succeed` — switch to `succeedWithDetail`. Run the full consumer sweep (ts-agent-tasks tests, testbed `modelTiers`, `wireProbe/live.ts`, `agentTasks/outbound.ts`). Embedding/image/list/streaming callers are unaffected, because they re-`fail(message)`.

**Classification (in order):** no detail → `rejected-request`; `aborted` → `aborted`; `network` → `transient`; `invalid-body` or any 2xx → `available`; then by status: 401 → `unauthenticated`; 408/409/429/5xx/529 → `transient`; then **rules**; then any other 4xx → `rejected-request`.

**Rules live in the descriptor** (`unavailableModelErrors?: ReadonlyArray<{ id; status; type?; code?; errorCode?; messageIncludes?; outcome }>`), each with a citation comment, as `thinkingRequiredModelPrefixes` already has (`registry.ts:~150`). Rules are data, not code: a user-supplied descriptor can carry its own. On an unverified `endpoint`, only generic status rules apply (the same trust line as `schemaWireProviderId`).

| provider | status + match | outcome | backing |
|---|---|---|---|
| Anthropic | 404 `not_found_error` | not-found | [errors](https://platform.claude.com/docs/en/api/errors); Mythos without access = 404 ([retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements)) |
| Anthropic | 403 `permission_error` | permission-denied | errors page |
| Anthropic | 400 `invalid_request_error` + message "must have data retention enabled" | policy-gated | retention page (exact body quoted there; **no `error_code`**, so message match is the only discriminator) |
| OpenAI | 404 code `model_not_found` | not-found | [error-codes](https://developers.openai.com/api/docs/guides/error-codes) |
| OpenAI | 403 | — **no rule** (documented 403 is "unsupported country", which is account-wide) | error-codes |
| xAI | 404 | not-found | [debugging](https://docs.grok.com/docs/key-information/debugging) "A model specified in a POST request body was not found"; **body shape not documented** |
| xAI | 403 | permission-denied | same page; grok-5 non-entitled response **not documented** |
| Google | 404 `NOT_FOUND` | not-found | [api-errors](https://aistudio.google.com/docs/api-errors) (that page documents the Interactions API; the generateContent body shape is **unverified**) |
| Google | 403 | — **no rule** (documented causes are project-wide: verification, billing) | same |
| Groq/Mistral/Ollama/compat | 404 | not-found (generic) | **unverified** |

Notes that matter: Anthropic returns **400 on a spend limit** (errors page). That is an unknown 400, so it maps to `rejected-request` and fails rather than walking the ladder, which is the right behaviour. An account-wide 403/404 walks the whole ladder and ends in `exhausted`. That is safe, because a walk only *succeeds* when a lower model actually answered. **Endpoint reach is a routing concern, not a rule:** a Responses-only model that reaches `/chat/completions` means `responsesOnlyModelPrefixes` is wrong, and it must fail loudly rather than be skipped (Decision D, contrary to the brief's table).

## 5. Prerequisite 1 — Grok 5 over Responses

Routing exists and only needs data. Adding `responsesOnlyModelPrefixes: ['grok-5']` to `xai-grok` (`registry.ts:658`) sends completion (`completionClient.ts:939` → `/responses` at `:463`) and streaming (`streamingClient.ts:218`) to `/responses`. Client-tool turns already always use Responses (`clientToolContinuationBuilder.ts:~995`), and structured output re-targets `text.format` (`structuredOutput.ts:467`). Also add `'grok-5'` to `thinkingRequiredModelPrefixes` (`:682`): the [guide](https://docs.grok.com/developers/grok-5-beta) lists efforts low/medium/high/max, with no `none`. `isResponsesOnlyModel` uses a bare `startsWith` (`model.ts:468`), so prefer the entry `'grok-5-beta'`. **Unverified:** every Grok 5 example uses `https://api.grok.com/v1`, while the descriptor uses `https://api.x.ai/v1`, and no doc says whether Grok 5 is served on `api.x.ai`. A non-entitled key gets 404 either way, so only an entitled key can settle it.

## 6. Other behaviour

- **Stateless.** No memo; the caller pins the result. (Rejected: an optional TTL memo, because nothing needs it yet.)
- **Logging.** The injected `logger` is passed into each call; `info` per step (`candidate → outcome`), `detail` for the matched rule id. Never constructed.
- **Cancellation.** `signal` goes to each call; abort → `aborted`. Timeouts: the caller passes `AbortSignal.timeout(ms)`. A fetch timeout is `network`, so it fails the probe as `transient`.
- **Proxied: refused** (`unsupported-path`; no proxied variant). `callProxiedCompletion` reduces the upstream status to `proxy: ${error}` (`completionClient.ts:1256`), so it can't be classified. Lift condition: the proxy error body carries the upstream status and body.

## 7. Test plan

- Recorded bodies (from the doc pages above, marked *doc-sourced* vs *captured*) replayed via mocked `fetch`: Anthropic retention 400, spend-limit 400, 404, 403, 401, 429, 529; OpenAI `model_not_found` 404, 403 country, 429 `insufficient_quota`; xAI 404/403/422; Gemini 404/403/400 `FAILED_PRECONDITION`.
- Ladder walks: derived frontier cascade with ladder expansion and dedupe; explicit `ladder`; a ladder above the alias target; an alias in a ladder; unknown alias fails.
- Transient never downgrades: 429/5xx/network/abort on the head → failure with the trail so far, and **no second fetch**.
- Unknown 400 and pre-wire refusal → `rejected-request`, no downgrade.
- 2xx with an empty body on a thinking model → `available`.
- `http.ts` detail kinds; messages unchanged (the existing tests must pass untouched).
- Registry invariants (ladder contains alias target; every rule has a citation comment — a review check).
- Testbed `modelProbe` scenario beside `scenarios/modelTiers`: run once live per keyed provider at `tier:'frontier'`, and print `requested`, `model` and the trail. On xAI, record the actual non-entitled grok-5 body and promote it to a *captured* fixture.

## 8. Open questions (only those that change the build)

1. Decision A: may a ladder sit above its alias target? This decides whether `@xai-grok:frontier` exists as `grok-4.7` or as `grok-5-beta`.
2. Is message-substring matching acceptable for the Anthropic retention 400? If not, the policy gate cannot be detected and `claude-opus-5-6` stays a documentation note.
3. Base URL: is moving `xai-grok` to `api.grok.com` in scope if Grok 5 turns out not to be served on `api.x.ai`?

**Rejected:** list-models evidence (§2); `effort:'none'` probe body (§3); a code-side rule table keyed by provider id (descriptors already own per-provider evidence); per-request auto-fallback (brief); a parallel ladder probe (pays for losers); an instanceof-sniffing `getAiCallFailure(result)` helper on an unchanged `Result` type (detail silently lost through any intermediate `fail(message)`, which is exactly today's bug class).
