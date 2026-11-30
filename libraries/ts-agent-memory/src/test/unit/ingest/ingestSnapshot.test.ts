/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

/**
 * The ingest orchestrator reasons over the store's copy-on-write entry snapshot rather than a
 * whole-vault read. These tests pin that the change preserves behaviour — against outcomes and
 * stored trees produced by the code it replaced, and against a store whose snapshot IS a whole-vault
 * read — that the cycle guard keeps its semantics while walking only what the proposed edges reach,
 * that a neighbour moved under layer-2 is a conflict rather than a stale judgement, and that a pass
 * reads no files it does not need.
 */

import '@fgv/ts-utils-jest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Converters, Result, fail, succeed } from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';
import {
  BodyConverterRegistry,
  DedupScope,
  EntityId,
  EntrySnapshotIndex,
  FileTreeMemoryStore,
  ICandidateEdge,
  ICandidateRecord,
  IDerivedStateCoverage,
  IEdgeTarget,
  IIdentityCodec,
  IIdentityCodecResult,
  IIndexedMemoryEntry,
  IIngestItem,
  IIngestItemResult,
  IIngestedRecordResult,
  IMemoryDeleteOptions,
  IMemoryEntrySnapshot,
  IMemoryIndex,
  IIndexedMemoryRecord,
  MemoryIndex,
  MemoryIndexPatchOp,
  Tag,
  IMemoryRecord,
  IMemoryRecordSource,
  IMemoryStore,
  IMemoryWriteOptions,
  IScopedMemoryRecord,
  IVectorIndex,
  IWritePolicy,
  InMemoryCosineIndex,
  Kind,
  KnowledgeIdentityCodec,
  LinkType,
  LtmIdentityCodec,
  MemoryCapCullPolicy,
  MemoryEmbedder,
  MemoryId,
  MemoryIngestOrchestrator,
  MemoryListSelection,
  MemoryScopeKey,
  MemoryWriteResult,
  ReconcileReport,
  ResolutionVerdict,
  TemporalIdentityCodec,
  TemporalVersionedPolicy,
  keyedMemoryEntry,
  scanEveryRecord
} from '../../../index';
import { CountedBackend, ICountedRoot, countedRoot } from '../../helpers/countingRoots';

const noteKind: Kind = 'note' as Kind;
const factKind: Kind = 'fact' as Kind;
const ltmKind: Kind = 'ltm' as Kind;
const knowledge: MemoryScopeKey = 'knowledge' as MemoryScopeKey;
const conversations: MemoryScopeKey = 'conversations' as MemoryScopeKey;

const codecs: ReadonlyMap<Kind, IIdentityCodec> = new Map<Kind, IIdentityCodec>([
  [noteKind, new KnowledgeIdentityCodec()],
  [ltmKind, new LtmIdentityCodec()],
  [factKind, TemporalIdentityCodec.create('facts').orThrow()]
]);

function registry(): BodyConverterRegistry {
  const reg = BodyConverterRegistry.create().orThrow();
  for (const kind of [noteKind, factKind, ltmKind]) {
    reg.register(kind, Converters.string);
  }
  return reg;
}

interface IOpenOptions {
  readonly clock?: () => number;
  readonly vectorIndex?: IVectorIndex;
  readonly embed?: MemoryEmbedder;
  readonly codecs?: ReadonlyMap<Kind, IIdentityCodec>;
  readonly index?: IMemoryIndex;
}

/**
 * An injected index that hides every record tagged `hidden` from `entries()` (and implements no
 * `entriesInScope`), as the index-injection suite's does. Not a conforming index — which is the
 * point: whatever it admits is what the ingest snapshot must reason over, as `main`'s did.
 */
class HidingIndex implements IMemoryIndex {
  private readonly _inner: MemoryIndex = MemoryIndex.create().orThrow();
  public rebuild(entries: ReadonlyArray<IIndexedMemoryEntry>): Result<number> {
    return this._inner.rebuild(entries);
  }
  public patch(op: MemoryIndexPatchOp, entry: IIndexedMemoryRecord): Result<IIndexedMemoryRecord> {
    return this._inner.patch(op, entry);
  }
  public entries(): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.entries().filter((e) => !e.envelope.tags.includes('hidden' as Tag));
  }
  public get(target: IEdgeTarget): IIndexedMemoryEntry | undefined {
    return this._inner.get(target);
  }
  public byKind(kind: Kind): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byKind(kind);
  }
  public byTag(tag: Tag): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byTag(tag);
  }
  public byRecency(): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byRecency();
  }
  public byRank(): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byRank();
  }
  public backlinks(target: IEdgeTarget): ReadonlyArray<IEdgeTarget> {
    return this._inner.backlinks(target);
  }
}

/** A faithful index that answers `entries()` in reverse — ordering is not part of the contract. */
class ReversingIndex implements IMemoryIndex {
  private readonly _inner: MemoryIndex = MemoryIndex.create().orThrow();
  public rebuild(entries: ReadonlyArray<IIndexedMemoryEntry>): Result<number> {
    return this._inner.rebuild(entries);
  }
  public patch(op: MemoryIndexPatchOp, entry: IIndexedMemoryRecord): Result<IIndexedMemoryRecord> {
    return this._inner.patch(op, entry);
  }
  public entries(): ReadonlyArray<IIndexedMemoryEntry> {
    return [...this._inner.entries()].reverse();
  }
  public get(target: IEdgeTarget): IIndexedMemoryEntry | undefined {
    return this._inner.get(target);
  }
  public byKind(kind: Kind): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byKind(kind);
  }
  public byTag(tag: Tag): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byTag(tag);
  }
  public byRecency(): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byRecency();
  }
  public byRank(): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.byRank();
  }
  public backlinks(target: IEdgeTarget): ReadonlyArray<IEdgeTarget> {
    return this._inner.backlinks(target);
  }
}

function open(root: FileTree.IMutableFileTreeDirectoryItem, options: IOpenOptions = {}): FileTreeMemoryStore {
  return FileTreeMemoryStore.create({
    root,
    registry: registry(),
    codecs: options.codecs ?? codecs,
    writePolicies: new Map<Kind, IWritePolicy>([
      [factKind, TemporalVersionedPolicy.create().orThrow()],
      // An 'entity'-granularity kind, so layer-1's per-entity narrowing is exercised.
      [ltmKind, MemoryCapCullPolicy.create({ mutableFields: ['body', 'links'] }).orThrow()]
    ]),
    clock: options.clock ?? ((): number => 1),
    vectorIndex: options.vectorIndex,
    embed: options.embed,
    index: options.index
  }).orThrow();
}

function at(scope: MemoryScopeKey, id: string): IEdgeTarget {
  return { scope, id: id as MemoryId };
}
const k = (id: string): IEdgeTarget => at(knowledge, id);
const c = (id: string): IEdgeTarget => at(conversations, id);

function candidate(
  kind: Kind,
  entityId: string,
  body: string,
  links: ReadonlyArray<IEdgeTarget> = []
): ICandidateRecord {
  return {
    envelope: {
      entityId: entityId as EntityId,
      kind,
      tags: [],
      links: links.map((target) => ({ type: 'seeded' as LinkType, target })),
      provenance: { source: 'agent' }
    },
    body
  };
}

function edge(source: IEdgeTarget, target: IEdgeTarget): ICandidateEdge {
  return { source, edge: { type: 'rel' as LinkType, target } };
}

/** What one hand-written item extracts and relates: the host stages read it straight off the item. */
interface IScript {
  readonly candidates: ReadonlyArray<ICandidateRecord>;
  readonly edges?: ReadonlyArray<ICandidateEdge>;
}

function scripted(store: IMemoryStore, cycleGuard: 'reject' | 'off' = 'reject'): MemoryIngestOrchestrator {
  const script = (item: IIngestItem): IScript => item.content as IScript;
  return MemoryIngestOrchestrator.create({
    store,
    registry: registry(),
    codecs,
    classifier: {
      classify: (item) => Promise.resolve(succeed({ kind: script(item).candidates[0].envelope.kind }))
    },
    extractor: { extract: (item) => Promise.resolve(succeed(script(item).candidates)) },
    relationExtractor: { relate: (ctx) => Promise.resolve(succeed(script(ctx.item).edges ?? [])) },
    cycleGuard
  }).orThrow();
}

/** An `IMemoryStore` that delegates to a real store except where a test overrides a member. */
class DelegatingStore implements IMemoryStore {
  protected readonly _inner: FileTreeMemoryStore;
  private readonly _overrides: Partial<Pick<IMemoryStore, 'openEntrySnapshot' | 'resolveRecord'>>;
  public constructor(
    inner: FileTreeMemoryStore,
    overrides: Partial<Pick<IMemoryStore, 'openEntrySnapshot' | 'resolveRecord'>> = {}
  ) {
    this._inner = inner;
    this._overrides = overrides;
  }
  public openEntrySnapshot(): Result<IMemoryEntrySnapshot> {
    return this._overrides.openEntrySnapshot?.() ?? this._inner.openEntrySnapshot();
  }
  public resolveRecord(scope: MemoryScopeKey, id: MemoryId): Result<IMemoryRecord<unknown> | undefined> {
    return this._overrides.resolveRecord?.(scope, id) ?? this._inner.resolveRecord(scope, id);
  }
  public resolveIdentity(kind: Kind, entityId: EntityId): Result<IIdentityCodecResult> {
    return this._inner.resolveIdentity(kind, entityId);
  }
  public get(kind: Kind, entityId: EntityId): Promise<Result<IMemoryRecord<unknown> | undefined>> {
    return this._inner.get(kind, entityId);
  }
  public getById(scope: MemoryScopeKey, id: MemoryId): Promise<Result<IMemoryRecord<unknown> | undefined>> {
    return this._inner.getById(scope, id);
  }
  public list(selection: MemoryListSelection): Promise<Result<ReadonlyArray<IMemoryRecord<unknown>>>> {
    return this._inner.list(selection);
  }
  public coverage(): Promise<Result<IDerivedStateCoverage>> {
    return this._inner.coverage();
  }
  public listEntries(): Promise<Result<ReadonlyArray<IIndexedMemoryEntry>>> {
    return this._inner.listEntries();
  }
  public listScoped(): Promise<Result<ReadonlyArray<IScopedMemoryRecord>>> {
    return this._inner.listScoped();
  }
  public asRecordSource(): IMemoryRecordSource {
    return this._inner.asRecordSource();
  }
  public dedupScopeFor(kind: Kind): DedupScope {
    return this._inner.dedupScopeFor(kind);
  }
  public embedsKind(kind: Kind): boolean {
    return this._inner.embedsKind(kind);
  }
  public put(
    record: IMemoryRecord<unknown>,
    options?: IMemoryWriteOptions
  ): Promise<MemoryWriteResult<IMemoryRecord<unknown>>> {
    return this._inner.put(record, options);
  }
  public reconcile(kind: Kind, artifact: 'rank'): Promise<Result<ReconcileReport>> {
    return this._inner.reconcile(kind, artifact);
  }
  public delete(
    kind: Kind,
    entityId: EntityId,
    options?: IMemoryDeleteOptions
  ): Promise<MemoryWriteResult<MemoryId>> {
    return this._inner.delete(kind, entityId, options);
  }
}

/**
 * A store whose entry snapshot is built from a whole-vault read taken immediately before each item —
 * the data the orchestrator reasoned over before it had a snapshot to ask.
 */
class WholeVaultReadStore extends DelegatingStore {
  private _frozen: EntrySnapshotIndex = EntrySnapshotIndex.create().orThrow();

  /** Re-read every record and freeze the result as the next item's snapshot. */
  public async readWholeVault(): Promise<Result<number>> {
    return (await this._inner.list(scanEveryRecord())).onSuccess((records) => {
      const index: EntrySnapshotIndex = EntrySnapshotIndex.create().orThrow();
      this._frozen = index;
      return index.rebuild(
        records.map((record) => {
          // The store's scope invariant: a record lives where its codec places it.
          const scope: MemoryScopeKey = this._inner
            .resolveIdentity(record.envelope.kind, record.envelope.entityId)
            .orThrow().scope;
          return keyedMemoryEntry({ scope, envelope: record.envelope }, record.body);
        })
      );
    });
  }

  public openEntrySnapshot(): Result<IMemoryEntrySnapshot> {
    return succeed(this._frozen.open());
  }
}

// ---- The replayed sequence --------------------------------------------------------------------

type Address = readonly [string, string];

interface ISequenceItem {
  readonly id: string;
  readonly candidates: ReadonlyArray<readonly [string, string, string]>;
  readonly edges?: ReadonlyArray<readonly [Address, Address]>;
  readonly resolve?: { readonly verdict: 'merge-into' | 'supersede'; readonly target: Address };
}

interface ISequence {
  readonly vectors: Record<string, ReadonlyArray<number>>;
  readonly defaultVector: ReadonlyArray<number>;
  readonly items: ReadonlyArray<ISequenceItem>;
}

interface IReplayed {
  readonly outcomes: ReadonlyArray<unknown>;
  readonly tree: Record<string, string>;
}

// Fixtures live beside the sources; the compiled test runs from `lib/test/...`.
const FIXTURES: string = path.resolve(__dirname, '../../../../src/test/unit/ingest/fixtures');
const SEQUENCE: ISequence = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'snapshotSequence.json'), 'utf8'));
/** Produced on origin/main at bdc629ed1 by `replay-sequence.js` (in the stream's task directory). */
const ON_MAIN: IReplayed = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, 'snapshotSequence.main.json'), 'utf8')
);

const target = ([scope, id]: Address): IEdgeTarget => at(scope as MemoryScopeKey, id);
const vectorOf = (body: unknown): Float32Array =>
  Float32Array.from(SEQUENCE.vectors[String(body)] ?? SEQUENCE.defaultVector);
const embedder: MemoryEmbedder = (record) => Promise.resolve(succeed(vectorOf(record.body)));

/** Every file under `dir`, path → first 16 hex chars of the sha256 of its contents. */
function treeOf(dir: FileTree.IFileTreeDirectoryItem, prefix: string = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const child of dir.getChildren().orThrow()) {
    if (child.type === 'directory') {
      Object.assign(out, treeOf(child, `${prefix}${child.name}/`));
    } else {
      out[`${prefix}${child.name}`] = crypto
        .createHash('sha256')
        .update(child.getRawContents().orThrow())
        .digest('hex')
        .slice(0, 16);
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** An item's outcome reduced to what must match: dispositions, verdicts, ids and edges, or the failure. */
function outcomeOf(result: Result<IIngestItemResult>): unknown {
  return result.isFailure()
    ? { failed: result.message }
    : result.value.records.map((r: IIngestedRecordResult) => ({
        disposition: r.disposition,
        verdict: r.resolution?.verdict,
        id: r.id,
        edges: r.edges.map(
          (e) => `${e.source.scope}/${e.source.id}->${e.edge.target.scope}/${e.edge.target.id}`
        )
      }));
}

/** The replayed sequence's host stages, exactly as `replay-sequence.js` wires them. */
/** The item being replayed, which the resolver consults (not the first item whose tuple matches). */
interface IActiveItem {
  item?: ISequenceItem;
}

function replayOrchestrator(
  store: IMemoryStore,
  vectorIndex: IVectorIndex,
  active: IActiveItem
): MemoryIngestOrchestrator {
  const script = (item: IIngestItem): ISequenceItem =>
    SEQUENCE.items.find((i) => i.id === item.id) as ISequenceItem;
  return MemoryIngestOrchestrator.create({
    store,
    registry: registry(),
    codecs,
    vectorIndex,
    embed: embedder,
    classifier: {
      classify: (item) => Promise.resolve(succeed({ kind: script(item).candidates[0][0] as Kind }))
    },
    extractor: {
      extract: (item) =>
        Promise.resolve(
          succeed(script(item).candidates.map(([kind, id, body]) => candidate(kind as Kind, id, body)))
        )
    },
    relationExtractor: {
      relate: (ctx) =>
        Promise.resolve(succeed((script(ctx.item).edges ?? []).map(([s, t]) => edge(target(s), target(t)))))
    },
    entityResolver: {
      resolve: (cand, hits) => {
        const want = active.item?.resolve;
        const named: boolean =
          want !== undefined &&
          hits.some((h) => h.target.scope === want.target[0] && h.target.id === want.target[1]);
        const verdict: ResolutionVerdict =
          want !== undefined && named
            ? { verdict: want.verdict, target: target(want.target) }
            : { verdict: 'new' };
        return Promise.resolve(succeed(verdict));
      }
    }
  }).orThrow();
}

describe.each<CountedBackend>(['memory', 'fs'])('ingest over an entry snapshot (%s)', (backend) => {
  const roots: ICountedRoot[] = [];
  afterEach(() => {
    roots.splice(0).forEach((r) => r.cleanup());
  });
  function newRoot(): ICountedRoot {
    const r = countedRoot(backend);
    roots.push(r);
    return r;
  }
  function counter(): () => number {
    let next: number = 1;
    return () => next++;
  }

  test('produces the outcomes and the stored tree the pre-snapshot code produced on main', async () => {
    const root = newRoot();
    const vectorIndex = InMemoryCosineIndex.create().orThrow();
    const store = open(root.root, { clock: counter(), vectorIndex, embed: embedder });
    const active: IActiveItem = {};
    const orch = replayOrchestrator(store, vectorIndex, active);
    const outcomes: unknown[] = [];
    for (const item of SEQUENCE.items) {
      active.item = item;
      outcomes.push(outcomeOf(await orch.ingestItem({ id: item.id, content: item.id })));
    }
    expect(outcomes).toEqual(ON_MAIN.outcomes);
    expect(treeOf(root.root)).toEqual(ON_MAIN.tree);
  });

  test('agrees with a store whose snapshot is a whole-vault read, item by item', async () => {
    const liveRoot = newRoot();
    const readRoot = newRoot();
    const liveVectors = InMemoryCosineIndex.create().orThrow();
    const readVectors = InMemoryCosineIndex.create().orThrow();
    const live = open(liveRoot.root, { clock: counter(), vectorIndex: liveVectors, embed: embedder });
    const reference = new WholeVaultReadStore(
      open(readRoot.root, { clock: counter(), vectorIndex: readVectors, embed: embedder })
    );
    const active: IActiveItem = {};
    const liveOrch = replayOrchestrator(live, liveVectors, active);
    const readOrch = replayOrchestrator(reference, readVectors, active);
    for (const item of SEQUENCE.items) {
      active.item = item;
      (await reference.readWholeVault()).orThrow();
      expect(outcomeOf(await liveOrch.ingestItem({ id: item.id, content: item.id }))).toEqual(
        outcomeOf(await readOrch.ingestItem({ id: item.id, content: item.id }))
      );
    }
    expect(treeOf(liveRoot.root)).toEqual(treeOf(readRoot.root));
  });

  test('a pass that only plans and is rejected reads and lists nothing', async () => {
    const root = newRoot();
    const store = open(root.root);
    const orch = scripted(store);
    (
      await orch.ingestItem({
        id: 'seed',
        content: { candidates: [candidate(noteKind, 'a', 'apple')], edges: [] }
      })
    ).orThrow();
    (
      await orch.ingestItem({
        id: 'seed2',
        content: { candidates: [candidate(noteKind, 'b', 'banana')], edges: [edge(k('b'), k('a'))] }
      })
    ).orThrow();
    root.reset();
    expect(
      await orch.ingestItem({
        id: 'close',
        content: { candidates: [candidate(noteKind, 'a', 'apple 2')], edges: [edge(k('a'), k('b'))] }
      })
    ).toFailWith(/would create a cycle/);
    expect(root.counts).toMatchObject({ listings: 0, reads: 0 });
  });
});

describe('ingest cycle guard over the snapshot', () => {
  let store: FileTreeMemoryStore;

  beforeEach(async () => {
    store = open(countedRoot('memory').root);
    // a -> b -> c -> d, as the records' own stored links.
    const orch = scripted(store);
    for (const [id, to] of [
      ['d', undefined],
      ['c', 'd'],
      ['b', 'c'],
      ['a', 'b']
    ] as const) {
      const links: ReadonlyArray<IEdgeTarget> = to === undefined ? [] : [k(to)];
      (
        await orch.ingestItem({ id, content: { candidates: [candidate(noteKind, id, `${id} body`, links)] } })
      ).orThrow();
    }
  });

  test('rejects a cycle closed through stored edges several hops deep', async () => {
    expect(
      await scripted(store).ingestItem({
        id: 'close',
        content: { candidates: [candidate(noteKind, 'd', 'd revised')], edges: [edge(k('d'), k('a'))] }
      })
    ).toFailWith(
      /ingest 'close': ingest cycle guard: edge 'knowledge\/d' -rel-> 'knowledge\/a' would create a cycle/
    );
  });

  test('rejects a cycle within one item’s proposals only', async () => {
    expect(
      await scripted(store).ingestItem({
        id: 'pair',
        content: {
          candidates: [candidate(noteKind, 'x', 'ex'), candidate(noteKind, 'y', 'why')],
          edges: [edge(k('x'), k('y')), edge(k('y'), k('x'))]
        }
      })
    ).toFailWith(/'knowledge\/y' -rel-> 'knowledge\/x' would create a cycle/);
  });

  test('accepts an edge off the end of the chain', async () => {
    expect(
      await scripted(store).ingestItem({
        id: 'extend',
        content: { candidates: [candidate(noteKind, 'e', 'e body')], edges: [edge(k('e'), k('a'))] }
      })
    ).toSucceed();
  });

  test("'off' mode admits the cycle", async () => {
    expect(
      await scripted(store, 'off').ingestItem({
        id: 'close',
        content: { candidates: [candidate(noteKind, 'd', 'd revised')], edges: [edge(k('d'), k('a'))] }
      })
    ).toSucceed();
  });

  test('a self-loop is rejected', async () => {
    expect(
      await scripted(store).ingestItem({
        id: 'loop',
        content: { candidates: [candidate(noteKind, 'e', 'e body')], edges: [edge(k('e'), k('e'))] }
      })
    ).toFailWith(/is a self-loop/);
  });

  test('a stem shared across scopes is two nodes, not one', async () => {
    // conversations/a -> knowledge/a would be a self-loop if the guard keyed on the stem alone.
    expect(
      await scripted(store).ingestItem({
        id: 'cross',
        content: { candidates: [candidate(ltmKind, 'a', 'turn a')], edges: [edge(c('a'), k('a'))] }
      })
    ).toSucceed();
  });
});

describe('ingest layer-2 over the snapshot', () => {
  const near: IEdgeTarget = k('near');
  const vector = (body: unknown): Float32Array =>
    Float32Array.from(String(body).startsWith('apple') ? [1, 0] : [0, 1]);
  const embed: MemoryEmbedder = (record) => Promise.resolve(succeed(vector(record.body)));

  interface ILayer2Fixture {
    readonly real: FileTreeMemoryStore;
    readonly vectorIndex: InMemoryCosineIndex;
    readonly nearSeq: number;
    readonly nearRecord: IMemoryRecord<unknown>;
  }

  /**
   * A store holding the neighbour `near`. With `staleVectors`, the vector index is one the store
   * does not maintain, so it keeps returning `near` after the store deletes it.
   */
  async function fixture(staleVectors: boolean = false): Promise<ILayer2Fixture> {
    const vectorIndex = InMemoryCosineIndex.create().orThrow();
    const real = open(
      countedRoot('memory').root,
      staleVectors ? {} : { clock: (): number => 1, vectorIndex, embed }
    );
    if (staleVectors) {
      (await vectorIndex.add(near, vector('apple pie'))).orThrow();
    }
    const seeded = (
      await scripted(real).ingestItem({
        id: 's',
        content: { candidates: [candidate(noteKind, 'near', 'apple pie')] }
      })
    ).orThrow();
    const stored: IMemoryRecord<unknown> | undefined = seeded.records[0].record;
    if (stored === undefined) {
      throw new Error('fixture: the neighbour was not written');
    }
    return { real, vectorIndex, nearSeq: stored.envelope.seq, nearRecord: stored };
  }

  function layer2(
    store: IMemoryStore,
    vectorIndex: IVectorIndex,
    candidates: ReadonlyArray<ICandidateRecord>,
    resolve: (hits: ReadonlyArray<IEdgeTarget>) => Promise<ResolutionVerdict>,
    edges: ReadonlyArray<ICandidateEdge> = []
  ): Promise<Result<IIngestItemResult>> {
    return MemoryIngestOrchestrator.create({
      store,
      registry: registry(),
      codecs,
      classifier: { classify: () => Promise.resolve(succeed({ kind: noteKind })) },
      extractor: { extract: () => Promise.resolve(succeed(candidates)) },
      relationExtractor: { relate: () => Promise.resolve(succeed(edges)) },
      vectorIndex,
      embed,
      entityResolver: {
        resolve: async (__c, hits) => succeed(await resolve(hits.map((h) => h.target)))
      }
    })
      .orThrow()
      .ingestItem({ id: 'i', content: 'x' });
  }

  test('a neighbour a host hook rewrote is a conflict for a later candidate, and is not shown', async () => {
    const { real, vectorIndex, nearSeq, nearRecord } = await fixture();
    let calls: number = 0;
    let movedTo: number = 0;
    const result = await layer2(
      real,
      vectorIndex,
      [candidate(noteKind, 'cand-a', 'apple tart'), candidate(noteKind, 'cand-b', 'apple crumble')],
      async (hits) => {
        calls++;
        expect(hits).toEqual([near]);
        // The first candidate's resolver rewrites the neighbour inside this same item.
        movedTo = (await real.put({ envelope: nearRecord.envelope, body: 'apple pie, revised' })).orThrow()
          .envelope.seq;
        return { verdict: 'new' };
      }
    );
    expect(result).toSucceedAndSatisfy((r: IIngestItemResult) => {
      expect(r.records[0]).toMatchObject({ disposition: 'written', id: 'cand-a' });
      // The candidate's own id, never the neighbour's; the neighbour is named scope-qualified.
      expect(r.records[1].id).toBe('cand-b');
      expect(r.records[1].disposition).toBe('conflict');
      expect(r.records[1].conflict).toEqual({
        code: 'conflict',
        cause: 'neighbour-moved',
        neighbour: near,
        expected: nearSeq,
        current: movedTo
      });
      // No verdict was reached, so none is reported.
      expect(r.records[1].resolution).toBeUndefined();
      expect('resolution' in r.records[1]).toBe(false);
      expect(r.records[1].record).toBeUndefined();
    });
    expect(calls).toBe(1);
    expect(await real.get(noteKind, 'cand-b' as EntityId)).toSucceedWith(undefined);
  });

  test('a conflicted candidate sharing an address with a written one carries none of its edges', async () => {
    const { real, vectorIndex, nearRecord } = await fixture();
    const shared: IEdgeTarget = k('shared');
    const result = await layer2(
      real,
      vectorIndex,
      [candidate(noteKind, 'shared', 'apple tart'), candidate(noteKind, 'shared', 'apple crumble')],
      async () => {
        (await real.put({ envelope: nearRecord.envelope, body: 'apple pie, revised' })).orThrow();
        return { verdict: 'new' };
      },
      [edge(shared, near)]
    );
    expect(result).toSucceedAndSatisfy((r: IIngestItemResult) => {
      expect(r.records.map((x) => x.disposition)).toEqual(['written', 'conflict']);
      expect(r.records[0].edges).toEqual([edge(shared, near)]);
      expect(r.records[1].edges).toEqual([]);
    });
  });

  test('a neighbour a host hook deleted is a conflict for a later candidate', async () => {
    const { real, vectorIndex, nearSeq } = await fixture(true);
    let calls: number = 0;
    const result = await layer2(
      real,
      vectorIndex,
      [candidate(noteKind, 'cand-a', 'apple tart'), candidate(noteKind, 'cand-b', 'apple crumble')],
      async () => {
        calls++;
        (await real.delete(noteKind, 'near' as EntityId)).orThrow();
        return { verdict: 'new' };
      }
    );
    expect(result).toSucceedAndSatisfy((r: IIngestItemResult) => {
      expect(r.records.map((x) => x.disposition)).toEqual(['written', 'conflict']);
      expect(r.records[1]).toMatchObject({ id: 'cand-b', disposition: 'conflict' });
      expect(r.records[1].resolution).toBeUndefined();
      expect(r.records[1].conflict).toEqual({
        code: 'conflict',
        cause: 'neighbour-moved',
        neighbour: near,
        expected: nearSeq,
        current: 'absent'
      });
    });
    expect(calls).toBe(1);
  });

  test('a neighbour whose record cannot be read fails the item with the neighbour named', async () => {
    const { real, vectorIndex } = await fixture();
    const store = new DelegatingStore(real, { resolveRecord: () => fail('disk fault') });
    expect(
      await layer2(store, vectorIndex, [candidate(noteKind, 'cand', 'apple tart')], async () => ({
        verdict: 'new'
      }))
    ).toFailWith(/similarity candidate 'knowledge\/near': disk fault/);
  });

  test('a hit the snapshot does not hold is not offered to the resolver', async () => {
    const { real, vectorIndex } = await fixture();
    const empty = EntrySnapshotIndex.create().orThrow();
    const store = new DelegatingStore(real, { openEntrySnapshot: () => succeed(empty.open()) });
    let calls: number = 0;
    expect(
      await layer2(store, vectorIndex, [candidate(noteKind, 'cand', 'apple tart')], async () => {
        calls++;
        return { verdict: 'new' };
      })
    ).toSucceed();
    expect(calls).toBe(0);
  });
});

describe('ingest codec agreement with the store', () => {
  test('a candidate the orchestrator and the store place in different scopes fails loudly', async () => {
    // The store files notes as conversations; the orchestrator's codec says knowledge.
    const store = open(countedRoot('memory').root, {
      codecs: new Map<Kind, IIdentityCodec>([[noteKind, new LtmIdentityCodec()]])
    });
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(noteKind, 'a', 'apple')] }
      })
    ).toFailWith(
      /ingest 'i': codec for kind 'note' places 'a' in scope 'knowledge', but the store places it in 'conversations'/
    );
  });

  test("a snapshot entry the orchestrator's codec places in another scope is not in the cohort", async () => {
    // A deliberately inconsistent snapshot: it files 'f-other' under f1's entity scope, where the
    // orchestrator's codec would never put it, so it cannot deduplicate a candidate there.
    const misfiled: IIndexedMemoryEntry = {
      scope: 'facts/entities/f1' as MemoryScopeKey,
      envelope: {
        id: 'v1' as MemoryId,
        entityId: 'f-other' as EntityId,
        kind: factKind,
        tags: [],
        links: [],
        created: 0,
        updated: 0,
        seq: 1,
        contentHash: '',
        provenance: { source: 'agent' },
        temporal: { valid_at: 0, invalid_at: null }
      }
    };
    const index = EntrySnapshotIndex.create().orThrow();
    index.rebuild([keyedMemoryEntry(misfiled, 'same body')]).orThrow();
    const store = new DelegatingStore(open(countedRoot('memory').root), {
      openEntrySnapshot: () => succeed(index.open())
    });
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(factKind, 'f1', 'same body')] }
      })
    ).toSucceedAndSatisfy((r: IIngestItemResult) => expect(r.records[0].resolution?.verdict).toBe('new'));
  });
});

describe('ingest snapshot under an injected index', () => {
  function hidden(id: string, body: string): IMemoryRecord<unknown> {
    return {
      envelope: {
        id: id as MemoryId,
        entityId: id as EntityId,
        kind: noteKind,
        tags: ['hidden' as Tag],
        links: [],
        created: 0,
        updated: 0,
        seq: 0,
        contentHash: '',
        provenance: { source: 'agent' }
      },
      body
    };
  }

  // On main the snapshot was `list(scanEveryRecord())`, which selects from the index's `entries()`,
  // so a record the index hides was invisible to dedup and to the edge graph.
  test('a record the index hid at open is neither a duplicate nor an edge target', async () => {
    const root = countedRoot('memory');
    const seeder = open(root.root);
    (await seeder.put(hidden('secret', 'apple'))).orThrow();
    seeder.dispose();
    const store = open(root.root, { index: new HidingIndex() });
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(noteKind, 'cand', 'apple')] }
      })
    ).toSucceedAndSatisfy((r: IIngestItemResult) =>
      expect(r.records[0]).toMatchObject({ disposition: 'written', resolution: { verdict: 'new' } })
    );
    expect(
      await scripted(store).ingestItem({
        id: 'j',
        content: {
          candidates: [candidate(noteKind, 'linker', 'pear')],
          edges: [edge(k('linker'), k('secret'))]
        }
      })
    ).toFailWith(/edge target 'knowledge\/secret' resolves to neither/);
  });

  // On main the snapshot was `list(scanEveryRecord())`, in the index's `entries()` order, so the
  // first of two equal-body records was the first the index named.
  test("equal-body duplicates resolve to the first record in the injected index's order", async () => {
    const plain = (id: string, body: string): IMemoryRecord<unknown> => ({
      ...hidden(id, body),
      envelope: { ...hidden(id, body).envelope, tags: [] }
    });
    const root = countedRoot('memory');
    const seeder = open(root.root);
    (await seeder.put(plain('a', 'apple'))).orThrow();
    (await seeder.put(plain('b', 'pear'))).orThrow();
    seeder.dispose();
    // Give 'b' the body of 'a' behind the store's back: its own write path would collapse the two.
    const file = root.root
      .getChildren()
      .orThrow()
      .find((c): c is FileTree.IFileTreeDirectoryItem => c.type === 'directory' && c.name === 'knowledge')
      ?.getChildren()
      .orThrow()
      .find((c): c is FileTree.IFileTreeFileItem => c.type === 'file' && c.name === 'b.md');
    if (file === undefined || !FileTree.isMutableFileItem(file)) {
      throw new Error('expected a mutable record file for b');
    }
    file.setRawContents(file.getRawContents().orThrow().replace('pear', 'apple')).orThrow();

    const store = open(root.root, { index: new ReversingIndex() });
    const first: string = (await store.listEntries()).orThrow()[0].envelope.id;
    expect(first).toBe('b');
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(noteKind, 'cand', 'apple')] }
      })
    ).toSucceedAndSatisfy((r: IIngestItemResult) =>
      expect(r.records[0].resolution).toEqual({ verdict: 'duplicate-of', target: k(first) })
    );
  });

  test('a record the index hides when written after open is neither a duplicate nor an edge target', async () => {
    const store = open(countedRoot('memory').root, { index: new HidingIndex() });
    (await store.put(hidden('secret', 'apple'))).orThrow();
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(noteKind, 'cand', 'apple')] }
      })
    ).toSucceedAndSatisfy((r: IIngestItemResult) =>
      expect(r.records[0]).toMatchObject({ disposition: 'written', resolution: { verdict: 'new' } })
    );
    expect(
      await scripted(store).ingestItem({
        id: 'j',
        content: {
          candidates: [candidate(noteKind, 'linker', 'pear')],
          edges: [edge(k('linker'), k('secret'))]
        }
      })
    ).toFailWith(/edge target 'knowledge\/secret' resolves to neither/);
  });
});

describe('ingest verdict targets the orchestrator codec refuses', () => {
  const knowledgeCodec = new KnowledgeIdentityCodec();
  /** Places notes as KnowledgeIdentityCodec does, but refuses the entity id 'bad'. */
  const refusing: IIdentityCodec = {
    encode: (id: EntityId) => (id === 'bad' ? fail(`codec refuses '${id}'`) : knowledgeCodec.encode(id)),
    decode: (scope, stem) => knowledgeCodec.decode(scope, stem),
    verifyRoundTrip: (scope, stem) => knowledgeCodec.verifyRoundTrip(scope, stem)
  };
  const vector = (): Float32Array => Float32Array.from([1, 0]);

  async function ingestWith(verdict: 'duplicate-of' | 'supersede'): Promise<Result<IIngestItemResult>> {
    const vectorIndex = InMemoryCosineIndex.create().orThrow();
    const embed: MemoryEmbedder = () => Promise.resolve(succeed(vector()));
    const store = open(countedRoot('memory').root, { vectorIndex, embed });
    (
      await scripted(store).ingestItem({
        id: 's',
        content: { candidates: [candidate(noteKind, 'bad', 'apple pie')] }
      })
    ).orThrow();
    return MemoryIngestOrchestrator.create({
      store,
      registry: registry(),
      codecs: new Map<Kind, IIdentityCodec>([[noteKind, refusing]]),
      classifier: { classify: () => Promise.resolve(succeed({ kind: noteKind })) },
      extractor: { extract: () => Promise.resolve(succeed([candidate(noteKind, 'cand', 'apple tart')])) },
      relationExtractor: { relate: () => Promise.resolve(succeed([])) },
      vectorIndex,
      embed,
      entityResolver: { resolve: () => Promise.resolve(succeed({ verdict, target: k('bad') })) }
    })
      .orThrow()
      .ingestItem({ id: 'i', content: 'x' });
  }

  // On main every item scoped every stored record through the orchestrator's codecs, so a refused
  // id failed the item before any verdict was acted on.
  test('a duplicate-of naming a record whose id the codec refuses fails the item', async () => {
    expect(await ingestWith('duplicate-of')).toFailWith(
      /ingest 'i': duplicate-of target 'knowledge\/bad': .*codec refuses 'bad'/
    );
  });

  test('a supersede naming a record whose id the codec refuses fails the item', async () => {
    expect(await ingestWith('supersede')).toFailWith(
      /ingest 'i': supersede target 'knowledge\/bad': .*codec refuses 'bad'/
    );
  });
});
