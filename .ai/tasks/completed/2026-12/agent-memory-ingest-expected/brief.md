# agent-memory-ingest-expected — brief

**Package:** `libraries/ts-agent-memory`. It is an active surface, so breaking changes are allowed and need no shims. Stop and report before touching any other package's source. Consumers (`ts-agent-memory-sqlite-vec`, `samples/testbed`) may be updated only to follow a contract change made here.

**Base:** `main` @ `60873ae1a` (after #803 and #804). **Branch:** `agent-memory-ingest-expected`, worktree `/home/user/fgv-expected`.

**Input:** PersonAIlity's ask, personaility#728, is copied here as `ask.md`.

## The defect

`put`/`delete` take `expected` (a `MemoryWriteExpectation`: a `seq` or `'absent'`), checked under the store's write lock. `IIngestItem` has no equivalent.

PersonAIlity's claim placement reads a claim, adds evidence, and writes the result as an ingest. If a retraction lands between the read and the write, the ingest overwrites it. That restores withdrawn evidence or a retired claim, and the data loss is silent. The only compare-and-set in ingest today guards a resolver's `merge-into` target.

## The requirement

**A caller can state, on an `IIngestItem`, what it read for the records the item will write. Ingest refuses the write if the record has moved since then, and reports it through the existing conflict disposition.**

Decisions already made (do not reopen them; raise a problem in `state.md` if one of them cannot work):

1. **Shape.** Make `IIngestItem.expected?` a list of preconditions keyed by scope-qualified address, each `{ target: IEdgeTarget; expected: MemoryWriteExpectation }`, not a single value.
   - An item can write several records, and a single value would be ambiguous.
   - Name the element type (e.g. `IIngestWriteExpectation`) and export it.
   - Converters and validators follow the package's existing pattern for `IIngestItem`, if one exists.
   - Two entries for the same address fail the item before stage 1, naming the address.
2. **What it guards.** A precondition applies to **every write the item makes to that address**, whichever verdict led there: a new record, a supersede, a `merge-into` target, or a temporal version.
   - Check it **under the store's write lock** by passing it as the `put` (or `delete`) `expected`. Never check it against the snapshot.
   - The snapshot may only be used for an early refusal that the locked check would also make, and the locked check still runs.
   - If a resolver's `merge-into` already carries its own `mergeExpected` for the same address and the two disagree, the write must not happen. Report it as a conflict and decide which cause applies; record the decision.
3. **A mismatch** is reported as `disposition: 'conflict'` with a new `IngestConflict` member: `cause: 'caller-expected'` (or a better name). It carries:
   - the target;
   - the caller's expected value;
   - the current value, as the store reports it.

   Behaviour beyond that:
   - Nothing is written for that candidate.
   - The same atomicity applies as today: what happens to the item's other candidates and edges when one conflicts must match how a `merge-into` conflict behaves now. State it in `result.md`.
   - Update the `IngestDisposition`, `IIngestedRecordResult` and `IngestConflict` TSDoc to cover the new cause.
4. **An unused precondition** is one for an address the item never writes. That happens, for example, when the verdict was `duplicate-of` or the candidate was a neighbour-moved conflict. Ignore it: no write means no lost write. Document this, and pin it with a test.
5. **`'absent'`** means "I expect no record here". The ask's second use is a re-ingest that refuses to recreate a claim the caller withdrew. Test it.

## Tests

- **Lost-write race.** A host hook (resolver or extractor) writes or deletes the target between the item's start and its stage-6 write. The item's write conflicts and the stored record is the concurrent writer's.
- **Every verdict path.** Cover new, supersede, `merge-into` and temporal version, each with a matching and a mismatching expectation.
- **`'absent'`**, both when the record exists and when it does not.
- **An unused precondition** is ignored.
- **Duplicate addresses** are refused.
- **Merge-into combined** with a disagreeing `mergeExpected`.
- **Equivalence fixture.** An item with no `expected` behaves exactly as before. The existing equivalence fixture must stay green.

## Gate and exit

- Read CODING_STANDARDS § Acceptance criteria; every box applies.
- Run `rush install`, then `rush rebuild` **and** `rush test` repo-wide, in the foreground from the worktree root. Log to `/home/user/expected-gate-rebuild.log` and `/home/user/expected-gate-test.log`, and grade by grep.
- `rush change --verify --target-branch origin/main` must pass. `ts-agent-memory` gets a `minor` change file, `BREAKING:`-prefixed only if an existing type changes incompatibly.
- Update `CAPABILITIES.md` and `.claude/project/agent-memory-ingest-design.md` where they describe conflicts or preconditions.
- **Commit your work before you run the gate.**
- Keep `state.md` as you go, and finish with `result.md`:
  - what shipped;
  - every check-then-write window, and what re-checks under the lock;
  - decisions and deferrals.
- Do **not** spawn subagents, push, or open a PR. Ask before any `c8 ignore`.
