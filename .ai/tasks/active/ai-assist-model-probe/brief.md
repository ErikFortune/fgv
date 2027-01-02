# Brief — ai-assist: pick the best model this account can use

**Status:** draft for review, 2027-01-02. Nothing has been built. Judged against `main` at 4e9401ee.
**Surface:** `@fgv/ts-extras` `ai-assist`, an active-development surface, so breaking changes are allowed.
**Shape:** `design-triage-implement`. Do a short design pass first, because the error classification below is the part most likely to be wrong.

## Problem

A model alias says which model a tier *should* use. It cannot say whether **this caller** can use it. Three cases already exist, and none of them is visible in the model itself:

- **An account policy gate.** A `claude-opus-5-6` request returns 400 unless the organization has 30-day data retention or qualifying zero-retention terms.
- **An entitlement gate.** `grok-5-beta` is "limited to selected enterprise teams during the beta. Teams without access won't see the model."
- **Endpoint reach.** `grok-5-beta` is documented for the Responses API only.

Today an alias can only point at a model that every caller can reach. That holds frontier tiers back: Grok 5 cannot go on `@xai-grok:frontier`, and `@anthropic:opus` needs a documentation note telling callers to name `claude-opus-5-5` themselves.

## Proposal: a probe that picks a model, not a per-request fallback

Add a function along the lines of `selectAvailableModel(descriptor, start, options)`.
- **Input:** a starting model or alias.
- **Candidates:** the starting point and everything below it in an ordered list of candidates (the "ladder").
- **Output:** the first candidate the account can actually use, as `Result<{ model, requested, trail }>`. `trail` records each candidate tried and why it was passed over.

**The ladder** by default follows the tier cascade that `resolveModel` already uses when a tier key is missing (frontier → advanced → base). A descriptor or a caller can supply an explicit ladder instead, for example `grok-5-beta` → `grok-4.7` → `grok-4.3`, or `claude-opus-5-6` → `claude-opus-5-5`.

**Two sources of evidence, cheapest first:**
1. **The list-models endpoint** (`callProviderListModels` exists for the `openai`, `anthropic` and `gemini` formats). It costs no tokens. It catches entitlement gates *if* the provider filters the list per account, which xAI's docs suggest for Grok 5. Whether Anthropic, OpenAI and Google do is **unverified**.
2. **A minimal live request** to the candidate. This catches policy gates that no list reflects, such as the retention 400, and endpoint reach. It costs tokens. Models that require thinking need a request shape they will accept.

**Callers own the result.** The library returns a decision and does not cache or persist it. A caller probes once (at startup or when configuration changes), pins the chosen model, and re-probes when it decides to. An optional in-memory memo with a TTL is fine as a convenience, but the default is stateless.

### Why not auto-fallback on each request

- **It switches models in the middle of a conversation.** Behaviour, cost and prompt-cache hits all change. Preserved thinking blocks and pending tool state may not carry over to a different model.
- **It hides misconfiguration.** A caller who meant to use Opus 5.6 gets Opus 5.5 on every request, indefinitely, with nothing failing.
- **It adds latency and retry cost to every request it fires on**, where a probe pays once.
- **It needs the same error classification as the probe anyway.** The probe is that classification used once, where the caller can see the result.

A per-request fallback can still be built *on* the probe later, if a consumer reports a real need for it.

## Risk: classifying the errors

The probe moves down the ladder **only** on an error that means *"this model is not available to this account or configuration"*. Everything else must surface as an error, or the probe becomes the misconfiguration-hider that auto-fallback would be.

| outcome | examples | action |
|---|---|---|
| not available | unknown model (404 / `model_not_found`), permission denied (403), a documented policy 400 (retention), not served on this endpoint | try the next candidate; record why in `trail` |
| transient | 429, 5xx, timeout, network failure | **fail the probe.** Never move down because of load |
| our request is wrong | any other 400: a schema or parameter error in what we sent | **fail loudly.** This is a bug in ai-assist, not an availability signal |
| no credentials | 401 | fail, since no other candidate will succeed either |

- **Per-provider rules.** Each provider gets its own rules for telling these apart. An unrecognised 400 counts as "our request is wrong", never "not available".
- **Backing for each rule.** Every rule cites the provider page or captured response it came from.
- **Tests.** Tests replay recorded error bodies.

## Prerequisites to check during design

1. **Is Grok 5 reachable through ai-assist at all?** ai-assist sends xAI through `apiFormat: 'openai'`. A `/responses` path exists (`completionClient.ts`, the `openaiResponses` streaming adapter, and routing for models that only work on Responses, used for `gpt-5.5-pro`). Confirm that routing can send `grok-5-beta` to xAI's Responses endpoint. If it can't, that is a separate piece of work the Grok frontier key depends on.
2. **Which providers filter list-models by entitlement or policy?** Establish this per provider, from docs or a live call. It decides how often a live probe is needed.
3. **The cheapest live probe per API format** that every ladder model accepts, including models that require thinking.

## Out of scope

- Persisting probe results, and any per-request fallback.
- Choosing between providers: the ladder stays within one descriptor.
- Detecting the account's retention setting directly. It shows up only as the 400.

## Done when

- The probe function, the per-provider error rules, a ladder option on tier aliases, and tests replaying recorded error bodies.
- `@xai-grok:frontier` → `grok-5-beta`, with a ladder down to `grok-4.7`, if prerequisite 1 holds.
- The `@anthropic:opus` retention note points at the probe.
- The testbed gets a probe scenario, run live once per provider that has a key.
- CAPABILITIES.md, the ai-assist README and a change file are updated in the same PR.

## Orchestrator decisions on the design's open questions (2027-01-02, user approved the build)

Judged against `main` at 4969e6624 (#822 merged; the design's branch commits are on `main` now).

1. **Decision A — yes.** A ladder may start above its alias target. `@xai-grok:frontier` → `grok-4.7`, ladder `['grok-5-beta', 'grok-4.7']`; add `frontier` to xAI's `defaultModel`. Registry invariant: every ladder contains its alias's resolved target.
2. **Anthropic retention 400 — match by message text.** No `error_code` exists; the rule cites the retention page, and a test pins the quoted message. A wording change makes the probe fail loudly (`rejected-request`), never skip.
3. **xAI base URL — out of scope.** If Grok 5 is not served on `api.x.ai`, the probe sees a 404 and falls to `grok-4.7`.
4. **Decision C (DetailedResult seam) and Decision D (wrong endpoint fails loudly) — accepted as designed.**
5. **Separate issue, not this build:** Anthropic/Gemini list-models read only the first page.
