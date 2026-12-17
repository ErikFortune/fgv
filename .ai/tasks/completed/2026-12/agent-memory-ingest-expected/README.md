# agent-memory-ingest-expected — caller preconditions on ingest items

**Shipped**: 2026-12-17 via #809.
Package: `@fgv/ts-agent-memory` (change file `minor`, `BREAKING:`). Answers personaility#728.

## Summary

`put` and `delete` already took an `expected` value checked under the store's write lock; ingest did
not. A caller that read a claim, added evidence and re-ingested it could silently overwrite a
retraction that landed in between. Now an ingest item can carry
`expected: [{ target, expected }]`, and every write the item makes to a listed address is a
conditional `put`.

- **`IIngestWriteExpectation`** — `{ target: IEdgeTarget; expected: MemoryWriteExpectation }`,
  keyed by scope-qualified address (`scopedAddressOf`).
- **`IIngestCallerConflict`** — `cause: 'caller-expected'`, with `target`, `expected` and
  `current`. It joins `IngestConflict` and the resolved result's `conflict`; that widening is why
  the change file is `BREAKING:`.
- **`validateExpectation`** — the store's rule for a well-formed `MemoryWriteExpectation`, now a
  public export.

## What a reader should know

- **The check is the store's, under its lock, on every verdict path.** New, supersede, `merge-into`
  target and temporal version all pass the caller's value as the `put`'s `expected`. The snapshot is
  used only for one early refusal the lock would also make (a `merge-into` whose snapshot `seq`
  disagrees with the caller's).
- **A conflict is per candidate**, exactly like a `merge-into` conflict: that candidate writes
  nothing, the item's other candidates and edges are still written, and the item succeeds.
- **The item's own writes chain.** A second write to the same address is checked against the `seq`
  the first one left, so an outside write between the two still conflicts.
- **A version address guards its entity**, mapped by the codec alone (so even a version that is
  gone), and only when the codec forms exactly that stem in that scope.
- **Refused before stage 1**, before any host hook runs: a non-array list, a malformed entry, an
  address no codec produces, or two entries for one write address.
- **Ignored:** a well-formed address the item never writes to (for example after `duplicate-of`).
- **Not guarded:** a capped policy's admission of X can still cull a guarded Y in its cohort.

## Artifacts

- `ask.md` — personaility#728 as filed
- `brief.md` — the orchestrator's brief and its fixed decisions
- `state.md` — the worker's checkpoint, decisions and round-1 notes
- `result.md` — what shipped, the atomicity statement, check-then-write windows, both review rounds
  and the gate record
