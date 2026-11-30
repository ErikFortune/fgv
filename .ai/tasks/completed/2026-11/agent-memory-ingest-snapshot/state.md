# agent-memory-ingest-snapshot — state

Worker-owned. Record progress, decisions, open questions and stop-and-report items here.

## Open questions

None blocking. Decisions below that the orchestrator may want to revisit are marked **[review]**.

## Decisions

### Ask 2 — record reads by name, not by listing

- `getItem` on every accessor the store can run on (fs, in-memory, and the four `ts-web-extras`
  accessors, which all extend `InMemoryTreeAccessors`) is already O(1): a `stat` or a map lookup.
  **But it is not listing-equivalent on the filesystem**: `FsFileTreeAccessors.getItem` `stat`s, which
  follows symbolic links, while `getChildren` reads `Dirent`s, which do not, so a listing *hides* a
  link that `getItem` would resolve. The store relies on that: `createListedDirectory` and the
  durability suite pin that a scope directory that is a link is refused rather than written through.
  Switching the store to `getItem` would quietly make linked records readable and linked scope
  directories writable.
- So the extension is additive in `ts-json-base`: an optional `getChildItem(dirPath, name)` on the
  accessors and an optional `getChild(name)` on directory items, defined as **exactly the item
  `getChildren()` would contain under that name, or `undefined`**. `FsFileTreeAccessors` implements it
  with `lstat` (the same answer as a `Dirent`), `InMemoryTreeAccessors` with a child-map lookup.
  `DirectoryItem.getChild` falls back to listing when its accessors lack the method, so the contract
  holds on any accessor. The store calls `getChild` when present and lists otherwise.
- No cache of handles or listings, so nothing can go stale: every read asks the backend.

### Ask 1 — the orchestrator reads a store-held, copy-on-write entry snapshot

- The snapshot semantics are load-bearing, not incidental: `orchestrator.test.ts` "a target written
  after the snapshot is a per-candidate conflict" writes to the merge target *inside the resolver*
  and requires the merge to be conditional on the pre-ingest `seq`. A design that reads live index
  state after the host hooks run fails that test.
- So the store offers `openEntrySnapshot()`: an O(1) view whose answers are the index as it stood
  when it was opened. The store records, per open snapshot, the prior state of every key it patches
  while the snapshot is open (copy-on-write); `release()` closes it. Lookups: by address, by scope,
  and an exact-body lookup over a `{ scope, kind, exactBodyKey }` side index.
- The exact-body side index is built from data the store already reads at open (the parsed body,
  immediately before it is discarded) and maintained at the three index-patch sites. It is
  **in-memory and derived; nothing persisted, no vault format change**. Its key is the orchestrator's
  own layer-1 key, `Crc32Normalizer({ kind, body })`, now a shared exported function so the two cannot
  drift. A body is keyed as it will *read back* (the serialized file re-parsed), because the old
  layer-1 hashed bodies read from the vault.
- Layer-1 runs per candidate in its original position, against the snapshot. (An earlier plan
  computed every candidate's layer-1 up front and replayed the results; the snapshot made that
  unnecessary, because its answers do not move across the awaits between candidates, so it was
  never built.)
- Cycle guard: reachability from the proposed edges over snapshot entries' `links` (DFS). The
  array-form `assertNoCycles` stays, built on the new successor-function form.

### Ask 3 — the admission cohort is passed lazily

- **[review]** Breaking `IWritePolicy.admit`: the cohort argument becomes a thunk
  (`() => Result<ReadonlyArray<IMemoryRecord<unknown>>>`). A policy that never calls it reads
  nothing, so LWW, `TemporalVersionedPolicy`, an uncapped `MemoryCapCullPolicy`, and **any policy
  that delegates to LWW** read no siblings without having to declare anything. A declaration flag
  would have needed every delegating policy to repeat it, and would be wrong the moment one forgot.

## Progress

- Harness + prediction + BEFORE committed first (`d2edaf005`).
- Ask 2 (`9aa7c6812`), Ask 1 (`fb8f9829a`), Ask 3 (`9f695af68`), tests (`7bd412a21`), change files
  and docs (`cd4400ead`).
- Repo-wide rebuild and test green by the greps; AFTER measured on the gated tree. See `result.md`.

## Review round 1

- P2-1 layer-2: a neighbour whose `seq` differs from the snapshot's, or that is gone, makes the
  candidate a `'conflict'` (resolution reported as `'new'`, since no verdict was reached; `id` the
  neighbour; `conflict` = snapshot `seq` vs current or `'absent'`). It is not offered to the
  relation extractor, so a sibling edge naming it fails validation like any unresolvable target.
  **[review]** the `'new'` resolution on that arm — the `ResolutionVerdict` union has no "no
  verdict" member, and adding one would let host resolvers return it.
- P2-2: main and the branch agree on every item of the extended sequence and on every stored file's
  hash, on both trees. Fixture produced on `origin/main` at `bdc629ed1`. Nothing to report.
- P2-3: optional `IMemoryIndex.entriesInScope`, served by `MemoryIndex` from a per-scope map. All
  three named scans plus `_admissionCohort` use it. An injected index without it keeps the old
  `entries()` filter, which the index-injection suite pins (a hiding index changes write semantics).
  The open walk moved to `storeOpenWalk.ts` (store file now ~1 925 lines).
- P3-1: checked per candidate at plan time, not once at create: a codec's scope depends on the
  entity id, so a create-time check would need a sample id. Both sides are synchronous, no read.
- **P3-2 needs a decision (not applied).** `Crc32Normalizer.computeHash({ kind, body })` cannot fail
  for a string body — probed with a lone surrogate, NUL, a long string, and a symbol `kind`; all
  succeed. A distinct "hasher failed" path would therefore be an unreachable branch, coverable only
  with `/* c8 ignore next N - defensive: Crc32Normalizer cannot fail on { string, string } */`.
  Options: (a) approve that directive and I add the distinct message; (b) keep today's behaviour,
  where the impossible failure folds into "unkeyable" with `bodyType 'string'`. I have left (b).

## Stop-and-report items

- None. The `'content'` cohort needed no persisted field: the exact-body index is derived in memory
  from bodies the store already reads at open.
- **No `c8 ignore` proposed.** Three unreachable fallbacks were removed structurally instead.
