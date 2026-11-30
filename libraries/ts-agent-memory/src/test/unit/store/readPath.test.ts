/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

/**
 * The store's record read path costs a constant number of directory operations, whatever the
 * sibling count, on every backend — and a write or delete is seen by the very next read.
 *
 * One test per call site that used to list a directory, because the listing moved out of each of
 * them into a shared single-name lookup: a call site reverted to listing fails its own row.
 */

import '@fgv/ts-utils-jest';
import fs from 'fs';
import path from 'path';
import { Converters, Result } from '@fgv/ts-utils';
import {
  BodyConverterRegistry,
  EntityId,
  FileTreeMemoryStore,
  IEdgeTarget,
  IIndexedMemoryEntry,
  IIndexedMemoryRecord,
  IMemoryIndex,
  MemoryIndex,
  MemoryIndexPatchOp,
  Tag,
  IIdentityCodec,
  IMemoryRecord,
  IWritePolicy,
  Kind,
  KnowledgeIdentityCodec,
  LtmIdentityCodec,
  MemoryCapCullPolicy,
  MemoryId,
  MemoryScopeKey,
  RankProjector,
  TemporalIdentityCodec,
  TemporalVersionedPolicy
} from '../../../index';
import { CountedBackend, ICountedRoot, countedRoot } from '../../helpers/countingRoots';

const noteKind: Kind = 'note' as Kind;
const factKind: Kind = 'fact' as Kind;
const turnKind: Kind = 'turn' as Kind;
const knowledge: MemoryScopeKey = 'knowledge' as MemoryScopeKey;

const SIBLINGS: number = 40;

function record(kind: Kind, id: string, body: string): IMemoryRecord<unknown> {
  return {
    envelope: {
      id: id as MemoryId,
      entityId: id as EntityId,
      kind,
      tags: [],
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

let clockValue: number = 1;

/** The default index, counting `entries()` calls: a write's selections should never make one. */
class EntriesCountingIndex implements IMemoryIndex {
  public entriesCalls: number = 0;
  private readonly _inner: MemoryIndex = MemoryIndex.create().orThrow();
  public rebuild(entries: ReadonlyArray<IIndexedMemoryEntry>): Result<number> {
    return this._inner.rebuild(entries);
  }
  public patch(op: MemoryIndexPatchOp, entry: IIndexedMemoryRecord): Result<IIndexedMemoryRecord> {
    return this._inner.patch(op, entry);
  }
  public entries(): ReadonlyArray<IIndexedMemoryEntry> {
    this.entriesCalls++;
    return this._inner.entries();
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
  public entriesInScope(scope: MemoryScopeKey): ReadonlyArray<IIndexedMemoryEntry> {
    return this._inner.entriesInScope(scope);
  }
}

function open(
  root: ICountedRoot,
  opts: { turnCap?: number; rank?: boolean; index?: IMemoryIndex } = {}
): FileTreeMemoryStore {
  const registry = BodyConverterRegistry.create().orThrow();
  for (const kind of [noteKind, factKind, turnKind]) {
    registry.register(kind, Converters.string);
  }
  const codecs = new Map<Kind, IIdentityCodec>([
    [noteKind, new KnowledgeIdentityCodec()],
    [factKind, TemporalIdentityCodec.create('facts').orThrow()],
    [turnKind, new LtmIdentityCodec()]
  ]);
  const writePolicies = new Map<Kind, IWritePolicy>([
    [factKind, TemporalVersionedPolicy.create().orThrow()],
    [turnKind, MemoryCapCullPolicy.create({ maxRecords: opts.turnCap, mutableFields: ['body'] }).orThrow()]
  ]);
  const rankProjectors = new Map<Kind, RankProjector>(
    opts.rank === true ? [[noteKind, (r: IMemoryRecord<unknown>): number => String(r.body).length]] : []
  );
  return FileTreeMemoryStore.create({
    root: root.root,
    registry,
    codecs,
    writePolicies,
    rankProjectors,
    index: opts.index,
    clock: () => clockValue++
  }).orThrow();
}

/** A store whose scopes are wide: SIBLINGS notes, facts and turns already in place. */
async function seeded(
  root: ICountedRoot,
  opts: { turnCap?: number; rank?: boolean } = {}
): Promise<FileTreeMemoryStore> {
  const seeder = open(root);
  for (let i = 0; i < SIBLINGS; i++) {
    (await seeder.put(record(noteKind, `note-${i}`, `note body ${i}`))).orThrow();
    (await seeder.put(record(factKind, `fact-${i}`, `fact body ${i}`))).orThrow();
    (await seeder.put(record(turnKind, `turn-${i}`, `turn body ${i}`))).orThrow();
  }
  seeder.dispose();
  const store = open(root, opts);
  root.reset();
  return store;
}

describe.each<CountedBackend>(['memory', 'fs'])('record read path (%s)', (backend) => {
  let root: ICountedRoot;
  let store: FileTreeMemoryStore;

  beforeEach(async () => {
    root = countedRoot(backend);
    store = await seeded(root);
  });

  afterEach(() => {
    store.dispose();
    root.cleanup();
  });

  /** Run `op`, require it to list nothing, and hand back its result. */
  async function listsNothing<T>(op: () => Promise<T> | T): Promise<T> {
    root.reset();
    const result: T = await op();
    expect(root.counts.listings).toBe(0);
    expect(root.counts.entries).toBe(0);
    return result;
  }

  test('get of a flat record lists nothing and reads one file', async () => {
    expect(await listsNothing(() => store.get(noteKind, 'note-7' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('note body 7')
    );
    expect(root.counts.reads).toBe(1);
  });

  test('get of an absent flat record lists and reads nothing', async () => {
    expect(await listsNothing(() => store.get(noteKind, 'absent' as EntityId))).toSucceedWith(undefined);
    expect(root.counts.reads).toBe(0);
  });

  test('get of a versioned record lists nothing', async () => {
    expect(await listsNothing(() => store.get(factKind, 'fact-3' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('fact body 3')
    );
  });

  test('get of a versioned record whose entity directory is absent lists nothing', async () => {
    expect(await listsNothing(() => store.get(factKind, 'absent' as EntityId))).toSucceedWith(undefined);
  });

  test('getById lists nothing', async () => {
    expect(await listsNothing(() => store.getById(knowledge, 'note-2' as MemoryId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('note body 2')
    );
  });

  test('resolveRecord lists nothing', async () => {
    expect(
      await listsNothing(() => store.resolveRecord(knowledge, 'note-4' as MemoryId))
    ).toSucceedAndSatisfy((r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('note body 4'));
  });

  test('list materializes without listing', async () => {
    expect(await listsNothing(() => store.list({ kind: noteKind }))).toSucceedAndSatisfy(
      (records: ReadonlyArray<IMemoryRecord<unknown>>) => expect(records).toHaveLength(SIBLINGS)
    );
    expect(root.counts.reads).toBe(SIBLINGS);
  });

  test('a first write lists nothing and reads no sibling, and the next read sees it', async () => {
    expect(await listsNothing(() => store.put(record(noteKind, 'fresh', 'fresh body')))).toSucceed();
    expect(root.counts.reads).toBe(0);
    expect(await listsNothing(() => store.get(noteKind, 'fresh' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('fresh body')
    );
  });

  test('an update lists nothing, and the next read sees the new body', async () => {
    expect(await listsNothing(() => store.put(record(noteKind, 'note-1', 'revised')))).toSucceed();
    expect(await listsNothing(() => store.get(noteKind, 'note-1' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('revised')
    );
  });

  test('a new version lists nothing, and the next read sees it as current', async () => {
    expect(await listsNothing(() => store.put(record(factKind, 'fact-1', 'fact revised')))).toSucceed();
    expect(await listsNothing(() => store.get(factKind, 'fact-1' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('fact revised')
    );
  });

  test('a first version of a new entity lists nothing', async () => {
    expect(await listsNothing(() => store.put(record(factKind, 'fact-new', 'new fact')))).toSucceed();
    expect(await listsNothing(() => store.get(factKind, 'fact-new' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('new fact')
    );
  });

  test('a flat delete lists nothing, and the next read sees the record gone', async () => {
    expect(await listsNothing(() => store.delete(noteKind, 'note-5' as EntityId))).toSucceed();
    expect(await listsNothing(() => store.get(noteKind, 'note-5' as EntityId))).toSucceedWith(undefined);
    expect(await store.list({ kind: noteKind })).toSucceedAndSatisfy((r: ReadonlyArray<unknown>) =>
      expect(r).toHaveLength(SIBLINGS - 1)
    );
  });

  test('a versioned delete lists nothing, and the next read sees no current version', async () => {
    expect(await listsNothing(() => store.delete(factKind, 'fact-5' as EntityId))).toSucceed();
    expect(await listsNothing(() => store.get(factKind, 'fact-5' as EntityId))).toSucceedWith(undefined);
  });

  test('a write after a delete is seen by the next read', async () => {
    (await store.delete(noteKind, 'note-6' as EntityId)).orThrow();
    (await store.put(record(noteKind, 'note-6', 'back again'))).orThrow();
    expect(await listsNothing(() => store.get(noteKind, 'note-6' as EntityId))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('back again')
    );
  });

  test('an uncapped policy reads no sibling on write', async () => {
    expect(await listsNothing(() => store.put(record(turnKind, 'turn-new', 'new turn')))).toSucceed();
    expect(root.counts.reads).toBe(0);
  });

  test('a capped policy reads its cohort, and its eviction lists nothing', async () => {
    store.dispose();
    store = open(root, { turnCap: SIBLINGS });
    expect(
      await listsNothing(() => store.put(record(turnKind, 'turn-over', 'over the cap')))
    ).toSucceedAndSatisfy((r: IMemoryRecord<unknown>) => expect(r.envelope.id).toBe('turn-over'));
    // The cohort, plus the eviction's own read of the one record it culls.
    expect(root.counts.reads).toBe(SIBLINGS + 1);
    expect(await store.list({ kind: turnKind })).toSucceedAndSatisfy((r: ReadonlyArray<unknown>) =>
      expect(r).toHaveLength(SIBLINGS)
    );
  });

  test('a rank reconcile rewrites through single-name lookups', async () => {
    store.dispose();
    store = open(root, { rank: true });
    expect(await listsNothing(() => store.reconcile(noteKind, 'rank'))).toSucceedAndSatisfy(
      (report: unknown) => expect(report).toMatchObject({ repaired: SIBLINGS })
    );
    expect(await store.get(noteKind, 'note-9' as EntityId)).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.envelope.rank).toBe('note body 9'.length)
    );
  });
});

describe('record read path (fs) — what a listing hides stays hidden', () => {
  let root: ICountedRoot;
  let store: FileTreeMemoryStore;

  beforeEach(async () => {
    root = countedRoot('fs');
    store = await seeded(root);
  });

  afterEach(() => {
    store.dispose();
    root.cleanup();
  });

  test('a record file that is a symbolic link is not read, as the open walk does not index it', async () => {
    const dir: string = path.join(root.diskPath as string, 'knowledge');
    fs.symlinkSync(path.join(dir, 'note-1.md'), path.join(dir, 'linked.md'));
    expect(await store.get(noteKind, 'linked' as EntityId)).toSucceedWith(undefined);
    expect(await store.getById(knowledge, 'linked' as MemoryId)).toSucceedWith(undefined);
  });

  test('a scope directory that is a symbolic link is not read through', async () => {
    const base: string = root.diskPath as string;
    fs.renameSync(path.join(base, 'facts', 'entities', 'fact-2'), path.join(base, 'moved'));
    fs.symlinkSync(path.join(base, 'moved'), path.join(base, 'facts', 'entities', 'fact-2'));
    expect(
      await store.resolveRecord('facts/entities/fact-2' as MemoryScopeKey, 'x' as MemoryId)
    ).toSucceedWith(undefined);
    expect(await store.list({ scope: 'facts/entities/fact-2' as MemoryScopeKey })).toSucceedAndSatisfy(
      (records: ReadonlyArray<unknown>) => expect(records).toHaveLength(0)
    );
  });
});

describe('record read path — a directory item without getChild', () => {
  test('falls back to listing and still reads and writes correctly', async () => {
    const root = countedRoot('memory');
    const plain = root.root;
    // Hide the optional method so the store must list.
    const bare: typeof plain = Object.create(plain, { getChild: { value: undefined } });
    const registry = BodyConverterRegistry.create().orThrow();
    registry.register(noteKind, Converters.string);
    const store = FileTreeMemoryStore.create({
      root: bare,
      registry,
      codecs: new Map<Kind, IIdentityCodec>([[noteKind, new KnowledgeIdentityCodec()]])
    }).orThrow();
    expect(await store.put(record(noteKind, 'a', 'body a'))).toSucceed();
    expect(await store.get(noteKind, 'a' as EntityId)).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown> | undefined) => expect(r?.body).toBe('body a')
    );
    expect(root.counts.listings).toBeGreaterThan(0);
    store.dispose();
    root.cleanup();
  });
});

describe('store write path — selections by scope, not by vault', () => {
  let root: ICountedRoot;
  let index: EntriesCountingIndex;
  let store: FileTreeMemoryStore;

  beforeEach(async () => {
    root = countedRoot('memory');
    (await seeded(root)).dispose();
    index = new EntriesCountingIndex();
    store = open(root, { index, turnCap: SIBLINGS + 10 });
    index.entriesCalls = 0;
  });

  afterEach(() => {
    store.dispose();
    root.cleanup();
  });

  test('a content-deduplicated put scans only its scope', async () => {
    expect(await store.put(record(noteKind, 'copy', 'note body 3'))).toSucceedAndSatisfy(
      (r: IMemoryRecord<unknown>) => expect(r.envelope.id).toBe('note-3')
    );
    expect(index.entriesCalls).toBe(0);
  });

  test("a capped policy's cohort is selected by scope", async () => {
    expect(await store.put(record(turnKind, 'turn-new', 'new turn'))).toSucceed();
    expect(index.entriesCalls).toBe(0);
  });

  test("a versioned put selects the entity's history by scope", async () => {
    expect(await store.put(record(factKind, 'fact-1', 'fact revised'))).toSucceed();
    expect(index.entriesCalls).toBe(0);
  });

  test("a versioned get selects the entity's current version by scope", async () => {
    expect(await store.get(factKind, 'fact-2' as EntityId)).toSucceed();
    expect(index.entriesCalls).toBe(0);
  });

  test("a versioned delete selects the entity's history by scope", async () => {
    expect(await store.delete(factKind, 'fact-4' as EntityId)).toSucceed();
    expect(index.entriesCalls).toBe(0);
  });
});

describe('record read path (fs) — a directory that resolves names case-insensitively', () => {
  const realLstat: typeof fs.lstatSync = fs.lstatSync;
  const realRealpath: typeof fs.realpathSync.native = fs.realpathSync.native;
  let root: ICountedRoot;

  /** The on-disk spelling a case-insensitive volume resolves `p`'s last component to. */
  function folded(p: string): string | undefined {
    const parent = path.dirname(p);
    const wanted = path.basename(p).toLowerCase();
    const match = fs.existsSync(parent)
      ? fs.readdirSync(parent).find((n) => n.toLowerCase() === wanted)
      : undefined;
    return match === undefined ? undefined : path.join(parent, match);
  }

  beforeEach(async () => {
    root = countedRoot('fs');
    const seeder = open(root);
    (await seeder.put(record(noteKind, 'note', 'lower-case id'))).orThrow();
    seeder.dispose();
    // The file holds id 'note' but is spelled NOTE.md, so the open walk refuses it.
    const dir: string = path.join(root.diskPath as string, 'knowledge');
    fs.renameSync(path.join(dir, 'note.md'), path.join(dir, 'NOTE.md'));
    // Emulate a case-insensitive volume: an absent spelling resolves to the entry matching it
    // ignoring case, and the native real path reports the on-disk spelling.
    jest.spyOn(fs, 'lstatSync').mockImplementation(((
      p: fs.PathLike,
      options?: { readonly throwIfNoEntry?: boolean }
    ) => {
      const exact = realLstat(p, { throwIfNoEntry: false });
      if (exact !== undefined) {
        return exact;
      }
      const match = folded(String(p));
      if (match !== undefined) {
        return realLstat(match);
      }
      return options?.throwIfNoEntry === false ? undefined : realLstat(p);
    }) as typeof fs.lstatSync);
    jest
      .spyOn(fs.realpathSync, 'native')
      .mockImplementation(((p: fs.PathLike) => folded(String(p)) ?? realRealpath(p)) as typeof realRealpath);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    root.cleanup();
  });

  test('a record the open quarantined for its spelling is not served by a read of its id', async () => {
    const registry = BodyConverterRegistry.create().orThrow();
    registry.register(noteKind, Converters.string);
    const store = FileTreeMemoryStore.create({
      root: root.root,
      registry,
      codecs: new Map<Kind, IIdentityCodec>([[noteKind, new KnowledgeIdentityCodec()]]),
      onRecordError: 'skip'
    }).orThrow();
    expect(store.skippedRecords.map((s) => s.path)).toEqual(['knowledge/NOTE.md']);
    expect(await store.getById(knowledge, 'note' as MemoryId)).toSucceedWith(undefined);
    expect(await store.get(noteKind, 'note' as EntityId)).toSucceedWith(undefined);
    expect(store.resolveRecord(knowledge, 'note' as MemoryId)).toSucceedWith(undefined);
    store.dispose();
  });
});
