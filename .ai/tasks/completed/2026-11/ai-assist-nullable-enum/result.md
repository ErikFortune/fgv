# ai-assist-nullable-enum — result

## What shipped

**`@fgv/ts-json-base`** (`json-schema-builder`, additive):

- A new optional shape rule, `ISchemaShapeCapabilities.nullableEnum`, typed `SchemaNullableEnumRule`
  (`'pass' | 'anyOf'`). When it is absent, `'pass'` applies.
- With `'anyOf'`, `adaptSchemaKeywords` sends `{ type: [T, 'null'], enum: [...m, null], ...}` as
  `{ anyOf: [{ type: T, enum: [...m] }, { type: 'null' }], ...annotations }`.
  - The type-scoped constraints and `format` move to the typed branch.
  - A node carrying any other keyword is left unchanged.
- `enumOf` and the other factories emit exactly what they did before.

**`@fgv/ts-extras`** (`ai-assist`):

- Every keyword table now states `nullableEnum`. Only `anthropicJsonOutputsSchemaKeywords` sets
  `'anyOf'`, and each table's TSDoc gives its verdict and source.
- `admitsNull` now recognises a `null` branch in `anyOf`, `oneOf` (exactly one branch, with the rest
  provably rejecting `null`) and `allOf`. It also checks `enum` and `const`, and errs only towards
  `false`.
- The `hoistNullableOptionals` TSDoc now covers the union spelling.

**Docs:** both packages' `CAPABILITIES.md` are updated. `ts-json-base.api.md` is regenerated.

## Per-lane verdicts

| wire format | used by | nullable enum | source |
|---|---|---|---|
| `anthropic-json-outputs` | structured output `anthropic-output-format` | **respelled as `anyOf`** | Observed 400, "Enum value 'supports' does not match declared type '['string', 'null']'" (consumer report, claude-sonnet-5-5, 2026-11-30). The respelling is the documented form: Anthropic's structured-outputs § JSON Schema limitations supports `anyOf` with annotations beside it and lists `oneOf` as unsupported (fetched 2026-11-30). Numeric and boolean members were inferred, not probed. |
| `anthropic-tools` | Anthropic client tools; `anthropic-tool-forced` | as emitted | Observed accepted as a forced tool's `input_schema` (same consumer report). The limitation is documented for JSON outputs and *strict* tools only, and this adapter never sets `strict`. |
| `openai-strict-output` | `openai-json-schema`, `openai-responses-format` | as emitted | OpenAI's structured-outputs guide, moderation example: `type: ["string","null"]` with `null` in `enum` (fetched 2026-11-30). The hoist reads this spelling. |
| `responses-tools` | OpenAI-format client tools | as emitted | Same OpenAI table and page: tools are normalized to strict mode. |
| `gemini` | Gemini tools; `gemini-response-schema` | as emitted, then translated | `toGeminiParameterSchema` sends `type: T, nullable: true` and drops `null` from `enum`. Gemini's Schema object documents `nullable` (aistudio API reference, fetched 2026-11-30). A non-string enum folds, as it already did. |
| *(any, unverified server)* | endpoint override without `verifiedEndpoint` | as emitted | `unverifiedWireSchemaKeywords` is unchanged; see Q1. |

## Where the rewrite lives, and why

It lives in ts-json-base's `adaptSchemaKeywords`, as a table rule (option **a**):

- The capability table is already the home of per-wire adaptation, including the shape rules
  `nonStringEnum` and `untyped`.
- A consumer who adapts a schema with the exported `structuredOutputSchemaKeywords` or
  `clientToolSchemaKeywords` gets byte-identical output to the request path. A test pins this.
- The field is optional, so the change is additive on an established surface.

## Tests

`ts-json-base` — `nullableEnumAdaptation.test.ts`:
- Exact wire shapes and the placement rules.
- The no-rewrite cases.
- **Equivalence**: for string, number, integer and boolean nullable enums, the authored validator,
  `fromJson(emitted)` and `fromJson(respelled)` give identical verdicts on every member, `null`, a
  non-member and wrong-typed values.

`ts-extras` — `nullableEnumWire.test.ts`:
- Every `AiStructuredOutputFormat` with:
  - required nullable string, number and boolean enums;
  - a non-nullable enum;
  - an optional nullable enum, with and without `adaptOptionalToNullable`;
  - a schema authored with `anyOf` (via `fromJson`), which produces the same wire as its `enumOf`
    twin.
- Every client-tool wire.
- The per-table rule.
- The `admitsNull` truth table through `hoistNullableOptionals`.
- A respelled-then-hoisted ordering test.
- **Request bodies**:
  - `callProviderCompletion` to claude-sonnet-5-5 carries the `anyOf` form in
    `output_config.format.schema`.
  - `@anthropic:haiku` (forced tool) carries the emitted form.

To check the regression tests, the Anthropic JSON-outputs table entry was reverted to `'pass'`. The
7 Anthropic-JSON-outputs tests went red, and nothing else did.

## Deferred / for decision

- **Q1. Unverified gateway in front of Anthropic JSON outputs.** Such a request still sends the type
  array. Fixing it would need a per-format conservative table, which is a design call and was not
  made here.
- **Q2. Out-of-brief packages.**
  - `ts-extras-ollama` has its own tables and was not reviewed for this shape.
  - `samples/testbed`'s wire probe has no nullable-enum row. Adding one would turn the Anthropic
    numeric/boolean inference into live evidence.
- `code-reviewer` was not run, per the kickoff.

## Independent review (orchestrator)

No P1 or P2. The P3s were handled as follows:

- **CAPABILITIES wording** now says "verified wire" and names the unverified-gateway gap.
- **Comment wording:** the consumer-specific and temporal wording in comments is removed.
- **Left as is:**
  - `default` beside `anyOf` on Anthropic was never probed live; the documented annotations cover it.
  - The equivalence oracle shares `fromJson`; correctness was checked by inspection.
  - The combinator/`$defs` walk is a pre-existing limit, documented, and unreachable through `toJson()`.

Gate (worker, on `825231a14`): rebuild `SUCCESS: 36`, test `SUCCESS: 35`, 0 errors, the tracked-symlink notice only.
