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

`node perf/ingestScaling.js 0,100,1000,5000 memory,fs` on `2867abdd0`'s build, same machine:

| tree | N claims | records after | ms/claim item | getChildren/item | entries listed/item | child lookups/item | file reads/item | KB read/item |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| memory | 0 | 61 | 2.02 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| memory | 100 | 183 | 1.14 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| memory | 1000 | 1281 | 0.55 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| memory | 5000 | 6161 | 0.70 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 0 | 61 | 1.98 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 100 | 183 | 2.22 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 1000 | 1281 | 2.22 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |
| fs | 5000 | 6161 | 2.16 | 0.0 | 0.0 | 4.6 | 0.0 | 0.0 |

**Prediction 1 — held.** Entries listed and file reads per claim item are 0 at every N on both
trees (BEFORE: 17 796 → 1 119 571 entries, 158 → 1 292 reads from N=100 to N=1000). What remains
is 4.6 single-name lookups per item, the path segments of the item's own writes, constant.
**Prediction 2 — held.** ms/claim item from N=100 to N=1000: memory 1.14 → 0.55, fs 2.22 → 2.22
(BEFORE: 39 → 1 300 and 73 → 3 225). The N=0 rows carry JIT warm-up of the first probe.

**Against the ask's headline at N=5000** (its arm A, mean per claim `ingestItem`): unpatched
19 075 ms in memory and 101 260 ms on disk; with both of its harness patches 211 / 242 ms. Here:
**0.70 ms in memory and 2.16 ms on disk**, with no listings and no reads. A 50-claim document goes
from ~16 min / ~85 min to ~35 ms / ~110 ms.

Attribution, measured as each ask landed (memory, N=100 / N=1000 ms per item): Ask 2 alone
39 / 1 300 → 20 / 139 with listings at 0 but reads still 158 / 1 292; Asks 1+2 → 1.1 / 1.8 with
reads 4.9 / 40.9 (the default policy's admission cohort, growing with `ent` records in `knowledge/`);
all three → reads 0.

## Resident memory

`node --expose-gc perf/residentMemory.js 50 1 800` (800 stored records of 1 KiB; `main` cannot seed
1 500 within eight minutes, its writes being quadratic), store-open delta:

| | `main` (`bdc629ed1`) | branch |
| --- | --- | --- |
| store open, 800 records | 0.6 MiB | 1.1 MiB (1.2 MiB before the slot restructure) |

A direct attribution on an 800-record open (heap with each structure populated vs emptied): ~815 B
per record on `main`, ~1 450 B on the branch. Of the ~635 B added, **~480 B is the snapshot side
index** (a slot per record, its address key and map entry, two set memberships, a one-element body
array), **28 B the `MemoryIndex` per-scope map**, and ~125 B I could not attribute. Bodies are still
not retained. Dropping the per-slot closures (P3-3) saved ~0.1 MiB at this size; slots now hold the
group sets and member array they are filed in, and nothing derived per record. This is the cost of
the O(1) snapshot and per-scope selections; a leaner encoding (e.g. sharing the address key with
`MemoryIndex`) is a possible follow-up, not needed for the asks.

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
  reads exactly the records of the hits the vector index returned (`resolveRecord`), and compares each
  with its snapshot `seq`: a hit rewritten or deleted since the snapshot — **by a host hook earlier in
  the same item or by a concurrent caller** — makes the candidate a `'conflict'` (no resolver call,
  no write; `conflict` = snapshot `seq` vs current or `'absent'`; `resolution` reported as `'new'`
  because no verdict was reached). Such a candidate is not offered to the relation extractor.
- **Codec agreement.** Each candidate's address must match the scope `store.resolveIdentity` gives
  for the same `(kind, entityId)`; a disagreement fails the item loudly instead of silently dropping
  records out of the cohort and the cycle graph (both are keyed by the store's scope). Checked per
  candidate rather than once at create, because a codec's scope depends on the entity id.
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

- `getItem` is already O(1) on the filesystem and in-memory accessors (and those built on them), **but is not listing-equivalent on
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
  slots and the sweep still list (once, at open). An accessor without `getChildItem` — the read-only
  zip tree, for one — still answers `getChild` by listing; it is O(1) on the filesystem, in-memory,
  `localStorage`, File System Access and HTTP accessors. On a case-insensitive or
  Unicode-normalizing filesystem `lstat` resolves a name the way the filesystem does, so it can
  match an entry the listing spells differently (TSDoc says so).
- No cache, so no staleness: every lookup asks the backend.

### Ask 3 — don't read a cohort the policy ignores

- **BREAKING (implementers):** `IWritePolicy.admit(incoming, existing: AdmissionCohort)`, where
  `AdmissionCohort = () => Result<ReadonlyArray<IMemoryRecord<unknown>>>`. LWW and
  `TemporalVersionedPolicy` never call it; `MemoryCapCullPolicy` calls it only when a cap is set.
  A policy delegating to LWW inherits that without declaring anything — the reason for a thunk over
  a declaration flag. Every implementation repo-wide is in `ts-agent-memory` (none in
  `ts-agent-memory-sqlite-vec`, `samples/` or `tools/`); no test double reads the argument, so none
  could silently pick up `Function.length`.

### Beyond the asks: a write's selections are per scope

Review round 1 found the docs overclaimed: stage 6's puts still scanned `_index.entries()` for
content-hash dedup, the admission cohort, and a versioned entity's history and current version.
`IMemoryIndex` gains an optional `entriesInScope(scope)`, which `MemoryIndex` serves from a
per-scope map maintained beside its others (same relative order as `entries()`); the store uses it
for all four and filters `entries()` only for an injected index that lacks it — which keeps the
index-injection suite's "a hiding index changes write semantics" pins true. The open-time walk moved
to `storeOpenWalk.ts` to make room (`fileTreeMemoryStore.ts` is now ~1 925 lines). Each write also
re-parses the file it serialized, once, to key the body as a read will return it.

## Check-then-write windows

**Ingest, per item.** All checks run in stages 3b–5 against one snapshot opened at the top of
`_processCandidates`; the orchestrator's own writes are all in stage 6, after `release()`. Writes by
**a host hook (resolver, embedder) or a concurrent caller** can land while the snapshot is open;
none changes a snapshot answer.

| # | check | reads | the write after it relies on | re-checked at the write? |
| --- | --- | --- | --- | --- |
| 1 | codec agreement, stored kinds scopable | `store.resolveIdentity`; `snapshot.kinds` (at open) | every touched record is addressed where the store keeps it | no — a codec change mid-item is not a supported operation |
| 2 | layer-1 exact dedup | `snapshot.exactBody` envelopes (at open) | the candidate duplicates no live cohort record | yes, partly: the store's own content dedup / same-id no-op run under its write lock, live |
| 3 | layer-2 neighbours | snapshot envelope (at open) + the hit's record (**live**, `resolveRecord`) | the resolver judged the record the write is conditioned on | **yes, before the resolver runs**: a hit whose live `seq` differs from the snapshot's, or that is gone, makes the candidate a `'conflict'` and the resolver is not called — whether a host hook in this item or a concurrent caller moved it |
| 4 | verdict target exists, same kind; merge `expected` | `snapshot.get` / `inScope` (at open) | the target exists at the snapshot `seq` | yes for `merge-into`: `put(…, { expected })` under the write lock → `'conflict'`; this pass's own earlier write is carried in `written`, as before |
| 5 | edge target exists | `snapshot.get` (at open) | the link points at a record | no — a write between the snapshot and stage 6 that deletes the target leaves a dangling link; the old start-of-pass snapshot had the same window |
| 6 | cycle guard | snapshot `links` (at open) + proposed edges | the persisted graph stays a DAG | no — a cycle closed by a write between the snapshot and stage 6 is not seen; the same window as before |

There is no remaining case where the resolver sees a body that disagrees with the precondition its
verdict is written under (#3 closes the gap the first round left open).

**Store.** `put`'s same-id read → expectation check → content dedup → admission → persist all run
under the write lock, unchanged; the lazy cohort is invoked inside `admit`, still under the lock.
The snapshot index is patched synchronously beside `_index.patch`, so no opened view can see one and
not the other. The read path holds no cache.

## Failures main surfaced that the branch no longer does

The old pass read the whole vault on every item and the old put read the whole admission cohort,
so any unreadable record anywhere failed them. Each of these now fails only when the record is
actually touched:

- **An out-of-band corrupted or removed record no longer fails unrelated ingests.** On `main`,
  `list(scanEveryRecord())` read every file per item, so one corrupt or vanished file failed every
  `ingestItem`. Now an item fails on it only if it is that item's layer-2 hit (a read failure names
  it), a merge target, or a same-id `put`.
- **A corrupt sibling under an LWW policy no longer fails `put`.** On `main` every flat put
  materialized the admission cohort, so a corrupt record anywhere in the scope failed writes to its
  neighbours. A capped `MemoryCapCullPolicy` still reads the cohort and still fails.
- **A stored `entityId` the orchestrator's codec rejects no longer fails every ingest.** On `main`
  every item scoped every stored record. Now a kind with no codec still fails every item with the
  old message; a per-entity rejection surfaces only for records the item touches.

The orchestrator accepted these as improvements; they are disclosed in the change file.

## Tests

- `ingest/ingestSnapshot.test.ts`:
  - **Against `main`.** `fixtures/snapshotSequence.json` is a plain-data sequence (content- and
    entity-scoped duplicates, temporal versions, a re-ingest of the current version and of a
    superseded body, a stem shared across `knowledge`/`conversations`, a redirected edge, a cycle
    through stored edges, a cycle within one item's proposals, a resolver-driven `merge-into`, a
    resolver-driven `supersede`), with layer-2 wired on every item.
    `replay-sequence.js` (in this directory) replayed it on `origin/main` at `bdc629ed1` in a
    temporary worktree; `fixtures/snapshotSequence.main.json` pins `main`'s per-item outcomes and the
    sha256 of every stored file. The test replays it on the branch, memory and fs, and requires
    both to match. **Main and the branch agreed on every item and file on both trees** (also
    checked with the same script before the fixture was written).
  - A second store whose snapshot is a whole-vault re-read before each item must agree item by item
    and file by file (proves the side index; the `main` fixture proves the rewrite).
  - Cycle guard: through stored links three hops deep, within one item's proposals, off the chain,
    `'off'`, self-loop, cross-scope stems as two nodes. A rejected pass reads and lists nothing.
  - Layer-2: a neighbour a host hook (the resolver) **rewrote** before a later candidate's layer-2 is
    a conflict with `expected`/`current` seqs and the resolver is not called again; the same for a
    neighbour a hook **deleted** (`current: 'absent'`, with a vector index the store does not
    maintain, since a store delete also removes the vector); an unreadable neighbour fails naming it;
    a hit the snapshot lacks is not offered.
  - Codec agreement: a store that files the kind elsewhere fails the item loudly; a misfiled snapshot
    entry is excluded from the cohort. Test doubles are a small `DelegatingStore`, not
    `Object.create` over a real store.
- `store/readPath.test.ts` — one row per former listing call site, memory and fs (each operation
  lists nothing with 40 siblings per scope; a write / delete / write-after-delete is seen by the next
  read); symlinked record file and scope directory stay invisible; the list fallback; the lazy
  cohort. **New:** one row per scope selection (content dedup, capped cohort, versioned put, get,
  delete) with an injected index that counts `entries()` calls and must see none. Verified by
  reverting call sites one at a time: `_readRecord`, `_rewriteEnvelope`, `ensureScopeDir` (first
  round) and `_findByContentHash` (this round) each turned exactly their own rows red.
- `store/entrySnapshot.test.ts` — copy-on-write answers across writes, deletes, rewrites, rebuild;
  release; order; kinds; a body keyed as read, on write and at open.
- `ts-json-base` `file-tree/getChild.test.ts` — `getChild` against the listing on files,
  directories, links, a dangling link and absent names; failures; confinement; in-memory; fallback.
- `types/writePolicy.test.ts` — LWW and uncapped cap-cull never call the cohort; a capped policy
  passes a cohort failure through.

**Edited existing assertions: none.** Existing *fixtures* adapted to moved contracts:
`orchestrator.test.ts` `mockStore` gains `openEntrySnapshot`, and its two tests that drove the old
snapshot through `list` drive `openEntrySnapshot` instead (assertions unchanged);
`memoryTools.test.ts`'s two hand-built stores gain `openEntrySnapshot`; the policy unit tests pass
the cohort as a thunk.

## Review round 1 — dispositions

- P2-1 layer-2 conflict, P2-2 `main`-pinned fixtures, P2-3 per-scope selections, P2-4 disclosure:
  done as above.
- P3-1 codec agreement: done, per candidate (see Ask 1).
- **P3-2 not applied — needs a decision.** `Crc32Normalizer.computeHash({ kind, body })` cannot fail
  for a string body (probed: lone surrogate, NUL, a symbol `kind` — all succeed), so a distinct
  "hasher failed" path would be an unreachable branch, coverable only with
  `/* c8 ignore next N - defensive: Crc32Normalizer cannot fail on { string, string } */`. Either
  approve that directive, or keep the current behaviour (the impossible failure folds into
  "unkeyable", `bodyType 'string'`).
- P3-3 resident memory measured (above); closures dropped. P3-4 `release()` TSDoc; P3-5/6 cycle
  guard appends and loops; P3-7 case/normalization TSDoc on `getChild` / `getChildItem`; P3-8
  per-backend wording; P3-9 layer-2 as filter → `mapResults`; P3-10 `IPlannedItem`; P3-11
  `DelegatingStore`; P3-12 `state.md` drift fixed (the never-built layer-1 replay plan); P3-13
  re-parse stated in the cost docs and change file.

## Deferred, with reasons

- **`list({ scope | kind | tag })`, `coverage()`, `listScoped()` and reconcile** still walk
  `entries()`: they are whole-selection reads by contract, not per-item write costs.
- **Orchestrator/store codec disagreement within one scope.** Now detected for every candidate; a
  stored record of another kind that the two codec maps would place differently is still keyed by
  the store's scope (the store's scope invariant makes the store's answer the true one).
- **Tie order under concurrency.** Within a grouping, a snapshot lists live entries in index order
  and then the priors of keys changed since it opened, so ties among identical bodies can order
  differently from a whole-vault read only when something wrote during the item.
- **Open cost.** Each body is hashed once at open; ~480 B per record resident for the snapshot index.

## Gate (round 1, on `b31d67f1d`)

- `node common/scripts/install-run-rush.js rebuild` → `/home/user/ingest-gate-rebuild.log`:
  0 matches for `not met|Operations failed|error TS|Jest tests? failed|ERR_PNPM|FAILURE`; 1 warning
  line, the known tracked-symlink notice; `SUCCESS: 36 operations`.
- `node common/scripts/install-run-rush.js test` → `/home/user/ingest-gate-test.log`: 0 matches;
  1 warning line, the same notice; `SUCCESS: 35 operations`, `NO OP: 1` (12 min 32 s).
- `ts-agent-memory` and `ts-json-base`: 100 % on all four metrics; `fixlint` changed nothing;
  `lint` clean; no `c8 ignore` added (P3-2 is awaiting a decision, see above).
- `rush change --verify --target-branch origin/main`: both change files found.
- `verify-capability-docs.mjs`: 0 failed.
