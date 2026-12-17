**Ask:** let an `IIngestItem` carry an `expected` for the record it writes: the `seq`, or `'absent'`, that the caller read. The store would check it under its write lock exactly as `put` does, and report a mismatch through the existing `disposition: 'conflict'` with its `IMemoryWriteConflict`.

**Why:** we adopted `put`/`delete` with `expected` (#701, landed at `926d1abb`), which closes the retraction side of a lost-write race on claims. The other writer is our claim placement. It reads a claim, adds an evidence entry, and writes the result as a claim-observation ingest. If a retraction lands between that read and that write, the write overwrites it and restores the withdrawn evidence or a retired claim. `IIngestItem` has no precondition (`lib/packlets/ingest/model.d.ts:13-39` at 5.1.0). The orchestrator's own compare-and-set covers only a host resolver's `merge-into`. The same primitive would also let a re-ingest refuse claims its own retraction could not withdraw, instead of inflating them.

**Priority:** medium. The window is short and in-process, but the result is silent data loss.

**Check:** `IIngestItem` accepts `expected`, and a mismatch yields `disposition: 'conflict'`.

**Detail:** `.ai/notes/fgv-share/ASK-2026-10-23-memory-store-compare-and-set.md § Draft follow-up ask` on `working`. The interim marker that lifts with this is at `FragmentCurator._placeClaim`'s `ingestItem` call.
