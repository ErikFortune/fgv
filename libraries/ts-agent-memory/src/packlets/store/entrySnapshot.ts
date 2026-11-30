/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import { Hash, Result, succeed } from '@fgv/ts-utils';
import { IEdgeTarget, Kind, MemoryScopeKey, edgeTargetKey } from '../types';
import { IIndexedMemoryEntry } from '../index';

const exactBodyHasher: Hash.Crc32Normalizer = new Hash.Crc32Normalizer();

/**
 * The exact-duplicate key of a record body: `Crc32Normalizer` over `{ kind, body }`.
 *
 * @remarks
 * This is the key the ingest orchestrator's layer-1 exact dedup compares, and the key
 * {@link EntrySnapshotIndex} files record bodies under, so the two agree by construction. It is not
 * the envelope's `contentHash`, which also covers `links`: two records whose bodies are identical
 * but whose links differ have different content hashes and the same exact-body key.
 * @public
 */
export function exactBodyKey(kind: Kind, body: string): Result<string> {
  return exactBodyHasher.computeHash({ kind, body });
}

/**
 * An index entry together with the exact-body key of the body it was read with.
 * @public
 */
export interface IKeyedMemoryEntry {
  readonly entry: IIndexedMemoryEntry;
  /** {@link exactBodyKey} of the body, or `undefined` when the body is not a string. */
  readonly exactBodyKey: string | undefined;
  /** `typeof` the body, so a body that cannot be keyed can be reported by type. */
  readonly bodyType: string;
}

/**
 * Key an entry by the body it was read with.
 * @param entry - The index entry.
 * @param body - The record's body as a read returns it (that is, after its kind's converter).
 * @public
 */
export function keyedMemoryEntry(entry: IIndexedMemoryEntry, body: unknown): IKeyedMemoryEntry {
  return {
    entry,
    exactBodyKey: typeof body === 'string' ? exactBodyKey(entry.envelope.kind, body).orDefault() : undefined,
    bodyType: typeof body
  };
}

/**
 * A stored record whose body has no exact-body key because it is not a string.
 * @public
 */
export interface IUnkeyableMemoryBody {
  readonly entry: IIndexedMemoryEntry;
  readonly bodyType: string;
}

/**
 * The records of one `(scope, kind)` that an exact-body lookup can match.
 * @public
 */
export interface IExactBodyCohort {
  /** Every entry of the scope and kind whose body has the requested key, in index order. */
  readonly matches: ReadonlyArray<IIndexedMemoryEntry>;
  /** Every entry of the scope and kind whose body cannot be keyed, whatever key was requested. */
  readonly unkeyable: ReadonlyArray<IUnkeyableMemoryBody>;
}

/**
 * A consistent, envelope-only view of a store's index as it stood when the view was opened.
 *
 * @remarks
 * Every answer is the one the index would have given at that instant, however many writes have
 * landed since — that is what lets a multi-step reader (the ingest orchestrator, which calls host
 * hooks between its checks) reason over one state without reading the vault. Opening is O(1);
 * while a view is open, each record the store writes or deletes costs it one retained prior entry.
 * Answers are reads of in-memory state: none of them touches storage.
 *
 * Release the view when done. A released view no longer tracks writes, so its answers are then
 * those of the live index, not of the instant it was opened.
 * @public
 */
export interface IMemoryEntrySnapshot {
  /** The kinds the index held at least one record of (as of opening; live once released). */
  readonly kinds: ReadonlyArray<Kind>;
  /** The entry at a scope-qualified address. */
  get(target: IEdgeTarget): IIndexedMemoryEntry | undefined;
  /** Every entry in a scope. */
  inScope(scope: MemoryScopeKey): ReadonlyArray<IIndexedMemoryEntry>;
  /** The entries of a scope and kind whose body has an {@link exactBodyKey}, and those with none. */
  exactBody(scope: MemoryScopeKey, kind: Kind, key: string): IExactBodyCohort;
  /** Every entry. O(records): for diagnostics, not for a per-item path. */
  entries(): ReadonlyArray<IIndexedMemoryEntry>;
  /** Stop tracking writes for this view. */
  release(): void;
}

/**
 * The bodies of one `(scope, kind)`, by exact-body key; the key `undefined` holds the bodies that
 * cannot be keyed. Most keys have a single member, so members are a small array rather than a set.
 */
type BodyGroup = Map<string | undefined, string[]>;

/** One indexed record, as the snapshot index files it. */
interface ISlot {
  readonly entry: IIndexedMemoryEntry;
  readonly exactBodyKey: string | undefined;
  readonly bodyType: string;
  /**
   * Where this record is filed, held so removal needs no lookup: its scope's and kind's sets, its
   * `(scope, kind)` body group, and its members array within that group. A container is dropped
   * only once empty, i.e. when its last member leaves, so no live slot ever holds a dropped one.
   */
  readonly inScope: Set<string>;
  readonly inKind: Set<string>;
  readonly bodyGroup: BodyGroup;
  readonly bodyMembers: string[];
}

/**
 * An open view: the prior state of each key written since it was opened. A key present with
 * `undefined` held no record when the view was opened.
 */
interface IOpenView {
  readonly priors: Map<string, ISlot | undefined>;
}

function bucketOf(scope: MemoryScopeKey, kind: Kind): string {
  return `${scope}\0${kind}`;
}

/**
 * The in-memory side index behind {@link IMemoryStore.openEntrySnapshot}: entries by address, by
 * scope and by `(scope, kind, exact-body key)`, with copy-on-write views.
 *
 * @remarks
 * Derived and never persisted. A store builds it from the bodies it already reads at open and keeps
 * it current at each write and delete, the same moments it patches its {@link IMemoryIndex}; a custom
 * {@link IMemoryStore} can do the same. Within each grouping, entries keep the order the default
 * {@link MemoryIndex} gives them (a rewritten record moves to the end), so a first match here is the
 * first match a scan of its `entries()` would find.
 * @public
 */
export class EntrySnapshotIndex {
  private readonly _slots: Map<string, ISlot> = new Map<string, ISlot>();
  private readonly _byScope: Map<MemoryScopeKey, Set<string>> = new Map<MemoryScopeKey, Set<string>>();
  private readonly _byBody: Map<string, BodyGroup> = new Map<string, BodyGroup>();
  private readonly _byKind: Map<Kind, Set<string>> = new Map<Kind, Set<string>>();
  private readonly _open: Set<IOpenView> = new Set<IOpenView>();

  private constructor() {}

  /** Family-convention factory. */
  public static create(): Result<EntrySnapshotIndex> {
    return succeed(new EntrySnapshotIndex());
  }

  /**
   * Replace the whole index.
   * @returns The number of entries indexed.
   */
  public rebuild(items: ReadonlyArray<IKeyedMemoryEntry>): Result<number> {
    const incoming: Set<string> = new Set(items.map((item) => EntrySnapshotIndex._keyOf(item.entry)));
    for (const key of new Set([...this._slots.keys(), ...incoming])) {
      this._preserve(key);
    }
    for (const key of [...this._slots.keys()]) {
      this._remove(key);
    }
    for (const item of items) {
      this._add(item);
    }
    return succeed(this._slots.size);
  }

  /** Index (or re-index) one record. */
  public put(item: IKeyedMemoryEntry): Result<IKeyedMemoryEntry> {
    const key: string = EntrySnapshotIndex._keyOf(item.entry);
    this._preserve(key);
    this._remove(key);
    this._add(item);
    return succeed(item);
  }

  /** Remove one record. */
  public delete(target: IEdgeTarget): Result<IEdgeTarget> {
    const key: string = edgeTargetKey(target);
    this._preserve(key);
    this._remove(key);
    return succeed(target);
  }

  /** Open a view of the index as it stands now. */
  public open(): IMemoryEntrySnapshot {
    const view: IOpenView = { priors: new Map<string, ISlot | undefined>() };
    this._open.add(view);
    const openingKinds: ReadonlyArray<Kind> = [...this._byKind.keys()];
    let released: boolean = false;
    const liveKinds = (): ReadonlyArray<Kind> => [...this._byKind.keys()];
    return {
      get kinds(): ReadonlyArray<Kind> {
        return released ? liveKinds() : openingKinds;
      },
      get: (target) => this._at(view, edgeTargetKey(target))?.entry,
      inScope: (scope) => this._select(view, this._byScope.get(scope), (s) => s.entry.scope === scope),
      exactBody: (scope, kind, key) => {
        const group: BodyGroup | undefined = this._byBody.get(bucketOf(scope, kind));
        const filed = (s: ISlot): boolean => s.entry.scope === scope && s.entry.envelope.kind === kind;
        return {
          matches: this._select(view, group?.get(key), (s) => filed(s) && s.exactBodyKey === key),
          unkeyable: this._selectSlots(
            view,
            group?.get(undefined),
            (s) => filed(s) && s.exactBodyKey === undefined
          ).map((s) => ({ entry: s.entry, bodyType: s.bodyType }))
        };
      },
      entries: () => this._select(view, this._slots.keys(), () => true),
      release: () => {
        // A released view answers live: it stops tracking writes and drops what it had tracked.
        released = true;
        this._open.delete(view);
        view.priors.clear();
      }
    };
  }

  private static _keyOf(entry: IIndexedMemoryEntry): string {
    return edgeTargetKey({ scope: entry.scope, id: entry.envelope.id });
  }

  /** Record, in every open view that has not yet seen `key` change, what `key` holds now. */
  private _preserve(key: string): void {
    for (const view of this._open) {
      if (!view.priors.has(key)) {
        view.priors.set(key, this._slots.get(key));
      }
    }
  }

  /** What `key` held when `view` was opened. */
  private _at(view: IOpenView, key: string): ISlot | undefined {
    return view.priors.has(key) ? view.priors.get(key) : this._slots.get(key);
  }

  /**
   * The slots `view` sees among `live` (keys the live index files under some grouping), plus the
   * priors of changed keys that belonged to that grouping when the view was opened.
   */
  private _selectSlots(
    view: IOpenView,
    live: Iterable<string> | undefined,
    belongs: (slot: ISlot) => boolean
  ): ReadonlyArray<ISlot> {
    const selected: ISlot[] = [];
    for (const key of live ?? []) {
      const slot: ISlot | undefined = this._slots.get(key);
      if (!view.priors.has(key) && slot !== undefined) {
        selected.push(slot);
      }
    }
    for (const prior of view.priors.values()) {
      if (prior !== undefined && belongs(prior)) {
        selected.push(prior);
      }
    }
    return selected;
  }

  private _select(
    view: IOpenView,
    live: Iterable<string> | undefined,
    belongs: (slot: ISlot) => boolean
  ): ReadonlyArray<IIndexedMemoryEntry> {
    return this._selectSlots(view, live, belongs).map((s) => s.entry);
  }

  private _add(item: IKeyedMemoryEntry): void {
    const key: string = EntrySnapshotIndex._keyOf(item.entry);
    const bucket: string = bucketOf(item.entry.scope, item.entry.envelope.kind);
    let bodyGroup: BodyGroup | undefined = this._byBody.get(bucket);
    if (bodyGroup === undefined) {
      bodyGroup = new Map<string | undefined, string[]>();
      this._byBody.set(bucket, bodyGroup);
    }
    let bodyMembers: string[] | undefined = bodyGroup.get(item.exactBodyKey);
    if (bodyMembers === undefined) {
      bodyMembers = [];
      bodyGroup.set(item.exactBodyKey, bodyMembers);
    }
    bodyMembers.push(key);
    this._slots.set(key, {
      entry: item.entry,
      exactBodyKey: item.exactBodyKey,
      bodyType: item.bodyType,
      inScope: EntrySnapshotIndex._file(this._byScope, item.entry.scope, key),
      inKind: EntrySnapshotIndex._file(this._byKind, item.entry.envelope.kind, key),
      bodyGroup,
      bodyMembers
    });
  }

  private _remove(key: string): void {
    const slot: ISlot | undefined = this._slots.get(key);
    if (slot === undefined) {
      return;
    }
    this._slots.delete(key);
    EntrySnapshotIndex._unfile(this._byScope, slot.entry.scope, slot.inScope, key);
    EntrySnapshotIndex._unfile(this._byKind, slot.entry.envelope.kind, slot.inKind, key);
    // The slot's own key is in its members array by construction.
    slot.bodyMembers.splice(slot.bodyMembers.indexOf(key), 1);
    if (slot.bodyMembers.length === 0) {
      slot.bodyGroup.delete(slot.exactBodyKey);
      if (slot.bodyGroup.size === 0) {
        this._byBody.delete(bucketOf(slot.entry.scope, slot.entry.envelope.kind));
      }
    }
  }

  /** File `key` under `group`, returning the group's set. */
  private static _file<K>(map: Map<K, Set<string>>, group: K, key: string): Set<string> {
    let members: Set<string> | undefined = map.get(group);
    if (members === undefined) {
      members = new Set<string>();
      map.set(group, members);
    }
    members.add(key);
    return members;
  }

  /** Take `key` out of `group`'s set, dropping the group once it is empty. */
  private static _unfile<K>(map: Map<K, Set<string>>, group: K, members: Set<string>, key: string): void {
    members.delete(key);
    if (members.size === 0) {
      map.delete(group);
    }
  }
}
