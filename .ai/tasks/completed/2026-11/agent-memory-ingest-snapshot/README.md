# agent-memory-ingest-snapshot — no whole-vault scan per ingest item, no listing per record read

**Shipped**: 2026-11-30 via #803.
Packages: `@fgv/ts-agent-memory` (minor, `BREAKING:`), `@fgv/ts-json-base` (minor, additive).
Source: PersonAIlity's fgv-ask, personaility#729 (`ask.md`, `personaility-measurements.md`).

## Summary

`MemoryIngestOrchestrator.ingestItem` read the whole vault per item, a record read listed every
directory on its path, and every write read its admission cohort. Per-claim ingest cost grew with
the vault: PersonAIlity measured 19 s (memory) and 101 s (disk) per claim at 5 000 claims.

- **Ask 1.** Ingest reasons over `IMemoryStore.openEntrySnapshot()`, an O(1) copy-on-write view of
  the index with an in-memory exact-body key index (derived, never persisted). Layer-1 dedup reads
  no bodies; the cycle guard walks reachability from the proposed edges (`assertNoCyclesFrom`).
- **Ask 2.** `ts-json-base` gains `getChild` / `getChildItem`, a listing-equivalent single-name
  lookup (`lstat` on the filesystem). Every store read site uses it.
- **Ask 3.** `IWritePolicy.admit` receives the cohort as a lazy thunk; LWW never calls it.
- **Beyond the asks.** `IMemoryIndex.entriesInScope` makes a write's dedup, cohort and version
  selections cost its scope, not the vault.

At 5 000 claims: 0.70 ms per claim in memory, 2.16 ms on disk, 0 listings, 0 file reads; flat
from N=0 to N=5000 on both trees (`result.md`).

## What a reader should know

- **Same results as `main`.** A fixture sequence (dedup, temporal versions, cross-scope stems,
  cycles, merge-into, supersede, superseded re-ingest) replayed on `main` pins per-item outcomes
  and a sha256 per stored file; the branch matches on both trees.
- **One new conflict cause.** A layer-2 neighbour rewritten or deleted since the snapshot makes
  the candidate a `'conflict'` with `cause: 'neighbour-moved'`, no `resolution`, the neighbour
  named scope-qualified, and the candidate's own `id`. A merge conflict gains `cause:
  'merge-target-moved'` and is otherwise unchanged.
- **Three failures `main` surfaced eagerly now surface only when the record is touched**: an
  out-of-band corrupted or removed record, a corrupt sibling under LWW, a stored entityId the
  orchestrator's codec rejects.
- **Cycle guard.** It walks the chain reachable from the proposed edges, so a long stored chain
  costs its length (in the worst case the whole vault); nothing scans the vault unconditionally.
- **Case-folding volumes.** A lookup confirms the on-disk spelling with one native real-path call,
  so macOS and Windows keep the O(1) read without serving a misspelled record; on Linux a
  `lstat` of the name with its ASCII letters swapped detects a case-folding directory, which
  alone is decided by listing (as is a name with no ASCII letter).
- **Cost.** About 635 B more resident per record at open (mostly the snapshot index).

## Artifacts

- `brief.md`: the frozen brief
- `ask.md`, `personaility-measurements.md`: PersonAIlity's input
- `result.md`: before/after tables, per-ask detail, check-then-write windows, review dispositions, gates
- `state.md`: the worker's log
- `replay-sequence.js`: replays the equivalence fixture against `main` to regenerate the pin
