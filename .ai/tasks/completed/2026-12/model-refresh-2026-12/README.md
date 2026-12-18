# model-refresh-2026-12 — ai-assist aliases checked against provider pages fetched 2026-12-18

**Shipped:** every Anthropic, OpenAI, xAI and Google `ai-assist` alias was checked against provider pages fetched on 2026-12-18, and four targets moved — `@openai:flagship` to `gpt-6.2-sol`, `@openai:pro` to `gpt-6.3-astra`, `@google-gemini:pro` to `gemini-4-carbon` and `@google-gemini:flash` to `gemini-helium` — each with the declarations its pages state; the rest are held with a cited reason.

Packages: `@fgv/ts-extras` (`ai-assist`); `@fgv/testbed` (`samples/testbed`) where it pins alias
targets. Change file: `minor`.

## What moved

| alias / tier | old | new | why |
|---|---|---|---|
| `@openai:flagship` (advanced) | `gpt-6.1-sol` | `gpt-6.2-sol` | GPT-6.2 Sol (2026-11-17) is OpenAI's "balance intelligence and cost" choice, same $2/$10 rung |
| `@openai:pro` (frontier) | `gpt-6-astra` | `gpt-6.3-astra` | GPT-6.3 Astra (2026-12-11) is the flagship; cheaper ($8/$40 vs $10/$50) |
| `@google-gemini:pro` (advanced, frontier cascade) | `gemini-4-argon` | `gemini-4-carbon` | **forced**: since 2026-12-15 Argon routes to Carbon for existing projects and is refused for new ones |
| `@google-gemini:flash` (base) | `gemini-3.8-flash` | `gemini-helium` | 3.8 Flash is now "previous-generation"; Google's upgrade table maps it to Helium (GA 2026-12-18) |

Declarations added (each cited inline in `registry.ts`):

- `gpt-6.2-sol`, `gpt-6.3-astra`: `thinkingRequiredModelPrefixes` (no `'none'` effort),
  `samplingParamsRejectedModelPrefixes`, `maxOutputTokens` 128000, `OpenAiThinkingModelNames`.
- `gemini-4-carbon`: `maxOutputTokens` 32768 (non-streaming REST cap); its level rule and
  thinking-required entry already existed.
- `gemini-helium`: `geminiThinkingLevels` `minimal..high`, `maxOutputTokens` 65536, a capability
  rule (its id has no version number, so no thinking rule reached it), `GeminiThinkingModelNames`.
  Not thinking-required: `'none'` is sent as `minimal`, like flash-lite.

## Held, with reasons

- **Anthropic: nothing moved.** The models overview still lists Fable 5.2, Opus 5.5, Sonnet 5.5 and
  Haiku 5.5 as current; all four are Active with retirement not sooner than late 2027.
- **xAI: nothing moved.** No new text or image model since 2026-11-11; grok-4.3, grok-4.7 and
  grok-imagine-image-2.0 are current and not retiring. xAI's docs moved to docs.grok.com (the
  `docs.x.ai` citation was updated).
- `@openai:mini` / `@openai:nano` stay on `gpt-6-luna` (still the cost tier, still the named nano
  replacement). `@openai:image` stays on `gpt-image-2.5-sunburst` ("Our most capable model for image
  generation and editing", used by every guide example) although 2.6 Sunburst is badged "Latest" —
  the same question held in 2026-11. `gpt-image-2` is now deprecated (shutdown 2027-02-10); the
  comment saying otherwise was corrected.
- `@google-gemini:flash-lite` stays on `gemini-3.5-flash-lite`; `@google-gemini:flash-image` stays on
  `gemini-nano-banana-2.1` (no shutdown; Nano Banana 3 is paid-tier only, has no structured output
  and changes the default MIME type). `@google-gemini:embedding` stays on `gemini-embedding-001` (a
  new model changes the vector space); its shutdown is now scheduled for 2028-05-14 (replacement `gemini-embedding-2`), recorded.
- Gemini Helium's `xhigh` level is not declared: `GeminiThinkingLevel` has no such value.

## What a reader should know

- **Behaviour changes for alias users.** Gemini's base tier moves from the budget wire to
  `thinkingLevel`: a generic `'none'` now sends `minimal`, which Google calls near-off, not off; an
  explicit `thinkingBudget` there is deprecated. A base-tier call that sends no thinking config thinks
  more by default: Helium defaults to `high`, 3.8 Flash to `medium`. Gemini's advanced tier (Carbon) is not on the Free
  tier. OpenAI's advanced and frontier tiers refuse a non-default `temperature` before the wire, as
  their predecessors did.
- **Verified live, 2026-12-18** (testbed `openai-model-tiers`, verdict LIVE-VERIFIED): `gpt-6.2-sol`
  and `gpt-6.3-astra` accept `temperature: 1` (the descriptor-wide
  `samplingParamsAcceptedTemperature`) at the default effort and beside effort `low`, both reject a
  raw `'none'` effort with a 400, and both answer at `maxTokens` 128000. The canary was first written
  without credentials, so the run came after the code.
- **Verified live, 2026-12-18** (testbed `google-gemini-model-tiers`, verdict LIVE-VERIFIED):
  `gemini-helium` takes `thinkingLevel` `minimal` / `low` / `high` (a generic `'none'` sends
  `minimal`) and answers at `maxTokens` 65536; `gemini-4-carbon` takes `low` / `high`, rejects a raw
  `minimal` with a 400 ("Thinking level MINIMAL is not supported for this model"), and answers at
  32768. Flash-Lite and the image alias are unchanged and still pass.
- **Still unchecked:** that `gpt-6.3-astra` rejects a non-default temperature at all — its guide only
  says to keep 6.2's settings, and the canary refuses 0.3 locally rather than sending it.
- **Not done, flagged:** `AnthropicThinkingModelNames` still lists the retired `claude-sonnet-4-5`
  (removing it is a union change on a public type); several Anthropic registry comments quote
  thinking-page wording that has since been reworded (substance unchanged).
