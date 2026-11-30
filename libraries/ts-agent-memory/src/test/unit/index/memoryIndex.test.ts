/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import '@fgv/ts-utils-jest';
import {
  IEdgeTarget,
  IIndexedMemoryEntry,
  IIndexedMemoryRecord,
  IMemoryRecord,
  Kind,
  MemoryId,
  MemoryIndex,
  MemoryScopeKey,
  Tag,
  envelopeConverter,
  rankCompare
} from '../../../index';

/**
 * The scope every link target in this fixture lives under. Links are authored as
 * bare id strings and resolved to `{ scope: LINK_TARGET_SCOPE, id }`, so the
 * cross-scope source tests can share one target while their sources differ.
 */
const LINK_TARGET_SCOPE: string = 'knowledge';

/** A scope-qualified backlink-target query for the fixed link-target scope. */
function bt(id: string): IEdgeTarget {
  return { scope: LINK_TARGET_SCOPE as MemoryScopeKey, id: id as MemoryId };
}

/** Extract the bare ids from a set of scope-qualified targets (backlink results). */
function targetIds(targets: ReadonlyArray<IEdgeTarget>): string[] {
  return targets.map((t) => t.id as string);
}

interface IRecordSpec {
  readonly id: string;
  readonly scope?: string;
  readonly kind?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly links?: ReadonlyArray<string>;
  readonly updated?: number;
  readonly seq?: number;
  readonly rank?: number;
}

/**
 * The WHOLE-record form, which `patch` takes. `rebuild` and every read take the
 * projected {@link IIndexedMemoryEntry} — see {@link makeEntry}. Having both in
 * the fixtures is the asymmetry the contract states: patch writes, rebuild reads.
 */
function makeRecord(spec: IRecordSpec): IIndexedMemoryRecord {
  const record: IMemoryRecord<unknown> = {
    envelope: envelopeConverter
      .convert({
        id: spec.id,
        entityId: spec.id,
        kind: spec.kind ?? 'knowledge',
        tags: spec.tags ?? [],
        links: (spec.links ?? []).map((target) => ({
          type: 'rel',
          target: { scope: LINK_TARGET_SCOPE, id: target }
        })),
        created: 0,
        updated: spec.updated ?? 0,
        seq: spec.seq ?? 0,
        contentHash: 'h',
        ...(spec.rank !== undefined ? { rank: spec.rank } : {}),
        provenance: { source: 'agent' }
      })
      .orThrow(),
    body: `body-${spec.id}`
  };
  return { scope: (spec.scope ?? 'knowledge') as MemoryScopeKey, record };
}

/** The projected form, which `rebuild` takes and every read returns. */
function makeEntry(spec: IRecordSpec): IIndexedMemoryEntry {
  const { scope, record } = makeRecord(spec);
  return { scope, envelope: record.envelope };
}

function ids(entries: ReadonlyArray<IIndexedMemoryEntry>): ReadonlyArray<string> {
  return entries.map((e) => e.envelope.id as string);
}

describe('MemoryIndex', () => {
  let index: MemoryIndex;

  beforeEach(() => {
    index = MemoryIndex.create().orThrow();
  });

  describe('create', () => {
    test('starts empty', () => {
      expect(index.entries()).toHaveLength(0);
      expect(index.byKind('knowledge' as Kind)).toHaveLength(0);
      expect(index.byTag('any' as Tag)).toHaveLength(0);
      expect(index.byRecency()).toHaveLength(0);
      expect(index.backlinks(bt('none'))).toHaveLength(0);
    });
  });

  describe('rebuild', () => {
    test('indexes every entry and reports the count', () => {
      const entries = [
        makeEntry({ id: 'a', tags: ['x'], links: ['b'] }),
        makeEntry({ id: 'b', tags: ['x', 'y'] })
      ];
      expect(index.rebuild(entries)).toSucceedWith(2);
      expect(index.entries()).toHaveLength(2);
      expect([...ids(index.byKind('knowledge' as Kind))].sort()).toEqual(['a', 'b']);
      expect([...ids(index.byTag('x' as Tag))].sort()).toEqual(['a', 'b']);
      expect(ids(index.byTag('y' as Tag))).toEqual(['b']);
      expect(targetIds(index.backlinks(bt('b')))).toEqual(['a']);
    });

    test('clears prior state', () => {
      index.rebuild([makeEntry({ id: 'a', tags: ['x'] })]).orThrow();
      expect(index.rebuild([makeEntry({ id: 'c', tags: ['z'] })])).toSucceedWith(1);
      expect(ids(index.entries())).toEqual(['c']);
      expect(index.byTag('x' as Tag)).toHaveLength(0);
    });
  });

  describe('patch', () => {
    test('put inserts a new entry and returns it', () => {
      const entry = makeRecord({ id: 'a', tags: ['x'], links: ['b'] });
      expect(index.patch('put', entry)).toSucceedWith(entry);
      expect(ids(index.byKind('knowledge' as Kind))).toEqual(['a']);
      expect(targetIds(index.backlinks(bt('b')))).toEqual(['a']);
    });

    test('put on an existing key replaces stale associations', () => {
      index.patch('put', makeRecord({ id: 'a', kind: 'knowledge', tags: ['old'], links: ['b'] })).orThrow();
      index.patch('put', makeRecord({ id: 'a', kind: 'note', tags: ['new'], links: ['c'] })).orThrow();
      expect(index.entries()).toHaveLength(1);
      expect(index.byTag('old' as Tag)).toHaveLength(0);
      expect(ids(index.byTag('new' as Tag))).toEqual(['a']);
      expect(index.byKind('knowledge' as Kind)).toHaveLength(0);
      expect(ids(index.byKind('note' as Kind))).toEqual(['a']);
      expect(index.backlinks(bt('b'))).toHaveLength(0);
      expect(targetIds(index.backlinks(bt('c')))).toEqual(['a']);
    });

    test('delete removes the entry and its associations', () => {
      const entry = makeRecord({ id: 'a', tags: ['x'], links: ['b'] });
      index.patch('put', entry).orThrow();
      expect(index.patch('delete', entry)).toSucceedWith(entry);
      expect(index.entries()).toHaveLength(0);
      expect(index.byTag('x' as Tag)).toHaveLength(0);
      expect(index.backlinks(bt('b'))).toHaveLength(0);
    });

    test('delete of an absent key is a no-op that still succeeds', () => {
      const entry = makeRecord({ id: 'ghost' });
      expect(index.patch('delete', entry)).toSucceedWith(entry);
      expect(index.entries()).toHaveLength(0);
    });

    test('distinguishes entries with the same id across scopes', () => {
      index.patch('put', makeRecord({ id: 'turn-0', scope: 'conversations/c1' })).orThrow();
      index.patch('put', makeRecord({ id: 'turn-0', scope: 'conversations/c2' })).orThrow();
      expect(index.entries()).toHaveLength(2);
    });
  });

  describe('get', () => {
    test('answers a keyed lookup with the projected entry', () => {
      index.rebuild([makeEntry({ id: 'a', tags: ['x'] }), makeEntry({ id: 'b' })]).orThrow();
      const found: IIndexedMemoryEntry | undefined = index.get(bt('a'));
      expect(found?.envelope.id).toBe('a');
      expect(found?.scope).toBe('knowledge');
      // The projection, not the record — there is no body to reach for.
      expect(Object.keys(found ?? {}).sort()).toEqual(['envelope', 'scope']);
    });

    test('answers an absent key with undefined', () => {
      index.rebuild([makeEntry({ id: 'a' })]).orThrow();
      expect(index.get(bt('nope'))).toBeUndefined();
    });

    test('keys on scope as well as id', () => {
      index.patch('put', makeRecord({ id: 'turn-0', scope: 'conversations/c1' })).orThrow();
      expect(
        index.get({ scope: 'conversations/c1' as MemoryScopeKey, id: 'turn-0' as MemoryId })
      ).toBeDefined();
      expect(
        index.get({ scope: 'conversations/c2' as MemoryScopeKey, id: 'turn-0' as MemoryId })
      ).toBeUndefined();
    });

    test('reflects a delete', () => {
      const entry = makeRecord({ id: 'a' });
      index.patch('put', entry).orThrow();
      index.patch('delete', entry).orThrow();
      expect(index.get(bt('a'))).toBeUndefined();
    });
  });

  describe('byRecency', () => {
    test('orders most-recently-updated first, breaking ties by seq', () => {
      index
        .rebuild([
          makeEntry({ id: 'old', updated: 100, seq: 1 }),
          makeEntry({ id: 'newest', updated: 300, seq: 3 }),
          makeEntry({ id: 'tie-lo', updated: 200, seq: 4 }),
          makeEntry({ id: 'tie-hi', updated: 200, seq: 9 })
        ])
        .orThrow();
      expect(ids(index.byRecency())).toEqual(['newest', 'tie-hi', 'tie-lo', 'old']);
    });
  });

  describe('byRank', () => {
    test('orders by rank descending, absent-rank records last, recency tiebreak', () => {
      index
        .rebuild([
          makeEntry({ id: 'mid', rank: 5, updated: 100, seq: 1 }),
          makeEntry({ id: 'top', rank: 9, updated: 100, seq: 2 }),
          makeEntry({ id: 'tie-lo', rank: 3, updated: 200, seq: 4 }),
          makeEntry({ id: 'tie-hi', rank: 3, updated: 200, seq: 9 }),
          makeEntry({ id: 'unranked-old', updated: 100, seq: 5 }),
          makeEntry({ id: 'unranked-new', updated: 400, seq: 6 })
        ])
        .orThrow();
      // ranked (desc): top(9), mid(5), tie-hi(3,seq9), tie-lo(3,seq4);
      // then unranked by recency: unranked-new(updated400), unranked-old(updated100).
      expect(ids(index.byRank())).toEqual(['top', 'mid', 'tie-hi', 'tie-lo', 'unranked-new', 'unranked-old']);
    });

    test('is empty on an empty index', () => {
      expect(index.byRank()).toHaveLength(0);
    });

    test('sorts a ranked record ahead of an earlier-listed absent-rank record', () => {
      // Input lists the absent-rank record first so the sort compares (ranked, absent),
      // exercising the ranked-before-absent direction of the comparator.
      index
        .rebuild([
          makeEntry({ id: 'unranked', updated: 100, seq: 1 }),
          makeEntry({ id: 'ranked', rank: 5, updated: 100, seq: 2 })
        ])
        .orThrow();
      expect(ids(index.byRank())).toEqual(['ranked', 'unranked']);
    });

    test('orders two absent-rank records by recency alone', () => {
      index
        .rebuild([makeEntry({ id: 'a', updated: 100, seq: 1 }), makeEntry({ id: 'b', updated: 300, seq: 2 })])
        .orThrow();
      expect(ids(index.byRank())).toEqual(['b', 'a']);
    });

    test("index byRank agrees pairwise with the retrieve packlet's rankCompare", () => {
      // Guard against the two hand-duplicated comparators (index `_compareByRank`
      // and retrieve `rankCompare`) drifting: a future tie-break edit to one that
      // diverges from the other is caught here on a shared mixed fixture.
      const fixture = [
        makeEntry({ id: 'r-top', rank: 9, updated: 100, seq: 1 }),
        makeEntry({ id: 'r-mid', rank: 5, updated: 400, seq: 2 }),
        makeEntry({ id: 'r-tie-a', rank: 3, updated: 200, seq: 3 }),
        makeEntry({ id: 'r-tie-b', rank: 3, updated: 200, seq: 8 }),
        makeEntry({ id: 'absent-old', updated: 100, seq: 4 }),
        makeEntry({ id: 'absent-new', updated: 500, seq: 5 })
      ];
      index.rebuild(fixture).orThrow();
      const viaIndex = ids(index.byRank());
      const viaRankCompare = ids([...fixture].sort(rankCompare));
      expect(viaIndex).toEqual(viaRankCompare);
      // And the shared expected ordering is what both must produce.
      expect(viaIndex).toEqual(['r-top', 'r-mid', 'r-tie-b', 'r-tie-a', 'absent-new', 'absent-old']);
    });
  });

  describe('backlinks', () => {
    test('aggregates multiple sources pointing at one target', () => {
      index
        .rebuild([makeEntry({ id: 'a', links: ['target'] }), makeEntry({ id: 'b', links: ['target'] })])
        .orThrow();
      expect(targetIds(index.backlinks(bt('target'))).sort()).toEqual(['a', 'b']);
    });

    test('drops the target set once the last source is removed', () => {
      const a = makeRecord({ id: 'a', links: ['target'] });
      index.patch('put', a).orThrow();
      index.patch('delete', a).orThrow();
      expect(index.backlinks(bt('target'))).toHaveLength(0);
    });

    test('tracks same-id sources across scopes independently', () => {
      // Two distinct records that share the id 'a' under different scopes, both
      // linking 'target'. Removing one must NOT drop the other's inbound edge.
      const a1 = makeRecord({ id: 'a', scope: 'conversations/c1', links: ['target'] });
      const a2 = makeRecord({ id: 'a', scope: 'conversations/c2', links: ['target'] });
      index.patch('put', a1).orThrow();
      index.patch('put', a2).orThrow();
      expect(targetIds(index.backlinks(bt('target')))).toEqual(['a', 'a']);
      index.patch('delete', a1).orThrow();
      expect(targetIds(index.backlinks(bt('target')))).toEqual(['a']);
    });
  });

  describe('duplicate associations', () => {
    test('a record with duplicate tags and links is cleaned up exactly once on delete', () => {
      const entry = makeRecord({ id: 'a', tags: ['dup', 'dup'], links: ['t', 't'] });
      index.patch('put', entry).orThrow();
      expect(ids(index.byTag('dup' as Tag))).toEqual(['a']);
      expect(targetIds(index.backlinks(bt('t')))).toEqual(['a']);
      index.patch('delete', entry).orThrow();
      expect(index.byTag('dup' as Tag)).toHaveLength(0);
      expect(index.backlinks(bt('t'))).toHaveLength(0);
    });
  });
});

describe('MemoryIndex.entriesInScope', () => {
  const scopes: ReadonlyArray<MemoryScopeKey> = ['a', 'b', 'absent'].map((s) => s as MemoryScopeKey);

  /** The conformance rule: `entries()` restricted to the scope, in `entries()` order. */
  function expectConforms(index: MemoryIndex): void {
    for (const scope of scopes) {
      expect(ids(index.entriesInScope(scope))).toEqual(ids(index.entries().filter((e) => e.scope === scope)));
    }
  }

  test('equals entries() filtered by scope, in order, after puts, deletes, re-puts and a rebuild', () => {
    const index = MemoryIndex.create().orThrow();
    index
      .rebuild([
        makeEntry({ id: 'x', scope: 'a' }),
        makeEntry({ id: 'y', scope: 'b' }),
        makeEntry({ id: 'z', scope: 'a' })
      ])
      .orThrow();
    expectConforms(index);
    expect(ids(index.entriesInScope('a' as MemoryScopeKey))).toEqual(['x', 'z']);

    index.patch('put', makeRecord({ id: 'w', scope: 'a' })).orThrow();
    index.patch('put', makeRecord({ id: 'v', scope: 'b' })).orThrow();
    expectConforms(index);

    index.patch('delete', makeRecord({ id: 'x', scope: 'a' })).orThrow();
    expectConforms(index);

    // A re-put moves the record to the end of `entries()` and of its scope alike.
    index.patch('put', makeRecord({ id: 'z', scope: 'a', updated: 5 })).orThrow();
    expectConforms(index);
    expect(ids(index.entriesInScope('a' as MemoryScopeKey))).toEqual(['w', 'z']);

    // The same id in another scope is another record.
    index.patch('put', makeRecord({ id: 'z', scope: 'b' })).orThrow();
    expectConforms(index);

    index.patch('delete', makeRecord({ id: 'y', scope: 'b' })).orThrow();
    index.patch('delete', makeRecord({ id: 'v', scope: 'b' })).orThrow();
    index.patch('delete', makeRecord({ id: 'z', scope: 'b' })).orThrow();
    expectConforms(index);
    expect(index.entriesInScope('b' as MemoryScopeKey)).toEqual([]);

    index.rebuild([makeEntry({ id: 'q', scope: 'b' })]).orThrow();
    expectConforms(index);
    expect(ids(index.entriesInScope('b' as MemoryScopeKey))).toEqual(['q']);
    expect(index.entriesInScope('a' as MemoryScopeKey)).toEqual([]);
  });
});
