# agent-memory-ingest-expected — state

## Status

- [x] Read brief, ask, CLAUDE.md + includes, skills (result-pattern, result-tests, type-safe-validation —
      read from `.claude/skills/*/SKILL.md`; the Skill tool did not list the repo skills in this session).
- [x] `rush install`.
- [x] Model + orchestrator change.
- [x] Tests.
- [x] Docs (CAPABILITIES.md, design note, TSDoc), change file.
- [x] Lint, change verify, capability docs verify.
- [x] Commit, then gate.

## Findings while reading

- Ingest's only stage-6 store call is `put`. It never calls `delete`, so every precondition reaches the
  store as `put`'s `expected`.
- The write address of every writing plan is `plan.refTarget`: the candidate's own `(scope, idStem)` for
  `new` / `supersede` / a temporal version, and the target entity's for `merge-into`.
- For a versioned kind the write address is the entity's `(subtree scope, idStem)`, but
  `scopedAddressOf` on a stored version yields `(subtree scope, <stem>-v<seq>)`. A caller that read a
  version and keyed its precondition on that address would otherwise never match a write, so the
  precondition would be silently ignored. That is the data loss this stream exists to close.
- No converter or validator exists for `IIngestItem`, so none is added (brief decision 1).
- No test is named "equivalence". The fixture the brief means is the existing ingest suites
  (`src/test/unit/ingest/*`); they run unchanged.

## Decisions (mine, within the brief)

1. **Version addresses normalize to the entity.** A precondition naming a stored version of a versioned
   kind applies to the entity's write address. The store compares the entity's *current* version's
   `seq`, as `put` always has. The normalization uses the snapshot only to find the entity a version
   belongs to, not to check anything. A precondition naming the entity address directly is used as-is.
   After normalization, two entries that land on one address fail the item before stage 3b, naming both
   addresses and the entity.
2. **Raw duplicates and malformed values fail before stage 1.** Two entries with the same `(scope, id)`,
   or an `expected` that is not a non-negative safe integer or `'absent'`, fail the item before the
   classifier runs. Malformed values are refused up front so an unused one cannot hide.
3. **The item's own writes chain.** The first write the item makes to a guarded address passes the
   caller's value. A later write in the same item to that address passes the `seq` the earlier write
   left. This matches the existing rule for two merges into one target: the pass's own writes are not
   conflicts. A conflict on such a later write reports that `seq` as `expected`.
4. **Merge-into plus caller precondition.**
   - When they agree, the store is called once with that value. A store conflict is reported as
     `'caller-expected'`: the caller's precondition is the more specific statement, and it carries the
     target.
   - When they disagree, nothing is written and the store is not called. The conflict is
     `'caller-expected'`, with `current` set to the `seq` the snapshot held (`mergeExpected`).
   - Why that cause: the snapshot is the store's report as of planning. Disagreement means the record
     moved between the caller's read and the snapshot, which is the caller's precondition failing. It
     does not mean the merge target moved since the snapshot.
   - Why the early refusal is safe: the locked check would also refuse. `current` at lock time cannot
     equal both values, so one of the two conditions must fail.
5. **The conflict carries the target as the caller supplied it**, not as normalized, so a caller can
   match it to its own entry.
6. **`expected` on a write can now surface `'duplicate'`.** A guarded write of a `'content'`-scoped
   kind, whose content exists under another id that layer 1 did not see, gets `code: 'duplicate'` from
   the store. That is already reported as `deduped`, as for a merge. Without `expected` it stays as
   before.
7. **Change file is `BREAKING:`.** `IngestConflict` and `IResolvedIngestedRecordResult.conflict` gain a
   member, so a consumer that narrows exhaustively, or assigns `conflict` to `IIngestMergeConflict`,
   stops compiling.

## Open questions

None blocking.
