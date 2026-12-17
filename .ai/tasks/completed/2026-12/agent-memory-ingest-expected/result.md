# agent-memory-ingest-expected — result

## What shipped

`libraries/ts-agent-memory`, answering personaility#728.

- **`IIngestItem.expected?: ReadonlyArray<IIngestWriteExpectation>`**, where
  `IIngestWriteExpectation` is `{ target: IEdgeTarget; expected: MemoryWriteExpectation }` (exported).
- **`IIngestCallerConflict`** (exported), with `cause: 'caller-expected'` plus `target` and the
  `IMemoryWriteConflict` fields `code`, `expected` and `current`. Two types widen to include it:
  - `IngestConflict = IIngestMergeConflict | IIngestNeighbourConflict | IIngestCallerConflict`
  - `IResolvedIngestedRecordResult.conflict?: IIngestMergeConflict | IIngestCallerConflict`
- **TSDoc** updated on `IIngestItem`, `IngestDisposition`, `IIngestedRecordResultBase.id`,
  `IResolvedIngestedRecordResult` and `IngestConflict`.
- **Orchestrator** (`src/packlets/ingest/orchestrator.ts`):
  - `_checkExpectations` runs before stage 1.
  - `_keyPreconditions` / `_writeAddressOf` run inside the snapshot, before stage 3b.
  - Stage 6 (`_loadCandidate`) picks the write's `expected` and classifies the conflict.
- **Tests:** `src/test/unit/ingest/ingestExpected.test.ts`, 38 tests after round 1. Package coverage is 100%, and the
  existing ingest suites (orchestrator, snapshot, dedupScope, antagonist, cycleGuard) are unchanged and
  green.
- **Docs:** `CAPABILITIES.md` (conditional writes, Ingest, the read-modify-write shortcut) and
  `.claude/project/agent-memory-ingest-design.md` (new "Caller preconditions" paragraph).
- **Change file:** `minor`, `BREAKING:`-prefixed, because `IngestConflict` and the result's `conflict`
  gain a member.

## Behaviour

- **What a precondition guards.** It applies to every stage-6 `put` the item makes to the address
  (`plan.refTarget`):
  - `new`, `supersede` and a temporal version write at the candidate's own address;
  - `merge-into` writes at the target's address.

  Ingest never calls `delete`, so `put` is the only carrier.
- **Which value is sent.** The `expected` sent is, in order: the `seq` this item's own earlier write
  to the entity left; else the caller's value; else the merge's snapshot `seq`. With neither a caller
  value nor a merge, the put is unconditional, exactly as before.
- **Conflict cause.** A store conflict on a guarded address is `'caller-expected'`. Without a
  caller entry it stays `'merge-target-moved'`.
- **Merge-into, caller value ≠ snapshot `seq`.** The merge is refused without calling the store
  (`'caller-expected'`, `current` = the snapshot's `seq`). The locked check could not pass both values.
- **Unused entries are ignored.** This is pinned for `duplicate-of`, `'neighbour-moved'`, and an
  address no candidate writes.
- **Refused before stage 1**, before any host hook or write (the classifier is never called, which is
  tested):
  - a non-array list;
  - a malformed `target` (`edgeTargetConverter`);
  - a malformed `expected` (the store's own `validateExpectation`, now exported);
  - an address no registered codec produces;
  - two entries for one write address.
- **Version addresses.** An entry naming a version maps to its entity's write address by codec
  alone, so it guards the entity even when that version is gone. A version address and its entity's
  address in one item collide and fail the item before stage 1.
- **Only the written address is guarded.** A capped policy's admission of X can cull a record Y in its
  cohort, and a precondition on Y does not prevent that. This is documented, not enforced.

## Atomicity matched

It is the same as a `merge-into` conflict today:
- The conflict is **per candidate**. That candidate writes nothing, and its result carries its
  `resolution`, its `edges` (reported, not written), `id` = the address it would have written, and no
  `record`.
- The item's **other candidates and their edges are still written**, in extraction order, before and
  after it. Nothing is rolled back or retried, and the item still succeeds.
- A sibling's edge that targets the conflicted address is written as proposed, exactly as for a merge
  conflict.

This is pinned by "a conflict leaves the item's other candidates written".

## Check-then-write windows

1. **Caller's read → stage-6 put.** This spans the classify and extract hooks, the snapshot, and the
   stage-4/5 hooks. The caller's value goes to `put`, which re-checks under the store's write lock.
   Tested with an extractor hook (before the snapshot) and a resolver hook (after it).
2. **Snapshot → merge put** (existing). `mergeExpected`, or the caller's value when the two agree, is
   re-checked under the lock.
3. **Snapshot disagreement → early refusal** (merge-into only). There is no write, so nothing needs a
   re-check. It is sound because `current` at lock time cannot equal two different values.
4. **The item's own write → its next write to the same entity.** The `seq` the first write returned
   is re-checked under the lock on the second, so an outside write between the two still conflicts.
5. **Version → entity mapping** is done by the codec, with no store read, so no window opens.
6. **Up-front validation** reads only the item and the codecs, not store state.
7. **Layer-2 neighbour read** is existing and unchanged.
8. **Admission-cohort side effects are not guarded.** A write to X, admitted by a capped policy, can
   cull a guarded Y under the same lock. Y's precondition guards writes *to* Y only. This is
   documented in the TSDoc and CAPABILITIES.

## Round 1

See `state.md` § Round 1. The mapped collision and every other refusal now happen before stage 1. A
version address is mapped by the codec, so it is never dropped. An address no codec produces fails
the item.

## Decisions

See `state.md` § Decisions. In brief:
1. Version addresses normalize to the entity.
2. Raw duplicates and malformed values fail before stage 1.
3. The item's own writes chain.
4. Merge plus caller: agreement makes one locked check, disagreement is refused early; the cause is
   `'caller-expected'` in both cases.
5. The conflict carries the target as the caller named it.
6. A guarded `'content'`-kind write can surface the store's `'duplicate'`, which is reported as
   `deduped`.
7. The change file is `BREAKING:`.

## Deferrals and notes

- No converter or validator exists for `IIngestItem`, so none was added (brief decision 1).
- No test is named "equivalence fixture". The existing ingest suites stand in for it and pass
  unchanged.
- The brief asks for a `code-reviewer` pass, and the run rules forbid subagents, so it was not run.
  It is needed before PR.
- There is no Copilot loop because there is no PR.

## Gate record (round 1, at 7888ccc4)

| log | exit | fail-pattern grep | `warning` grep |
|---|---|---|---|
| `/home/user/expected-gate-rebuild.log` (`rush rebuild`) | 0 | 0 | 1, the allowed "Detected 1 Git-tracked symlinks" |
| `/home/user/expected-gate-test.log` (`rush test`, 12m27s) | 0 | 0 | 1, the allowed "Detected 1 Git-tracked symlinks" |

Also:
- `rushx fixlint` and `rushx lint` in ts-agent-memory: clean.
- `rush change --verify --target-branch origin/main`: passes.
- `verify-capability-docs.mjs`: 0 failed.
- ts-agent-memory: 1194 tests, 100% coverage on every metric, no `c8 ignore`.

## Review rounds (orchestrator, appended at close)

The `code-reviewer` pass the worker could not run was run by the orchestrator as two independent
reviews.

- **Review 1** (of `5f9a914e`): no P1. Its P2 was a TSDoc overclaim about when duplicates are
  refused; round 1 (`7888ccc4`) moved every refusal before stage 1 rather than soften the doc, and
  made an address no codec produces fail the item instead of being ignored.
- **Review 2** (of `5f9a914e..677ba091`): no P1 or P2, three P3s, all applied by the orchestrator in
  `e93bc87e`:
  - **P3-1.** The version-address mapping trusted a custom codec's `verifyRoundTrip`, which need not
    check scope. It now requires what the store's `verifyVersionStem` requires: the decoded entity
    is versioned, in the target's scope, and `encodeVersion(entity, seq)` is exactly the target's
    stem. The shipped `TemporalIdentityCodec` was not affected. Pinned by custom-codec tests for each
    refusal.
  - **P3-2.** CAPABILITIES no longer says "now exported".
  - **P3-3.** The escaping-codec (MTM) entity path had no test; one now guards a conversation turn.
    The suggested rename of `validateExpectation` was declined: it is the store's existing name for
    the rule, and the package root already exports it under that name.

Package gate after round 2: build, lint and `rushx test` clean, 100% coverage on every metric. The
change is confined to the ingest orchestrator and narrows only what a custom codec's version address
may map to, so the round-1 repo-wide gate stands.
