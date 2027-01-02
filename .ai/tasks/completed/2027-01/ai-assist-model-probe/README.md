# ai-assist model availability probe (`selectAvailableModel`)

**Shipped:** `selectAvailableModel` walks a tier's model ladder best first with one minimal completion per candidate and returns the first model the account can use, moving down only on a cited "this model is unavailable to you" error; `callProviderCompletion` now carries the HTTP status and parsed error body as failure detail, with every message unchanged.

- **PR:** [ErikFortune/fgv#824](https://github.com/ErikFortune/fgv/pull/824); tracking issue ErikFortune/fgv#821.
- **Why:** Opus 5.6 needs 30-day data retention and Grok 5 is a gated beta, so an alias target that
  only some accounts reach breaks everyone else. The user asked for a probe ("select the best model
  available to me, at or below a starting model") instead of per-request auto-fallback.
- **Artifacts:** `brief.md` (the ask, plus the orchestrator's binding decisions at its end),
  `design.md` (design pass, judged against 23ee99a59 — now on `main` via #822), `state.md`,
  `result.md` (what shipped, the worker's deviations, the gate-time review follow-ups).

## Decisions
1. A ladder may start above its alias target (`@xai-grok:frontier` → `grok-4.7`, ladder
   `grok-5-beta`, `grok-4.7`), so callers that do not probe are unchanged.
2. Anthropic's retention 400 has no error code and is matched on its documented message text.
3. Moving xAI to `api.grok.com` is out of scope.
4. List-models was rejected as evidence: presence does not prove usability, and a refused probe
   costs no tokens. Its separate pagination bug is ErikFortune/fgv#823.

## Deviations from the design
`unsupported-path` dropped (unreachable); descriptor rules replace the generic 404 rule; an
explicit `ladder` is not expanded; `invalid-body` carries no status; Gemini matches 404 only. The
gate-time review judged each sound.

## Open
- Nothing was observed live (no provider keys). Unknown: xAI's body for a team without Grok 5, whether `api.x.ai` serves
  `grok-5-beta`, Gemini's `generateContent` error shape, and whether every thinking model accepts a
  64-token cap. A testbed live run with keys is the check.
- xAI's rules are status-only until a live body is captured; a gateway 404 can walk the ladder.
- `LIBRARY_CAPABILITIES.md` is at 23,945 of 24,000 characters.
