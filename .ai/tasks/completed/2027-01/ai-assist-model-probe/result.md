# Result — ai-assist `selectAvailableModel`

Built on `claude/inspiring-planck-tlf5ki` (base `origin/main` 4969e6624 + ec10a5c69). Commits:
16886bc3b (implementation + tests), bbf87e384 (docs + change file), 10af54e32 (api report + testbed
consumer fix), plus the commit carrying this file. Branch commits; re-cite against `main` once merged.
No live provider call was made (no keys in this environment): nothing here is live-verified.

## What shipped

**Public surface (`AiAssist`, `@fgv/ts-extras`):**

- `selectAvailableModel(params): Promise<DetailedResult<IModelSelection, IModelSelectionFailure>>`,
  `ISelectAvailableModelParams`, `IModelSelection`, `IModelSelectionFailure`, `IModelProbeStep`,
  `MODEL_PROBE_MAX_TOKENS` (64).
- Vocabularies: `modelProbeOutcomes` / `ModelProbeOutcome`, `unavailableModelOutcomes` /
  `UnavailableModelOutcome`, `modelSelectionFailureReasons` / `ModelSelectionFailureReason`,
  `aiCallFailureKinds` / `AiCallFailureKind`.
- `IAiCallFailure`, `IAiProviderErrorBody`, `IAiUnavailableModelErrorRule`, `IModelLadderMap`.
- `IAiProviderDescriptor.modelLadders?`, `IAiProviderDescriptor.unavailableModelErrors?`.
- **Changed:** `callProviderCompletion` returns
  `Promise<DetailedResult<IAiCompletionResponse, IAiCallFailure>>`. Every failure message is
  byte-identical (pinned by the existing suite, which passed untouched, plus new exact-string tests).

**Internals:** `http.ts` returns `DetailedResult<JsonObject, IAiCallFailure>` from all three fetch
helpers, with the error body parsed by a Converter (`aiProviderErrorBodyText`:
`stringifiedJson(oneOf([nested, flat]))`, lenient per field); the four completion adapters propagate
the detail and tag post-2xx failures `invalid-body`; `modelSpecResolver.ts` gains
`walkModelSpecCascade` and shares its key-order helper with `walkModelSpec` (behaviour unchanged).

**Registry:**

| provider | change |
|---|---|
| xai-grok | `defaultModel.frontier: '@xai-grok:frontier'` → `grok-4.7`; ladder `['grok-5-beta', 'grok-4.7']`; `responsesOnlyModelPrefixes: ['grok-5-beta']`; `grok-5-beta` added to `thinkingRequiredModelPrefixes`; rules 404 → not-found, 403 → permission-denied |
| anthropic | ladder `@anthropic:opus` → `['claude-opus-5-6', 'claude-opus-5-5']`; rules 404 `not_found_error`, 403 `permission_error`, 400 `invalid_request_error` + "must have data retention enabled" → policy-gated; the alias's retention comment now points at the probe |
| openai | rule 404 `model_not_found` |
| google-gemini | rule 404 |
| others | none (generic 404 applies) |

Every rule carries a citation comment quoting the page it came from (fetched 2027-01-02).

**Docs:** ai-assist README gains a "Model availability probe" section and the retention footnote points
at it; the tier cascade paragraph names xAI's frontier alias. `libraries/ts-extras/CAPABILITIES.md`
gains a decision shortcut; `.ai/instructions/LIBRARY_CAPABILITIES.md` gains one router line.
**Change file:** `common/changes/@fgv/ts-extras/ai-assist-model-probe_2027-01-02-18-00.json`, `minor`.

**Consumers touched:** `samples/testbed/src/scenarios/wireProbe/live.ts` (chained `.onSuccess` on the
widened result → `.asResult`); `samples/testbed` modelTiers test + xAI scenario description (frontier
no longer cascades). testbed is private, so no change file. Sweep negatives are in `state.md`.

## Deviations from design.md, with reasons

1. **`'unsupported-path'` dropped** from `modelSelectionFailureReasons`. No code path can produce it:
   there is no proxied variant of the probe to refuse. A reason nothing returns is dead vocabulary;
   add it with the proxied variant if that is ever built.
2. **The `ts-app-shell` breakage predicted at `useAiAssist.test.ts:306` did not occur.** The spy is an
   untyped `jest.SpyInstance` and the hook reads only `isFailure()`/`value`, so plain `succeed` mocks
   still compile and behave. The actual casualty was `samples/testbed/.../wireProbe/live.ts`.
3. **Adapter validator failures carry `{ kind: 'invalid-body' }` without a `status`.** `fetchJson`
   does not return the status on success; only the http-level invalid/non-object JSON failures carry
   it. Classification needs only the kind.
4. **Generic vs descriptor rules.** A descriptor's `unavailableModelErrors` *replace* the generic
   `404 → not-found` rule rather than adding to it (otherwise OpenAI's `model_not_found`-only 404 rule
   would be widened back to any 404). On an endpoint not verified as the provider's own, only the
   generic rule applies — my reading of "only generic status rules apply".
5. **Gemini's rule is status-only (404).** The rule shape has no body-`status` matcher, and the design
   itself marks the generateContent body unverified.
6. **An explicit `ladder` is not expanded through `modelLadders`**; each entry resolves to one id. An
   explicit list should mean exactly what it says. The derived ladder does expand.
7. **The flat `{ code, error: '<message>' }` body is also parsed** (an assumption about xAI, whose body
   shape is undocumented). It matters only for message/code rules, of which xAI has none.
8. **`grok-5-beta` (exact id) rather than `'grok-5'`** in both prefix lists, as the design preferred for
   `isResponsesOnlyModel`'s bare `startsWith`.
9. **The trail ends with the chosen candidate's `available` step**, so it reads as a complete record.
10. **Extra invariant test:** no rule names 401, 408, 409, 429 or a 5xx, since those are classified
    before any rule is consulted and such a rule could never fire.
11. **No testbed probe scenario.** It would only be exercisable live, and no key exists here; the
    brief's "run live once per provider" remains open.

## Check-then-act notes

The probe is a check whose result the caller acts on later, so the window is between the probe and
the pinned model's use: retention can be switched off, beta access revoked. Nothing is cached, and the
docs tell the caller to re-probe when configuration changes; a pinned model that later fails surfaces
as an ordinary completion failure, never a silent downgrade. Within the walk, each candidate's verdict
is read only from that candidate's own call result — nothing is carried between calls except the
trail. The endpoint-trust decision (which rules apply) is made once from the immutable parameters
before the walk. An abort between candidates reaches the next `fetch`, which rejects with the signal
fired and is classified `aborted`. The walk is sequential, so no two candidates are ever in flight.

## Open questions

1. **Router headroom:** `LIBRARY_CAPABILITIES.md` is at 23,945/24,000 chars after the one line added
   here; the finalize feed line may need the cap looked at.
2. **Unverified, and only a live run settles:** what an xAI team without Grok 5 access receives (404
   assumed; a 403 is also classified as permission-denied); whether `grok-5-beta` is served on
   `api.x.ai` at all (docs use `api.grok.com`; if not, it 404s and the probe falls to `grok-4.7`, as
   decided); whether 64 output tokens is accepted by every thinking model (a refusal surfaces loudly
   as `rejected-request`).
3. **xAI status-only rules:** a 404 from a malformed URL and an account-wide 403 block both read as
   "unavailable". The walk then ends `exhausted` (safe) unless a lower candidate answers on a
   different route — e.g. `/responses` 404ing on a gateway while `/chat/completions` works would walk
   from `grok-5-beta` to `grok-4.7`. On an unverified endpoint the generic 404 rule has the same
   property. This is the Decision-D concern in a narrower form; only an xAI body with a
   distinguishing code would close it.
4. **Not in scope, noticed:** `DEFAULT_MODEL_CAPABILITY_CONFIG` has no `grok-5` idPattern rule (only
   `/^grok-4…/`), and no `maxOutputTokens` is recorded for `grok-5-beta`.

## Gate results

Package gates (ts-extras and testbed): fixlint, build, lint, test — 0 warnings, ts-extras 100%
coverage. `rush change --verify --target-branch origin/main` and `verify-capability-docs` pass.
Repo-wide, from the repo root in this worktree: `rush install`; `rush rebuild` (exit 0, 37
"completed successfully", `not met|FAILURE|Operations failed|error TS` = 0, the only `warning` is the
Git-tracked-symlinks line, no NUL padding); `rush test` (exit 0, 8m12s, 36 completed, same greps 0,
same single symlinks warning). Both gated the branch as based on 4969e6624; `origin/main` has since
moved (b79f42dac), so the combined tree is still the orchestrator's to gate.

## Orchestrator review follow-ups (gate-time independent review, no HIGH/MEDIUM)

- LOW — a caller's `AbortSignal.timeout(ms)` was documented as `transient` but surfaces as
  `aborted` (the caller's signal fired). Docs now say so; behaviour unchanged.
- LOW — the walk relied on the next `fetch` rejecting to honour an abort between candidates. The
  loop now checks the signal before each candidate and stops as `aborted` with the trail so far;
  tests cover an already-fired signal, an abort during a call, and an abort between candidates.
- LOW, accepted (decision 3) — xAI's rules match status only, so a 404 from a gateway or a
  403 for billing could walk the ladder and end `exhausted`; the walk still only succeeds on a real
  answer. Replace with a code-based rule once a live xAI error body is captured.
- NIT — the README now says a derived ladder can end on a lower tier's model.
