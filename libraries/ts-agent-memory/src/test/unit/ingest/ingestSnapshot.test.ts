/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

/**
 * The ingest orchestrator reasons over the store's copy-on-write entry snapshot rather than a
 * whole-vault read. These tests pin that the change preserves behaviour (against a reference store
 * whose snapshot IS a whole-vault read), that the cycle guard keeps its semantics while walking only
 * what the proposed edges reach, and that a pass reads no files it does not need.
 */

import '@fgv/ts-utils-jest';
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
  IMemoryDeleteOptions,
  IMemoryEntrySnapshot,
  IMemoryRecord,
  IMemoryRecordSource,
  IMemoryStore,
  IMemoryWriteOptions,
  IScopedMemoryRecord,
  IWritePolicy,
  InMemoryCosineIndex,
  Kind,
  KnowledgeIdentityCodec,
  LinkType,
  LtmIdentityCodec,
  MemoryCapCullPolicy,
  MemoryId,
  MemoryIngestOrchestrator,
  MemoryListSelection,
  MemoryScopeKey,
  MemoryWriteResult,
  ReconcileReport,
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

function open(root: FileTree.IMutableFileTreeDirectoryItem, clock: () => number): FileTreeMemoryStore {
  return FileTreeMemoryStore.create({
    root,
    registry: registry(),
    codecs,
    writePolicies: new Map<Kind, IWritePolicy>([
      [factKind, TemporalVersionedPolicy.create().orThrow()],
      // An 'entity'-granularity kind, so layer-1's per-entity narrowing is exercised.
      [ltmKind, MemoryCapCullPolicy.create({ mutableFields: ['body', 'links'] }).orThrow()]
    ]),
    clock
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

/** What one item extracts and relates: the host stages read it straight off the item. */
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

/**
 * A store whose entry snapshot is built from a whole-vault read taken immediately before each
 * item — what the orchestrator reasoned over before it had a snapshot to ask. Everything else
 * delegates to a real store.
 */
class WholeVaultReadStore implements IMemoryStore {
  private _frozen: EntrySnapshotIndex = EntrySnapshotIndex.create().orThrow();
  private readonly _inner: FileTreeMemoryStore;
  public constructor(inner: FileTreeMemoryStore) {
    this._inner = inner;
  }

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
  public resolveIdentity(kind: Kind, entityId: EntityId): Result<IIdentityCodecResult> {
    return this._inner.resolveIdentity(kind, entityId);
  }
  public resolveRecord(scope: MemoryScopeKey, id: MemoryId): Result<IMemoryRecord<unknown> | undefined> {
    return this._inner.resolveRecord(scope, id);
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

/** Every file under `dir`, path → contents. */
function treeOf(dir: FileTree.IFileTreeDirectoryItem, prefix: string = ''): Map<string, string> {
  const out: Map<string, string> = new Map<string, string>();
  for (const child of dir.getChildren().orThrow()) {
    if (child.type === 'directory') {
      for (const [p, contents] of treeOf(child, `${prefix}${child.name}/`)) {
        out.set(p, contents);
      }
    } else {
      out.set(`${prefix}${child.name}`, child.getRawContents().orThrow());
    }
  }
  return out;
}

/** An item's outcome reduced to what must match: dispositions, ids and edges, or the failure. */
function outcomeOf(result: Result<IIngestItemResult>): unknown {
  return result.isFailure()
    ? { failed: result.message }
    : result.value.records.map((r) => ({
        disposition: r.disposition,
        verdict: r.resolution.verdict,
        id: r.id,
        edges: r.edges.map(
          (e) => `${e.source.scope}/${e.source.id}->${e.edge.target.scope}/${e.edge.target.id}`
        )
      }));
}

/**
 * Duplicates (content- and entity-scoped), temporal versions, a stem shared across scopes, edges
 * (including one redirected onto a collapsed duplicate's target), a cycle through stored edges, a
 * cycle within one item's proposals, and a cross-scope edge a stem-conflating guard would reject.
 */
const SEQUENCE: ReadonlyArray<IIngestItem> = [
  {
    id: 'i1',
    content: {
      candidates: [candidate(noteKind, 'a', 'apple'), candidate(noteKind, 'b', 'banana')],
      edges: [edge(k('a'), k('b'))]
    }
  },
  {
    id: 'i2',
    content: {
      candidates: [candidate(noteKind, 'c', 'apple'), candidate(noteKind, 'd', 'date')],
      edges: [edge(k('d'), k('c')), edge(k('d'), k('a'))]
    }
  },
  { id: 'i3', content: { candidates: [candidate(factKind, 'f1', 'first truth')] } },
  {
    id: 'i4',
    content: { candidates: [candidate(factKind, 'f1', 'second truth'), candidate(factKind, 'f2', 'other')] }
  },
  { id: 'i5', content: { candidates: [candidate(factKind, 'f1', 'second truth')] } },
  {
    id: 'i6',
    content: {
      candidates: [
        candidate(ltmKind, 'shared', 'turn text'),
        candidate(ltmKind, 'other', 'turn text'),
        candidate(noteKind, 'shared', 'note text')
      ],
      edges: [edge(k('shared'), c('other'))]
    }
  },
  {
    id: 'i7',
    content: {
      candidates: [candidate(ltmKind, 'shared', 'turn text revised')],
      edges: [edge(c('shared'), k('shared'))]
    }
  },
  {
    id: 'i8',
    content: { candidates: [candidate(noteKind, 'b', 'banana split')], edges: [edge(k('b'), k('d'))] }
  },
  {
    id: 'i9',
    content: {
      candidates: [candidate(noteKind, 'x', 'ex'), candidate(noteKind, 'y', 'why')],
      edges: [edge(k('x'), k('y')), edge(k('y'), k('x'))]
    }
  },
  {
    id: 'i10',
    content: {
      candidates: [candidate(noteKind, 'e', 'apple'), candidate(noteKind, 'g', 'grape')],
      edges: [edge(k('g'), k('e'))]
    }
  }
];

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

  test('produces the same stored tree and results as reasoning over a whole-vault read', async () => {
    let liveClock: number = 1;
    let readClock: number = 1;
    const liveRoot = newRoot();
    const readRoot = newRoot();
    const live = open(liveRoot.root, () => liveClock++);
    const reference = new WholeVaultReadStore(open(readRoot.root, () => readClock++));
    const liveOrch = scripted(live);
    const readOrch = scripted(reference);

    const outcomes: unknown[] = [];
    for (const item of SEQUENCE) {
      (await reference.readWholeVault()).orThrow();
      const a = outcomeOf(await liveOrch.ingestItem(item));
      const b = outcomeOf(await readOrch.ingestItem(item));
      expect(a).toEqual(b);
      outcomes.push(a);
    }
    expect(treeOf(liveRoot.root)).toEqual(treeOf(readRoot.root));

    // And the outcomes are the ones the sequence was built to produce.
    expect(outcomes[1]).toEqual([
      { disposition: 'deduped', verdict: 'duplicate-of', id: 'a', edges: [] },
      {
        disposition: 'written',
        verdict: 'new',
        id: 'd',
        edges: ['knowledge/d->knowledge/a', 'knowledge/d->knowledge/a']
      }
    ]);
    // Re-ingesting the current version's body is an exact duplicate of that version.
    expect(outcomes[4]).toEqual([
      { disposition: 'deduped', verdict: 'duplicate-of', id: expect.stringMatching(/^f1-v\d+$/), edges: [] }
    ]);
    expect(outcomes[5]).toEqual([
      { disposition: 'written', verdict: 'new', id: 'shared', edges: [] },
      { disposition: 'written', verdict: 'new', id: 'other', edges: [] },
      {
        disposition: 'written',
        verdict: 'new',
        id: 'shared',
        edges: ['knowledge/shared->conversations/other']
      }
    ]);
    expect(outcomes[6]).toEqual([
      {
        disposition: 'written',
        verdict: 'new',
        id: 'shared',
        edges: ['conversations/shared->knowledge/shared']
      }
    ]);
    expect(outcomes[7]).toEqual({
      failed: expect.stringMatching(/'knowledge\/b' -rel-> 'knowledge\/d' would create a cycle/)
    });
    expect(outcomes[8]).toEqual({
      failed: expect.stringMatching(/'knowledge\/y' -rel-> 'knowledge\/x' would create a cycle/)
    });
    expect(outcomes[9]).toEqual([
      { disposition: 'deduped', verdict: 'duplicate-of', id: 'a', edges: [] },
      { disposition: 'written', verdict: 'new', id: 'g', edges: ['knowledge/g->knowledge/a'] }
    ]);
  });

  test('a pass that only plans and is rejected reads and lists nothing', async () => {
    const root = newRoot();
    const store = open(root.root, () => 1);
    const orch = scripted(store);
    for (const item of SEQUENCE.slice(0, 2)) {
      (await orch.ingestItem(item)).orThrow();
    }
    root.reset();
    expect(await orch.ingestItem(SEQUENCE[7])).toFailWith(/would create a cycle/);
    expect(root.counts).toMatchObject({ listings: 0, reads: 0 });
  });
});

describe('ingest cycle guard over the snapshot', () => {
  let store: FileTreeMemoryStore;

  beforeEach(async () => {
    const root = countedRoot('memory');
    store = open(root.root, () => 1);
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
    // knowledge/a -> conversations/a would be a self-loop if the guard keyed on the stem alone.
    expect(
      await scripted(store).ingestItem({
        id: 'cross',
        content: {
          candidates: [candidate(ltmKind, 'a', 'turn a'), candidate(noteKind, 'a', 'a again')],
          edges: [edge(c('a'), k('a')), edge(k('a'), c('zz'))]
        }
      })
    ).toFailWith(/resolves to neither/);
    expect(
      await scripted(store).ingestItem({
        id: 'cross',
        content: { candidates: [candidate(ltmKind, 'a', 'turn a')], edges: [edge(c('a'), k('a'))] }
      })
    ).toSucceed();
  });
});

describe('ingest layer-2 over the snapshot', () => {
  function snapshotStore(
    entries: ReadonlyArray<IIndexedMemoryEntry>,
    resolve: IMemoryStore['resolveRecord']
  ): IMemoryStore {
    const index = EntrySnapshotIndex.create().orThrow();
    index.rebuild(entries.map((entry) => keyedMemoryEntry(entry, 'not apple'))).orThrow();
    const real = open(countedRoot('memory').root, () => 1);
    return Object.assign(Object.create(real) as IMemoryStore, {
      openEntrySnapshot: (): Result<IMemoryEntrySnapshot> => succeed(index.open()),
      resolveRecord: resolve
    });
  }

  const target: IIndexedMemoryEntry = {
    scope: knowledge,
    envelope: {
      id: 'near' as MemoryId,
      entityId: 'near' as EntityId,
      kind: noteKind,
      tags: [],
      links: [],
      created: 0,
      updated: 0,
      seq: 1,
      contentHash: '',
      provenance: { source: 'agent' }
    }
  };

  async function similar(store: IMemoryStore, resolved: string[]): Promise<Result<IIngestItemResult>> {
    const vectorIndex = InMemoryCosineIndex.create().orThrow();
    (await vectorIndex.add(k('near'), Float32Array.from([1, 0]))).orThrow();
    return MemoryIngestOrchestrator.create({
      store,
      registry: registry(),
      codecs,
      classifier: { classify: () => Promise.resolve(succeed({ kind: noteKind })) },
      extractor: { extract: () => Promise.resolve(succeed([candidate(noteKind, 'cand', 'apple')])) },
      relationExtractor: { relate: () => Promise.resolve(succeed([])) },
      vectorIndex,
      embed: () => Promise.resolve(succeed(Float32Array.from([1, 0]))),
      entityResolver: {
        resolve: (__c, hits) => {
          resolved.push(...hits.map((h) => h.target.id));
          return Promise.resolve(succeed({ verdict: 'new' }));
        }
      }
    })
      .orThrow()
      .ingestItem({ id: 'i', content: 'x' });
  }

  test('a hit whose record cannot be read fails the item with the hit named', async () => {
    const store = snapshotStore([target], () => fail('disk fault'));
    expect(await similar(store, [])).toFailWith(/similarity candidate 'knowledge\/near': disk fault/);
  });

  test('a hit whose record has gone since the snapshot is not offered to the resolver', async () => {
    const resolved: string[] = [];
    const store = snapshotStore([target], () => succeed(undefined));
    expect(await similar(store, resolved)).toSucceedAndSatisfy((r: IIngestItemResult) =>
      expect(r.records[0].disposition).toBe('written')
    );
    expect(resolved).toEqual([]);
  });

  test('a hit the snapshot does not hold is not offered to the resolver', async () => {
    const resolved: string[] = [];
    expect(
      await similar(
        snapshotStore([], () => fail('not called')),
        resolved
      )
    ).toSucceed();
    expect(resolved).toEqual([]);
  });
});

describe('ingest layer-1 over the snapshot', () => {
  test("a snapshot entry the orchestrator's codec places in another scope is not in the cohort", async () => {
    // The orchestrator's fact codec puts 'f-other' under facts/entities/f-other, not where this
    // (deliberately inconsistent) snapshot files it, so it cannot deduplicate a candidate there.
    const scope: MemoryScopeKey = 'facts/entities/f1' as MemoryScopeKey;
    const misfiled: IIndexedMemoryEntry = {
      scope,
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
    const real = open(countedRoot('memory').root, () => 1);
    const store: IMemoryStore = Object.assign(Object.create(real) as IMemoryStore, {
      openEntrySnapshot: (): Result<IMemoryEntrySnapshot> => succeed(index.open())
    });
    expect(
      await scripted(store).ingestItem({
        id: 'i',
        content: { candidates: [candidate(factKind, 'f1', 'same body')] }
      })
    ).toSucceedAndSatisfy((r: IIngestItemResult) => expect(r.records[0].resolution.verdict).toBe('new'));
  });
});
