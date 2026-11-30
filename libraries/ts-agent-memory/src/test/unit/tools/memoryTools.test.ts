/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import '@fgv/ts-utils-jest';
import { InMemoryRecordResolver } from '../../helpers/inMemoryRecordResolver';
import {
  Converter,
  Converters,
  Result,
  fail,
  failWithDetail,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';
import { FileTree, JsonObject } from '@fgv/ts-json-base';
import { AiAssist } from '@fgv/ts-extras';
import {
  AdmissionDecision,
  BodyConverterRegistry,
  DEFAULT_MEMORY_TOOLS,
  EntityId,
  FileTreeMemoryStore,
  HybridRetriever,
  IBodyConverterRegistry,
  IEdgeTarget,
  IIdentityCodec,
  IIndexedMemoryRecord,
  IMemoryRecord,
  IMemoryRecordResolver,
  IMemoryStore,
  IMemoryToolItemProjection,
  IMemoryToolResultItem,
  IMemoryWriteResult,
  IWritePolicy,
  Kind,
  KnowledgeIdentityCodec,
  LinkTraversalRetriever,
  MemoryIndex,
  IIdentityCodecResult,
  MemoryScopeKey,
  MemoryToolName,
  MtmIdentityCodec,
  RecencyRetriever,
  ScoreUnionMergeStrategy,
  StructuredFilterRetriever,
  TagRetriever,
  TemporalIdentityCodec,
  TemporalVersionedPolicy,
  createMemoryTools,
  envelopeConverter
} from '../../../index';

const knowledgeKind: Kind = 'knowledge' as Kind;
const mtmKind: Kind = 'mtm' as Kind;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function mutableRoot(): FileTree.IMutableFileTreeDirectoryItem {
  const tree = FileTree.inMemory([], { mutable: true }).orThrow();
  const root = tree.getDirectory('/').orThrow();
  if (!FileTree.isMutableDirectoryItem(root)) {
    throw new Error('expected a mutable root directory');
  }
  return root;
}

function registryWith(
  entries: ReadonlyArray<{ kind: Kind; converter?: Converter<string> }>
): IBodyConverterRegistry {
  const registry = BodyConverterRegistry.create().orThrow();
  for (const entry of entries) {
    registry.register(entry.kind, entry.converter ?? Converters.string);
  }
  return registry;
}

const codecs: ReadonlyMap<Kind, IIdentityCodec> = new Map<Kind, IIdentityCodec>([
  [knowledgeKind, new KnowledgeIdentityCodec()],
  [mtmKind, new MtmIdentityCodec()]
]);

/** A write policy that always rejects — exercises the admit-reject → fail path. */
class RejectingPolicy implements IWritePolicy {
  public readonly mutableFields: ReadonlyArray<string> = ['body'];
  public admit(): Result<AdmissionDecision> {
    return succeed({ decision: 'reject', reason: 'blocked by test policy' });
  }
  public applyUpdate(existing: IMemoryRecord<unknown>): Result<IMemoryRecord<unknown>> {
    return succeed(existing);
  }
}

function makeStore(
  params: {
    registry?: IBodyConverterRegistry;
    writePolicies?: ReadonlyMap<Kind, IWritePolicy>;
  } = {}
): FileTreeMemoryStore {
  return FileTreeMemoryStore.create({
    root: mutableRoot(),
    registry: params.registry ?? registryWith([{ kind: knowledgeKind }, { kind: mtmKind }]),
    codecs,
    writePolicies: params.writePolicies
  }).orThrow();
}

interface IEntrySpec {
  readonly id: string;
  readonly scope?: string;
  readonly kind?: string;
  readonly entityId?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly updated?: number;
  readonly links?: ReadonlyArray<string>;
}

function makeEntry(spec: IEntrySpec): IIndexedMemoryRecord {
  const record: IMemoryRecord<unknown> = {
    envelope: envelopeConverter
      .convert({
        id: spec.id,
        entityId: spec.entityId ?? spec.id,
        kind: spec.kind ?? 'knowledge',
        tags: spec.tags ?? [],
        links: (spec.links ?? []).map((target) => ({
          type: 'rel',
          target: { scope: spec.scope ?? 'knowledge', id: target }
        })),
        created: 0,
        updated: spec.updated ?? 0,
        seq: 0,
        contentHash: 'h',
        provenance: { source: 'agent' }
      })
      .orThrow(),
    body: `body-${spec.id}`
  };
  return { scope: (spec.scope ?? 'knowledge') as MemoryScopeKey, record };
}

/** A resolver over the same fixture specs the index was built from. */
function resolverFor(specs: ReadonlyArray<IEntrySpec>): IMemoryRecordResolver {
  return new InMemoryRecordResolver(specs.map(makeEntry));
}

function makeIndex(specs: ReadonlyArray<IEntrySpec>): MemoryIndex {
  const index = MemoryIndex.create().orThrow();
  index.rebuild(specs.map(makeEntry).map((e) => ({ scope: e.scope, envelope: e.record.envelope }))).orThrow();
  return index;
}

/**
 * A HybridRetriever (structured + tag) over the given entries — the seedless
 * `memory_search` backing. A bare `LinkTraversalRetriever` is intentionally NOT
 * composed here: it hard-fails a seedless query, so link traversal is the
 * separate `memory_context` retriever.
 */
function makeRetriever(specs: ReadonlyArray<IEntrySpec>): HybridRetriever {
  const index = makeIndex(specs);
  const store = resolverFor(specs);
  return HybridRetriever.create(
    [
      RecencyRetriever.create({ index: index, resolver: store }).orThrow(),
      StructuredFilterRetriever.create({ index: index, resolver: store }).orThrow(),
      TagRetriever.create({ index: index, resolver: store }).orThrow()
    ],
    ScoreUnionMergeStrategy.create({ identityResolver: makeStore() }).orThrow()
  ).orThrow();
}

/** A LinkTraversalRetriever over the given entries — the `memory_context` backing. */
function makeLinkRetriever(specs: ReadonlyArray<IEntrySpec>): LinkTraversalRetriever {
  return LinkTraversalRetriever.create({ index: makeIndex(specs), resolver: resolverFor(specs) }).orThrow();
}

/** Build the full five-tool suite for structural / annotation inspection. */
function allTools(
  overrides: Partial<Parameters<typeof createMemoryTools>[0]> = {}
): ReadonlyArray<AiAssist.IAiClientTool> {
  return createMemoryTools({
    store: overrides.store ?? makeStore(),
    retriever: overrides.retriever ?? makeRetriever([]),
    registry: overrides.registry ?? registryWith([{ kind: knowledgeKind }, { kind: mtmKind }]),
    codecs,
    tools: ['memory_write', 'memory_read', 'memory_search', 'memory_context', 'memory_delete'],
    ...overrides
  });
}

function toolByName(
  tools: ReadonlyArray<AiAssist.IAiClientTool>,
  name: MemoryToolName
): AiAssist.IAiClientTool {
  const tool = tools.find((t) => t.config.name === name);
  if (tool === undefined) {
    throw new Error(`tool '${name}' not found`);
  }
  return tool;
}

/** The property names declared by a tool's JSON-schema. */
function schemaProperties(tool: AiAssist.IAiClientTool): string[] {
  const json = tool.config.parametersSchema.toJson() as JsonObject;
  return Object.keys((json.properties as JsonObject) ?? {});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createMemoryTools', () => {
  describe('tool subset selection', () => {
    test('defaults to the read-only set (excludes memory_write / memory_delete)', () => {
      const tools = createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }])
      });
      expect(tools.map((t) => t.config.name)).toEqual(['memory_search', 'memory_context']);
      expect(DEFAULT_MEMORY_TOOLS).toEqual(['memory_search', 'memory_context']);
    });

    test('includes memory_write / memory_delete only when named', () => {
      const tools = createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_delete']
      });
      expect(tools.map((t) => t.config.name)).toEqual(['memory_write', 'memory_delete']);
    });

    test('returns tools in a stable builder order regardless of selection order', () => {
      const tools = createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_delete', 'memory_search', 'memory_write']
      });
      expect(tools.map((t) => t.config.name)).toEqual(['memory_write', 'memory_search', 'memory_delete']);
    });

    test('an empty selection yields no tools', () => {
      const tools = createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        tools: []
      });
      expect(tools).toEqual([]);
    });
  });

  describe('scope isolation (adoption gate)', () => {
    test('NO tool schema declares a scope (or scope-widening) property', () => {
      const tools = allTools();
      expect(tools).toHaveLength(5);
      for (const tool of tools) {
        const props = schemaProperties(tool);
        expect(props.length).toBeGreaterThan(0);
        for (const prop of props) {
          expect(prop.toLowerCase()).not.toContain('scope');
        }
      }
    });
  });

  describe('behavior annotations (Component 4)', () => {
    test('read-only tools are readOnlyHint with openWorldHint false', () => {
      const tools = allTools();
      for (const name of ['memory_search', 'memory_context', 'memory_read'] as const) {
        expect(toolByName(tools, name).config.annotations).toEqual({
          readOnlyHint: true,
          openWorldHint: false
        });
      }
    });

    test('memory_write is non-destructive, non-idempotent, closed-world', () => {
      expect(toolByName(allTools(), 'memory_write').config.annotations).toEqual({
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      });
    });

    test('memory_delete is destructive, idempotent, closed-world', () => {
      expect(toolByName(allTools(), 'memory_delete').config.annotations).toEqual({
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      });
    });
  });

  describe('parametersSchema validation', () => {
    test('memory_write accepts a well-formed record and rejects a missing body', () => {
      const schema = toolByName(allTools(), 'memory_write').config.parametersSchema;
      expect(schema.convert({ kind: 'knowledge', entityId: 'doc-1', body: 'hello' })).toSucceed();
      expect(
        schema.convert({
          kind: 'knowledge',
          entityId: 'doc-1',
          body: 'hello',
          tags: ['a'],
          links: [{ type: 'rel', target: { id: 'doc-2' }, confidence: 0.5 }]
        })
      ).toSucceed();
      expect(
        schema.convert({
          kind: 'knowledge',
          entityId: 'doc-1',
          body: 'hello',
          links: [{ type: 'rel', target: { scope: 'conversations/other', id: 'turn-1' } }]
        })
      ).toSucceed();
      expect(schema.convert({ kind: 'knowledge', entityId: 'doc-1' })).toFail();
      // A bare-string target (the pre-scoped format) is rejected at the schema.
      expect(
        schema.convert({
          kind: 'knowledge',
          entityId: 'doc-1',
          body: 'x',
          links: [{ type: 'rel', target: 'doc-2' }]
        })
      ).toFail();
    });

    test('memory_read / memory_delete require kind and entityId', () => {
      for (const name of ['memory_read', 'memory_delete'] as const) {
        const schema = toolByName(allTools(), name).config.parametersSchema;
        expect(schema.convert({ kind: 'knowledge', entityId: 'doc-1' })).toSucceed();
        expect(schema.convert({ kind: 'knowledge' })).toFail();
      }
    });

    test('memory_search rejects a non-integer limit and accepts an all-optional query', () => {
      const schema = toolByName(allTools(), 'memory_search').config.parametersSchema;
      expect(schema.convert({})).toSucceed();
      expect(schema.convert({ tag: 'x', limit: 3 })).toSucceed();
      expect(schema.convert({ limit: 'three' })).toFail();
    });

    test('memory_context requires a from seed with a REQUIRED scope (nested { id, scope })', () => {
      const schema = toolByName(allTools(), 'memory_context').config.parametersSchema;
      expect(schema.convert({ from: { id: 'doc-1', scope: 'knowledge' } })).toSucceed();
      // scope is schema-REQUIRED (unlike a write link target) — the wire schema must
      // not advertise an optionality the tool does not honor. Omitting it fails.
      expect(schema.convert({ from: { id: 'doc-1' } })).toFail();
      expect(schema.convert({ hops: 2 })).toFail();
      // A bare-string seed (the pre-scoped format) is rejected at the schema.
      expect(schema.convert({ from: 'doc-1' })).toFail();
    });

    test('the memory_context wire schema marks from.scope as required', () => {
      // Guards the schema-accuracy contract at the wire level: an LLM reading the
      // tool's `parameters` sees scope in the seed's `required` array.
      const schema = toolByName(allTools(), 'memory_context').config.parametersSchema;
      const wire = schema.toJson() as unknown as {
        properties: { from: { required?: ReadonlyArray<string> } };
      };
      expect(wire.properties.from.required).toContain('scope');
    });
  });

  describe('memory_write', () => {
    async function write(
      tool: AiAssist.IAiClientTool,
      args: Record<string, unknown>
    ): Promise<Result<unknown>> {
      return tool.execute(args);
    }

    test('writes a new record (outcome: written) and round-trips through memory_read', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_read']
      });
      const writeTool = toolByName(tools, 'memory_write');
      expect(
        await write(writeTool, { kind: 'knowledge', entityId: 'doc-1', body: 'first', tags: ['t'] })
      ).toSucceedAndSatisfy((value) => {
        const result = value as IMemoryWriteResult;
        expect(result.outcome).toBe('written');
        expect(result.id).toBe('doc-1');
        expect(result.entityId).toBe('doc-1');
        expect(result.scope).toBe('knowledge');
      });
      expect(
        await toolByName(tools, 'memory_read').execute({ kind: 'knowledge', entityId: 'doc-1' })
      ).toSucceedAndSatisfy((value) => {
        const read = value as { found: boolean; item: IMemoryToolResultItem };
        expect(read.found).toBe(true);
        expect(read.item.body).toBe('first');
        expect(read.item.tags).toEqual(['t']);
      });
    });

    test('persists authored links (with confidence) on the written record', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_read']
      });
      expect(
        await toolByName(tools, 'memory_write').execute({
          kind: 'knowledge',
          entityId: 'doc-1',
          body: 'linked',
          links: [
            // scope omitted → defaults to the writing record's own scope (knowledge)
            { type: 'rel', target: { id: 'doc-2' }, confidence: 0.9 },
            { type: 'rel', target: { id: 'doc-3' } }
          ]
        })
      ).toSucceedAndSatisfy((v) => expect((v as IMemoryWriteResult).outcome).toBe('written'));
      // The persisted links carry the writing record's scope on each target.
      expect(await store.get(knowledgeKind, 'doc-1' as EntityId)).toSucceedAndSatisfy((rec) => {
        expect(rec?.envelope.links).toEqual([
          { type: 'rel', target: { scope: 'knowledge', id: 'doc-2' }, confidence: 0.9 },
          { type: 'rel', target: { scope: 'knowledge', id: 'doc-3' } }
        ]);
      });
    });

    test('an authored link with an EXPLICIT scope is honored verbatim (cross-scope edge)', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write']
      });
      expect(
        await toolByName(tools, 'memory_write').execute({
          kind: 'knowledge',
          entityId: 'doc-1',
          body: 'cross',
          links: [{ type: 'mtm-ref', target: { scope: 'conversations/conv-a', id: 'turn-3' } }]
        })
      ).toSucceed();
      expect(await store.get(knowledgeKind, 'doc-1' as EntityId)).toSucceedAndSatisfy((rec) => {
        expect(rec?.envelope.links).toEqual([
          { type: 'mtm-ref', target: { scope: 'conversations/conv-a', id: 'turn-3' } }
        ]);
      });
    });

    test('an identical re-put of the same entity is a dedup no-op (outcome: deduped)', async () => {
      const store = makeStore();
      const tool = toolByName(allTools({ store }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'same' })).toSucceedAndSatisfy(
        (v) => expect((v as IMemoryWriteResult).outcome).toBe('written')
      );
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'same' })).toSucceedAndSatisfy(
        (v) => expect((v as IMemoryWriteResult).outcome).toBe('deduped')
      );
    });

    test('content-scope dedup under a different entity reports deduped', async () => {
      const store = makeStore();
      const tool = toolByName(allTools({ store }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-a', body: 'shared' })).toSucceed();
      // Knowledge dedups scope-wide: identical body under a different docId is a no-op
      // that returns the existing (different-entity) record.
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-b', body: 'shared' })).toSucceedAndSatisfy(
        (v) => expect((v as IMemoryWriteResult).outcome).toBe('deduped')
      );
    });

    test('an update with new content reports written', async () => {
      const store = makeStore();
      const tool = toolByName(allTools({ store }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'v1' })).toSucceed();
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'v2' })).toSucceedAndSatisfy(
        (v) => expect((v as IMemoryWriteResult).outcome).toBe('written')
      );
    });

    test('maps an MTM composite entityId to its turn stem', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }, { kind: mtmKind }]),
        codecs,
        tools: ['memory_write', 'memory_read']
      });
      expect(
        await toolByName(tools, 'memory_write').execute({
          kind: 'mtm',
          entityId: 'conv-1:7',
          body: 'turn body'
        })
      ).toSucceedAndSatisfy((value) => {
        const result = value as IMemoryWriteResult;
        expect(result.id).toBe('turn-7');
        expect(result.entityId).toBe('conv-1:7');
        expect(result.scope).toBe('conversations/conv-1');
      });
      // Read back via the same composite entityId.
      expect(
        await toolByName(tools, 'memory_read').execute({ kind: 'mtm', entityId: 'conv-1:7' })
      ).toSucceedAndSatisfy((value) => {
        expect((value as { found: boolean }).found).toBe(true);
      });
    });

    test('a body the kind converter rejects fails the write', async () => {
      const rejectBad: Converter<string> = Converters.string.map((s) =>
        s === 'BAD' ? fail('body not allowed') : succeed(s)
      );
      const registry = registryWith([{ kind: knowledgeKind, converter: rejectBad }]);
      const store = makeStore({ registry });
      const tool = toolByName(allTools({ store, registry }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'BAD' })).toFailWith(
        /invalid body|body not allowed/i
      );
    });

    test('a policy admit-reject surfaces as a failure', async () => {
      const store = makeStore({
        writePolicies: new Map<Kind, IWritePolicy>([[knowledgeKind, new RejectingPolicy()]])
      });
      const tool = toolByName(allTools({ store }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /rejected by policy|blocked by test policy/i
      );
    });

    test('fails when no codec is available for the kind', async () => {
      const store = makeStore();
      const tool = toolByName(
        createMemoryTools({
          store,
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          tools: ['memory_write'] // no codecs / defaultCodec supplied
        }),
        'memory_write'
      );
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /no identity codec available/i
      );
    });

    test('rejects a kind with no registered converter', async () => {
      const tool = toolByName(allTools(), 'memory_write');
      expect(await write(tool, { kind: 'unregistered', entityId: 'doc-1', body: 'x' })).toFailWith(
        /no registered body converter/i
      );
    });

    test('rejects a kind outside the kinds whitelist', async () => {
      const tool = toolByName(allTools({ kinds: [mtmKind] }), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /not enabled for memory tools/i
      );
    });

    test('propagates a store.get failure (does not mask a real fault as a fresh write)', async () => {
      const failingStore: IMemoryStore = {
        resolveIdentity: () => fail('not used by these tool tests'),
        get: async () => fail('disk fault'),
        getById: async () => fail('unused'),
        list: async () => succeed([]),
        listEntries: async () => succeed([]),
        openEntrySnapshot: () => fail('unused'),
        listScoped: async () => succeed([]),
        resolveRecord: () => succeed(undefined),
        coverage: async () => succeed({ records: new Map<Kind, number>() }),
        asRecordSource: () => ({ list: async () => succeed({ records: [] }) }),
        dedupScopeFor: () => 'content',
        embedsKind: () => true,
        reconcile: async (kind: Kind) =>
          succeed({ artifact: 'rank' as const, kind, examined: 0, repaired: 0, failed: [] }),
        put: async (record) => succeedWithDetail(record),
        delete: async () => failWithDetail('unused', { code: 'io' })
      };
      const tool = toolByName(
        createMemoryTools({
          store: failingStore,
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          codecs,
          tools: ['memory_write']
        }),
        'memory_write'
      );
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /disk fault/i
      );
    });

    test('rejects a versioned/temporal kind', async () => {
      const versionedCodec: IIdentityCodec = {
        encode: (entityId): Result<IIdentityCodecResult> =>
          succeed({ scope: 'knowledge' as MemoryScopeKey, idStem: entityId as string, isVersioned: true }),
        decode: (): Result<never> => fail('unused'),
        verifyRoundTrip: (): Result<true> => succeed(true)
      };
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          codecs: new Map<Kind, IIdentityCodec>([[knowledgeKind, versionedCodec]]),
          tools: ['memory_write']
        }),
        'memory_write'
      );
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /versioned\/temporal kind .* is not supported/i
      );
    });

    test('rejects malformed arguments', async () => {
      const tool = toolByName(allTools(), 'memory_write');
      expect(await write(tool, { kind: 'knowledge', entityId: 'doc-1' })).toFailWith(/invalid arguments/i);
    });
  });

  describe('memory_read', () => {
    test('returns found:false when the record is absent', async () => {
      const tool = toolByName(allTools(), 'memory_read');
      expect(await tool.execute({ kind: 'knowledge', entityId: 'missing' })).toSucceedWith({ found: false });
    });

    test('applies the handleFor hook to the returned item', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_read'],
        handleFor: (r) => `mnemonic:${r.envelope.id}`
      });
      await toolByName(tools, 'memory_write').execute({ kind: 'knowledge', entityId: 'doc-1', body: 'b' });
      expect(
        await toolByName(tools, 'memory_read').execute({ kind: 'knowledge', entityId: 'doc-1' })
      ).toSucceedAndSatisfy((value) => {
        const read = value as { found: boolean; item: IMemoryToolResultItem };
        expect(read.item.handle).toBe('mnemonic:doc-1');
      });
    });

    test('propagates a store failure (bad entityId)', async () => {
      const tool = toolByName(allTools(), 'memory_read');
      expect(await tool.execute({ kind: 'knowledge', entityId: '   ' })).toFail();
    });
  });

  describe('memory_search', () => {
    test('refuses a search with no axis at all, naming what would satisfy it', async () => {
      // Since the index holds envelopes only, an unrestricted search materializes
      // every body in the vault to answer. A model asking for "everything" is
      // nearly always under-specified rather than intending a full scan, so the
      // tool refuses and lets it retry with an axis.
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeRetriever([{ id: 'doc-1', tags: ['topic'] }]),
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_search'
      );
      expect(await tool.execute({})).toFailWith(
        /at least one of kind, tag, semantic or limit[\s\S]*reads every record/
      );
    });

    test.each([['kind'], ['tag'], ['semantic'], ['limit']])(
      'accepts a search narrowed by %s alone',
      async (axis) => {
        // `limit` counts because an ordered top-N materializes N records rather
        // than the vault — the same reason it is a narrowing axis on the query.
        const tool = toolByName(
          createMemoryTools({
            store: makeStore(),
            retriever: makeRetriever([{ id: 'doc-1', tags: ['topic'] }]),
            registry: registryWith([{ kind: knowledgeKind }])
          }),
          'memory_search'
        );
        const args: Record<string, unknown> =
          axis === 'limit' ? { limit: 5 } : axis === 'kind' ? { kind: 'knowledge' } : { [axis]: 'topic' };
        // Asserted as "got past the gate" rather than "succeeded": `semantic`
        // legitimately loud-degrades on a retriever with no vector index wired,
        // and that failure is evidence the axis was accepted, not rejected.
        const result = await tool.execute(args);
        expect(result.isSuccess() || !/at least one of kind, tag/.test(result.message ?? '')).toBe(true);
      }
    );

    test('returns projected results keyed by raw MemoryId when no handleFor is supplied', async () => {
      const retriever = makeRetriever([
        { id: 'doc-1', tags: ['topic'] },
        { id: 'doc-2', tags: ['topic'] }
      ]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_search'
      );
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        const out = value as { count: number; results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.count).toBe(2);
        expect(out.results.map((r) => r.handle).sort()).toEqual(['doc-1', 'doc-2']);
      });
    });

    test('uses the host handle (mnemonic) as the agent-visible key when handleFor is supplied', async () => {
      const retriever = makeRetriever([{ id: 'doc-1', tags: ['topic'] }]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }]),
          handleFor: (r) => `@${r.envelope.id}`
        }),
        'memory_search'
      );
      expect(await tool.execute({ tag: 'topic', limit: 5 })).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results[0].handle).toBe('@doc-1');
      });
    });

    test('falls back to the raw id when a throwing handleFor would otherwise escape', async () => {
      const retriever = makeRetriever([{ id: 'doc-1', tags: ['topic'] }]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }]),
          handleFor: () => {
            throw new Error('host handle hook blew up');
          }
        }),
        'memory_search'
      );
      // A throwing host callback must not crash the search; the item degrades to the raw id.
      expect(await tool.execute({ tag: 'topic', limit: 5 })).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results[0].handle).toBe('doc-1');
      });
    });

    test('loud-degrades on the unwired semantic axis', async () => {
      const retriever = makeRetriever([{ id: 'doc-1' }]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_search'
      );
      expect(await tool.execute({ semantic: 'find me' })).toFailWith(
        /semantic recall requires a vector index/i
      );
    });

    test('rejects a kind outside the kinds whitelist', async () => {
      const retriever = makeRetriever([{ id: 'doc-1' }]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }]),
          kinds: [knowledgeKind]
        }),
        'memory_search'
      );
      expect(await tool.execute({ kind: 'mtm' })).toFailWith(/no registered body converter|not enabled/i);
    });

    test('filters by a validated kind', async () => {
      const retriever = makeRetriever([
        { id: 'doc-1', kind: 'knowledge' },
        { id: 'turn-0', entityId: 'conv-1:0', kind: 'mtm', scope: 'conversations/conv-1' }
      ]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }, { kind: mtmKind }])
        }),
        'memory_search'
      );
      expect(await tool.execute({ kind: 'knowledge' })).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results.map((r) => r.handle)).toEqual(['doc-1']);
      });
    });

    test('rejects malformed arguments', async () => {
      const tool = toolByName(allTools(), 'memory_search');
      expect(await tool.execute({ limit: 'nope' })).toFailWith(/invalid arguments/i);
    });
  });

  describe('memory_context', () => {
    test('returns the neighbors reachable from a seed', async () => {
      const retriever = makeLinkRetriever([
        { id: 'a', links: ['b', 'c'] },
        { id: 'b', updated: 20 },
        { id: 'c', updated: 10 }
      ]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_context'
      );
      expect(await tool.execute({ from: { id: 'a', scope: 'knowledge' } })).toSucceedAndSatisfy((value) => {
        const out = value as {
          seed: IEdgeTarget;
          count: number;
          results: ReadonlyArray<IMemoryToolResultItem>;
        };
        expect(out.seed).toEqual({ scope: 'knowledge', id: 'a' });
        expect(out.results.map((r) => r.handle)).toEqual(['b', 'c']);
      });
    });

    test('honors hops, kind, tag, and limit filters', async () => {
      const retriever = makeLinkRetriever([
        { id: 'a', links: ['b'] },
        { id: 'b', links: ['c'], tags: ['keep'] },
        { id: 'c', tags: ['keep'] }
      ]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_context'
      );
      expect(
        await tool.execute({
          from: { id: 'a', scope: 'knowledge' },
          hops: 2,
          tag: 'keep',
          kind: 'knowledge',
          limit: 5
        })
      ).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results.map((r) => r.handle).sort()).toEqual(['b', 'c']);
      });
    });

    test('rejects an invalid seed id', async () => {
      const tool = toolByName(allTools(), 'memory_context');
      expect(await tool.execute({ from: { id: 'a/b', scope: 'knowledge' } })).toFail();
    });

    test('fails at the schema when the seed omits its required scope', async () => {
      // scope is schema-required, so an omitted scope is rejected as an invalid
      // argument (the wire schema and the runtime contract agree — no lie).
      const tool = toolByName(allTools(), 'memory_context');
      expect(await tool.execute({ from: { id: 'a' } })).toFailWith(/invalid arguments/i);
    });

    test('a scoped seed reaches ONLY the correctly-scoped graph', async () => {
      // Two conversations reuse the stem `turn-0`; each links a same-scope `turn-1`.
      // Seeding conv-a must reach conv-a's turn-1 and NEVER conv-b's.
      const retriever = makeLinkRetriever([
        { id: 'turn-0', scope: 'conversations/conv-a', links: ['turn-1'] },
        { id: 'turn-1', scope: 'conversations/conv-a', tags: ['in-a'] },
        { id: 'turn-0', scope: 'conversations/conv-b', links: ['turn-1'] },
        { id: 'turn-1', scope: 'conversations/conv-b', tags: ['in-b'] }
      ]);
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever,
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_context'
      );
      expect(
        await tool.execute({ from: { id: 'turn-0', scope: 'conversations/conv-a' } })
      ).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results).toHaveLength(1);
        expect(out.results[0].tags).toEqual(['in-a']);
      });
    });

    test('rejects malformed arguments', async () => {
      const tool = toolByName(allTools(), 'memory_context');
      expect(await tool.execute({ hops: 1 })).toFailWith(/invalid arguments/i);
    });
  });

  describe('memory_delete', () => {
    test('deletes an existing record', async () => {
      const store = makeStore();
      const tools = createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_delete', 'memory_read']
      });
      await toolByName(tools, 'memory_write').execute({ kind: 'knowledge', entityId: 'doc-1', body: 'b' });
      expect(
        await toolByName(tools, 'memory_delete').execute({ kind: 'knowledge', entityId: 'doc-1' })
      ).toSucceedWith({ deleted: true, id: 'doc-1', entityId: 'doc-1', kind: 'knowledge' });
      expect(
        await toolByName(tools, 'memory_read').execute({ kind: 'knowledge', entityId: 'doc-1' })
      ).toSucceedWith({ found: false });
    });

    test('propagates a store failure when the record is absent', async () => {
      const tool = toolByName(allTools(), 'memory_delete');
      expect(await tool.execute({ kind: 'knowledge', entityId: 'missing' })).toFailWith(/no record found/i);
    });

    test('rejects a kind outside the whitelist', async () => {
      const tool = toolByName(allTools({ kinds: [knowledgeKind] }), 'memory_delete');
      expect(await tool.execute({ kind: 'mtm', entityId: 'conv-1:0' })).toFailWith(/not enabled/i);
    });

    test('rejects malformed arguments', async () => {
      const tool = toolByName(allTools(), 'memory_delete');
      expect(await tool.execute({ kind: 'knowledge' })).toFailWith(/invalid arguments/i);
    });
  });
});

describe('result projection (projectItem host projector + detail tier)', () => {
  interface ISearchOut {
    readonly count: number;
    readonly results: ReadonlyArray<IMemoryToolResultItem>;
  }

  /**
   * A host projector that bounds the `'gist'` body to a sentinel and passes the
   * full body through only for `'full'` — the shape a real host uses to keep the
   * default (gist) path bounded.
   */
  const boundingProjector = (
    record: IMemoryRecord<unknown>,
    detail: 'gist' | 'full'
  ): IMemoryToolItemProjection => ({
    handle: `h:${record.envelope.id}`,
    kind: record.envelope.kind,
    entityId: record.envelope.entityId,
    tags: record.envelope.tags,
    body: detail === 'full' ? record.body : '<<gist>>'
  });

  function searchToolWith(
    overrides: Partial<Parameters<typeof createMemoryTools>[0]>
  ): AiAssist.IAiClientTool {
    return toolByName(
      createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([{ id: 'doc-1', tags: ['topic'] }]),
        registry: registryWith([{ kind: knowledgeKind }]),
        ...overrides
      }),
      'memory_search'
    );
  }

  describe('schema surface', () => {
    test('memory_search declares optional detail + offset properties', () => {
      const props = schemaProperties(toolByName(allTools(), 'memory_search'));
      expect(props).toContain('detail');
      expect(props).toContain('offset');
    });

    test('memory_context declares an optional detail property', () => {
      const props = schemaProperties(toolByName(allTools(), 'memory_context'));
      expect(props).toContain('detail');
    });

    test('memory_read declares an optional detail property', () => {
      const props = schemaProperties(toolByName(allTools(), 'memory_read'));
      expect(props).toContain('detail');
    });

    test('memory_search accepts detail and offset, and rejects an out-of-enum detail', () => {
      const schema = toolByName(allTools(), 'memory_search').config.parametersSchema;
      expect(schema.convert({ detail: 'full', offset: 2 })).toSucceed();
      expect(schema.convert({ detail: 'gist' })).toSucceed();
      expect(schema.convert({ offset: 'nope' })).toFail();
      // detail is now an enum ('gist' | 'full') at the wire-schema level.
      expect(schema.convert({ detail: 'verbose' })).toFail();
    });
  });

  describe('absent projector = byte-identical default projection', () => {
    test('returns the full body and the default handle (raw id) when no projector is supplied', async () => {
      const tool = searchToolWith({});
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        const out = value as ISearchOut;
        expect(out.results[0].handle).toBe('doc-1');
        expect(out.results[0].body).toBe('body-doc-1');
      });
    });

    test('the detail tier is inert without a projector (gist and full both yield the full body)', async () => {
      const tool = searchToolWith({});
      for (const detail of ['gist', 'full'] as const) {
        expect(await tool.execute({ tag: 'topic', detail })).toSucceedAndSatisfy((value) => {
          expect((value as ISearchOut).results[0].body).toBe('body-doc-1');
        });
      }
    });
  });

  describe('host projector + detail tier', () => {
    test('defaults to the bounded gist projection when detail is absent', async () => {
      const tool = searchToolWith({ projectItem: boundingProjector });
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        const out = value as ISearchOut;
        expect(out.results[0].handle).toBe('h:doc-1');
        expect(out.results[0].body).toBe('<<gist>>');
      });
    });

    test('opts into the full body only when detail=full is requested', async () => {
      const tool = searchToolWith({ projectItem: boundingProjector });
      expect(await tool.execute({ tag: 'topic', detail: 'full' })).toSucceedAndSatisfy((value) => {
        expect((value as ISearchOut).results[0].body).toBe('body-doc-1');
      });
    });

    test('an out-of-enum detail is rejected at the schema boundary', async () => {
      // detail is a JsonSchema.enumOf(['gist','full']); the tool re-validates args
      // on execute, so an out-of-enum value fails loudly rather than reaching the projector.
      const tool = searchToolWith({ projectItem: boundingProjector });
      expect(await tool.execute({ tag: 'topic', detail: 'verbose' })).toFailWith(/invalid arguments/i);
    });

    test('an explicit detail=gist stays bounded (the non-full branch)', async () => {
      const tool = searchToolWith({ projectItem: boundingProjector });
      expect(await tool.execute({ tag: 'topic', detail: 'gist' })).toSucceedAndSatisfy((value) => {
        expect((value as ISearchOut).results[0].body).toBe('<<gist>>');
      });
    });

    test('memory_context routes its results through the host projector', async () => {
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeLinkRetriever([{ id: 'a', links: ['b'] }, { id: 'b' }]),
          registry: registryWith([{ kind: knowledgeKind }]),
          projectItem: boundingProjector
        }),
        'memory_context'
      );
      expect(
        await tool.execute({ from: { id: 'a', scope: 'knowledge' }, detail: 'full' })
      ).toSucceedAndSatisfy((value) => {
        const out = value as { results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.results.map((r) => r.handle)).toEqual(['h:b']);
        expect(out.results[0].body).toBe('body-b');
      });
    });

    test('a throwing host projector degrades to the default full-body projection (does not crash search)', async () => {
      const tool = searchToolWith({
        projectItem: () => {
          throw new Error('host projector blew up');
        }
      });
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        const out = value as ISearchOut;
        // Degraded to the built-in default: raw-id handle + full body.
        expect(out.results[0].handle).toBe('doc-1');
        expect(out.results[0].body).toBe('body-doc-1');
      });
    });

    test('a throwing projector still honors the handleFor hook in the fallback path', async () => {
      const tool = searchToolWith({
        handleFor: (r) => `@${r.envelope.id}`,
        projectItem: () => {
          throw new Error('nope');
        }
      });
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        expect((value as ISearchOut).results[0].handle).toBe('@doc-1');
      });
    });
  });

  describe('offset threading (memory_search)', () => {
    test('threads offset into the query to page the ordered result window', async () => {
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeRetriever([
            { id: 'doc-1', tags: ['topic'], updated: 30 },
            { id: 'doc-2', tags: ['topic'], updated: 20 },
            { id: 'doc-3', tags: ['topic'], updated: 10 }
          ]),
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_search'
      );
      // Recency-ordered [doc-1, doc-2, doc-3]; offset 1 + limit 1 → [doc-2].
      expect(await tool.execute({ tag: 'topic', offset: 1, limit: 1 })).toSucceedAndSatisfy((value) => {
        const out = value as ISearchOut;
        expect(out.count).toBe(1);
        expect(out.results.map((r) => r.handle)).toEqual(['doc-2']);
      });
    });
  });

  describe('memory_read detail (explicit drill-in defaults to FULL)', () => {
    interface IReadOut {
      readonly found: boolean;
      readonly item: IMemoryToolResultItem;
    }

    async function readToolWith(
      projector?: (record: IMemoryRecord<unknown>, detail: 'gist' | 'full') => IMemoryToolItemProjection
    ): Promise<AiAssist.IAiClientTool> {
      const tools = createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: knowledgeKind }]),
        codecs,
        tools: ['memory_write', 'memory_read'],
        ...(projector !== undefined ? { projectItem: projector } : {})
      });
      await toolByName(tools, 'memory_write').execute({
        kind: 'knowledge',
        entityId: 'doc-1',
        body: 'FULLBODY'
      });
      return toolByName(tools, 'memory_read');
    }

    test('defaults to the FULL body (drill-in) with a bounding projector', async () => {
      const tool = await readToolWith(boundingProjector);
      expect(await tool.execute({ kind: 'knowledge', entityId: 'doc-1' })).toSucceedAndSatisfy((value) => {
        expect((value as IReadOut).item.body).toBe('FULLBODY');
      });
    });

    test('opts down to gist only when detail=gist is requested', async () => {
      const tool = await readToolWith(boundingProjector);
      expect(
        await tool.execute({ kind: 'knowledge', entityId: 'doc-1', detail: 'gist' })
      ).toSucceedAndSatisfy((value) => {
        expect((value as IReadOut).item.body).toBe('<<gist>>');
      });
    });

    test('is byte-identical for a no-projector consumer (full body regardless of detail)', async () => {
      const tool = await readToolWith(undefined);
      for (const args of [
        { kind: 'knowledge', entityId: 'doc-1' },
        { kind: 'knowledge', entityId: 'doc-1', detail: 'gist' }
      ]) {
        expect(await tool.execute(args)).toSucceedAndSatisfy((value) => {
          expect((value as IReadOut).item.body).toBe('FULLBODY');
        });
      }
    });
  });
});

describe('result items carry their scope', () => {
  interface IItemsOut {
    readonly count: number;
    readonly results: ReadonlyArray<IMemoryToolResultItem>;
  }

  /**
   * An `IMemoryStore` double whose identity resolution always fails, for the
   * scope-failure paths: by returning a `Failure`, or by throwing.
   */
  function unresolvableStore(record?: IMemoryRecord<unknown>, mode: 'fail' | 'throw' = 'fail'): IMemoryStore {
    return {
      resolveIdentity: () => {
        if (mode === 'throw') {
          throw new Error('resolver blew up');
        }
        return fail('no codec for this kind');
      },
      get: async () => succeed(record),
      getById: async () => fail('unused'),
      list: async () => succeed([]),
      listEntries: async () => succeed([]),
      openEntrySnapshot: () => fail('unused'),
      listScoped: async () => succeed([]),
      resolveRecord: () => succeed(undefined),
      coverage: async () => succeed({ records: new Map<Kind, number>() }),
      asRecordSource: () => ({ list: async () => succeed({ records: [] }) }),
      dedupScopeFor: () => 'content',
      embedsKind: () => true,
      reconcile: async (kind: Kind) =>
        succeed({ artifact: 'rank' as const, kind, examined: 0, repaired: 0, failed: [] }),
      put: async (r) => succeedWithDetail(r),
      delete: async () => failWithDetail('unused', { code: 'io' })
    };
  }

  /**
   * A real store holding two MTM turns that share the stem `turn-3` in two
   * conversations, with tools whose retriever indexes that store.
   */
  async function twoConversations(): Promise<{
    store: FileTreeMemoryStore;
    tools: ReadonlyArray<AiAssist.IAiClientTool>;
  }> {
    const store = makeStore();
    const registry = registryWith([{ kind: knowledgeKind }, { kind: mtmKind }]);
    const writer = toolByName(
      createMemoryTools({ store, retriever: makeRetriever([]), registry, codecs, tools: ['memory_write'] }),
      'memory_write'
    );
    (await writer.execute({ kind: 'mtm', entityId: 'conv-a:3', body: 'turn in a', tags: ['t'] })).orThrow();
    (await writer.execute({ kind: 'mtm', entityId: 'conv-b:3', body: 'turn in b', tags: ['t'] })).orThrow();
    const index = MemoryIndex.create().orThrow();
    index.rebuild((await store.listEntries()).orThrow()).orThrow();
    const retriever = RecencyRetriever.create({ index, resolver: store }).orThrow();
    const tools = createMemoryTools({
      store,
      retriever,
      registry,
      codecs,
      tools: ['memory_write', 'memory_read', 'memory_search']
    });
    return { store, tools };
  }

  test('two same-id records in different scopes come back distinguishable', async () => {
    const { tools } = await twoConversations();
    expect(await toolByName(tools, 'memory_search').execute({ kind: 'mtm' })).toSucceedAndSatisfy((value) => {
      const out = value as IItemsOut;
      expect(out.count).toBe(2);
      // The handles collide; the scopes do not, and each is the record's own.
      expect(out.results.map((r) => r.handle)).toEqual(['turn-3', 'turn-3']);
      expect(out.results.map((r) => [r.entityId, r.scope]).sort()).toEqual([
        ['conv-a:3', 'conversations/conv-a'],
        ['conv-b:3', 'conversations/conv-b']
      ]);
    });
  });

  test("a write that links with a copied { id, scope } targets the other scope's record", async () => {
    const { store, tools } = await twoConversations();
    const found = (await toolByName(tools, 'memory_search').execute({ kind: 'mtm' })).orThrow() as IItemsOut;
    const inB = found.results.find((r) => r.entityId === 'conv-b:3');
    expect(inB).toBeDefined();
    expect(
      await toolByName(tools, 'memory_write').execute({
        kind: 'knowledge',
        entityId: 'note-1',
        body: 'about the b turn',
        links: [{ type: 'mtm-ref', target: { id: inB?.id, scope: inB?.scope } }]
      })
    ).toSucceed();
    expect(await store.get(knowledgeKind, 'note-1' as EntityId)).toSucceedAndSatisfy((rec) => {
      expect(rec?.envelope.links).toEqual([
        { type: 'mtm-ref', target: { scope: 'conversations/conv-b', id: 'turn-3' } }
      ]);
      // The edge resolves to conv-b's turn, not conv-a's.
      const target = rec!.envelope.links[0].target;
      expect(store.resolveRecord(target.scope, target.id)).toSucceedAndSatisfy((linked) => {
        expect(linked?.envelope.entityId).toBe('conv-b:3');
      });
    });
  });

  test("an omitted link scope still defaults to the writer's own scope", async () => {
    const { store, tools } = await twoConversations();
    expect(
      await toolByName(tools, 'memory_write').execute({
        kind: 'mtm',
        entityId: 'conv-a:4',
        body: 'follow-up in a',
        links: [{ type: 'rel', target: { id: 'turn-3' } }]
      })
    ).toSucceedAndSatisfy((value) => {
      expect((value as IMemoryWriteResult).scope).toBe('conversations/conv-a');
    });
    expect(await store.get(mtmKind, 'conv-a:4' as EntityId)).toSucceedAndSatisfy((rec) => {
      expect(rec?.envelope.links).toEqual([
        { type: 'rel', target: { scope: 'conversations/conv-a', id: 'turn-3' } }
      ]);
    });
  });

  test('memory_read and memory_context items carry the scope too', async () => {
    const { tools } = await twoConversations();
    expect(
      await toolByName(tools, 'memory_read').execute({ kind: 'mtm', entityId: 'conv-b:3' })
    ).toSucceedAndSatisfy((value) => {
      expect((value as { item: IMemoryToolResultItem }).item.scope).toBe('conversations/conv-b');
    });
    const context = toolByName(
      createMemoryTools({
        store: makeStore(),
        retriever: makeLinkRetriever([{ id: 'a', links: ['b'] }, { id: 'b' }]),
        registry: registryWith([{ kind: knowledgeKind }])
      }),
      'memory_context'
    );
    expect(await context.execute({ from: { id: 'a', scope: 'knowledge' } })).toSucceedAndSatisfy((value) => {
      expect((value as IItemsOut).results.map((r) => [r.handle, r.scope])).toEqual([['b', 'knowledge']]);
    });
  });

  test('a host projector can neither drop nor override the id or scope', async () => {
    const forging = (record: IMemoryRecord<unknown>): IMemoryToolItemProjection => {
      const projected = {
        handle: `h:${record.envelope.id}`,
        kind: record.envelope.kind,
        entityId: record.envelope.entityId,
        tags: record.envelope.tags,
        body: '<<gist>>',
        id: 'forged-id',
        scope: 'forged'
      };
      return projected;
    };
    const omitting = (record: IMemoryRecord<unknown>): IMemoryToolItemProjection => ({
      handle: `h:${record.envelope.id}`,
      kind: record.envelope.kind,
      entityId: record.envelope.entityId,
      tags: record.envelope.tags,
      body: '<<gist>>'
    });
    for (const projector of [forging, omitting]) {
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeRetriever([{ id: 'doc-1', tags: ['topic'] }]),
          registry: registryWith([{ kind: knowledgeKind }]),
          projectItem: projector
        }),
        'memory_search'
      );
      expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
        const item = (value as IItemsOut).results[0];
        expect(item.handle).toBe('h:doc-1');
        expect(item.body).toBe('<<gist>>');
        expect(item.id).toBe('doc-1');
        expect(item.scope).toBe('knowledge');
      });
    }
  });

  test('the descriptions tell the model to copy both id and scope', () => {
    const tools = allTools();
    expect(toolByName(tools, 'memory_search').config.description).toMatch(
      /copy `id` and `scope` from the result/
    );
    const write = toolByName(tools, 'memory_write').config.parametersSchema.toJson() as JsonObject;
    const links = (write.properties as JsonObject).links as JsonObject;
    const target = ((links.items as JsonObject).properties as JsonObject).target as JsonObject;
    const targetScope = (target.properties as JsonObject).scope as JsonObject;
    expect(targetScope.description).toMatch(/copy `scope` from the same result/);
    const context = toolByName(tools, 'memory_context').config.parametersSchema.toJson() as JsonObject;
    const from = (context.properties as JsonObject).from as JsonObject;
    const seedScope = (from.properties as JsonObject).scope as JsonObject;
    expect(seedScope.description).toMatch(/copy `scope` from the same result item/);
  });

  describe('a record whose scope cannot be resolved fails loudly', () => {
    test('memory_search', async () => {
      // A single retriever, so no merge strategy resolves (and fails on) the scope first.
      const unscoped: ReadonlyArray<IEntrySpec> = [{ id: 'x-1', kind: 'other', tags: ['topic'] }];
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: RecencyRetriever.create({
            index: makeIndex(unscoped),
            resolver: resolverFor(unscoped)
          }).orThrow(),
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_search'
      );
      expect(await tool.execute({ tag: 'topic' })).toFailWith(
        /memory_search: cannot resolve the scope of record 'x-1' \(kind 'other'\)/
      );
    });

    test('memory_context', async () => {
      const tool = toolByName(
        createMemoryTools({
          store: makeStore(),
          retriever: makeLinkRetriever([
            { id: 'a', links: ['x-1'] },
            { id: 'x-1', kind: 'other' }
          ]),
          registry: registryWith([{ kind: knowledgeKind }])
        }),
        'memory_context'
      );
      expect(await tool.execute({ from: { id: 'a', scope: 'knowledge' } })).toFailWith(
        /memory_context: cannot resolve the scope of record 'x-1'/
      );
    });

    test('memory_read', async () => {
      const tool = toolByName(
        createMemoryTools({
          store: unresolvableStore(makeEntry({ id: 'doc-1' }).record),
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          tools: ['memory_read']
        }),
        'memory_read'
      );
      expect(await tool.execute({ kind: 'knowledge', entityId: 'doc-1' })).toFailWith(
        /memory_read: cannot resolve the scope of record 'doc-1'.*no codec/
      );
    });

    test('memory_write', async () => {
      const tool = toolByName(
        createMemoryTools({
          store: unresolvableStore(),
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          codecs,
          tools: ['memory_write']
        }),
        'memory_write'
      );
      expect(await tool.execute({ kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /memory_write: cannot resolve the stored record's scope: no codec/
      );
    });

    test('a store whose resolver throws yields a failure, not an escaped throw (read and write)', async () => {
      const read = toolByName(
        createMemoryTools({
          store: unresolvableStore(makeEntry({ id: 'doc-1' }).record, 'throw'),
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          tools: ['memory_read']
        }),
        'memory_read'
      );
      expect(await read.execute({ kind: 'knowledge', entityId: 'doc-1' })).toFailWith(
        /memory_read: cannot resolve the scope of record 'doc-1'.*resolver blew up/
      );
      const write = toolByName(
        createMemoryTools({
          store: unresolvableStore(undefined, 'throw'),
          retriever: makeRetriever([]),
          registry: registryWith([{ kind: knowledgeKind }]),
          codecs,
          tools: ['memory_write']
        }),
        'memory_write'
      );
      expect(await write.execute({ kind: 'knowledge', entityId: 'doc-1', body: 'x' })).toFailWith(
        /memory_write: cannot resolve the stored record's scope: resolver blew up/
      );
    });
  });

  test("a versioned (temporal) kind's item carries the entity's scope, beside the version-stem handle", async () => {
    const factKind: Kind = 'fact' as Kind;
    const store = FileTreeMemoryStore.create({
      root: mutableRoot(),
      registry: registryWith([{ kind: factKind }]),
      codecs: new Map<Kind, IIdentityCodec>([[factKind, TemporalIdentityCodec.create('facts').orThrow()]]),
      writePolicies: new Map<Kind, IWritePolicy>([[factKind, TemporalVersionedPolicy.create().orThrow()]])
    }).orThrow();
    const record: IMemoryRecord<unknown> = {
      envelope: envelopeConverter
        .convert({
          id: 'fact-1',
          entityId: 'fact-1',
          kind: 'fact',
          tags: [],
          links: [],
          created: 0,
          updated: 0,
          seq: 0,
          contentHash: '',
          provenance: { source: 'agent' },
          temporal: { valid_at: 1 }
        })
        .orThrow(),
      body: 'a fact'
    };
    (await store.put(record)).orThrow();
    const tool = toolByName(
      createMemoryTools({
        store,
        retriever: makeRetriever([]),
        registry: registryWith([{ kind: factKind }]),
        tools: ['memory_read']
      }),
      'memory_read'
    );
    expect(await tool.execute({ kind: 'fact', entityId: 'fact-1' })).toSucceedAndSatisfy((value) => {
      const item = (value as { found: boolean; item: IMemoryToolResultItem }).item;
      // The handle is the version stem; the scope is the entity's directory, shared by every version.
      expect(item.handle).toMatch(/^fact-1-v\d+$/);
      expect(item.scope).toBe('facts/entities/fact-1');
    });
  });

  // The handle is the display mnemonic; the address is the tool-owned `id` + `scope`.
  test('id and scope are present alongside a handleFor mnemonic', async () => {
    const tool = toolByName(
      createMemoryTools({
        store: makeStore(),
        retriever: makeRetriever([{ id: 'doc-1', tags: ['topic'] }]),
        registry: registryWith([{ kind: knowledgeKind }]),
        handleFor: (r) => `@${r.envelope.id}`
      }),
      'memory_search'
    );
    expect(await tool.execute({ tag: 'topic' })).toSucceedAndSatisfy((value) => {
      const item = (value as IItemsOut).results[0];
      const expected = { handle: '@doc-1', id: 'doc-1', scope: 'knowledge' };
      expect({ handle: item.handle, id: item.id, scope: item.scope }).toEqual(expected);
    });
  });

  describe('with a handleFor mnemonic, a copied { id, scope } still addresses the right record', () => {
    // A portable-set mnemonic: the MemoryId converter would ACCEPT it as an id, so a
    // link built from the handle would dangle silently. Links must use `id`.
    const mnemonic = (r: IMemoryRecord<unknown>): string =>
      `mnemonic-${r.envelope.entityId.replace(':', '-')}`;

    async function seeded(): Promise<{
      store: FileTreeMemoryStore;
      tools: (retriever: 'search' | 'context') => ReadonlyArray<AiAssist.IAiClientTool>;
    }> {
      const store = makeStore();
      const registry = registryWith([{ kind: knowledgeKind }, { kind: mtmKind }]);
      const writer = toolByName(
        createMemoryTools({ store, retriever: makeRetriever([]), registry, codecs, tools: ['memory_write'] }),
        'memory_write'
      );
      (await writer.execute({ kind: 'mtm', entityId: 'conv-a:3', body: 'turn in a' })).orThrow();
      (await writer.execute({ kind: 'mtm', entityId: 'conv-b:3', body: 'turn in b' })).orThrow();
      const tools = (retriever: 'search' | 'context'): ReadonlyArray<AiAssist.IAiClientTool> => {
        // Each tool re-indexes the store before it runs, so records written since are visible.
        const index = MemoryIndex.create().orThrow();
        return createMemoryTools({
          store,
          retriever:
            retriever === 'search'
              ? RecencyRetriever.create({ index, resolver: store }).orThrow()
              : LinkTraversalRetriever.create({ index, resolver: store }).orThrow(),
          registry,
          codecs,
          handleFor: mnemonic,
          tools: ['memory_write', 'memory_search', 'memory_context']
        }).map((tool) => ({
          config: tool.config,
          execute: async (args: unknown): Promise<Result<unknown>> => {
            index.rebuild((await store.listEntries()).orThrow()).orThrow();
            return tool.execute(args);
          }
        }));
      };
      return { store, tools };
    }

    async function itemFor(
      tools: ReadonlyArray<AiAssist.IAiClientTool>,
      kind: string,
      entityId: string
    ): Promise<IMemoryToolResultItem | undefined> {
      const found = (await toolByName(tools, 'memory_search').execute({ kind })).orThrow() as IItemsOut;
      return found.results.find((r) => r.entityId === entityId);
    }

    test('a memory_write link built from the copied { id, scope } resolves to that record', async () => {
      const { store, tools } = await seeded();
      const search = tools('search');
      const inB = await itemFor(search, 'mtm', 'conv-b:3');
      expect(inB?.handle).toBe('mnemonic-conv-b-3');
      expect(
        await toolByName(search, 'memory_write').execute({
          kind: 'knowledge',
          entityId: 'note-1',
          body: 'about the b turn',
          links: [{ type: 'mtm-ref', target: { id: inB?.id, scope: inB?.scope } }]
        })
      ).toSucceed();
      expect(await store.get(knowledgeKind, 'note-1' as EntityId)).toSucceedAndSatisfy((rec) => {
        const target = rec!.envelope.links[0].target;
        expect(target).toEqual({ scope: 'conversations/conv-b', id: 'turn-3' });
        expect(store.resolveRecord(target.scope, target.id)).toSucceedAndSatisfy((linked) => {
          expect(linked?.envelope.entityId).toBe('conv-b:3');
        });
      });
    });

    test('a memory_context seed built from the copied { id, scope } traverses from that record', async () => {
      const { tools } = await seeded();
      const search = tools('search');
      const inB = await itemFor(search, 'mtm', 'conv-b:3');
      // A note that links to conv-b's turn, then seed traversal from the note's own result.
      (
        await toolByName(search, 'memory_write').execute({
          kind: 'knowledge',
          entityId: 'note-1',
          body: 'about the b turn',
          links: [{ type: 'mtm-ref', target: { id: inB?.id, scope: inB?.scope } }]
        })
      ).orThrow();
      const note = await itemFor(search, 'knowledge', 'note-1');
      expect(note?.handle).toBe('mnemonic-note-1');
      expect(
        await toolByName(tools('context'), 'memory_context').execute({
          from: { id: note?.id, scope: note?.scope }
        })
      ).toSucceedAndSatisfy((value) => {
        const out = value as { seed: IEdgeTarget; results: ReadonlyArray<IMemoryToolResultItem> };
        expect(out.seed).toEqual({ scope: 'knowledge', id: 'note-1' });
        expect(out.results.map((r) => [r.entityId, r.id, r.scope])).toEqual([
          ['conv-b:3', 'turn-3', 'conversations/conv-b']
        ]);
      });
    });
  });
});
