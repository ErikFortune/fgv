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

1. **Version addresses normalize to the entity.** A precondition naming a version of a versioned kind
   applies to the entity's write address. The store compares the entity's *current* version's `seq`,
   as `put` always has. A precondition naming the entity address directly is used as-is.
   - *Round 1 change:* the mapping now uses the codec (`verifyRoundTrip` → `decodeVersion` →
     `encode`), not the snapshot. A version address therefore guards its entity even when that version
     is not in the store.
2. **Everything is refused before stage 1**, with no hook run and no write made:
   - a non-array list;
   - a malformed `target` (`edgeTargetConverter`);
   - a malformed `expected` (the store's own `validateExpectation`, now exported `@public`);
   - an address none of the orchestrator's codecs produces;
   - two entries for one write address, a version address and its entity's included.

   *Round 1 change:* the mapped collision used to be caught after the extract hook. It now fails
   before stage 1 too, because the codec mapping needs no snapshot.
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

## Round 1 (review of 5f9a914e)

- **P2-1** (TSDoc overclaimed "before anything else runs"): fixed by making the claim true. The
  whole precondition check, including the version→entity collision, now runs before stage 1, and the
  TSDoc and CAPABILITIES say so.
- **P3-1** (a silently dropped guard):
  - A version address no longer depends on the snapshot. The codec maps it to its entity even when
    the version is absent, so it always guards that entity.
  - An address no registered codec produces (for example, a mistyped scope) now fails the item
    instead of being ignored.
  - The only entries still ignored are well-formed addresses the item does not write. The TSDoc says
    to name addresses exactly as `scopedAddressOf` gives them.
- **P3-2:** `validateExpectation` is reused (exported from the store packlet as `@public`;
  `@internal` would raise api-extractor's ae-internal-missing-underscore warning). `target` is checked
  with `edgeTargetConverter`, and the list with `Converters.arrayOf`, so a non-array value fails
  instead of throwing. The expected shape is `'absent' | Validators.number`, which is strict: a
  numeric string is refused.
- **P3-3:** the `deduped` TSDoc now covers guarded writes.
- **P3-4:** the admission-cohort caveat is documented in the TSDoc, CAPABILITIES, the design note
  and result.md.
- **P3-5:** tests added for the chained-write race, a first-write conflict followed by a second write
  that still uses the caller's value, a temporal retraction after a version read, and the store state
  in the neighbour-moved test.

## Open questions

None blocking.
