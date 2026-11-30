# agent-memory-ingest-snapshot — result

## Prediction (written before the after-run)

Stated against `perf/ingestScaling.js` (arm A shape: N seeded claims at 50 per document, probe of
10 fragments x 5 claims, one `ingestItem` per claim, means over the 50 claim items):

1. **Entries listed per item and file reads per item are constant within ±20 % from N=100 to
   N=1000**, on both the in-memory tree and the filesystem tree.
2. **Mean ms per claim item grows by less than 2x from N=100 to N=1000**, on both trees.

What a miss means: (1) missing says some per-item path still lists or reads in proportion to the vault
and the design is incomplete; (2) missing with (1) holding says a CPU term (an O(N) envelope scan) is
large enough to matter, which is a finding to record and attribute, not a threshold to move.

## BEFORE — `main` code (`4a716dcbc`, harness only)

`node perf/ingestScaling.js 0,100,1000 memory,fs`, node v22.23.4, 4 cpus:

| tree | N claims | records after | ms/claim item | getChildren/item | entries listed/item | child lookups/item | file reads/item | KB read/item |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| memory | 0 | 61 | 7.70 | 117.0 | 1063.6 | 0.0 | 31.7 | 12.7 |
| memory | 100 | 183 | 39.25 | 569.0 | 17796.1 | 0.0 | 157.7 | 61.1 |
| memory | 1000 | 1281 | 1299.96 | 4637.0 | 1119570.7 | 0.0 | 1291.7 | 503.0 |
| fs | 0 | 61 | 10.10 | 117.0 | 1063.6 | 0.0 | 31.7 | 12.7 |
| fs | 100 | 183 | 73.22 | 569.0 | 17796.1 | 0.0 | 157.7 | 61.1 |
| fs | 1000 | 1281 | 3225.09 | 4637.0 | 1119570.7 | 0.0 | 1291.7 | 503.0 |

## AFTER — this branch

`node perf/ingestScaling.js 0,100,1000 memory,fs` on the gated tree (`cd4400ead` lib), same machine:

| tree | N claims | records after | ms/claim item | getChildren/item | entries listed/item | child lookups/item | file reads/item | KB read/item |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| memory | 0 | 61 | 1.63 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| memory | 100 | 183 | 1.08 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| memory | 1000 | 1281 | 0.75 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 0 | 61 | 2.28 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 100 | 183 | 2.92 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 1000 | 1281 | 2.48 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |

**Prediction 1 — held.** Entries listed are 0 and file reads 0 per claim item at every N on both
trees (BEFORE: 17 796 → 1 119 571 entries, 158 → 1 292 reads from N=100 to N=1000). What remains
is 4.6 single-name lookups per item (path segments of the item's own writes), also constant.
**Prediction 2 — held.** ms/claim item from N=100 to N=1000: memory 1.08 → 0.75, fs 2.92 → 2.48
(BEFORE: 39 → 1 300 and 73 → 3 225). At N=1000 that is ~1 700x faster in memory and ~1 300x on disk.
The N=0 rows are slightly slower than N=100 because they include JIT warm-up of the first probe.

Attribution, measured as each ask landed (memory, N=100 / N=1000 ms per item): Ask 2 alone
39 / 1 300 → 20 / 139 with listings at 0 but reads still 158 / 1 292; Asks 1+2 → 1.1 / 1.8 with
reads 4.9 / 40.9 (the default policy's admission cohort, growing with `ent` records in `knowledge/`);
all three → reads 0.

## Gate

- `node common/scripts/install-run-rush.js rebuild` → `/home/user/ingest-gate-rebuild.log`:
  0 matches for `not met|Operations failed|error TS|Jest tests? failed|ERR_PNPM|FAILURE`; 1 warning
  line, the known tracked-symlink notice; `SUCCESS: 36 operations`.
- `node common/scripts/install-run-rush.js test` → `/home/user/ingest-gate-test.log`: 0 matches;
  1 warning line, the same notice; `SUCCESS: 35 operations`, `NO OP: 1`.
- `ts-agent-memory` and `ts-json-base`: 100 % statements / branches / functions / lines; `fixlint`
  changed nothing; `lint` clean; no `c8 ignore` added (the one directive in the diff's context is
  pre-existing and unchanged).
- `rush change --verify --target-branch origin/main`: both change files found (`minor` each,
  `ts-agent-memory`'s prefixed `BREAKING:`).
- `verify-capability-docs.mjs`: 0 failed.

## What shipped, per ask

### Ask 1 — no whole-vault snapshot per item

- **`IMemoryStore.openEntrySnapshot(): Result<IMemoryEntrySnapshot>`** (new member; implementers add
  it). An O(1), copy-on-write view of the index: while a view is open the store keeps, for that
  view, the prior state of every key it patches, so every answer is the index as it stood when the
  view was opened. Lookups: `get(target)`, `inScope(scope)`, `exactBody(scope, kind, key)`,
  `entries()` (failure-path only), `kinds`. Backed by the exported `EntrySnapshotIndex`, which a
  custom store can reuse.
- **Exact-body side index.** Keyed by `exactBodyKey(kind, body)` = `Crc32Normalizer({ kind, body })`,
  the orchestrator's own layer-1 key, now one exported function both sides call. Built at open from
  the body the walk already parses (then discards — the one-body peak residency is preserved), and
  maintained at the three index-patch sites. A written body is keyed **as a read will return it**
  (the serialized file re-parsed through the registry), because the old layer-1 hashed bodies read
  from the vault. In-memory, derived, never persisted: **no vault format change, no new persisted
  field**, so no stop-and-report was needed for the `'content'` cohort.
- **Orchestrator.** One snapshot per item, released before stage 6. Layer-1 asks
  `exactBody(addr.scope, kind, key)` and applies the old cohort predicate (live, orchestrator-codec
  scope, `'entity'` narrowing) to the envelopes it returns — **no body is read**, for `'content'`
  and `'entity'` kinds alike. A non-string stored body in the cohort still fails the pass with the old
  message. Verdict targets, `_expectedAt`, and edge-target existence are snapshot lookups. Layer-2
  reads exactly the records of the hits the vector index returned (`resolveRecord`).
- **Cycle guard.** New `assertNoCyclesFrom(successors, proposed)`; the array-form `assertNoCycles`
  is kept and built on it. The orchestrator passes the snapshot's stored `links` as the successor
  function, so the DFS visits only what the proposed edges reach. Scoped nodes, self-loop and
  would-create-a-cycle messages, and `'off'` mode are unchanged.
- **Vault-wide scopability check.** The old pass scoped every stored record through the
  orchestrator's codecs and failed loudly if any could not be. It is now a per-kind check over
  `snapshot.kinds`; only when a kind lacks a codec does it walk every entry, producing the old
  message (`cannot resolve scope for stored record '<id>': …`) unchanged.
- `scopedAddressOf` accepts any `IEnvelopeCarrier` (widening). The "DECLARED, not optimized"
  comment is gone.

### Ask 2 — one record read is O(1) directory operations

- `getItem` is already O(1) on every backend the store runs on, **but is not listing-equivalent on
  the filesystem**: it `stat`s and follows a symbolic link the listing hides, and the store's
  symlink-refusal contract (durability suite) depends on the listing's view. So `ts-json-base`
  gains, additively, `IFileTreeDirectoryItem.getChild?(name)` and
  `IFileTreeAccessors.getChildItem?(dirPath, name)`, defined as exactly the item `getChildren()`
  would hold under that name. `FsFileTreeAccessors` implements it with `lstat`;
  `InMemoryTreeAccessors` (and so the `localStorage`, File System Access and HTTP accessors, which
  extend it) with a child-map lookup; `DirectoryItem.getChild` lists when its accessors lack it.
- The store uses it at every former listing site: `_readRecord` (and so `put`'s same-id read,
  `get`, `getById`, `resolveRecord`, `list`/`_materialize`, the cohort, eviction, both deletes),
  `resolveScopeDir`, `ensureScopeDir`, `createListedDirectory`'s post-create check, `writePlain`,
  the atomic-write re-read, `deleteRecordFile`, and reconcile's `_rewriteEnvelope`. Open, the seq
  slots and the sweep still list (once, at open).
- No cache, so no staleness: every lookup asks the backend.

### Ask 3 — don't read a cohort the policy ignores

- **BREAKING (implementers):** `IWritePolicy.admit(incoming, existing: AdmissionCohort)`, where
  `AdmissionCohort = () => Result<ReadonlyArray<IMemoryRecord<unknown>>>`. LWW and
  `TemporalVersionedPolicy` never call it; `MemoryCapCullPolicy` calls it only when a cap is set.
  A policy delegating to LWW inherits that without declaring anything — the reason for a thunk over
  a declaration flag. Every implementation repo-wide is in `ts-agent-memory` (none in
  `ts-agent-memory-sqlite-vec`, `samples/` or `tools/`); no test double reads the argument, so none
  could silently pick up `Function.length`.

## Check-then-write windows

**Ingest, per item.** All checks run in stages 3b–5 against one snapshot opened at the top of
`_processCandidates`; every write is in stage 6, after `release()`. So nothing the item writes can
change a check's answer — the snapshot could not see it even if it were still open.

| # | check | reads | the write after it relies on | re-checked at the write? |
| --- | --- | --- | --- | --- |
| 1 | stored kinds scopable | `snapshot.kinds` (at open) | every touched record can be addressed | no — as before |
| 2 | layer-1 exact dedup | `snapshot.exactBody` envelopes (at open) | the candidate duplicates no live cohort record | yes, partly: the store's own content dedup / same-id no-op run under its write lock, live |
| 3 | layer-2 neighbours | snapshot envelope (at open) + the hit's record body (**live**, `resolveRecord`) | the resolver judged the record it was shown | the verdict's target is re-validated in #4 |
| 4 | verdict target exists, same kind; merge `expected` | `snapshot.get` / `inScope` (at open) | the target exists at the snapshot `seq` | yes for `merge-into`: `put(…, { expected })` under the write lock → `'conflict'` (pinned by the existing "target written after the snapshot" test); this pass's own earlier write is carried in `written`, as before |
| 5 | edge target exists | `snapshot.get` (at open) | the link points at a record | no — a concurrent delete before stage 6 leaves a dangling link, the same window the old start-of-pass snapshot had |
| 6 | cycle guard | snapshot `links` (at open) + proposed edges | the persisted graph stays a DAG | no — a concurrent ingest that closes a cycle between this item's open and its write is not seen; the old snapshot had the identical window |

The one **behaviour difference** is #3 under concurrency: the old pass handed the resolver the
record body as of its snapshot; this one reads the hit's body when the hit is found, so a record
rewritten by another caller between the item's start and its layer-2 step is shown at its newer body
(and a record deleted in between is not offered at all). The `merge-into` that follows is still
conditional on the snapshot `seq`, so it is a `'conflict'`, not an overwrite, either way.

**Store.** `put`'s same-id read → expectation check → content dedup → admission → persist all run
under the write lock, unchanged; the lazy cohort is invoked inside `admit`, still under the lock.
The snapshot index is patched synchronously beside `_index.patch`, so there is no instant at which
an opened view could see one and not the other. The read path holds no cache.

## Tests

- `ingest/ingestSnapshot.test.ts` — **equivalence**: one 10-item sequence (content- and
  entity-scoped duplicates, temporal versions and a re-ingest of the current version, a stem shared
  across `knowledge`/`conversations`, a redirected edge, a cycle through stored edges, a cycle within
  one item's proposals, a cross-scope edge a stem-conflating guard would reject) ingested into a
  store with the live snapshot and into one whose snapshot is a **whole-vault re-read immediately
  before each item** — the old data source — on memory and fs; per-item outcomes and the full stored
  trees must match, and the outcomes are also pinned. **Cycle guard**: a cycle closed through stored
  links three hops deep; an edge off the chain; `'off'`; a self-loop; cross-scope stems as two
  nodes. A rejected pass reads and lists nothing. Layer-2 gaps (unreadable hit, vanished hit, hit not
  in the snapshot) and a codec-disagreement cohort exclusion.
- `store/readPath.test.ts` — **one row per former listing call site, on memory and fs**: each
  operation lists nothing with 40 siblings per scope, and a write / delete / write-after-delete is
  seen by the very next read. The symlink cases (record file, scope directory) stay invisible to
  reads. The list-fallback for a directory item without `getChild`. Lazy cohort: an uncapped policy
  reads no sibling; a capped one reads its cohort (+1: the eviction's own read). **Verified by
  reverting call sites one at a time**: `_readRecord` → every row that reads through it went red;
  `_rewriteEnvelope` → only the rank-reconcile rows; `ensureScopeDir` → only the write rows.
- `store/entrySnapshot.test.ts` — copy-on-write answers across writes, deletes, rewrites and a
  rebuild; release; ordering; kinds; and on a real store, a body keyed as read (a trimming
  converter) both on write and at open.
- `ts-json-base` `file-tree/getChild.test.ts` — `getChild` agrees with the listing on files,
  directories, file and directory links, a dangling link and absent names; fails where the listing
  fails; confined like it; in-memory incl. a child created later; the listing fallback.
- `types/writePolicy.test.ts` — LWW and uncapped cap-cull never call the cohort; a capped policy
  passes a cohort failure through.

**Edited existing assertions: none.** Edited existing *fixtures*, each because a contract moved:
`orchestrator.test.ts` `mockStore` gains `openEntrySnapshot`, and its two tests that drove the old
snapshot through `list` now drive `openEntrySnapshot` (the "list down" failure, and the non-string
stored body, seeded into an `EntrySnapshotIndex`) with their assertions unchanged;
`memoryTools.test.ts`'s two hand-built stores gain `openEntrySnapshot`; the policy unit tests pass
the cohort as a thunk.

## Deferred, with reasons

- **O(records) envelope scans remain on the store's write path**: `_findByContentHash`, the
  `_admissionCohort` selection, the versioned write/delete history, and `list`'s filter each filter
  `_index.entries()`. CPU only (no listing, no file read), not in the ask ("not measured, not worth
  filing until Asks 1–2 land"), and flat in the measurement to N=1000. The snapshot index's scope
  grouping could serve them, but switching them changes first-match order under an injected custom
  `IMemoryIndex`, whose order is not part of its contract — a separate decision.
- **Per-entity scopability.** A stored record whose kind has a codec but whose `entityId` the
  orchestrator's codec rejects is no longer detected vault-wide; only a kind with no codec is. Keeping
  the old check would cost a codec call per stored record per item, which is the cost this stream
  removes.
- **Orchestrator/store codec disagreement.** Layer-1 asks the snapshot for the candidate's scope as
  the *store* files it, then applies the orchestrator-codec scope check as before; a record the two
  codec maps place in different scopes is now excluded rather than matched. The store's scope
  invariant makes this unreachable when both are given the same codecs.
- **Tie order under concurrency.** Within a grouping, a snapshot lists live entries in index order
  and then the priors of keys changed since it opened, so ties among identical bodies can order
  differently from the old snapshot only when another caller wrote during the item.
- **Open cost.** Each body is hashed once at open (CPU, no extra I/O, no retained body).
- `fileTreeMemoryStore.ts` is at **1 999 / 2 000** lines (`max-lines`). The next addition there
  needs an extraction first.
- N=5000 was not run; the harness takes it (`node perf/ingestScaling.js 0,100,1000,5000`).
