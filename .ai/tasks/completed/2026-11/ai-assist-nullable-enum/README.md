# ai-assist-nullable-enum — nullable enums reach Anthropic JSON outputs

**Shipped**: 2026-11-30 via #804.
Packages: `@fgv/ts-json-base` (minor, additive), `@fgv/ts-extras` (minor).
Source: PersonAIlity's fgv-ask, personaility#731 (`ask.md`).

## Summary

`JsonSchema.enumOf([...], { nullable: true })` emits `{ type: [T, 'null'], enum: [..., null] }`.
Anthropic JSON outputs (`output_config.format`) rejects that form with a 400. The forced-tool lane
accepts it, so the bug appeared when `@anthropic:sonnet` moved to JSON outputs.

- **The rewrite.** A new optional shape rule, `nullableEnum: 'pass' | 'anyOf'`, in ts-json-base's
  `adaptSchemaKeywords` respells the node as the exactly equivalent
  `anyOf: [{ type: T, enum: [...] }, { type: 'null' }]`. Only the Anthropic JSON-outputs table
  turns it on. Every other table states `'pass'`, with its source.
- **The hoist.** On the OpenAI strict lanes, `admitsNull` recognises an `anyOf`/`oneOf`/`allOf`
  `null` branch and errs only towards "not nullable".

## What a reader should know

- **Unverified gateways.** An unverified gateway in front of Anthropic JSON outputs still gets the
  conservative table, which sends the `type` array. Changing that table affects every gateway, so
  it is left for its own design.
- **Not probed live.** Numeric and boolean nullable enums were not tested against Anthropic (no keys
  here). The rewrite applies to them because the documented form is the same.
- **Behaviour fix.** `admitsNull` no longer treats a `type` array containing `null` as nullable when
  its `enum` lacks `null`. Before, such a property was hoisted, which narrowed the accepted replies.

## Artifacts

- `brief.md`, `ask.md`: the contract and the consumer's ask.
- `state.md`, `result.md`: decisions, the per-lane table with sources, the tests, and the review.
