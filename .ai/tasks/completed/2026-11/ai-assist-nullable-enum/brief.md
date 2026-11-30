# ai-assist-nullable-enum — brief

**Packages:**
- `libraries/ts-extras`, the `ai-assist` packlet. This is an active surface.
- `libraries/ts-json-base`, the `json-schema-builder` packlet. This is an established surface, so changes there must be additive only.
- Stop and report before touching any other package's source.

**Base:** `main` @ the worktree's HEAD. **Branch:** `ai-assist-nullable-enum`, worktree `/home/user/fgv-nenum`.

**Input:** PersonAIlity's ask, personaility#729's sibling #731, is copied here as `ask.md`.

## The defect

`JsonSchema.enumOf([...], { nullable: true })` emits:

```json
{"type":["string","null"],"enum":["supports","contradicts",null]}
```

Anthropic's JSON-outputs lane (`output_config.format`, wire format `anthropic-json-outputs`) rejects that schema with a 400:

> Enum value 'supports' does not match declared type '['string', 'null']'

The forced-tool lane (`anthropic-tools`) accepts the same node. The failure surfaces when a model moves from forced-tool to JSON outputs; `@anthropic:sonnet` did that in 5.1.0-61. Nullable numeric, integer and boolean enums (`_nonStringEnum` with `nullable`) almost certainly fail the same way. Verify that.

Authoring the node as `anyOf: [{type, enum}, {type: 'null'}]` instead would satisfy Anthropic, but the OpenAI strict lanes' optional-to-nullable hoist does not recognize that shape. `admitsNull` in `structuredOutput.ts` only sees `type: [..., 'null']`, so the request degrades there.

## The requirement

**A nullable enum authored through `JsonSchema` must reach every structured-output lane in a form that lane accepts, and the OpenAI strict hoist must still treat it as nullable.** The reply each lane permits must be exactly what the caller's schema accepts: the rewrite neither narrows nor widens it.

1. **Adapt per lane, not by changing what `enumOf` emits.** `enumOf`'s current output is valid JSON Schema and is a published, established surface, so leave it as it is.
   - On the lanes that reject `type`-array plus `enum` (at least `anthropic-json-outputs`), rewrite such a node to `anyOf: [{ type: T, enum: [non-null members], ...the node's other keywords placed correctly }, { type: 'null' }]`.
   - Keep `description`, `default`, `examples` and the like on the outer node or the branch, whichever the existing adaptation conventions dictate.
   - Decide where the rewrite lives:
     - **(a)** In ts-json-base's per-capability adaptation (`keywordAdaptation.ts`, `adaptSchemaKeywords`). This is an additive capability entry, set in ts-extras' `schemaKeywordsFor` table for the lanes that need it. It also flows to consumers who call `structuredOutputSchemaKeywords` / `clientToolSchemaKeywords` and adapt schemas themselves.
     - **(b)** A ts-extras-only rewrite after `adaptWireSchema`.
   - **Prefer (a)** if that table is the home of per-lane wire adaptation, which it appears to be. A consumer adapting with the exported table should get the same result as the request path does.
   - Record the choice and the reasoning in `state.md`.
2. **Which lanes:**
   - Determine for every wire format in `SchemaWireFormat` whether it accepts the `type`-array-plus-`enum` form. Use the provider docs where they say, otherwise our own evidence.
   - Set the capability only where it is needed.
   - **Do not rewrite for lanes that accept the original.** OpenAI strict accepts `type` arrays; Gemini goes through `toGeminiParameterSchema`, so check what that does with both forms.
   - Write the per-lane verdict and its source into the table's TSDoc.
   - The client-tool path (`toolFormats.ts`) uses the same adapter, so check whether Anthropic client tools sent with `strict` or JSON-outputs need it. Apply it consistently by wire format, not by caller.
3. **The hoist must recognize both nullable spellings.**
   - `admitsNull` must also return true for a node whose `anyOf` or `oneOf` has a branch admitting `null` (`type: 'null'` or a `type` array containing `'null'`).
   - That way an authored `anyOf` nullable, and anything the rewrite produces, hoists on the strict lanes.
   - The hoist's safety argument (in the `hoistNullableOptionals` TSDoc) still has to hold, so update that TSDoc to cover the new spelling.
4. **Ordering.** The hoist runs after `adaptWireSchema` today. Confirm that the combination is correct on every lane: a hoisted property stays nullable after the rewrite, and a rewritten node is still recognized.

## Tests

- **A fixture of this node on every wire format.** For each `AiStructuredOutputFormat` and each client-tool wire format, assert the exact wire shape for:
  - a required nullable string enum;
  - an optional nullable string enum, both with and without `adaptOptionalToNullable`;
  - a nullable numeric or boolean enum;
  - a non-nullable enum, which must be unchanged;
  - a node that already uses `anyOf` with a null branch.
- **The rewrite neither widens nor narrows.** For the rewritten node, validate the same set of values against the original and the rewritten schema with the repo's own JSON Schema validator if one exists: every enum member, `null`, a non-member string and a wrong-typed value. Both schemas must give identical verdicts.
- **`admitsNull`/hoist:** cover both spellings, and add one test per call site if you move logic.
- **A real request body:** assert the outgoing request for `anthropic-output-format` carries the `anyOf` form. That is a request-body test, not just a unit test on the adapter.

## Gate and exit

- Read CODING_STANDARDS § Acceptance criteria; every box applies.
- Run `rush rebuild` **and** `rush test` repo-wide, in the foreground, from the worktree root.
  - Log to `/home/user/nenum-gate-rebuild.log` and `/home/user/nenum-gate-test.log`.
  - Grade the logs by grep, not by exit code.
  - This change alters what a function emits, so `rush test` is mandatory: `ts-extras-mcp` and `samples/testbed` may pin wire shapes.
- `rush change --verify --target-branch origin/main` must pass. Change files:
  - `ts-extras`: `minor`.
  - `ts-json-base`: `minor` if touched, additive.
- Update `CAPABILITIES.md` in each touched package, plus any schema-keyword docs whose claims change.
- **Commit your work before you run the gate.**
- Keep `state.md` as you go, and finish with `result.md`, covering:
  - what shipped;
  - the per-lane table with its sources;
  - the location decision;
  - anything deferred.
- Do **not** spawn subagents, run `code-reviewer`, push, or open a PR. Ask before any `c8 ignore`.
