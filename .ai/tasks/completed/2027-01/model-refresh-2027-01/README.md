# model-refresh-2027-01 — Anthropic aliases rotated to Claude Opus 5.6 and Sonnet 5.6

**Shipped:** `@anthropic:sonnet` now reaches `claude-sonnet-5-6` and `@anthropic:opus` reaches `claude-opus-5-6`, checked against Anthropic pages fetched on 2027-01-02, each with the thinking, structured-output and output-limit declarations its pages state; Opus 5.6's 30-day data-retention requirement is documented, not enforced.

Packages: `@fgv/ts-extras` (`ai-assist`); `@fgv/testbed` (`samples/testbed`) where it pins alias
targets. Change file: `minor` (`@fgv/ts-extras`).

## What moved

| alias / tier | old | new | why |
|---|---|---|---|
| `@anthropic:sonnet` (base) | `claude-sonnet-5-5` | `claude-sonnet-5-6` | Sonnet 5.6 (2026-12-21) is Anthropic's current Sonnet, same $2 / $10 price |
| `@anthropic:opus` (advanced, frontier cascade) | `claude-opus-5-5` | `claude-opus-5-6` | Opus 5.6 (2026-12-21) is Anthropic's current Opus, same $4 / $20 price |

Sources (fetched 2027-01-02): `platform.claude.com/docs/en/models/{opus-5-6,sonnet-5-6}/overview`,
`.../whats-new-opus-5-6`, `.../whats-new-sonnet-5-6`, `.../sonnet-5-6/migration-guide`,
`.../build-with-claude/thinking/reference/configuration`, `.../build-with-claude/structured-outputs`,
`.../about-claude/model-deprecations`.

Declarations added (each cited inline in `registry.ts`):

- `claude-opus-5-6`, `claude-sonnet-5-6`: `thinkingRequiredModelPrefixes` ("400 error" for both
  `disabled` and `enabled`; only Sonnet 5.5 accepts `between_tools`), `anthropic-output-format`
  structured output (both 400 on a forced `tool_choice`), `maxOutputTokens` 128000,
  `AnthropicThinkingModelNames`.
- Not needed: the family-wide `claude-opus-5` / `claude-sonnet-5` entries in
  `adaptiveThinkingModelPrefixes` and `samplingParamsRejectedModelPrefixes` already reach both ids
  (sampling: "Claude 4.7 and later models" take only temperature 1 / top_p 0.99), and the
  `/^claude-opus-/` / `/^claude-sonnet-/` capability rules already tag them thinking-capable.
- The 5.5 entries stay: both 5.5 models are Active (retirement not sooner than 2027-09-22 / -28).

## Retention requirement — documented, no flag

Opus 5.6 "requires 30-day data retention unless your organization is eligible to use it with zero
data retention (ZDR). On the Claude API, a request that doesn't meet this requirement returns a 400
error." That is an account property ai-assist cannot observe, so no capability flag or runtime check
was added. It is documented on the `@anthropic:opus` registry comment, the ai-assist README tier
table, `libraries/ts-extras/CAPABILITIES.md` and the change file: a caller whose organization lacks
30-day retention should name `claude-opus-5-5` explicitly.

How the 400 reaches a caller: both the non-streaming path (`http.ts`, `_fetchAndParseJson`) and the
streaming path (`streamingAdapters/common.ts`) read the response body on a non-2xx status and fail
with `AI API returned <status>: <body>` (`AI streaming API returned …` for streams), so Anthropic's
own error text arrives in the `Result` failure message unaltered. Nothing swallows it. The live run
below confirmed the shape with a 401 body.

## Retired / stale names

- `claude-sonnet-4-5` (retired 2026-11-30) removed from `AnthropicThinkingModelNames` (a union
  change on a public type; ai-assist is an active surface). Test fixtures that use it as an
  arbitrary `defaultModel` string were left alone.
- `gpt-image-2` stays in `GptImageModelNames` — deprecated but served until its 2027-02-10 shutdown;
  the `@openai:image` comment now names the replacements (`gpt-image-2.6-sunburst` /
  `gpt-image-2.6-flare`).

## What a reader should know

- **Behaviour change for base-tier callers.** A generic `thinking: { effort: 'none' }` on
  `@anthropic:sonnet` sent `between_tools` to Sonnet 5.5; Sonnet 5.6 rejects that, so it is now sent
  as adaptive `'low'`, or refused before the wire under `onUnsupported: 'fail'`. Both 5.6 models
  default to `medium` effort (Sonnet 5.5 defaulted to `high`).
- **Other 5.6 behaviour ai-assist does not model** (from the what's-new pages): editing earlier
  turns while replaying thinking blocks returns a 400; most non-standard JSON Schema keywords on
  structured outputs return a 400; a new `schema_enforcement_failed` stop reason can appear (ai-assist
  reads only `max_tokens` as a distinguished stop reason, so it surfaces as a normal, un-truncated
  reply whose JSON may not validate).
- **Testbed.** No tier reaches a model with its own off value any more, so the unit tests that cover
  the canary's `between_tools` rows now probe `claude-sonnet-5-5` as a raw extra model; the live
  `anthropic-model-tiers` scenario itself probes only the tiers and the fable / haiku aliases.
- **Live canary, 2027-01-02: not verified.** `anthropic-model-tiers` was run through the agent proxy
  with a placeholder key. No Anthropic credential is configured for the proxy: every live row was
  `BLOCKED(access)` on Anthropic's `401 authentication_error: invalid x-api-key` (verdict
  `RESOLVER-VERIFIED; LIVE BLOCKED`). The resolver rows passed, and the local refusals (strict
  `none` on the three thinking-required targets and fable, temperature 0.3 everywhere) fired as
  listed. Nothing about the 5.6 ids, including the retention 400, has been observed live.
