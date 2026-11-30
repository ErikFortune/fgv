/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import '@fgv/ts-utils-jest';
import { Converters, succeed } from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';
import {
  BodyConverterRegistry,
  EntityId,
  EntrySnapshotIndex,
  FileTreeMemoryStore,
  IIdentityCodec,
  IIndexedMemoryEntry,
  IKeyedMemoryEntry,
  IMemoryEntrySnapshot,
  IMemoryEnvelope,
  IMemoryRecord,
  Kind,
  KnowledgeIdentityCodec,
  MemoryId,
  MemoryScopeKey,
  exactBodyKey,
  keyedMemoryEntry
} from '../../../index';

const noteKind: Kind = 'note' as Kind;
const otherKind: Kind = 'other' as Kind;
const knowledge: MemoryScopeKey = 'knowledge' as MemoryScopeKey;
const elsewhere: MemoryScopeKey = 'elsewhere' as MemoryScopeKey;

function envelope(id: string, kind: Kind = noteKind, seq: number = 1): IMemoryEnvelope {
  return {
    id: id as MemoryId,
    entityId: id as EntityId,
    kind,
    tags: [],
    links: [],
    created: 0,
    updated: 0,
    seq,
    contentHash: '',
    provenance: { source: 'agent' }
  };
}

function item(
  id: string,
  body: unknown,
  scope: MemoryScopeKey = knowledge,
  kind: Kind = noteKind
): IKeyedMemoryEntry {
  return keyedMemoryEntry({ scope, envelope: envelope(id, kind) }, body);
}

function key(body: string, kind: Kind = noteKind): string {
  return exactBodyKey(kind, body).orThrow();
}

function ids(entries: ReadonlyArray<IIndexedMemoryEntry>): ReadonlyArray<string> {
  return entries.map((e) => e.envelope.id);
}

describe('EntrySnapshotIndex', () => {
  let index: EntrySnapshotIndex;

  beforeEach(() => {
    index = EntrySnapshotIndex.create().orThrow();
    index
      .rebuild([
        item('a', 'alpha'),
        item('b', 'beta'),
        item('c', 'alpha'),
        item('d', 7),
        item('e', 'alpha', elsewhere)
      ])
      .orThrow();
  });

  test('answers by address, scope and exact body', () => {
    const view: IMemoryEntrySnapshot = index.open();
    expect(view.get({ scope: knowledge, id: 'b' as MemoryId })?.envelope.id).toBe('b');
    expect(view.get({ scope: elsewhere, id: 'b' as MemoryId })).toBeUndefined();
    expect(ids(view.inScope(knowledge))).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(view.inScope('absent' as MemoryScopeKey))).toEqual([]);
    const cohort = view.exactBody(knowledge, noteKind, key('alpha'));
    expect(ids(cohort.matches)).toEqual(['a', 'c']);
    expect(cohort.unkeyable.map((u) => [u.entry.envelope.id, u.bodyType])).toEqual([['d', 'number']]);
    expect(ids(view.exactBody(knowledge, otherKind, key('alpha', otherKind)).matches)).toEqual([]);
    expect(ids(view.entries())).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(view.kinds).toEqual([noteKind]);
    view.release();
  });

  test('keeps answering as of its opening across writes and deletes', () => {
    const view: IMemoryEntrySnapshot = index.open();
    index.put(item('a', 'changed')).orThrow();
    index.put(item('f', 'alpha')).orThrow();
    index.delete({ scope: knowledge, id: 'c' as MemoryId }).orThrow();
    index.delete({ scope: knowledge, id: 'd' as MemoryId }).orThrow();
    index.put(item('b', 'beta-2')).orThrow();
    index.put(item('b', 'beta-3')).orThrow();

    expect(view.get({ scope: knowledge, id: 'f' as MemoryId })).toBeUndefined();
    expect(view.get({ scope: knowledge, id: 'c' as MemoryId })?.envelope.id).toBe('c');
    expect([...ids(view.inScope(knowledge))].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect([...ids(view.exactBody(knowledge, noteKind, key('alpha')).matches)].sort()).toEqual(['a', 'c']);
    expect(view.exactBody(knowledge, noteKind, key('alpha')).unkeyable).toHaveLength(1);
    expect(ids(view.exactBody(knowledge, noteKind, key('beta')).matches)).toEqual(['b']);
    expect([...ids(view.entries())].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);

    // A view opened now sees the writes.
    const later: IMemoryEntrySnapshot = index.open();
    expect(ids(later.exactBody(knowledge, noteKind, key('alpha')).matches)).toEqual(['f']);
    expect(later.exactBody(knowledge, noteKind, key('alpha')).unkeyable).toHaveLength(0);
    view.release();
    later.release();
  });

  test('a released view stops tracking and answers live', () => {
    const view: IMemoryEntrySnapshot = index.open();
    view.release();
    index.put(item('f', 'alpha')).orThrow();
    expect(view.get({ scope: knowledge, id: 'f' as MemoryId })?.envelope.id).toBe('f');
  });

  test('a view released after a write answers live, priors and kinds included', () => {
    const view: IMemoryEntrySnapshot = index.open();
    index.put(item('a', 'changed')).orThrow();
    index.delete({ scope: knowledge, id: 'b' as MemoryId }).orThrow();
    // While open, the changed record's prior answers (after the live entries, as documented).
    expect(ids(view.exactBody(knowledge, noteKind, key('alpha')).matches)).toEqual(['c', 'a']);
    view.release();
    index.put(item('o', 'x', knowledge, otherKind)).orThrow();
    expect(view.get({ scope: knowledge, id: 'b' as MemoryId })).toBeUndefined();
    expect(ids(view.exactBody(knowledge, noteKind, key('alpha')).matches)).toEqual(['c']);
    expect(ids(view.exactBody(knowledge, noteKind, key('changed')).matches)).toEqual(['a']);
    expect(view.kinds).toEqual([noteKind, otherKind]);
  });

  test('a rewritten record moves to the end of its groupings, as MemoryIndex orders it', () => {
    index.put(item('a', 'alpha')).orThrow();
    const view: IMemoryEntrySnapshot = index.open();
    expect(ids(view.exactBody(knowledge, noteKind, key('alpha')).matches)).toEqual(['c', 'a']);
    expect(ids(view.inScope(knowledge))).toEqual(['b', 'c', 'd', 'a']);
    view.release();
  });

  test('a rebuild replaces everything, and an open view still answers as before it', () => {
    const view: IMemoryEntrySnapshot = index.open();
    index.rebuild([item('z', 'alpha', knowledge, otherKind)]).orThrow();
    expect([...ids(view.entries())].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(view.get({ scope: knowledge, id: 'z' as MemoryId })).toBeUndefined();
    const later: IMemoryEntrySnapshot = index.open();
    expect(ids(later.entries())).toEqual(['z']);
    expect(later.kinds).toEqual([otherKind]);
    view.release();
    later.release();
  });

  test('a kind disappears from later views once its last record is deleted', () => {
    index.put(item('o', 'x', knowledge, otherKind)).orThrow();
    expect(index.open().kinds).toEqual([noteKind, otherKind]);
    index.delete({ scope: knowledge, id: 'o' as MemoryId }).orThrow();
    expect(index.open().kinds).toEqual([noteKind]);
  });
});

describe('FileTreeMemoryStore.openEntrySnapshot', () => {
  function root(): FileTree.IMutableFileTreeDirectoryItem {
    const dir = FileTree.inMemory([], { mutable: true }).orThrow().getDirectory('/').orThrow();
    if (!FileTree.isMutableDirectoryItem(dir)) {
      throw new Error('expected a mutable root');
    }
    return dir;
  }

  function open(at: FileTree.IMutableFileTreeDirectoryItem): FileTreeMemoryStore {
    // A converter that changes what it reads, so a body keyed as written would differ from the
    // body keyed as read.
    const registry = BodyConverterRegistry.create().orThrow();
    registry.register(
      noteKind,
      Converters.string.map((s) => succeed(s.trim()))
    );
    return FileTreeMemoryStore.create({
      root: at,
      registry,
      codecs: new Map<Kind, IIdentityCodec>([[noteKind, new KnowledgeIdentityCodec()]])
    }).orThrow();
  }

  function note(id: string, body: string): IMemoryRecord<unknown> {
    return { envelope: envelope(id), body };
  }

  test('keys a written body as a read returns it, and an open keys it the same way', async () => {
    const at = root();
    const store = open(at);
    (await store.put(note('a', '  padded  '))).orThrow();
    const read = (await store.get(noteKind, 'a' as EntityId)).orThrow();
    expect(read?.body).toBe('padded');
    const written = store.openEntrySnapshot().orThrow();
    expect(ids(written.exactBody(knowledge, noteKind, key('padded')).matches)).toEqual(['a']);
    expect(ids(written.exactBody(knowledge, noteKind, key('  padded  ')).matches)).toEqual([]);
    written.release();
    store.dispose();

    const reopened = open(at);
    const walked = reopened.openEntrySnapshot().orThrow();
    expect(ids(walked.exactBody(knowledge, noteKind, key('padded')).matches)).toEqual(['a']);
    walked.release();
    reopened.dispose();
  });

  test('a store snapshot keeps its answers while the store writes and deletes', async () => {
    const store = open(root());
    (await store.put(note('a', 'alpha'))).orThrow();
    (await store.put(note('b', 'beta'))).orThrow();
    const view = store.openEntrySnapshot().orThrow();
    (await store.put(note('c', 'gamma'))).orThrow();
    (await store.put(note('a', 'alpha revised'))).orThrow();
    (await store.delete(noteKind, 'b' as EntityId)).orThrow();
    expect(ids(view.exactBody(knowledge, noteKind, key('alpha')).matches)).toEqual(['a']);
    expect(ids(view.exactBody(knowledge, noteKind, key('alpha revised')).matches)).toEqual([]);
    expect(view.get({ scope: knowledge, id: 'b' as MemoryId })?.envelope.id).toBe('b');
    expect(view.get({ scope: knowledge, id: 'c' as MemoryId })).toBeUndefined();
    view.release();
    const now = store.openEntrySnapshot().orThrow();
    expect(ids(now.entries())).toEqual(['c', 'a']);
    now.release();
    store.dispose();
  });
});
