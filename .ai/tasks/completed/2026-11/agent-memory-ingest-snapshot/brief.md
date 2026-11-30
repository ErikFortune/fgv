# agent-memory-ingest-snapshot — brief

**Package:** `libraries/ts-agent-memory` (active surface — breaking changes allowed, no shims).
`libraries/ts-json-base` only if Ask 2 genuinely needs a FileTree extension; any change there must
be **additive** (established surface). Stop and report before touching any other package's source;
consumers (`ts-agent-memory-sqlite-vec`, `samples/testbed`) may be updated only to follow a contract
change made here.

**Base:** `main` @ `bdc629ed1`. **Branch:** `agent-memory-ingest-snapshot`, worktree
`/home/user/fgv-ingest`.

**Input.** PersonAIlity's ask, copied into this directory:
- `ask.md`: the three asks with `lib/` line citations against 5.1.0. Map them to `src/`; line
  numbers differ.
- `personaility-measurements.md`: their method and curves.

The orchestrator has confirmed against `src/` that all three attributions hold:
- `_processCandidates` calls `this._store.list(scanEveryRecord())` per item. Its own comment names
  this stream.
- `_readRecord` and `resolveScopeDir` call `getChildren()` on every path segment and on the scope
  directory.
- `_writeResolved` materializes `_admissionCohort` on every write.

## The requirement

**Make the per-item cost of `MemoryIngestOrchestrator.ingestItem`, and the cost of reading one
record from `FileTreeMemoryStore`, independent of the number of records the vault holds.** Behaviour
must not change: identical stored trees, verdicts, edges and failures for every input the current
suite covers.

### 1. No whole-vault snapshot per item (Ask 1)

- **Envelope-only work runs from the index.** That covers edge-target existence, scoped-address
  keying and verdict target lookups. Use `listEntries()` or the index directly; no file reads.
- **Layer-1 exact dedup reads only the cohort that can match.** That is: same kind, same scope, live,
  and under `'entity'` granularity the candidate's own entity address. Narrow it by index envelope
  first, then read bodies.
  - A `'content'`-scope kind's cohort is every live record of that kind in the scope, which still
    grows with the vault.
  - Evaluate whether that needs a `{ kind, body }` key index. One that can be built from data
    the store already reads at open and keeps current on write is in scope.
  - If it needs a **new persisted field** or a vault format change, stop and report the design in
    `state.md` instead of building it.
- **The write-time cycle guard checks reachability from the proposed edges over the index's
  adjacency**, i.e. envelope links. It must not enumerate every stored edge. Preserve the scoped
  semantics exactly:
  - a stem shared across scopes is never conflated into one node;
  - `'off'` mode skips the check;
  - every cycle the current guard rejects is still rejected, with an equally informative
    message.
- **Consistency.** The current code reasons over a pre-ingest snapshot. If any check now reads live
  index state, make sure nothing an item writes earlier in the same pass changes a later check's
  answer in a way the snapshot version would not. Enumerate every check-then-write window in
  `result.md`: what each check reads, and what the write after it relies on.
- **Comment.** Delete the "DECLARED, not optimized" comment once it is no longer true.

### 2. One record read is O(1) directory operations (Ask 2)

Resolve a record's file by its path, or hold directory handles for the store's lifetime, so no read
lists a directory. This is independent of sibling count on every `FileTree` backend the store
supports: in-memory, filesystem and the others in `CAPABILITIES.md`.

- **Use what exists first.** Check whether `FileTree`'s path lookup (`getItem` / `getFile`)
  already avoids a listing on each accessor. If an accessor's path lookup itself lists the parent,
  extend that accessor additively in `ts-json-base`; do not work around it in the store.
- **Every caller.** Apply this to every `_readRecord` caller: `put`'s same-id read, `get`, the
  admission cohort, `_materialize`, and host lookups. Also apply it to the delete path in
  `storeFileAccess.ts`.
- **No stale reads.** A cached handle or listing must never serve a stale result. A record written,
  deleted or moved through the store must be seen by the very next read.

### 3. Don't read an admission cohort the policy ignores (Ask 3)

A write policy can declare that it does not use the cohort. LWW, and anything delegating to it,
declares this. `_writeResolved` then reads no siblings. You may break the policy interface if that
is the cleaner shape; update every implementation, including test doubles, repo-wide.

## Measurement

Add `perf/ingestScaling.js`, an on-demand script like `perf/residentMemory.js`, **not** a test.
Model it on the ask's arm A:
- **Setup.** Seed N claims, at about 50 claims per document, one version each. Then ingest a probe
  of 10 fragments × 5 claims, one `ingestItem` per claim.
- **Sizes and trees.** N = 0, 100, 1000 on an in-memory tree and on `FileTree.forFilesystem` over a
  temp directory.
- **Per claim item, report:**
  - mean ms;
  - `getChildren` calls and entries returned;
  - file reads and bytes read.

  Count them with a counting proxy over the accessors.
- **Prediction, stated before you run it:**
  - entries listed and file reads per item are constant within ±20 % from N=100 to N=1000;
  - mean ms grows by less than 2× from N=100 to N=1000, on both trees.

  If it misses, record the miss and its cause rather than moving the threshold.
- **Recording.** Run it on `main` (before) and on the branch (after), and paste both tables into
  `result.md`.

## Tests

- **Behaviour preservation.**
  - The existing suites pass unchanged. If you must edit an assertion, justify it in `result.md`.
  - Add a deterministic equivalence test: ingest the same multi-item sequence into two stores,
    and compare stored trees and results. The sequence includes duplicates, temporal versions,
    cross-scope stems, edges and a rejected cycle.
- **Cycle guard.** Cover:
  - a cycle closed through existing stored edges, several hops deep;
  - a cycle within the proposed edges only;
  - cross-scope stems that must not alias;
  - `'off'` mode.
- **Read path.** Prove a write followed by a read sees the write on each backend, and the same for
  a delete.
- **Call sites.** For anything that moves a behaviour out of a shared helper, add one test per call
  site (TESTING_GUIDELINES § "100% coverage cannot see a predicate that is never called").

## Gate and exit

- Read CODING_STANDARDS § Acceptance criteria; every box applies.
- `rush rebuild` **and** `rush test`, repo-wide, run in the foreground from the worktree root. Log
  to `/home/user/fgv-ingest/../ingest-gate-{rebuild,test}.log` and grade by grep, not exit code.
- `rush change --verify --target-branch origin/main`:
  - `ts-agent-memory` gets a `minor` change file, `BREAKING:`-prefixed if the policy interface
    changes;
  - `ts-json-base` gets a `minor` change file if touched.
- Update `CAPABILITIES.md` and any ingest/store design doc whose cost statements change.
- **Commit your work before you run the gate.**
- Write `state.md` as you go. Finish with `result.md`, covering:
  - what shipped per ask;
  - the before/after tables;
  - the check-then-write windows;
  - anything deferred, with reasoning.
- Do **not** spawn subagents, run `code-reviewer` yourself, open a PR, or push. The orchestrator
  runs the independent review and the PR.
