/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import '@fgv/ts-utils-jest';
import { Converters, Result, fail, succeed } from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';
import {
  BodyConverterRegistry,
  EntityId,
  FileTreeMemoryStore,
  ICandidateRecord,
  IEdgeTarget,
  IEntityResolutionCandidate,
  IEntityResolver,
  IFactExtractor,
  IIdentityCodec,
  IIdentityCodecResult,
  IIngestItem,
  IIngestItemResult,
  IIngestWriteExpectation,
  IMemoryClassifier,
  IMemoryRecord,
  ITemporalIdentityCodec,
  ITemporalVersionAddress,
  IWritePolicy,
  InMemoryCosineIndex,
  Kind,
  KnowledgeIdentityCodec,
  MemoryEmbedder,
  MemoryId,
  MemoryIngestOrchestrator,
  MemoryScopeKey,
  MemoryWriteExpectation,
  MtmIdentityCodec,
  ResolutionVerdict,
  Tag,
  TemporalIdentityCodec,
  TemporalVersionedPolicy
} from '../../../index';

// Preconditions on an ingest item (`IIngestItem.expected`): every stage-6 write to a guarded address
// is a conditional `put`, checked under the store's write lock.

const noteKind: Kind = 'note' as Kind;
const factKind: Kind = 'fact' as Kind;
const turnKind: Kind = 'turn' as Kind;

const codecs: ReadonlyMap<Kind, IIdentityCodec> = new Map<Kind, IIdentityCodec>([
  [noteKind, new KnowledgeIdentityCodec()],
  [factKind, TemporalIdentityCodec.create('facts').orThrow()],
  [turnKind, new MtmIdentityCodec()]
]);
const policies: ReadonlyMap<Kind, IWritePolicy> = new Map<Kind, IWritePolicy>([
  [factKind, TemporalVersionedPolicy.create().orThrow()]
]);

function registry(): BodyConverterRegistry {
  const reg = BodyConverterRegistry.create().orThrow();
  reg.register(noteKind, Converters.string);
  reg.register(factKind, Converters.string);
  reg.register(turnKind, Converters.string);
  return reg;
}

const VECTORS: ReadonlyMap<string, ReadonlyArray<number>> = new Map<string, ReadonlyArray<number>>([
  ['apple pie', [1, 0, 0]],
  ['apple pie, rewritten', [1, 0, 0]],
  ['apple tart', [0.99, 0.14, 0]],
  ['banana bread', [0, 1, 0]]
]);
const embed: MemoryEmbedder = (record) =>
  Promise.resolve(succeed(Float32Array.from(VECTORS.get(record.body as string) ?? [0, 0, 1])));

interface IHarness {
  readonly store: FileTreeMemoryStore;
  readonly vectorIndex: InMemoryCosineIndex;
}

function harness(): IHarness {
  const root = FileTree.inMemory([], { mutable: true }).orThrow().getDirectory('/').orThrow();
  if (!FileTree.isMutableDirectoryItem(root)) {
    throw new Error('expected a mutable root directory');
  }
  const vectorIndex = InMemoryCosineIndex.create().orThrow();
  const store = FileTreeMemoryStore.create({
    root,
    registry: registry(),
    codecs,
    writePolicies: policies,
    clock: () => 1000,
    vectorIndex,
    embed
  }).orThrow();
  return { store, vectorIndex };
}

function record(kind: Kind, id: string, body: string, memoryId: string = id): IMemoryRecord<unknown> {
  return {
    envelope: {
      id: memoryId as MemoryId,
      entityId: id as EntityId,
      kind,
      tags: [] as ReadonlyArray<Tag>,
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

async function put(
  store: FileTreeMemoryStore,
  kind: Kind,
  id: string,
  body: string,
  memoryId: string = id
): Promise<number> {
  return (await store.put(record(kind, id, body, memoryId))).orThrow().envelope.seq;
}

async function bodyOf(store: FileTreeMemoryStore, kind: Kind, id: string): Promise<unknown> {
  return (await store.get(kind, id as EntityId)).orThrow()?.body;
}

function candidate(kind: Kind, entityId: string, body: string): ICandidateRecord {
  return {
    envelope: {
      entityId: entityId as EntityId,
      kind,
      tags: [],
      links: [],
      provenance: { source: 'agent' }
    },
    body
  };
}

function kt(id: string, scope: string = 'knowledge'): IEdgeTarget {
  return { scope: scope as MemoryScopeKey, id: id as MemoryId };
}

function pre(target: IEdgeTarget, expected: MemoryWriteExpectation): IIngestWriteExpectation {
  return { target, expected };
}

interface IOrchestratorParams {
  readonly h: IHarness;
  readonly kind?: Kind;
  readonly extract: (item: IIngestItem) => Promise<ReadonlyArray<ICandidateRecord>>;
  readonly resolve?: (
    candidate: ICandidateRecord,
    similar: ReadonlyArray<IEntityResolutionCandidate>
  ) => Promise<ResolutionVerdict>;
  readonly embed?: MemoryEmbedder;
  readonly classifier?: IMemoryClassifier;
}

function orchestrator(params: IOrchestratorParams): MemoryIngestOrchestrator {
  const kind: Kind = params.kind ?? noteKind;
  const extractor: IFactExtractor = {
    extract: async (item) => succeed(await params.extract(item))
  };
  const resolve = params.resolve;
  const entityResolver: IEntityResolver | undefined =
    resolve === undefined
      ? undefined
      : {
          resolve: async (c, similar): Promise<Result<ResolutionVerdict>> =>
            succeed(await resolve(c, similar))
        };
  return MemoryIngestOrchestrator.create({
    store: params.h.store,
    registry: registry(),
    codecs,
    classifier: params.classifier ?? { classify: () => Promise.resolve(succeed({ kind })) },
    extractor,
    relationExtractor: { relate: () => Promise.resolve(succeed([])) },
    entityResolver,
    vectorIndex: entityResolver === undefined ? undefined : params.h.vectorIndex,
    embed: entityResolver === undefined ? undefined : params.embed ?? embed
  }).orThrow();
}

function item(expected?: ReadonlyArray<IIngestWriteExpectation>): IIngestItem {
  return { id: 'item', content: 'x', ...(expected !== undefined ? { expected } : {}) };
}

describe('ingest preconditions (IIngestItem.expected)', () => {
  describe('lost-write race', () => {
    test('a rewrite by a host hook after the caller read wins: the item write conflicts', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim with evidence 1');
      let moved: number = -1;
      const orch = orchestrator({
        h,
        extract: async () => {
          moved = await put(h.store, noteKind, 'doc-a', 'rewritten meanwhile');
          return [candidate(noteKind, 'doc-a', 'claim with evidence 1 and 2')];
        }
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records).toHaveLength(1);
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].id).toBe('doc-a');
          expect(r.records[0].record).toBeUndefined();
          expect(r.records[0].resolution).toEqual({ verdict: 'new' });
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-a'),
            expected: read,
            current: moved
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('rewritten meanwhile');
    });

    test('a retraction by a host hook after the caller read is not undone', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim');
      const orch = orchestrator({
        h,
        extract: async () => {
          (await h.store.delete(noteKind, 'doc-a' as EntityId)).orThrow();
          return [candidate(noteKind, 'doc-a', 'claim with more evidence')];
        }
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-a'),
            expected: read,
            current: 'absent'
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBeUndefined();
    });

    test('a write by the resolver, after the snapshot, is caught under the write lock', async () => {
      const h = harness();
      await put(h.store, noteKind, 'doc-a', 'apple pie');
      let moved: number = -1;
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async () => {
          moved = await put(h.store, noteKind, 'doc-b', 'concurrent');
          return { verdict: 'new' };
        }
      });
      expect(await orch.ingestItem(item([pre(kt('doc-b'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-b'),
            expected: 'absent',
            current: moved
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-b')).toBe('concurrent');
    });
  });

  describe('every verdict path', () => {
    test('new: a matching seq writes', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim');
      const orch = orchestrator({ h, extract: async () => [candidate(noteKind, 'doc-a', 'claim v2')] });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('written');
          expect(r.records[0].record?.envelope.seq).toBeGreaterThan(read);
          expect(r.records[0].conflict).toBeUndefined();
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('claim v2');
    });

    test('new: a stale seq conflicts', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim');
      const now = await put(h.store, noteKind, 'doc-a', 'claim, retracted evidence');
      const orch = orchestrator({ h, extract: async () => [candidate(noteKind, 'doc-a', 'claim v2')] });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].conflict).toMatchObject({
            cause: 'caller-expected',
            expected: read,
            current: now
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('claim, retracted evidence');
    });

    test('supersede: the precondition guards the candidate’s own address, and a match writes', async () => {
      const h = harness();
      await put(h.store, noteKind, 'doc-a', 'apple pie');
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async (__c, similar) => ({ verdict: 'supersede', target: similar[0].target })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-b'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].resolution).toEqual({ verdict: 'supersede', target: kt('doc-a') });
          expect(r.records[0].disposition).toBe('written');
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-b')).toBe('apple tart');
    });

    test('supersede: a mismatch conflicts and writes nothing', async () => {
      const h = harness();
      await put(h.store, noteKind, 'doc-a', 'apple pie');
      const existing = await put(h.store, noteKind, 'doc-b', 'already here');
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async (__c, similar) => ({ verdict: 'supersede', target: similar[0].target })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-b'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].id).toBe('doc-b');
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-b'),
            expected: 'absent',
            current: existing
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-b')).toBe('already here');
    });

    test('merge-into: the precondition guards the target, and a match merges', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'apple pie');
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async (__c, similar) => ({ verdict: 'merge-into', target: similar[0].target })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('merged');
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('apple tart');
    });

    test('merge-into: a target moved after the snapshot is a caller-expected conflict', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'apple pie');
      let moved: number = -1;
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async (__c, similar) => {
          moved = await put(h.store, noteKind, 'doc-a', 'changed meanwhile');
          return { verdict: 'merge-into', target: similar[0].target };
        }
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].id).toBe('doc-a');
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-a'),
            expected: read,
            current: moved
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('changed meanwhile');
    });

    test('merge-into: a caller precondition that disagrees with the snapshot refuses the merge', async () => {
      const h = harness();
      const stale = await put(h.store, noteKind, 'doc-a', 'apple pie, before retraction');
      const snap = await put(h.store, noteKind, 'doc-a', 'apple pie');
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async (__c, similar) => ({ verdict: 'merge-into', target: similar[0].target })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), stale)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].id).toBe('doc-a');
          expect(r.records[0].resolution).toEqual({ verdict: 'merge-into', target: kt('doc-a') });
          expect(r.records[0].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-a'),
            expected: stale,
            current: snap
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('apple pie');
    });

    describe('temporal version', () => {
      async function seedFact(
        h: IHarness
      ): Promise<{ v1: number; v2: IMemoryRecord<unknown>; scope: string }> {
        const v1 = await put(h.store, factKind, 'f1', 'banana bread');
        const v2 = (await h.store.put(record(factKind, 'f1', 'apple pie'))).orThrow();
        const scope = h.store.resolveIdentity(factKind, 'f1' as EntityId).orThrow().scope;
        return { v1, v2, scope };
      }
      function factOrchestrator(h: IHarness): MemoryIngestOrchestrator {
        return orchestrator({
          h,
          kind: factKind,
          extract: async () => [candidate(factKind, 'f1', 'apple tart')]
        });
      }

      test("the current version's seq, at the entity address, writes a new version", async () => {
        const h = harness();
        const { v2, scope } = await seedFact(h);
        expect(
          await factOrchestrator(h).ingestItem(item([pre(kt('f1', scope), v2.envelope.seq)]))
        ).toSucceedAndSatisfy((r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('written');
        });
        expect(await bodyOf(h.store, factKind, 'f1')).toBe('apple tart');
      });

      test("a superseded version's seq conflicts with the current version", async () => {
        const h = harness();
        const { v1, v2, scope } = await seedFact(h);
        expect(await factOrchestrator(h).ingestItem(item([pre(kt('f1', scope), v1)]))).toSucceedAndSatisfy(
          (r: IIngestItemResult) => {
            expect(r.records[0].disposition).toBe('conflict');
            expect(r.records[0].conflict).toEqual({
              code: 'conflict',
              cause: 'caller-expected',
              target: kt('f1', scope),
              expected: v1,
              current: v2.envelope.seq
            });
          }
        );
        expect(await bodyOf(h.store, factKind, 'f1')).toBe('apple pie');
      });

      test("a precondition naming a stored version guards the entity's writes", async () => {
        const h = harness();
        const { v2, scope } = await seedFact(h);
        const versionAddress: IEdgeTarget = kt(v2.envelope.id, scope);
        expect(
          await factOrchestrator(h).ingestItem(item([pre(versionAddress, v2.envelope.seq)]))
        ).toSucceedAndSatisfy((r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('written');
        });
      });

      test('a precondition naming a stored version with a stale seq conflicts, as the caller named it', async () => {
        const h = harness();
        const { v1, v2, scope } = await seedFact(h);
        const versionAddress: IEdgeTarget = kt(v2.envelope.id, scope);
        expect(await factOrchestrator(h).ingestItem(item([pre(versionAddress, v1)]))).toSucceedAndSatisfy(
          (r: IIngestItemResult) => {
            expect(r.records[0].disposition).toBe('conflict');
            expect(r.records[0].conflict).toMatchObject({ cause: 'caller-expected', target: versionAddress });
          }
        );
      });

      test('a version address the caller read, then a retraction, conflicts with absent', async () => {
        const h = harness();
        const { v2, scope } = await seedFact(h);
        const versionAddress: IEdgeTarget = kt(v2.envelope.id, scope);
        const orch = orchestrator({
          h,
          kind: factKind,
          extract: async () => {
            (await h.store.delete(factKind, 'f1' as EntityId)).orThrow();
            return [candidate(factKind, 'f1', 'apple tart')];
          }
        });
        expect(await orch.ingestItem(item([pre(versionAddress, v2.envelope.seq)]))).toSucceedAndSatisfy(
          (r: IIngestItemResult) => {
            expect(r.records[0].disposition).toBe('conflict');
            expect(r.records[0].conflict).toEqual({
              code: 'conflict',
              cause: 'caller-expected',
              target: versionAddress,
              expected: v2.envelope.seq,
              current: 'absent'
            });
          }
        );
        expect(await bodyOf(h.store, factKind, 'f1')).toBeUndefined();
      });

      test('a version address and its entity address in one item are refused as one address', async () => {
        const h = harness();
        const { v2, scope } = await seedFact(h);
        expect(
          await factOrchestrator(h).ingestItem(
            item([pre(kt('f1', scope), v2.envelope.seq), pre(kt(v2.envelope.id, scope), v2.envelope.seq)])
          )
        ).toFailWith(/both address 'facts\/entities\/f1\/f1'/);
        expect(await bodyOf(h.store, factKind, 'f1')).toBe('apple pie');
      });
    });
  });

  describe("'absent'", () => {
    test('writes when there is no record', async () => {
      const h = harness();
      const orch = orchestrator({ h, extract: async () => [candidate(noteKind, 'doc-a', 'claim')] });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('written');
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('claim');
    });

    test('refuses to write over a record that exists', async () => {
      const h = harness();
      const existing = await put(h.store, noteKind, 'doc-a', 'claim');
      const orch = orchestrator({ h, extract: async () => [candidate(noteKind, 'doc-a', 'inflated claim')] });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].conflict).toMatchObject({ expected: 'absent', current: existing });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('claim');
    });
  });

  describe('unused preconditions are ignored', () => {
    test('a duplicate-of candidate and an address no candidate writes', async () => {
      const h = harness();
      await put(h.store, noteKind, 'doc-a', 'same body');
      const orch = orchestrator({
        h,
        extract: async () => [
          candidate(noteKind, 'doc-b', 'same body'),
          candidate(noteKind, 'doc-c', 'other')
        ]
      });
      expect(
        await orch.ingestItem(
          item([
            pre(kt('doc-b'), 99),
            pre(kt('doc-a'), 99),
            pre(kt('nowhere'), 'absent'),
            pre(kt('doc-c'), 'absent')
          ])
        )
      ).toSucceedAndSatisfy((r: IIngestItemResult) => {
        expect(r.records.map((rec) => rec.disposition)).toEqual(['deduped', 'written']);
        expect(r.records[0].conflict).toBeUndefined();
      });
    });

    test("a 'neighbour-moved' candidate keeps its own cause", async () => {
      const h = harness();
      await put(h.store, noteKind, 'doc-a', 'apple pie');
      let fired: boolean = false;
      // The orchestrator's embedder moves the neighbour once, after the snapshot.
      const movingEmbed: MemoryEmbedder = async (rec) => {
        if (!fired && rec.body === 'apple tart') {
          fired = true;
          await put(h.store, noteKind, 'doc-a', 'apple pie, rewritten');
        }
        return embed(rec);
      };
      const orch = orchestrator({
        h,
        embed: movingEmbed,
        extract: async () => [candidate(noteKind, 'doc-b', 'apple tart')],
        resolve: async () => ({ verdict: 'new' })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-b'), 42)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records[0].disposition).toBe('conflict');
          expect(r.records[0].conflict?.cause).toBe('neighbour-moved');
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-b')).toBeUndefined();
    });
  });

  describe('the item’s own writes', () => {
    /** The harness store, with a hook that runs after each successful `put` the orchestrator makes. */
    function hooked(h: IHarness, afterPut: (n: number) => Promise<void>): IHarness {
      let n: number = 0;
      const store = new Proxy(h.store, {
        get(target: FileTreeMemoryStore, prop: string | symbol, receiver: unknown): unknown {
          if (prop === 'put') {
            return async (...args: Parameters<FileTreeMemoryStore['put']>) => {
              const result = await target.put(...args);
              await afterPut(++n);
              return result;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      return { store, vectorIndex: h.vectorIndex };
    }

    test('a concurrent write between the item’s two writes to a guarded address wins', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim');
      let concurrent: number = -1;
      let firstWrite: number = -1;
      const wrapped = hooked(h, async (n) => {
        if (n === 1) {
          firstWrite = (await h.store.get(noteKind, 'doc-a' as EntityId)).orThrow()?.envelope.seq ?? -1;
          concurrent = await put(h.store, noteKind, 'doc-a', 'concurrent retraction');
        }
      });
      const orch = orchestrator({
        h: wrapped,
        extract: async () => [
          candidate(noteKind, 'doc-a', 'claim v2'),
          candidate(noteKind, 'doc-a', 'claim v3')
        ]
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records.map((rec) => rec.disposition)).toEqual(['written', 'conflict']);
          // The second write expected the seq the item's own first write left, not the caller's.
          expect(r.records[1].conflict).toEqual({
            code: 'conflict',
            cause: 'caller-expected',
            target: kt('doc-a'),
            expected: firstWrite,
            current: concurrent
          });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('concurrent retraction');
    });

    test('when the first write conflicts, the second still expects the caller’s value', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'claim');
      const now = await put(h.store, noteKind, 'doc-a', 'claim, retracted');
      const orch = orchestrator({
        h,
        extract: async () => [
          candidate(noteKind, 'doc-a', 'claim v2'),
          candidate(noteKind, 'doc-a', 'claim v3')
        ]
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records.map((rec) => rec.disposition)).toEqual(['conflict', 'conflict']);
          for (const rec of r.records) {
            expect(rec.conflict).toMatchObject({ cause: 'caller-expected', expected: read, current: now });
          }
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-a')).toBe('claim, retracted');
    });

    test('two merges into one guarded target both merge', async () => {
      const h = harness();
      const read = await put(h.store, noteKind, 'doc-a', 'apple pie');
      const orch = orchestrator({
        h,
        extract: async () => [
          candidate(noteKind, 'doc-b', 'apple tart'),
          candidate(noteKind, 'doc-c', 'apple tart')
        ],
        resolve: async (__c, similar) => ({ verdict: 'merge-into', target: similar[0].target })
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records.map((rec) => rec.disposition)).toEqual(['merged', 'merged']);
        }
      );
    });

    test('a conflict leaves the item’s other candidates written', async () => {
      const h = harness();
      const existing = await put(h.store, noteKind, 'doc-a', 'claim');
      const orch = orchestrator({
        h,
        extract: async () => [candidate(noteKind, 'doc-a', 'claim v2'), candidate(noteKind, 'doc-b', 'other')]
      });
      expect(await orch.ingestItem(item([pre(kt('doc-a'), 'absent')]))).toSucceedAndSatisfy(
        (r: IIngestItemResult) => {
          expect(r.records.map((rec) => rec.disposition)).toEqual(['conflict', 'written']);
          expect(r.records[0].conflict).toMatchObject({ current: existing });
        }
      );
      expect(await bodyOf(h.store, noteKind, 'doc-b')).toBe('other');
    });
  });

  describe('refused before stage 1', () => {
    function counting(h: IHarness): { orch: MemoryIngestOrchestrator; calls: () => number } {
      let calls: number = 0;
      const orch = orchestrator({
        h,
        classifier: {
          classify: () => {
            calls++;
            return Promise.resolve(succeed({ kind: noteKind }));
          }
        },
        extract: async () => [candidate(noteKind, 'doc-a', 'claim')]
      });
      return { orch, calls: () => calls };
    }

    test('two entries for the same address', async () => {
      const h = harness();
      const { orch, calls } = counting(h);
      expect(await orch.ingestItem(item([pre(kt('doc-a'), 1), pre(kt('doc-a'), 'absent')]))).toFailWith(
        /expected names 'knowledge\/doc-a' more than once/
      );
      expect(calls()).toBe(0);
    });

    test.each([[-1], [1.5], [Number.NaN]])('an out-of-range expected (%p)', async (bad) => {
      const h = harness();
      const { orch, calls } = counting(h);
      expect(await orch.ingestItem(item([pre(kt('doc-a'), bad)]))).toFailWith(
        /expected for 'knowledge\/doc-a': expected must be a non-negative integer seq or 'absent'/
      );
      expect(calls()).toBe(0);
    });

    test.each([
      ['a non-number, non-absent expected', [{ target: kt('doc-a'), expected: 'nope' }]],
      ['a numeric string expected', [{ target: kt('doc-a'), expected: '3' }]],
      ['a target with no scope', [{ target: { id: 'doc-a' }, expected: 'absent' }]],
      ['a target that is not an object', [{ target: 'knowledge/doc-a', expected: 'absent' }]],
      ['a list that is not an array', { target: kt('doc-a'), expected: 'absent' }],
      ['a list that is a string', 'doc-a'],
      ['a null list', null]
    ])('%s', async (__label, bad) => {
      const h = harness();
      const { orch, calls } = counting(h);
      const malformed: IIngestItem = {
        id: 'item',
        content: 'x',
        expected: bad as unknown as ReadonlyArray<IIngestWriteExpectation>
      };
      expect(await orch.ingestItem(malformed)).toFailWith(/ingest 'item': expected/);
      expect(calls()).toBe(0);
    });

    test('an address no registered codec produces', async () => {
      const h = harness();
      const { orch, calls } = counting(h);
      expect(await orch.ingestItem(item([pre(kt('doc-a', 'nowhere/at/all'), 'absent')]))).toFailWith(
        /'nowhere\/at\/all\/doc-a' is not an address any registered identity codec produces/
      );
      expect(calls()).toBe(0);
    });

    test('a version address and its entity address, even for a version that never existed', async () => {
      const h = harness();
      const { orch, calls } = counting(h);
      const scope: string = h.store.resolveIdentity(factKind, 'f1' as EntityId).orThrow().scope;
      expect(
        await orch.ingestItem(item([pre(kt('f1', scope), 'absent'), pre(kt('f1-v999', scope), 'absent')]))
      ).toFailWith(/expected names 'facts\/entities\/f1\/f1' and 'facts\/entities\/f1\/f1-v999'/);
      expect(calls()).toBe(0);
    });
  });

  describe('an escaping codec (MTM)', () => {
    test('a turn address guards its record, decoded through the codec', async () => {
      const h = harness();
      const read = await put(h.store, turnKind, 'c1:3', 'hello', 'turn-3');
      let moved: number = -1;
      const orch = orchestrator({
        h,
        kind: turnKind,
        extract: async () => {
          moved = await put(h.store, turnKind, 'c1:3', 'rewritten meanwhile', 'turn-3');
          return [candidate(turnKind, 'c1:3', 'hello again')];
        }
      });
      const target: IEdgeTarget = kt('turn-3', 'conversations/c1');
      expect(await orch.ingestItem(item([pre(target, read)]))).toSucceedAndSatisfy((r: IIngestItemResult) => {
        expect(r.records[0].disposition).toBe('conflict');
        expect(r.records[0].conflict).toEqual({
          code: 'conflict',
          cause: 'caller-expected',
          target,
          expected: read,
          current: moved
        });
      });
      expect(await bodyOf(h.store, turnKind, 'c1:3')).toBe('rewritten meanwhile');
    });
  });

  describe('a custom codec whose version decoding ignores scope', () => {
    // decodeVersion reads the entity from the stem alone, and decode always fails, so only the
    // orchestrator's own version-stem check stands between a foreign address and entity 'f1'.
    const laxKind: Kind = 'lax' as Kind;
    function laxCodec(isVersioned: boolean): ITemporalIdentityCodec {
      return {
        encode: (entityId: EntityId): Result<IIdentityCodecResult> =>
          succeed({ scope: 'lax/real' as MemoryScopeKey, idStem: `e-${entityId}`, isVersioned }),
        decode: (): Result<EntityId> => fail('not decodable'),
        verifyRoundTrip: (): Result<true> => succeed(true),
        encodeVersion: (entityId: EntityId, seq: number): Result<string> => succeed(`${entityId}-v${seq}`),
        decodeVersion: (__scope: MemoryScopeKey, stem: string): Result<ITemporalVersionAddress> => {
          const m = /^(.+)-v(\d+)$/.exec(stem);
          return m === null
            ? fail(`'${stem}' is not a version stem`)
            : succeed({ entityId: m[1] as EntityId, seq: Number.parseInt(m[2], 10) });
        }
      };
    }
    function laxOrchestrator(h: IHarness, isVersioned: boolean): MemoryIngestOrchestrator {
      return MemoryIngestOrchestrator.create({
        store: h.store,
        registry: registry(),
        codecs: new Map<Kind, IIdentityCodec>([[laxKind, laxCodec(isVersioned)]]),
        classifier: { classify: () => Promise.resolve(succeed({ kind: noteKind })) },
        extractor: { extract: () => Promise.resolve(succeed([])) },
        relationExtractor: { relate: () => Promise.resolve(succeed([])) }
      }).orThrow();
    }

    test.each([
      ['a foreign scope', true, kt('f1-v3', 'bogus')],
      ['a stem the codec would not form', true, kt('f1-v03', 'lax/real')],
      ['an entity the codec does not version', false, kt('f1-v3', 'lax/real')]
    ])('%s is not an address the codec produces', async (__label, isVersioned, target) => {
      const h = harness();
      expect(await laxOrchestrator(h, isVersioned).ingestItem(item([pre(target, 'absent')]))).toFailWith(
        /is not an address any registered identity codec produces/
      );
    });

    test('the version stem the codec forms in its own scope is recognized', async () => {
      const h = harness();
      expect(
        await laxOrchestrator(h, true).ingestItem(item([pre(kt('f1-v3', 'lax/real'), 'absent')]))
      ).toSucceed();
    });
  });

  describe('codecs that overlap', () => {
    // A flat codec whose scope for entity 'f1-v3' is the temporal codec's scope for entity 'f1':
    // 'facts/entities/f1/f1-v3' is the flat entity's own address and the temporal entity's version.
    const flatKind: Kind = 'flat' as Kind;
    const flatCodec: IIdentityCodec = {
      encode: (entityId: EntityId): Result<IIdentityCodecResult> =>
        succeed({ scope: 'facts/entities/f1' as MemoryScopeKey, idStem: entityId, isVersioned: false }),
      decode: (): Result<EntityId> => fail('not decodable'),
      verifyRoundTrip: (): Result<true> => succeed(true)
    };
    function build(
      h: IHarness,
      codecMap: ReadonlyMap<Kind, IIdentityCodec>,
      classify: jest.Mock,
      defaultCodec?: IIdentityCodec
    ): MemoryIngestOrchestrator {
      return MemoryIngestOrchestrator.create({
        store: h.store,
        registry: registry(),
        codecs: codecMap,
        defaultCodec,
        classifier: { classify },
        extractor: { extract: () => Promise.resolve(succeed([])) },
        relationExtractor: { relate: () => Promise.resolve(succeed([])) }
      }).orThrow();
    }

    test('an address two codecs map to different write addresses fails the item before stage 1', async () => {
      const h = harness();
      const classify = jest.fn(() => Promise.resolve(succeed({ kind: noteKind })));
      const orch = build(
        h,
        new Map<Kind, IIdentityCodec>([
          [factKind, TemporalIdentityCodec.create('facts').orThrow()],
          [flatKind, flatCodec]
        ]),
        classify
      );
      expect(await orch.ingestItem(item([pre(kt('f1-v3', 'facts/entities/f1'), 'absent')]))).toFailWith(
        /is ambiguous: registered identity codecs map it to different write addresses \('facts\/entities\/f1\/f1', 'facts\/entities\/f1\/f1-v3'\)/
      );
      expect(classify).not.toHaveBeenCalled();
    });

    test('codecs that agree on an address are not ambiguous', async () => {
      const h = harness();
      const classify = jest.fn(() => Promise.resolve(succeed({ kind: noteKind })));
      const orch = build(
        h,
        new Map<Kind, IIdentityCodec>([[noteKind, new KnowledgeIdentityCodec()]]),
        classify,
        new KnowledgeIdentityCodec()
      );
      expect(await orch.ingestItem(item([pre(kt('doc-a'), 'absent')]))).toSucceed();
      expect(classify).toHaveBeenCalled();
    });
  });

  test("addresses are recognized through the orchestrator's default codec", async () => {
    const h = harness();
    const read = await put(h.store, noteKind, 'doc-a', 'claim');
    const orch = MemoryIngestOrchestrator.create({
      store: h.store,
      registry: registry(),
      defaultCodec: new KnowledgeIdentityCodec(),
      classifier: { classify: () => Promise.resolve(succeed({ kind: noteKind })) },
      extractor: { extract: () => Promise.resolve(succeed([candidate(noteKind, 'doc-a', 'claim v2')])) },
      relationExtractor: { relate: () => Promise.resolve(succeed([])) }
    }).orThrow();
    expect(await orch.ingestItem(item([pre(kt('doc-a'), read)]))).toSucceedAndSatisfy(
      (r: IIngestItemResult) => {
        expect(r.records[0].disposition).toBe('written');
      }
    );
  });

  test('an empty list behaves as no preconditions', async () => {
    const h = harness();
    await put(h.store, noteKind, 'doc-a', 'claim');
    const orch = orchestrator({ h, extract: async () => [candidate(noteKind, 'doc-a', 'claim v2')] });
    expect(await orch.ingestItem(item([]))).toSucceedAndSatisfy((r: IIngestItemResult) => {
      expect(r.records[0].disposition).toBe('written');
    });
  });
});
