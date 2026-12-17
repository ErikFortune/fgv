/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import { IEdge, IEdgeTarget, IMemoryEnvelope, IMemoryRecord, Kind, MemoryId, Tag } from '../types';
import { IMemoryWriteConflict, MemoryWriteExpectation } from '../store';

/**
 * A single unit of raw source material handed to the ingest pipeline. The host
 * owns the shape of {@link IIngestItem.content | content} — fgv never interprets
 * it; it flows opaquely into the host's classifier and extractor (stages 2-3).
 *
 * Single-item ingest is FIRST-CLASS: the orchestrator's primary entry point
 * takes one `IIngestItem` (per-turn streaming), and the batch entry point is a
 * convenience loop over it.
 * @public
 */
export interface IIngestItem {
  /**
   * Host-owned identity for this source item. Opaque to fgv; used only in
   * diagnostics and echoed back on the {@link IIngestItemResult}.
   */
  readonly id: string;
  /**
   * The opaque source payload the host's classifier / extractor understand
   * (e.g. a raw turn, a document, a tool-call transcript). Never interpreted by
   * fgv.
   */
  readonly content: unknown;
  /**
   * Optional scope-qualified address of the memory record this item was derived
   * from (e.g. the MTM turn an extracted fact came from). When present, fgv stamps
   * it as {@link IProvenance.derivedFrom | provenance.derivedFrom} on every record
   * ingested from this item (stage 6) — the cross-kind provenance spine. That is
   * provenance, not a live reference: it keeps naming the source after the source
   * is withdrawn or superseded. A
   * scope-qualified {@link IEdgeTarget} (not a bare {@link MemoryId}) because
   * per-scope codecs legally reuse a stem across scopes, so a bare id would be
   * ambiguous.
   */
  readonly sourceId?: IEdgeTarget;
  /** Optional opaque metadata carried alongside the item; never interpreted by fgv. */
  readonly metadata?: Record<string, unknown>;
  /**
   * Optional preconditions: what the caller read at the addresses this item may write. Every
   * stage-6 write the item makes to a listed address goes to the store as that `put`'s
   * {@link IMemoryWriteOptions.expected | expected}, so it is checked under the store's write lock;
   * a mismatch is a `'caller-expected'` {@link IIngestCallerConflict | conflict} and writes nothing.
   *
   * @remarks
   * - **Which writes.** Every write to the address, whatever verdict led there: a `new` record, a
   *   `supersede` (written under the candidate's own address), a `merge-into` (written under its
   *   target's), or a new version of a temporal kind. For a versioned kind the address is the
   *   entity's write address `(scope, idStem)`, and the value is compared with the entity's
   *   **current** version, as `put` does. An entry may name the entity's address or the address of
   *   one of its versions, exactly as {@link scopedAddressOf} gives a stored version; a version
   *   address applies to the entity's writes, whether or not that version still exists. The mapping
   *   is the codec's, not a store read.
   * - **Name the address exactly.** Every other entry must name an address exactly as
   *   {@link scopedAddressOf} gives the record (the `(scope, idStem)` its kind's codec produces).
   *   An address none of the orchestrator's codecs produces fails the item; a well-formed address no
   *   write in this item goes to is ignored (below).
   * - **Several writes to one address in one item.** The first passes the caller's value; each later
   *   one passes the `seq` the item's own earlier write left, so the item does not conflict with
   *   itself.
   * - **Unused entries are ignored.** An entry for an address the item never writes — the candidate
   *   was a `duplicate-of`, or a `'neighbour-moved'` conflict, or no candidate addresses it — has no
   *   effect: no write means no lost write.
   * - **`'absent'`** means "I expect no record here": the write is refused if a record exists. For
   *   example, a re-ingest that expects its own retraction to have removed a record, and must not
   *   inflate it if the record is still there. It does not stop a write that recreates a withdrawn
   *   record; to detect a retraction since a read, pass the `seq` that was read.
   * - **Refused before stage 1** — before any host hook runs and before any write: a value that is
   *   not an array; an entry whose `target` is not a scope-qualified address or whose `expected` is
   *   neither a non-negative integer nor `'absent'`; an address no codec produces, or one that two
   *   codecs map to different write addresses; and two entries that name the same write address,
   *   including a version address and its entity's.
   * - **Only the written address is guarded.** A write can change other records as a side effect of
   *   the kind's write policy — a capped policy's admission can cull a sibling record Y from the
   *   cohort when it admits X — and a precondition on Y does not stop that: it guards writes *to* Y's
   *   address, not records a write elsewhere evicts.
   */
  readonly expected?: ReadonlyArray<IIngestWriteExpectation>;
}

/**
 * One {@link IIngestItem.expected | ingest precondition}: what the caller read at a scope-qualified
 * address the item may write.
 * @public
 */
export interface IIngestWriteExpectation {
  /** The scope-qualified address the precondition guards. */
  readonly target: IEdgeTarget;
  /** The `seq` the caller read there (for a versioned kind, the current version's), or `'absent'`. */
  readonly expected: MemoryWriteExpectation;
}

/**
 * The host classifier's verdict for an {@link IIngestItem} (stage 2). Guides the
 * host's own extractor (stage 3) and supplies the default `kind` / `tags` /
 * `confidence` fgv stamps when the extractor does not override them.
 *
 * Extensible: the `[key: string]: unknown` arm lets the host attach an opaque
 * classification payload without changing this interface.
 * @public
 */
export interface IMemoryClassification {
  /** The record kind the item classifies as. */
  readonly kind: Kind;
  /** Optional tags the classifier assigns. */
  readonly tags?: ReadonlyArray<Tag>;
  /** Optional classifier confidence in `[0, 1]`; flows to `provenance.confidence`. */
  readonly confidence?: number;
  /** Opaque, host-owned extension payload — never interpreted by fgv. */
  readonly [key: string]: unknown;
}

/**
 * The store-owned envelope fields fgv derives or stamps: `id` (from the codec),
 * and the transaction-time metadata (`seq` / `contentHash` / `created` /
 * `updated`). A {@link ICandidateRecord} supplies everything EXCEPT these.
 * @public
 */
export type StoreStampedEnvelopeField = 'id' | 'seq' | 'contentHash' | 'created' | 'updated';

/**
 * A host-extracted candidate record (stage 3 output). The host supplies the
 * full envelope MINUS the {@link StoreStampedEnvelopeField | store-stamped
 * fields} (fgv derives `id` from the codec; the store stamps the rest) plus the
 * typed body. Every candidate body is validated against the kind's registered
 * Converter before it can reach the store (the typed validation boundary).
 * @public
 */
export interface ICandidateRecord {
  /** The host-supplied envelope, minus the store-stamped fields. */
  readonly envelope: Omit<IMemoryEnvelope, StoreStampedEnvelopeField>;
  /** The per-kind body (a markdown string in v1), validated on ingest. */
  readonly body: unknown;
}

/**
 * A near-duplicate candidate surfaced to the {@link IEntityResolver} by stage-4
 * layer-2 similarity search: an existing record whose embedding is within the
 * similarity threshold of the incoming candidate.
 * @public
 */
export interface IEntityResolutionCandidate {
  /**
   * The existing record's scope-qualified `(scope, id)` address. Scope-qualified
   * (not a bare {@link MemoryId}) because per-scope codecs legally mint the same
   * stem under different scopes — the {@link ResolutionVerdict} target the resolver
   * returns must round-trip this exact address so the write binds the intended
   * record.
   */
  readonly target: IEdgeTarget;
  /** The existing record. */
  readonly record: IMemoryRecord<unknown>;
  /** The backend similarity score (higher = more similar). */
  readonly score: number;
}

/**
 * The four dedup verdicts a {@link IEntityResolver} (or fgv's exact-match layer)
 * returns for a candidate. See the design note §3 for the verdict → write
 * disposition mapping. Each target-bearing arm carries a scope-qualified
 * {@link IEdgeTarget} (not a bare {@link MemoryId}) so the verdict resolves to a
 * single record even when a filename stem is reused across scopes.
 * @public
 */
export type ResolutionVerdict =
  | { readonly verdict: 'new' }
  | { readonly verdict: 'duplicate-of'; readonly target: IEdgeTarget }
  | { readonly verdict: 'supersede'; readonly target: IEdgeTarget }
  | { readonly verdict: 'merge-into'; readonly target: IEdgeTarget };

/**
 * How a candidate was ultimately written (or not) after resolution.
 *
 * - `written` — persisted as a fresh record (verdict `new`), or as a superseding
 *   record (verdict `supersede`).
 * - `deduped` — not written; an existing record satisfied it (verdict
 *   `duplicate-of`, incl. every layer-1 exact `{ kind, body }` match; or a conditional write — a
 *   `merge-into`, or any write guarded by {@link IIngestItem.expected} — whose content the store
 *   found already stored under another id of a `'content'`-scoped kind: its `id` is that record's).
 * - `merged` — merged into an existing target entity (verdict `merge-into`).
 * - `conflict` — not written, because a record the outcome depended on changed. Three causes, told
 *   apart by {@link IngestConflict | `conflict.cause`}: `'merge-target-moved'` — a `merge-into`
 *   whose target changed after the pre-ingest snapshot, so the store refused the conditional write;
 *   `'neighbour-moved'` — a layer-2 similarity neighbour was rewritten or deleted after the snapshot,
 *   before the resolver could be shown it, so no verdict was reached; `'caller-expected'` — the
 *   record at an address the item guarded with {@link IIngestItem.expected} no longer held what the
 *   caller read. Nothing is retried, and the item's other candidates are unaffected.
 * @public
 */
export type IngestDisposition = 'written' | 'deduped' | 'merged' | 'conflict';

/**
 * A stage-5 attributed edge proposal: the {@link ICandidateEdge.edge | edge} to
 * add, sourced from {@link ICandidateEdge.source | source}. The source MUST be a
 * candidate being written in this ingest (edges land on the source record's
 * `envelope.links`); the edge's `target` must resolve to a sibling candidate or
 * an existing store record.
 * @public
 */
export interface ICandidateEdge {
  /** The scope-qualified reference (codec `(scope, idStem)`) of the candidate the edge originates from. */
  readonly source: IEdgeTarget;
  /** The attributed edge (type / target / optional confidence / provenance). */
  readonly edge: IEdge;
}

/**
 * A `merge-into` refused because its target changed after the pre-ingest snapshot: the store's
 * conditional-write conflict, tagged with its cause.
 * @public
 */
export interface IIngestMergeConflict extends IMemoryWriteConflict {
  /** Always `'merge-target-moved'`. */
  readonly cause: 'merge-target-moved';
}

/**
 * A candidate whose layer-2 similarity neighbour was rewritten or deleted after the pre-ingest
 * snapshot — by a host hook earlier in the same item, or by another caller — so the resolver was not
 * shown it and no verdict was reached.
 *
 * @remarks
 * The check is all-or-nothing over the above-threshold neighbours the snapshot holds: if any one has
 * moved, the candidate conflicts. Nothing is retried, so a neighbour that is rewritten often can make
 * candidates similar to it conflict repeatedly.
 *
 * The candidate is not offered to the relation extractor, and is not redirected anywhere the way a
 * `duplicate-of` candidate is, so a stage-5 edge naming its address fails the whole item unless,
 * after redirects, that address still resolves to a writable sibling (another candidate at the same
 * address) or an existing record in the snapshot.
 * @public
 */
export interface IIngestNeighbourConflict {
  /** Always `'conflict'`. */
  readonly code: 'conflict';
  /** Always `'neighbour-moved'`. */
  readonly cause: 'neighbour-moved';
  /**
   * The neighbour that moved, scope-qualified. It need not share the candidate's kind or scope:
   * the vector query is not filtered by either.
   */
  readonly neighbour: IEdgeTarget;
  /** The neighbour's `seq` in the snapshot. */
  readonly expected: number;
  /** The neighbour's `seq` when it was read, or `'absent'` when it had gone. */
  readonly current: MemoryWriteExpectation;
}

/**
 * A write refused because the record at an address the caller guarded with
 * {@link IIngestItem.expected} no longer held what the caller read: the store's conditional-write
 * conflict, tagged with its cause and the guarded address.
 *
 * @remarks
 * `expected` is the caller's value, except on a later write to an address this item already wrote,
 * where it is the `seq` that earlier write left (see {@link IIngestItem.expected}). `current` is what
 * the store found under its write lock — except for a `merge-into` whose own snapshot precondition
 * disagrees with the caller's: that write is refused without calling the store (the locked check
 * could not pass both), and `current` is the `seq` the pre-ingest snapshot held.
 * @public
 */
export interface IIngestCallerConflict extends IMemoryWriteConflict {
  /** Always `'caller-expected'`. */
  readonly cause: 'caller-expected';
  /** The address as the caller's {@link IIngestWriteExpectation.target | precondition} named it. */
  readonly target: IEdgeTarget;
}

/**
 * Why a candidate's outcome is a `conflict`, discriminated by `cause`.
 * @public
 */
export type IngestConflict = IIngestMergeConflict | IIngestNeighbourConflict | IIngestCallerConflict;

/**
 * Fields every per-candidate outcome carries.
 * @public
 */
export interface IIngestedRecordResultBase {
  /** The candidate the outcome is for. */
  readonly candidate: ICandidateRecord;
  /** What the write ultimately did. */
  readonly disposition: IngestDisposition;
  /**
   * The stored record's id: the newly-written id (`written` / `merged`), or the existing target's
   * id (`deduped`, and the merge target's for a `'merge-target-moved'` conflict). For a
   * `'caller-expected'` conflict it is the id the write would have gone to (the merge target's for a
   * `merge-into`, otherwise the candidate's own). For a
   * `'neighbour-moved'` conflict it is the candidate's **own** id, the one it would have been
   * written under — never the neighbour's, which is in `conflict.neighbour`.
   */
  readonly id: MemoryId;
  /** The persisted record, when a write happened (`written` / `merged`). */
  readonly record?: IMemoryRecord<unknown>;
  /** The stage-5 edges attached to this candidate before the write. */
  readonly edges: ReadonlyArray<ICandidateEdge>;
  /**
   * Informational diagnostic, set to `'temporal-versioned'` when the
   * contradicts→temporal interlock is recognized: a `contradicts` edge was
   * attached to a candidate of a temporal kind.
   *
   * @remarks
   * A temporal kind ALWAYS writes through the store's versioned put path (that is
   * the codec's `isVersioned` behavior — the prior version is invalidated and a
   * new version written on every write, contradicts edge or not). This flag does
   * NOT cause that routing; it is a diagnostic marker that the contradicts-driven
   * scenario occurred, so callers can distinguish a contradiction-superseding
   * version from an ordinary revision.
   */
  readonly interlock?: 'temporal-versioned';
}

/**
 * The outcome of a candidate a verdict was reached for: written, deduped, merged, or a write
 * refused because its target moved (`'merge-target-moved'`) or a caller precondition failed
 * (`'caller-expected'`).
 * @public
 */
export interface IResolvedIngestedRecordResult extends IIngestedRecordResultBase {
  /** The resolution verdict fgv reached (or the resolver returned). */
  readonly resolution: ResolutionVerdict;
  /**
   * Set exactly when `disposition` is `conflict`: the `seq` the write expected and the `seq` found
   * (`'absent'` when the record had gone), with the cause — a `merge-into` target that moved since the
   * snapshot, or a caller precondition ({@link IIngestItem.expected}) that failed.
   */
  readonly conflict?: IIngestMergeConflict | IIngestCallerConflict;
}

/**
 * The outcome of a candidate no verdict was reached for, because a layer-2 neighbour moved: not
 * written, and carrying no `resolution`.
 * @public
 */
export interface INeighbourConflictIngestedRecordResult extends IIngestedRecordResultBase {
  readonly disposition: 'conflict';
  /** Always absent: no verdict was reached. */
  readonly resolution?: undefined;
  /** Which neighbour moved, and its `seq` then and now. */
  readonly conflict: IIngestNeighbourConflict;
}

/**
 * Per-candidate outcome of an ingest run. `resolution` is present exactly when a verdict was
 * reached; a `conflict`'s `cause` says which kind it is.
 * @public
 */
export type IIngestedRecordResult = IResolvedIngestedRecordResult | INeighbourConflictIngestedRecordResult;

/**
 * The result of ingesting a single {@link IIngestItem}: the item plus the
 * per-candidate outcomes (one item can yield zero or many candidate records).
 * @public
 */
export interface IIngestItemResult {
  /** The item that was ingested. */
  readonly item: IIngestItem;
  /** The per-candidate outcomes, in extraction order. */
  readonly records: ReadonlyArray<IIngestedRecordResult>;
}
