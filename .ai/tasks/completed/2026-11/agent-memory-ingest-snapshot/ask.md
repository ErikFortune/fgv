# ASK — `ts-agent-memory`: ingesting one item must not cost a read of the whole vault

**To:** fgv · **From:** personaility · **Date:** 2026-11-30 · **Priority:** P1
**Verified against:** the installed `@fgv/ts-agent-memory@5.1.0` and `@fgv/ts-json-base@5.1.0` `lib/`
(the versions `libraries/personaility/package.json` pins, `~5.1.0`). Paths below are relative to
`@fgv/ts-agent-memory/lib/packlets/` unless prefixed `json-base:` (`@fgv/ts-json-base/lib/packlets/file-tree/`).
**Measured on:** personaility `working` @ `1bea0b53` (the harness and these measurements landed there;
record `.ai/tasks/completed/2026-11/ingest-scaling/`).
**Tracked as:** [#729](https://github.com/ErikFortune/personaility/issues/729)

## The ask, in one line

Make the cost of `MemoryIngestOrchestrator.ingestItem` and of a single record read independent of how
many records the vault already holds. Today it is **O(records) file reads per ingested item, each of
which lists every directory on its path**, which makes per-item cost quadratic in the number of claims
and a knowledge-ingestion corpus cubic.

## How this was measured

An offline benchmark in our repo (`libraries/personaility-measurement`, `rushx bench:ingest`) ingests a
fixed probe document — 10 fragments × 5 claims = 50 claim observations, each its own `ingestItem`, plus
one `ingestItem` for the document — into vaults pre-seeded to a given size, on an in-memory FileTree and on
`FileTree.forFilesystem` over a scratch directory. A counting proxy over the tree's accessors counts every
`getChildren` (listings + entries returned) and every file read (count + bytes), charged to the phase that
caused it. No model, no network: a synthetic segmenter + extractor and a token-hash fake embedder.

Seeded vault shapes: arm A grows distinct claims (`N_c`) at ~50 claims per stored document; one claim
version each. Numbers are the **mean per claim `ingestItem`**, unpatched and in memory (the document's own item is
excluded; counts are the same on disk at equal probe shape).

| `N_c` (records ≈) | in-memory ms | on-disk ms | entries listed | file reads | KB read |
|---|---|---|---|---|---|
| 0 (≈ 30) | 6.2 | 10.8 | 1 104 | 33 | 35 |
| 100 (≈ 160) | 32 | 94 | 21 293 | 197 | 175 |
| 1 000 (≈ 1 100) | 933 | 3 925 | 1 067 028 | 1 137 | 1 197 |
| 5 000 (≈ 5 300) | 19 075 | 101 260 | 25 331 988 | 5 313 | 5 766 |

Per item: reads grow linearly with the record count, **entries listed grow as `N_c²`**, and time follows the
entries. At 5 000 claims one claim observation takes **19 s in memory and 101 s on disk**, so a 50-claim
document is ~16 minutes in memory and **~85 minutes on disk**. The whole-vault snapshot below accounts for
**95 % (1 000) / 99 % (5 000)** of probe time in memory and **98 % / 100 %** on disk.

## Ask 1 — the orchestrator must not snapshot the whole vault per item

**Where:** `ingest/orchestrator.js:110` — `this._store.list(scanEveryRecord())` at the top of
`_processCandidates`, i.e. on **every** `ingestItem`; the snapshot then feeds `_scopeRecords` (`:119`),
`_findExactMatch` (`:340`) and `_relate`'s cycle guard over every stored edge (`:376`, `:398`,
`assertNoCycles(MemoryIngestOrchestrator._existingEdges(scoped), …)`). The code comment at `:98-109` already
names this (`agent-memory-ingest-snapshot`).

**Behaviour we need:** per-item cost proportional to the item's candidates and their own scopes, not to
the vault. That includes the write-time cycle guard: its cost must not scale with the number of stored
edges.

For example (one shape we would accept; the design is yours): envelope-only work (edge-target existence,
scoped-address keying) from `listEntries()` or the index; layer-1 exact dedup materializing only the
cohort that can match; the cycle guard as a reachability check from the proposed edges' targets over the
index's adjacency.

**Proven, not inferred.** We patched the store's `list` *at the harness level, measurement only* so a
`scanEveryRecord()` scan re-reads only records whose index entry is new since the previous scan and serves
the rest from that scan. The argument it is equivalent: the unpatched scan is `_materialize(index.entries())`
(`store/fileTreeMemoryStore.js:195-229`, `:293-295`), and `MemoryIndex.patch` replaces the entry object on
every write (`index/memoryIndex.js:55-65`), so an entry object still present names a file not rewritten
since. The check: with a deterministic clock, the runner compares each patched probe's stored tree with
its unpatched twin — file, directory, claim, version, entity and document counts, and total bytes.
At 0, 100 and 1 000 claims, on both trees and under every patch, all 36 comparisons were identical;
the 5 000-claim rows rest on the argument above. Per claim `ingestItem`:

| `N_c` | unpatched mem / disk | snapshot memoized mem / disk |
|---|---|---|
| 1 000 | 933 / 3 925 ms | 46 / 53 ms |
| 5 000 | 19 075 / 101 260 ms | 240 / 267 ms |

**The residual is the cycle guard.** With reads gone (both patches, below), `_relate` is the largest
remaining term at 5 000 claims in memory: 188 ms of a 211 ms claim item (89 %), or 69 % of probe time.
It is still linear in the vault and still per item, so it belongs to this same ask.

## Ask 2 — reading one record must not list every directory on its path

**Where:** `store/fileTreeMemoryStore.js:1098-1106` (`_readRecord`: `resolveScopeDir`, then
`scopeDir.getChildren()` and a `find` for the file) → `store/storeFileAccess.js:94-105` (`resolveScopeDir`
folds `getChildren()` + `find` over every path segment) → `json-base:fsTree.js:320-333` (`getChildren` is
an uncached `readdirSync` that allocates an item per entry — fair FileTree semantics; the ask is for the
store not to walk). A temporal kind lays one directory per entity under `claims/entities/<claimId>/`
(`types/identityCodec.js:58`), so **every claim read lists a directory `N_c` wide**, and
every entity read lists `entities/`, which also holds one entity per stored document.

**Behaviour we need:** one record read is O(1) directory operations whatever the sibling count — resolve
the file by its path, or hold scope-directory handles for the store's lifetime.

**Proven.** A harness-level listing cache (dropped on every mutation, so it can never serve a stale
listing) on the same probes:

| `N_c` | unpatched mem / disk | listings cached mem / disk | both patches mem / disk |
|---|---|---|---|
| 1 000 | 933 / 3 925 ms | 216 / 202 ms | 49 / 48 ms |
| 5 000 | 19 075 / 101 260 ms | 3 028 / 2 621 ms | 211 / 242 ms |

At 5 000 claims the listings alone are 84 % (memory) / 97 % (disk) of a claim item; what the cache leaves
(~3 s) is Ask 1's reads and parses, linear in the vault. The two multiply, and neither fix alone flattens
the on-disk curve.

This multiplier is not confined to the snapshot: the same `_readRecord` serves the same-id read in every
`put` (`fileTreeMemoryStore.js:462`), the admission cohort, `get`, and every host lookup. The size of the
multiplier on disk, read off the memoized probe at 5 000 claims: its one cold full read (the document
item, ~5 300 records) took 94 s with listings uncached and 2.6 s with them cached — ~18 ms against
~0.5 ms per record, the difference being the `claims/entities/` listing each read repeats.

## Ask 3 — don't materialize an admission cohort the policy ignores

**Where:** `store/fileTreeMemoryStore.js:502` (`_writeResolved` calls `_admissionCohort` on every flat
write that is not a no-op) → `:897-905` (`mapResults(... _resolveRequired(entry))`, i.e. reads every other
record of that kind in the scope). The comment at `:494-501` notes "Knowledge LWW ignores this argument";
our entity policy delegates to LWW and ignores it too.

**Behaviour we need:** a policy can declare it does not use the cohort (LWW, no cap), or receives it lazily
or as envelopes; `_writeResolved` then reads no siblings.

**Measured:** grows with entities. With 1 000 claims spread over 1 020 entities (our arm C), the cohort is
**9–10 % of probe time** (memory and disk) when the probe introduces new entities, against ~0 % at 30–120
entities. It is a real but second-tier cost next to Asks 1 and 2.

## Not asked (small or unmeasured)

- **Per-scope index lookups** (`index/memoryIndex.js:68-69`, `entries()` copies the map; used by `list`,
  `_readVersionedCurrent`, `_admissionCohort`, `_findByContentHash`). **Not measured**: the copies happen
  inside phases that also read files, so no timer isolates them. Not worth filing until Asks 1–2 land and a
  profile shows them.
- **Embed-on-write.** With the fake embedder off, the unpatched 1 000-claim probe moved 47.8 s → 45.2 s:
  a linear floor, not a scaling term. The `sqlite-vec` fragment-index replace was not exercised (no
  `sqlite-vec` arm), so it carries no request.

## What we do meanwhile

Our own amortization: placing a fragment's claims as one ingest item instead of one per claim would divide
the number of snapshots per document by the claims-per-fragment ratio (×5 for the probe shape, ×50 for our
seed shape). It is a mitigation, not a substitute: each snapshot is still O(vault), so the curve stays
super-linear, only lower. Re-measure with `rushx bench:ingest --arms A --claims 0,100,1000` after any
publish that touches the orchestrator or the store read path.
