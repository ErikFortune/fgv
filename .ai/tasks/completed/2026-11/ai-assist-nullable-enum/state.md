# ai-assist-nullable-enum — state

Worker-owned. The brief is the contract; this file records decisions and questions.

## Decisions

### D1. The rewrite lives in ts-json-base (option a)

`adaptSchemaKeywords` gains an optional shape rule, `ISchemaShapeCapabilities.nullableEnum`
(`SchemaNullableEnumRule = 'pass' | 'anyOf'`), and ts-extras' `anthropicJsonOutputsSchemaKeywords`
sets it to `'anyOf'`.

Why (a):
- The keyword-capability table **is** the home of per-wire adaptation. `nonStringEnum` and `untyped`
  are precedent for shape rules there.
- A consumer adapting with `structuredOutputSchemaKeywords` / `clientToolSchemaKeywords` gets the
  same wire as the request path, and that is tested.
- It is applied by wire format, not by caller, so client tools and structured output agree.

Additive on an established surface:
- The field is **optional**, so every existing table, including the published
  `unverifiedWireSchemaKeywords` and any external table, keeps its meaning (absent = `'pass'`).
- It is the only optional rule in an otherwise total table. That is deliberate, and documented on
  the field.
- `schemaConstraintKeywords` is unchanged. The test "lists every keyword of the table" still holds,
  because `unverifiedWireSchemaKeywords` does not set the new field.

### D2. Where keywords go in the rewrite

- **Wrapper:** annotations (`description`, `title`, `default`, `examples`, `$comment`). Anthropic's
  page says `anyOf` beside `type`/`properties` is unsupported, but annotations "such as `title` and
  `description` are fine".
- **Typed branch:** the number, length and `pattern` constraints, plus `format`. Each constrains one
  JSON type only and ignores `null`, so placing it there is exact.
- **Anything else** (`not`, `const`, combinators, unknown keys): the node is left unchanged. Placing
  such a keyword cannot be proved exact.
- The rewrite runs **after** the node's own keyword adaptation, so folded text lands in the
  wrapper's description.
- `anyOf` takes the key position `type` had, so output is byte-stable.
- Only a two-member `[T, 'null']` union is rewritten.
- If the `enum` has no `null`, or only `null`, a single branch remains. That branch is merged into
  the node and no `anyOf` is emitted.

### D3. Per-lane verdicts

See the TSDoc on each table in `schemaKeywords.ts` and the table in `result.md`.

- Only `anthropic-json-outputs` respells.
- The unverified table is **not** respelled. See Q1.

### D4. admitsNull

- `admitsNull` now reads `anyOf`, `oneOf` and `allOf`, and checks `enum`/`const` for `null`.
- `oneOf` must have exactly one `null`-accepting branch, and every other branch must certainly
  reject `null`.
- It errs only towards `false`, and `false` leaves the property optional.
- The `type`-array path is slightly tightened: an `enum` that omits `null` now reads as not
  nullable. No builder output is affected, because builder enums always carry `null`.
- `not`, `$ref` and `if` read as `false`.

### D5. Ordering

- `adaptWireSchema` (and so the respelling) still runs before the hoist.
- No strict lane respells today, so the hoist sees the `type` array it always saw there.
- A test pins that a respelled optional is still hoisted, in case a strict lane ever respells.

## Evidence notes

- **Anthropic JSON outputs**
  - The consumer's 400 (ask.md) is the source.
  - Numeric and boolean members were **not probed live**: there are no API keys in this
    environment.
  - The respelling is applied to every member type. It is the documented spelling either way, so
    applying it where the original might have passed costs nothing.
- **OpenAI**
  - The structured-outputs guide's moderation example (fetched 2026-11-30) spells a nullable enum as
    `type: ["string","null"]` with `null` in the enum.
- **Gemini**
  - `toGeminiParameterSchema` already translates the type array to `nullable: true` and drops
    `null` from `enum`.
  - The Schema object documents `nullable` (fetched 2026-11-30 from the aistudio API reference).

## Open questions

- **Q1. Unverified servers.** A gateway in front of Anthropic JSON outputs gets
  `unverifiedWireSchemaKeywords`, and so sends the type-array form that Anthropic rejects.
  - Leaving it is consistent with "an unverified server gets the conservative table": neither
    spelling is verified there.
  - Changing it would need a per-format conservative table.
  - Not done. Flagged for decision.
- **Q2. Other packages.** `ts-extras-ollama` has its own tables and `samples/testbed`'s wire probe
  has no nullable-enum row. Both are outside the brief's package surface, so they are not touched.
  - A wire-probe row would turn the Anthropic numeric/boolean inference into evidence.
