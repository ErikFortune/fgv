# State — ai-assist model probe (worker)

Worker notes. Contract: `brief.md` (frozen) + `design.md`. Base: `origin/main` 4969e6624 + ec10a5c69.

## Plan

1. `http.ts`: `DetailedResult<JsonObject, IAiCallFailure>` seam, messages byte-identical; error-body Converter.
2. `completionClient.ts`: adapters + `callProviderCompletion` propagate the detail; post-2xx validator failures tagged `invalid-body`.
3. `model.ts`: descriptor fields `modelLadders`, `unavailableModelErrors` (+ rule type).
4. `modelSpecResolver.ts`: export the key-order walk (every present key in cascade order).
5. `modelSelection.ts`: `selectAvailableModel`, ladder derivation, classification.
6. `registry.ts`: xAI `frontier` + ladder, `grok-5-beta` Responses-only + thinking-required; Anthropic opus ladder; error rules with citations.
7. Barrel, tests, README, CAPABILITIES.md, change files, consumer sweep.

## Log

- Started from clean tree on `claude/inspiring-planck-tlf5ki`.

## Open questions

(none yet)
