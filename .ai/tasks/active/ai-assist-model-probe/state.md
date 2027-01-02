# State — ai-assist model probe (worker)

Worker notes. Contract: `brief.md` (frozen) + `design.md`. Base: `origin/main` 4969e6624 + ec10a5c69.

## Plan (all done)

1. `http.ts`: `DetailedResult<JsonObject, IAiCallFailure>` seam, messages byte-identical; error-body Converter.
2. `completionClient.ts`: adapters + `callProviderCompletion` propagate the detail; post-2xx failures tagged `invalid-body`.
3. `model.ts`: descriptor fields `modelLadders`, `unavailableModelErrors`.
4. `modelSpecResolver.ts`: `walkModelSpecCascade` (every present key in cascade order), sharing the key-order code with `walkModelSpec`.
5. `modelSelection.ts`: `selectAvailableModel`, `resolveModelLadder`, classification.
6. `registry.ts`: xAI `frontier` alias + ladder, `grok-5-beta` Responses-only + thinking-required; Anthropic opus ladder; cited rules for Anthropic, OpenAI, Gemini, xAI.
7. Barrel, tests, README, CAPABILITIES.md (+ one router line), change file, consumer sweep.

## Log

- Commits: 16886bc3b (implementation + tests), bbf87e384 (docs + change file), 10af54e32 (api report + testbed wireProbe fix).
- Package gates green: ts-extras fixlint/build/lint/test (100% coverage, 0 warnings); testbed fixlint/build/lint/test (0 warnings).
- `rush change --verify --target-branch origin/main` passes; `verify-capability-docs` passes (router 23,945/24,000).
- Consumer sweep (callProviderCompletion, IAiProviderDescriptor):
  - `samples/testbed/src/scenarios/wireProbe/live.ts` — chained `.onSuccess` on the widened result; compile error; fixed with `.asResult`.
  - `samples/testbed` modelTiers test + scenario description — xAI frontier no longer cascades (it has its own alias); updated.
  - `libraries/ts-app-shell/.../useAiAssist.test.ts:306` — the design predicted a break; none: the spy is an untyped `jest.SpyInstance` and the hook only reads `isFailure`/`value`, so plain `succeed` mocks still work. Not touched, so no ts-app-shell change file.
  - `libraries/ts-agent-tasks` tests, testbed `modelTiers`, `agentTasks/outbound.ts`, `structuredOutput` — compile and behave unchanged.
  - `imageGenerationClient.ts` (same package) — two `.onSuccess` chains on `fetchJson` moved to `.asResult`.
  - Hand-built descriptors in `ts-extras-mcp` tests — new fields are optional; unaffected.

## Open questions

- Router headroom: `.ai/instructions/LIBRARY_CAPABILITIES.md` is at 23,945/24,000 after the one shortcut line added here. The finalize step's generated feed line may need the cap looked at.
