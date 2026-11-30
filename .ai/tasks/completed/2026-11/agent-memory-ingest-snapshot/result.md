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
  the same item or by a concurrent caller** — makes the candidate a `'conflict'` with
  `cause: 'neighbour-moved'`: no resolver call, no write, **no `resolution`**, the neighbour named
  scope-qualified, and the candidate's own id in `id` (round 2; see below). Such a candidate is not
  offered to the relation extractor.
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
  Unicode-normalizing directory `lstat` alone would match an entry the listing spells differently;
  since round 5 the lookup confirms the spelling without a listing on macOS and Windows (from the
  entry's native real path; an unreadable real path falls back to a listing) and in an ordinary
  Linux directory (one probe under the name with its ASCII letters case-swapped shows the directory
  does not fold; since round 7). A Linux directory marked case-folding (ext4 `casefold`) is listed,
  as is a name with no ASCII letter on Linux — as `main` listed every directory.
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
  old message, and (since round 3) a verdict naming such a record as its target fails the item; a
  rejection of a record the item touches only as a cohort member, edge target or cycle-graph node
  no longer fails it.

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
- **P3-2 not applied (orchestrator decision in round 2: keep option (b)).**
  `Crc32Normalizer.computeHash({ kind, body })` cannot fail for a string body (probed: lone
  surrogate, NUL, a symbol `kind` — all succeed), so the impossible failure folds into "unkeyable",
  `bodyType 'string'`. No `c8 ignore`, no distinct message.
- P3-3 resident memory measured (above); closures dropped. P3-4 `release()` TSDoc; P3-5/6 cycle
  guard appends and loops; P3-7 case/normalization TSDoc on `getChild` / `getChildItem`; P3-8
  per-backend wording; P3-9 layer-2 as filter → `mapResults`; P3-10 `IPlannedItem`; P3-11
  `DelegatingStore`; P3-12 `state.md` drift fixed (the never-built layer-1 replay plan); P3-13
  re-parse stated in the cost docs and change file.

## Review round 2 — the conflict contract

The round-1 layer-2 conflict reported an invented `'new'` verdict and the neighbour's bare id in
`id`, which three public docs no longer described and a host retrying by `id` would have merged into
an unrelated record. The outcome type is now a union, and the conflict detail is discriminated:

```ts
export interface IIngestMergeConflict extends IMemoryWriteConflict {
  readonly cause: 'merge-target-moved';
}

export interface IIngestNeighbourConflict {
  readonly code: 'conflict';
  readonly cause: 'neighbour-moved';
  readonly neighbour: IEdgeTarget; // scope-qualified; may be another kind and scope
  readonly expected: number; // the neighbour's seq in the snapshot
  readonly current: MemoryWriteExpectation; // its seq when read, or 'absent'
}

export type IngestConflict = IIngestMergeConflict | IIngestNeighbourConflict;

export interface IIngestedRecordResultBase {
  readonly candidate: ICandidateRecord;
  readonly disposition: IngestDisposition;
  readonly id: MemoryId; // neighbour-moved: the candidate's OWN (unwritten) id, never the neighbour's
  readonly record?: IMemoryRecord<unknown>;
  readonly edges: ReadonlyArray<ICandidateEdge>;
  readonly interlock?: 'temporal-versioned';
}

export interface IResolvedIngestedRecordResult extends IIngestedRecordResultBase {
  readonly resolution: ResolutionVerdict;
  readonly conflict?: IIngestMergeConflict; // id = the merge target, as before
}

export interface INeighbourConflictIngestedRecordResult extends IIngestedRecordResultBase {
  readonly disposition: 'conflict';
  readonly resolution?: undefined; // no verdict was reached
  readonly conflict: IIngestNeighbourConflict;
}

export type IIngestedRecordResult = IResolvedIngestedRecordResult | INeighbourConflictIngestedRecordResult;
```

- The merge-conflict shape changes only by the added `cause`. Its `resolution` and `id` are
  unchanged.
- Readers of `.resolution` now narrow (`resolution?.verdict`). In `ts-agent-memory`'s own ingest
  tests that is a mechanical `?.` at each read site; no assertion's expected value changed. The
  merge-conflict test's `toEqual` gains `cause: 'merge-target-moved'` and now also pins its
  `resolution` and `id`; the two neighbour tests pin `cause`, `neighbour`, the candidate's own
  `id`, and the absent `resolution`.
- `IngestDisposition`, `id` and `conflict` docs describe both causes. So do the design note,
  `CAPABILITIES.md` and the change file (`BREAKING:`).
- **P3-a.** The resolver's return is captured as `ResolutionVerdict` and then wrapped. The internal
  stage-4 outcome and plan are tagged by `kind`, not `verdict`, so nothing a resolver returns can
  route to the conflict path.
- **P3-b — documented, not dropped.** A conflicted candidate is withheld from `relate` and not
  redirected, so an extractor edge naming its address fails the item. That is the same treatment
  as an edge sourced from a collapsed duplicate. Dropping the edge would persist a graph the host
  never related, with nothing in the result to say so. Documented beside `_collapseRedirects`, in
  `IIngestNeighbourConflict`'s remarks, and in the design note.
- **P3-c.** The all-or-nothing, not-retried sentence is in `IIngestNeighbourConflict`'s remarks,
  the design note and `CAPABILITIES.md`.
- **P3-d/e/f.** `entriesInScope` moved off `_recencyOrdered`'s JSDoc. A `MemoryIndex` test pins
  `entriesInScope(scope)` equal to `entries()` filtered, in order, after put, delete, re-put
  (including the same id in another scope) and rebuild. `MEMORY_FILE_EXTENSION` is declared once,
  in `storeFileAccess.ts`.
- The optional fixture converter was not added (test-only data, read in one place).

## Review round 3 — CodeRabbit findings on #803

Each finding was checked against the code before any fix. The five behaviour findings all
reproduced. Each got a test that failed first, then the fix; where the first red came from
something else, the fix was also reverted to watch the test go red.

| # | finding | reproduced? | evidence | fix |
| --- | --- | --- | --- | --- |
| 1 | single-name lookup ignores the open's identity rule on a case-insensitive FS | **yes** | `FsFileTreeAccessors.getChildItem` minted the item from the *requested* name, so `NOTE.md` holding id `note` passed `envelope.id === file.baseName` for a read of `note`, while the open walk (listed name `NOTE`) quarantined it. A store test emulating a case-insensitive volume (wrapping `fs.lstatSync`) served the record; red with the fix disabled, green with it | `getChildItem` now proves the spelling: if no case-swapped or NFC/NFD spelling resolves to the same entry (`dev`/`ino`), the directory distinguishes spellings and the lookup is exact (one extra `lstat` on the normal path); if one does, a listing confirms the spelling. That makes it `main`'s cost on such a directory, never more. **Not a stop-and-report:** the listing happens only on directories that fold spellings. **But note:** that includes default macOS and Windows volumes, where reads cost what `main`'s did |
| 2 | snapshot vs an injected index that hides records | **yes** | `main`'s ingest snapshot was `this._store.list(scanEveryRecord())` (`orchestrator.ts:312` on `bdc629ed1`), and `list` selects from `this._index.entries()` (`fileTreeMemoryStore.ts:627`), so a hidden record was invisible to dedup and the edge graph. On the branch a hidden record was a `duplicate-of` target and a valid edge target; both tests red | The snapshot admits what the injected index's `entries()` admits: filtered at open (one O(records) pass) and checked per write against `entriesInScope` / the `entries()` filter. The store's own index admits all, so its write path pays nothing extra. Pinned at open and after a post-open write |
| 3 | `duplicate-of` against a codec-refused target reports `deduped` | **yes** | `main` failed the item at its vault-wide scoping; the branch planned the verdict without resolving the target. Tests for `duplicate-of` and `supersede` red | Every target-bearing verdict resolves its target through the orchestrator's codec first; a refusal fails the item as `ingest '<id>': <verdict> target '<scope>/<id>': <codec message>` |
| 4 | a released view keeps priors and opening `kinds` | **yes** | test red with the fix disabled (`release()` only stopped tracking) | `release()` clears the view's priors and `kinds` answers live once released, as the TSDoc says |
| 5 | a neighbour conflict inherits a writable sibling's edges at the same address | **yes** | two candidates at `knowledge/shared`, one conflicting: the conflict's result listed the sibling's `shared → near` edge | The neighbour-conflict result has `edges: []` (it is never an edge source) |
| 6 | the conflicted-address edge hazard is overstated | yes (doc) | the shared-address test shows such an edge is valid when a writable sibling holds the address | Qualified in the design note, `model.ts` and `_collapseRedirects`: it fails only if, after redirects, it resolves to neither a writable sibling nor an existing snapshot record |
| 7 | "independent of vault size" overclaims; §4 omits earlier proposals | yes (doc) | the guard walks stored links **and** the proposals accepted earlier in the pass (`assertNoCyclesFrom`'s `added`), and a long stored chain makes that walk long | Wording used everywhere (corrected in round 5): **"Ingest does no unconditional whole-vault scan"** and cycle-guard work **"grows with the chain reachable from the proposed edges (stored links plus proposals already accepted in the pass), which in the worst case is the whole vault"**. Applied to the design note (§0 and §4), `CAPABILITIES.md` and the change file |
| 8 | `seq.vectors[body]` reads the prototype | yes (script) | `'constructor'` would resolve to `Object` | own-property check |
| 9 | resolver bound to the first item with a matching tuple | yes (script) | `f1 'first truth'` occurs in i3 and i13 | bound to the active item, in the script and in the test's mirror of it. **Pinned output unchanged:** the fixed script reproduces `snapshotSequence.main.json` byte for byte on the branch's build on both trees, so `main` was not re-run |
| 10 | temp dir leaked when setup fails | yes (script) | `mkdtempSync` succeeded before `DirectoryItem.create` | `root()` removes it if setup throws; `main()` cleans up in `finally` |

Also in this round: the replay script reads `resolution?.verdict` (a neighbour conflict has none).
`meta.yaml`'s `sourceLine` ("no longer scale with vault size") and `diverged` ("Three eager
failures…") belong to the close-out commit and were left for the orchestrator.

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
- **Resident memory.** The store's open delta grows ~635 B per record over `main` (~480 B snapshot
  index, 28 B per-scope map, ~125 B unattributed); a leaner encoding is a possible follow-up.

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

## Gate (round 2, on `132d5f9eb`)

- `rebuild` → `/home/user/ingest-gate-rebuild.log`: 0 matches for
  `not met|Operations failed|error TS|Jest tests? failed|ERR_PNPM|FAILURE`; 1 warning line, the
  tracked-symlink notice; `SUCCESS: 36 operations`.
- `test` → `/home/user/ingest-gate-test.log`: 0 matches; 1 warning line, the same notice;
  `SUCCESS: 35 operations`, `NO OP: 1` (12 min 5 s).
- `ts-agent-memory` 100 % on all four metrics; `fixlint` no changes; `lint` clean; no `c8 ignore`
  added. `rush change --verify`: both change files found. `verify-capability-docs.mjs`: 0 failed.

## Gate (round 3, on `6f4a8dc76`)

Repo-wide, foreground, from the repo root.

| run | log | exit | `not met\|Operations failed\|error TS\|Jest tests? failed\|ERR_PNPM\|FAILURE` | `-i warning` | banner |
|---|---|---|---|---|---|
| `rush rebuild` | `/home/user/ingest-gate-rebuild.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 36 operations` |
| `rush test` | `/home/user/ingest-gate-test.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 35 operations` |

Test log is not clobbered: its `wc -c` and its NUL-stripped size are equal (7891 bytes each).

## Review round 4 — the spelling check without a listing

Round 3's fix for finding #1 probed the case-swapped, NFC and NFD spellings of every name and listed
the directory whenever one resolved to the same entry. On a case-insensitive volume — default macOS
and Windows — the case-swapped spelling *always* resolves to the same entry, so every lookup listed
`knowledge/` again: exactly the cost #729 asked to remove, plus up to three `lstat`s per lookup
elsewhere.

- **Replaced** with a canonical-name check: after `lstat` finds a file or directory (not a link),
  `path.basename(fs.realpathSync.native(path.join(dir, name))) === name`. `realpath(3)` on macOS and
  `GetFinalPathNameByHandle` on Windows return each component as spelled on disk (case and
  normalization form included); on a case-sensitive volume it is always equal. Only the last
  component is compared, since parents may be links the real path resolves and `name` is known not to
  be one. If the real path throws (a racing delete, a refused permission), the listing decides —
  off the normal path. `_spellingVariants` is deleted.
- **Tests, failing first.** In `getChild.test.ts` a folding volume is emulated by spying `lstatSync`
  and `realpathSync.native` (no `readdirSync` inside the mocks), restored by `jest.restoreAllMocks`.
  "a name that only matches ignoring case is not a child, and finding that out lists nothing" and "the
  name as listed is still found, without listing" assert `readdirSync` is never called — **both red
  against `6f4a8dc76`'s `fsTree.ts`**, green now. A third test makes the real path throw and asserts
  the listing fallback decides both ways. A case-sensitive test pins that an ordinary lookup never
  lists.
- **Store-level test.** `readPath.test.ts`'s `NOTE.md` test runs on the **fs** accessor (a counted fs
  root, `lstat` spy). Under the new code the unmocked real path would throw ENOENT for `note.md` and
  the test would pass through the fallback; it now also spies `realpathSync.native` so it exercises
  the normal no-listing branch, as a real folding volume would.
- ts-json-base and ts-agent-memory: 100 % on all four metrics; `fixlint`, `lint` clean; no `c8 ignore`.


## Gate (round 4, on `fb48b7a86`)

Repo-wide, foreground, from the repo root.

| run | log | exit | `not met\|Operations failed\|error TS\|Jest tests? failed\|ERR_PNPM\|FAILURE` | `-i warning` | banner |
|---|---|---|---|---|---|
| `rush rebuild` | `/home/user/ingest-gate-rebuild.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 36 operations` |
| `rush test` | `/home/user/ingest-gate-test.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 35 operations` |

Test log is not clobbered: its `wc -c` and its NUL-stripped size are equal (7892 bytes each).

## Review round 5 — casefold directories on Linux, and two overclaims

- **Spelling check by platform (CodeRabbit 4738366048).** On Linux, ext4 can mark a single directory
  case-folding (`chattr +F`), and glibc's `realpath(3)` does not recover the stored spelling: with
  only `NOTE.md` present, `lstat('note.md')` succeeds and the real path still ends in `note.md`, so
  round 4's check accepted it. `_spelledExactly` now chooses by `os.platform()` (read per call, so a
  test switches it with `jest.spyOn(os, 'platform')` — `process.platform` is non-writable, which
  `jest.replaceProperty` cannot replace):
  - **darwin / win32**: the native real path's basename must equal `name`; an unreadable real path
    falls back to the listing.
  - **everywhere else**: `lstat` the case-swapped and other normalization forms of `name` (skipping
    any equal to it). If one is the same `dev`/`ino`, the directory folds and the listing decides;
    otherwise the lookup stands. An ordinary Linux directory costs one or two `lstat`s and no
    listing; a casefold directory pays a listing, as `main` did.
- **Tests, failing first.** The finding's case — Linux path, `realpath` returning the requested
  spelling, only `NOTE.md` on disk — was **red against `fb48b7a86`** (`note.md` found) and is green
  now; it also asserts the folding directory is listed. The listed names are still found on that
  path; the darwin and win32 tests (no listing, plus the throw → listing fallback) run with the
  platform forced; and an ordinary directory is looked up without `readdirSync` on the linux, darwin
  and win32 paths. ts-json-base and ts-agent-memory: 100 % on all four metrics, `fixlint`/`lint`
  clean, no `c8 ignore`.
- **"Not with the vault" overclaimed.** A chain reachable from the proposed edges can span the
  vault. The design note (§0, §4), ts-agent-memory `CAPABILITIES.md`, the change file and this file
  now say ingest does no *unconditional* whole-vault scan, and the cycle guard's work grows with the
  chain reachable from the proposed edges (stored links plus proposals already accepted in the
  pass), which in the worst case is the whole vault.
- **Stage-5 comment.** `orchestrator.ts`'s note that a collapsed duplicate or layer-2 conflict is
  never accepted as an edge target now carries the same exception as elsewhere: unless, after
  redirects, its address still resolves to a writable sibling or an existing snapshot record.
- **Injected-index guarantee narrowed (CodeRabbit 4738419268).** `_persist` re-checks only the
  address it wrote and a delete removes only the address it deleted, so an injected index whose
  membership of record B changes when record A is patched (e.g. "only the newest record") can leave
  B in the snapshot. Not supported, by decision: the snapshot mirrors an injected index's membership
  **per record**, as of open and as each record is written or deleted. `IMemoryIndex`'s contract now
  states that rule in one sentence (membership follows from a record's own `rebuild` / `patch`
  alone), and the store's `index` TSDoc and `CAPABILITIES.md` say an index outside it may leave a
  hidden record matching. No code change, no test.


## Gate (round 5, on `5c46ae541`)

Repo-wide, foreground, from the repo root.

| run | log | exit | `not met\|Operations failed\|error TS\|Jest tests? failed\|ERR_PNPM\|FAILURE` | `-i warning` | banner |
|---|---|---|---|---|---|
| `rush rebuild` | `/home/user/ingest-gate-rebuild.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 36 operations` |
| `rush test` | `/home/user/ingest-gate-test.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 35 operations` |

Test log is not clobbered: its `wc -c` and its NUL-stripped size are equal (7892 bytes each).

## Review round 6 — a complete Linux probe, and the cycle guard's last overclaims

- **Probe by rule, not by variants (CodeRabbit 4738640421).** Case swap plus NFC/NFD is not closed
  under Unicode case folding: an ext4 casefold directory holding only `ıNOTE.md` (dotless i, U+0131)
  answers `ınote.md`, whose swap `INOTE.MD` does not fold to it, so round 5 skipped the listing and
  returned an item the listing does not hold. The non-darwin/win32 path is now:
  - **any non-ASCII character** → the listing decides (record ids and file names are ASCII in
    practice, so this is rare);
  - **ASCII with a letter** → one `lstat` under the ASCII case swap; same `dev`/`ino` means the
    directory folds and the listing decides, otherwise the lookup stands;
  - **ASCII without a letter** → accepted, no probe.
  The NFC/NFD variants and `_spellingVariants` are gone. The rule is complete for an ASCII name:
  under Unicode case folding and canonical normalization, any stored name that folds equal to an
  ASCII name folds *to* it, so it also matches the swap (a stored KELVIN SIGN U+212A answers both
  `k.md` and `K.MD`). The argument is written at the function.
- **Tests, failing first** (Linux path, folding emulated; `ıNOTE.md` and `2024` added to the fixture):
  "a non-ASCII name that folds onto a differently spelled entry is not a child" — **red against
  `5c46ae541`'s `fsTree.ts`** (`ınote.md` was found), green now; "a non-ASCII name listed exactly
  is found, by the listing" (also red before: the old code never listed); "a name with no letters is
  looked up without a probe or a listing" — `lstat` called for `2024` only, no `readdirSync` (already
  true before, now pinned). Existing cases kept. ts-json-base 100 % on all four metrics.
- **Cycle-guard cost (CodeRabbit 4738643077).** A reachable chain can hold every stored edge, so
  `CAPABILITIES.md` ("never every stored edge"), `orchestrator.ts` (same) and `cycleGuard.ts` ("not
  the vault") now say the guard does not *unconditionally* visit every stored edge / the vault, and
  that in the worst case the reachable chain is all of it. A branch grep for "never every", "not the
  vault" and "rest of the vault" leaves only write-selection claims ("a write's selections cost its
  scope, not the vault"), which are accurate, a test comment about an index projection, and the
  stream README, which the coordinator is updating.


## Gate (round 6, on `023b8f17a`)

Repo-wide, foreground, from the repo root.

| run | log | exit | `not met\|Operations failed\|error TS\|Jest tests? failed\|ERR_PNPM\|FAILURE` | `-i warning` | banner |
|---|---|---|---|---|---|
| `rush rebuild` | `/home/user/ingest-gate-rebuild.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 36 operations` |
| `rush test` | `/home/user/ingest-gate-test.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 35 operations` |

Test log is not clobbered: its `wc -c` and its NUL-stripped size are equal (7877 bytes each).

## Review round 7 — CodeRabbit on #803 @ `d03bd3be3`

| # | finding | reproduced? | evidence | change |
|---|---|---|---|---|
| A | Linux probe misses an ignorable stored spelling (4738972004) | **yes** | `20\u00ad24` stored (soft hyphen, ignored by casefold), `2024` looked up: the "no letters, accept" branch returned it. Red against `d03bd3be3`; the emulation's fold key is now NFKD + soft hyphen dropped + lower-cased | The rule moved from the name to the directory: swap only the ASCII letters and `lstat` that; in a casefold directory it has the same folded key, so it reaches the same `dev`/`ino` whatever the stored spelling (`ıNOTE.md`, a soft hyphen, KELVIN SIGN) and the listing decides; otherwise the lookup stands (an ordinary directory matches bytes exactly). A hard link from the swapped name only costs a listing. A name with no ASCII letter is decided by the listing (rare). The non-ASCII branch is gone. The argument is at `_spelledExactly`. Tests: `2024` → undefined over `20\u00ad24`; an entry really named `2024` found via the listing with no probe; `ınote.md` still undefined (now via the probe); an ordinary ASCII name lists nothing on the linux, darwin and win32 paths |
| B | `ENAMETOOLONG` fails instead of missing (4738972025) | **yes** | a 300-character name failed with ENAMETOOLONG | an `lstat` failing with `ENAMETOOLONG` is decided by the listing (via `captureFsResult`'s errno): a successful miss in a readable directory, a failure where the listing fails |
| C | `EACCES` asymmetry (same comment) | **yes** (by spy — the container runs as root, so permissions cannot refuse it natively) | an `lstat` throwing `EACCES`/`EPERM` failed the lookup while the listing could answer | decided by the listing (the item comes from the listing, so its type is the `Dirent`'s). The reverse — a directory searchable but not readable, where `lstat` finds what the listing cannot show — is documented as a known divergence in the `getChild` TSDoc and `CAPABILITIES.md`, with no per-lookup readability check |
| D | a non-directory parent can read as an empty directory (4738972037) | **not natively on Linux** — `lstat` beneath a file throws `ENOTDIR`, which already failed; reproduced by a spy that answers the child as absent | with that spy the lookup succeeded with `undefined` while `getChildren` failed | the absent-child branch requires `statSync(parent).isDirectory()`; otherwise the listing decides, so the failure *is* `getChildren`'s (the test asserts the same message). The comment claiming ENOTDIR was already thrown is gone |
| E | Windows drive-relative names (4738972012) | **yes** (with `os.platform()` spied to `win32`) | `C:file.md` reached `lstat` | `_isChildName` rejects, before any `lstat`, a name that is not one segment, that `path.isAbsolute` accepts, that holds `:` on win32, or whose resolved path's `dirname` is not the parent. **Choice: `undefined`, not a failure** — such a name can never be a listed child, so `undefined` is exactly what a `find` over `getChildren` gives. The `path.win32` resolution itself cannot be exercised on this posix host; the test drives the `:` rule through the platform spy, and on posix the `dirname` check is reached by every lookup (always equal) |
| F | snapshot order under an injected index (outside-diff, fileTreeMemoryStore.ts) | **yes** | a `ReversingIndex` over two equal-body records `a`, `b`: main's first match is `b` (the index's first), the snapshot answered `a` (walk order). Red before the fix | `_admitted` builds the snapshot in the injected index's `entries()` order. Documented in the store's `index` TSDoc and `CAPABILITIES.md`. (Ordering is not part of `IMemoryIndex`'s contract; this matches main at open, as asked) |
| G | test oracle (4738972045) | **yes** | the darwin fallback test called `listed()` — which lists — after installing the `readdirSync` spy, so its "listing used" assertion held trivially | the expected item is computed before the spy, and the spy is asserted after each lookup and cleared between them |

ts-json-base and ts-agent-memory: 100 % on all four metrics; `fixlint`/`lint` clean; no `c8 ignore`.


## Gate (round 7, on `d9ba4e553`)

Repo-wide, foreground, from the repo root.

| run | log | exit | `not met\|Operations failed\|error TS\|Jest tests? failed\|ERR_PNPM\|FAILURE` | `-i warning` | banner |
|---|---|---|---|---|---|
| `rush rebuild` | `/home/user/ingest-gate-rebuild.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 36 operations` |
| `rush test` | `/home/user/ingest-gate-test.log` | 0 | 0 | 1 (tracked-symlink notice only) | `SUCCESS: 35 operations` |

Test log is not clobbered: its `wc -c` and its NUL-stripped size are equal (7878 bytes each).
