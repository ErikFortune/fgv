/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import {
  Converter,
  Converters,
  Hash,
  Logging,
  Result,
  Validators,
  fail,
  mapResults,
  succeed
} from '@fgv/ts-utils';
import {
  Convert,
  DedupScope,
  EntityId,
  IEdge,
  IEdgeTarget,
  IIdentityCodec,
  IIdentityCodecResult,
  IIdentityResolver,
  IMemoryEnvelope,
  IMemoryRecord,
  IProvenance,
  Kind,
  LinkType,
  MemoryId,
  Tag,
  edgeTargetKey,
  isTemporalIdentityCodec,
  isTemporalRecord,
  isVersionCurrent,
  selectCurrentVersion,
  scopedAddressOf
} from '../types';
import { IBodyConverterRegistry, edgeTargetConverter } from '../converters';
import {
  IMemoryEntrySnapshot,
  IMemoryStore,
  IMemoryWriteFailure,
  MemoryWriteExpectation,
  MemoryWriteResult,
  exactBodyKey,
  validateExpectation
} from '../store';
import { IIndexedMemoryEntry } from '../index';
import { IVectorIndex, IVectorQueryHit, MemoryEmbedder } from '../vector';
import { assertNoCyclesFrom } from './cycleGuard';
import {
  IEntityResolver,
  IFactExtractor,
  IMemoryClassifier,
  IRelationCandidate,
  IRelationExtractor
} from './hostStages';
import {
  ICandidateEdge,
  ICandidateRecord,
  IEntityResolutionCandidate,
  IIngestItem,
  IIngestItemResult,
  IIngestNeighbourConflict,
  IIngestWriteExpectation,
  IIngestedRecordResult,
  IMemoryClassification,
  IngestDisposition,
  ResolutionVerdict
} from './model';

/**
 * The provenance source stamped on every record the ingest pipeline writes.
 * @public
 */
export const HOST_INGEST_PROVENANCE_SOURCE: string = 'host-ingest';

/**
 * The link type whose presence on a temporal-kind candidate fires the
 * contradicts→temporal-versioned interlock.
 * @public
 */
export const CONTRADICTS_LINK_TYPE: LinkType = 'contradicts' as LinkType;

/**
 * The default stage-4 layer-2 cosine similarity threshold (design note §2). A
 * near-duplicate candidate is surfaced to the {@link IEntityResolver} only when
 * its nearest neighbor scores `>= 0.85`.
 * @public
 */
export const DEFAULT_SIMILARITY_THRESHOLD: number = 0.85;

/**
 * The default top-K for stage-4 layer-2 similarity candidate generation.
 * @public
 */
export const DEFAULT_SIMILARITY_TOP_K: number = 5;

/**
 * How the write-time cycle guard behaves: `'reject'` (default — a cycle-inducing
 * edge fails the ingest) or `'off'` (no acyclicity constraint, for deployments
 * whose link graphs are legitimately cyclic — e.g. mutual associative links).
 * @public
 */
export type CycleGuardMode = 'reject' | 'off';

/**
 * The fgv-owned six-stage ingest orchestrator. Composes the host's staged
 * classify / extract / (optional) resolve / relate machinery around fgv's owned
 * validation boundary, dedup, edge + cycle safety, provenance stamping, and the
 * contradicts→temporal interlock.
 * @public
 */
export interface IMemoryIngestOrchestrator {
  /**
   * Ingest a SINGLE item end-to-end (the first-class per-turn streaming path).
   */
  ingestItem(item: IIngestItem): Promise<Result<IIngestItemResult>>;

  /**
   * Ingest a batch of items. A convenience loop over {@link
   * IMemoryIngestOrchestrator.ingestItem | ingestItem} — items are processed in
   * order and the first failure aborts the batch.
   */
  ingestBatch(items: ReadonlyArray<IIngestItem>): Promise<Result<ReadonlyArray<IIngestItemResult>>>;
}

/**
 * Parameters for {@link MemoryIngestOrchestrator.create}.
 * @public
 */
export interface IMemoryIngestOrchestratorCreateParams {
  /** The store every write bottoms out in (stage 6). */
  readonly store: IMemoryStore;
  /** Per-kind body converter registry — the stage-3 typed validation boundary. */
  readonly registry: IBodyConverterRegistry;
  /** Per-kind identity codecs (maps a candidate `entityId` to its storage address). */
  readonly codecs?: ReadonlyMap<Kind, IIdentityCodec>;
  /** Default identity codec for kinds without an explicit entry. */
  readonly defaultCodec?: IIdentityCodec;
  /** Stage 2 — the host's classifier. */
  readonly classifier: IMemoryClassifier;
  /** Stage 3 — the host's fact extractor. */
  readonly extractor: IFactExtractor;
  /** Stage 5 — the host's relation extractor. */
  readonly relationExtractor: IRelationExtractor;
  /**
   * Stage 4 (optional, OQ-13) — the host's entity resolver. Absent → stage-4
   * dedup is exact-`{ kind, body }`-hash only (the deterministic-identity path).
   */
  readonly entityResolver?: IEntityResolver;
  /**
   * Optional vector index for stage-4 layer-2 similarity candidate-gen. Wired
   * together with {@link IMemoryIngestOrchestratorCreateParams.embed | embed} AND
   * {@link IMemoryIngestOrchestratorCreateParams.entityResolver | entityResolver};
   * absent (or either co-requisite absent) → layer-2 is skipped and dedup is
   * exact-only.
   */
  readonly vectorIndex?: IVectorIndex;
  /** Optional embedder used to embed a candidate for layer-2 similarity search. */
  readonly embed?: MemoryEmbedder;
  /**
   * Stage-4 layer-2 cosine threshold. Defaults to {@link
   * DEFAULT_SIMILARITY_THRESHOLD} (`0.85`).
   */
  readonly similarityThreshold?: number;
  /**
   * Stage-4 layer-2 top-K. Defaults to {@link DEFAULT_SIMILARITY_TOP_K} (`5`).
   */
  readonly similarityTopK?: number;
  /** Write-time cycle guard mode. Defaults to `'reject'`. */
  readonly cycleGuard?: CycleGuardMode;
  /** Diagnostic logger (defaults to a no-op). */
  readonly logger?: Logging.ILogger;
}

/** The fully-wired stage-4 layer-2 dependencies (present only when all three are supplied). */
interface ISimilarityWiring {
  readonly resolver: IEntityResolver;
  readonly vectorIndex: IVectorIndex;
  readonly embed: MemoryEmbedder;
}

/**
 * What stage 4 decides for one candidate: a verdict, or a layer-2 neighbour that moved between the
 * snapshot and the moment its record was read (rewritten or deleted, by another caller or by a host
 * hook earlier in this same item). Showing the resolver that neighbour's current body would let it
 * judge one record and write under the precondition of another, so no verdict is sought.
 *
 * Tagged by `kind`, not by `verdict`, so nothing a resolver returns can be mistaken for the
 * conflict arm.
 */
type Stage4Outcome =
  | { readonly kind: 'verdict'; readonly verdict: ResolutionVerdict }
  | { readonly kind: 'neighbour-moved'; readonly conflict: IIngestNeighbourConflict };

/** One layer-2 neighbour, read: its snapshot entry and the record it holds now (if any). */
interface ILayer2Read {
  readonly hit: IVectorQueryHit;
  readonly entry: IIndexedMemoryEntry;
  readonly record: IMemoryRecord<unknown> | undefined;
}

/** Stages 3b-5's output: every candidate's plan and the validated, cycle-guarded edges. */
interface IPlannedItem {
  readonly plans: ReadonlyArray<CandidatePlan>;
  readonly edges: ReadonlyArray<ICandidateEdge>;
}

/** The item's preconditions, keyed by the {@link edgeTargetKey} of the write address each guards. */
type KeyedPreconditions = ReadonlyMap<string, IIngestWriteExpectation>;

/**
 * The shape of an {@link IIngestWriteExpectation}, for a caller that bypassed the type system. The
 * range of `expected` is the store's own rule, {@link validateExpectation}, applied after this.
 */
const ingestWriteExpectationShape: Converter<IIngestWriteExpectation> =
  Converters.object<IIngestWriteExpectation>({
    target: edgeTargetConverter,
    expected: Converters.oneOf<MemoryWriteExpectation>([Converters.literal('absent'), Validators.number])
  });

/** A candidate no verdict was reached for: reported as a `'neighbour-moved'` conflict, never written. */
interface INeighbourConflictPlan {
  readonly kind: 'neighbour-conflict';
  readonly candidate: ICandidateRecord;
  /** The candidate's own id, the one it would have been written under. */
  readonly refId: MemoryId;
  /** The candidate's own scope-qualified address. */
  readonly refTarget: IEdgeTarget;
  readonly conflict: IIngestNeighbourConflict;
}

/** Internal per-candidate plan threaded through the pipeline. */
type CandidatePlan = ICandidatePlan | INeighbourConflictPlan;

/** The plan for a candidate a verdict was reached for. */
interface ICandidatePlan {
  readonly kind: 'verdict';
  readonly candidate: ICandidateRecord;
  /** The write target's storage address (re-addressed to the target for merge-into). */
  readonly writeAddress: IIdentityCodecResult;
  /** The write target's entity id (re-addressed for merge-into). */
  readonly writeEntityId: EntityId;
  /** The reference id used in stage-5 edges (the write target's `idStem`). */
  readonly refId: MemoryId;
  /**
   * The scope-qualified reference used in stage-5 edges: the write target's
   * `(scope, idStem)`. Stage-5 sources / dedup all key on this scoped address so
   * two candidates that share a stem across scopes never collide.
   */
  readonly refTarget: IEdgeTarget;
  /** The resolution verdict; carries the target id on its target-bearing arms. */
  readonly verdict: ResolutionVerdict;
  /**
   * The pre-ingest target's envelope for a `merge-into` write — its existing
   * `tags` / `links` / `provenance` are UNIONed with the candidate's at stage 6
   * so a wholesale-replace merge never wipes them.
   */
  readonly mergeTarget?: IMemoryEnvelope;
  /**
   * For a `merge-into` write, the `seq` of the target entity's current record in the pre-ingest
   * snapshot (`'absent'` when it has none): the precondition stage 6 writes under, so a concurrent
   * write to the target since the snapshot is a `conflict` rather than a silent overwrite.
   */
  readonly mergeExpected?: MemoryWriteExpectation;
}

/**
 * Default {@link IMemoryIngestOrchestrator}.
 * @public
 */
export class MemoryIngestOrchestrator implements IMemoryIngestOrchestrator {
  private readonly _store: IMemoryStore;
  private readonly _registry: IBodyConverterRegistry;
  private readonly _codecs: ReadonlyMap<Kind, IIdentityCodec>;
  private readonly _defaultCodec: IIdentityCodec | undefined;
  /** {@link MemoryIngestOrchestrator._resolveAddress} as an `IIdentityResolver`, over this orchestrator's codecs. */
  private readonly _identityResolver: IIdentityResolver;
  private readonly _classifier: IMemoryClassifier;
  private readonly _extractor: IFactExtractor;
  private readonly _relationExtractor: IRelationExtractor;
  private readonly _similarity: ISimilarityWiring | undefined;
  private readonly _similarityThreshold: number;
  private readonly _similarityTopK: number;
  private readonly _cycleGuard: CycleGuardMode;
  private readonly _logger: Logging.ILogger;
  private readonly _hasher: Hash.Crc32Normalizer;

  private constructor(params: IMemoryIngestOrchestratorCreateParams) {
    this._store = params.store;
    this._registry = params.registry;
    this._codecs = params.codecs ?? new Map<Kind, IIdentityCodec>();
    this._defaultCodec = params.defaultCodec;
    this._identityResolver = {
      resolveIdentity: (kind: Kind, entityId: EntityId): Result<IIdentityCodecResult> =>
        this._resolveAddress(entityId, kind)
    };
    this._classifier = params.classifier;
    this._extractor = params.extractor;
    this._relationExtractor = params.relationExtractor;
    this._similarity =
      params.entityResolver !== undefined && params.vectorIndex !== undefined && params.embed !== undefined
        ? { resolver: params.entityResolver, vectorIndex: params.vectorIndex, embed: params.embed }
        : undefined;
    this._similarityThreshold = params.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
    this._similarityTopK = params.similarityTopK ?? DEFAULT_SIMILARITY_TOP_K;
    this._cycleGuard = params.cycleGuard ?? 'reject';
    this._logger = params.logger ?? new Logging.NoOpLogger();
    this._hasher = new Hash.Crc32Normalizer();
  }

  /** Family-convention factory. */
  public static create(params: IMemoryIngestOrchestratorCreateParams): Result<MemoryIngestOrchestrator> {
    return succeed(new MemoryIngestOrchestrator(params));
  }

  /** {@inheritDoc IMemoryIngestOrchestrator.ingestItem} */
  public async ingestItem(item: IIngestItem): Promise<Result<IIngestItemResult>> {
    return this._keyPreconditions(item).thenOnSuccess(async (preconditions) =>
      (await this._classify(item))
        .thenOnSuccess((classification) => this._extract(item, classification))
        .thenOnSuccess((candidates) => this._processCandidates(item, candidates, preconditions))
    );
  }

  /** {@inheritDoc IMemoryIngestOrchestrator.ingestBatch} */
  public async ingestBatch(
    items: ReadonlyArray<IIngestItem>
  ): Promise<Result<ReadonlyArray<IIngestItemResult>>> {
    const results: IIngestItemResult[] = [];
    for (const item of items) {
      const result: Result<IIngestItemResult> = await this.ingestItem(item);
      if (result.isFailure()) {
        return fail(result.message);
      }
      results.push(result.value);
    }
    return succeed(results);
  }

  /** Stage 2 — classify (host), normalizing a rejected promise into a Failure. */
  private async _classify(item: IIngestItem): Promise<Result<IMemoryClassification>> {
    return this._capture(() => this._classifier.classify(item), `ingest '${item.id}': classify`);
  }

  /** Stage 3 — extract (host), normalizing a rejected promise into a Failure. */
  private async _extract(
    item: IIngestItem,
    classification: IMemoryClassification
  ): Promise<Result<ReadonlyArray<ICandidateRecord>>> {
    return this._capture(() => this._extractor.extract(item, classification), `ingest '${item.id}': extract`);
  }

  /**
   * Stages 3b-6 over the extracted candidates: validate bodies, resolve/dedup
   * (stage 4), relate + cycle guard (stage 5), and load-with-provenance (stage 6).
   *
   * @remarks
   * Stages 4 and 5 reason over the store as it stood before this item, through one
   * {@link IMemoryEntrySnapshot} opened here: envelope lookups by address, scope and exact
   * body, none of which reads a file, and all of which keep answering as of this instant
   * across the host hooks those stages await. Nothing this item writes can change their
   * answers, because every write is in stage 6, after the snapshot is released; a write
   * another caller makes meanwhile cannot either. Only layer-2 similarity reads bodies,
   * and only of the records the vector index offered.
   */
  private async _processCandidates(
    item: IIngestItem,
    candidates: ReadonlyArray<ICandidateRecord>,
    preconditions: KeyedPreconditions
  ): Promise<Result<IIngestItemResult>> {
    const opened: Result<IMemoryEntrySnapshot> = this._store.openEntrySnapshot();
    if (opened.isFailure()) {
      return fail(`ingest '${item.id}': failed to snapshot store: ${opened.message}`);
    }
    const snapshot: IMemoryEntrySnapshot = opened.value;
    let planned: Result<IPlannedItem>;
    try {
      planned = await this._planAndRelate(item, candidates, snapshot);
    } finally {
      snapshot.release();
    }
    return planned.thenOnSuccess(async ({ plans, edges }) => {
      // Stage 6: load-with-provenance, in extraction order. `written` carries the seq this pass left
      // at each entity, so a later merge into an entity an earlier candidate just wrote expects that
      // write rather than the snapshot's — the pass's own writes are not conflicts.
      const records: IIngestedRecordResult[] = [];
      const written: Map<string, number> = new Map<string, number>();
      for (const plan of plans) {
        const outcome: Result<IIngestedRecordResult> = await this._loadCandidate(
          item,
          plan,
          edges,
          written,
          preconditions
        );
        if (outcome.isFailure()) {
          return fail(outcome.message);
        }
        records.push(outcome.value);
      }
      return succeed({ item, records });
    });
  }

  /** Stages 3b-5 against the pre-ingest snapshot: plan every candidate, then relate and cycle-guard. */
  private async _planAndRelate(
    item: IIngestItem,
    candidates: ReadonlyArray<ICandidateRecord>,
    snapshot: IMemoryEntrySnapshot
  ): Promise<Result<IPlannedItem>> {
    const scopable: Result<true> = this._requireStoredKindsScopable(snapshot);
    if (scopable.isFailure()) {
      return fail(`ingest '${item.id}': ${scopable.message}`);
    }

    // Stage 3b + 4: validate each body and resolve a verdict/plan.
    const plans: CandidatePlan[] = [];
    for (const candidate of candidates) {
      const planResult: Result<CandidatePlan> = await this._planCandidate(item, candidate, snapshot);
      if (planResult.isFailure()) {
        return fail(planResult.message);
      }
      plans.push(planResult.value);
    }

    // Stage 5: relate over the writable candidates, validate + cycle-guard.
    // A collapsed duplicate and a layer-2 conflict are both left unwritten, so neither is offered
    // to the relation extractor as an edge source, nor accepted as an edge target unless, after
    // redirects, its address still resolves to a writable sibling or an existing snapshot record.
    const writablePlans: ICandidatePlan[] = plans.filter(
      (plan): plan is ICandidatePlan => plan.kind === 'verdict' && plan.verdict.verdict !== 'duplicate-of'
    );
    return (
      await this._relate(item, writablePlans, MemoryIngestOrchestrator._collapseRedirects(plans), snapshot)
    ).onSuccess((edges) => succeed({ plans, edges }));
  }

  /**
   * Before stage 1: check the item's preconditions and key each by the write address it guards.
   * Refuses a list that is not an array, an entry whose `target` is not a scope-qualified address or
   * whose `expected` is not a non-negative integer `seq` or `'absent'` (the store's own rule,
   * {@link validateExpectation}), an address none of this orchestrator's codecs produces, and two
   * entries that land on one write address. Checked up front so a malformed or misdirected entry
   * cannot hide behind being unused, and so nothing runs — no host hook, no write — for a refused item.
   */
  private _keyPreconditions(item: IIngestItem): Result<KeyedPreconditions> {
    const keyed: Map<string, IIngestWriteExpectation> = new Map<string, IIngestWriteExpectation>();
    return Converters.arrayOf(ingestWriteExpectationShape)
      .convert(item.expected === undefined ? [] : item.expected)
      .withErrorFormat((msg) => `ingest '${item.id}': expected: ${msg}`)
      .onSuccess((entries) =>
        mapResults(entries.map((pre) => this._keyPrecondition(item, pre, keyed))).onSuccess(() =>
          succeed<KeyedPreconditions>(keyed)
        )
      );
  }

  /** Check one precondition and file it under its write address, refusing a second entry there. */
  private _keyPrecondition(
    item: IIngestItem,
    pre: IIngestWriteExpectation,
    keyed: Map<string, IIngestWriteExpectation>
  ): Result<true> {
    const where: string = MemoryIngestOrchestrator._formatTarget(pre.target);
    return validateExpectation(pre.expected, `ingest '${item.id}': expected for '${where}'`, true)
      .onSuccess(() =>
        this._writeAddressOf(pre.target).withErrorFormat((msg) => `ingest '${item.id}': expected: ${msg}`)
      )
      .onSuccess((address) => {
        const key: string = edgeTargetKey(address);
        const prior: IIngestWriteExpectation | undefined = keyed.get(key);
        if (prior !== undefined) {
          const priorWhere: string = MemoryIngestOrchestrator._formatTarget(prior.target);
          return fail<true>(
            priorWhere === where
              ? `ingest '${item.id}': expected names '${where}' more than once`
              : `ingest '${item.id}': expected names '${priorWhere}' and '${where}', which both address ` +
                  `'${MemoryIngestOrchestrator._formatTarget(address)}'`
          );
        }
        keyed.set(key, pre);
        return succeed(true);
      });
  }

  /**
   * The write address `target` names, found by codec alone (no store read): an entity address any
   * registered codec produces is its own write address; the address of a version of a versioned kind
   * — the address {@link scopedAddressOf} gives a stored version, whether or not that version exists
   * — is its entity's write address. An address no codec produces fails.
   *
   * Every codec is asked, not just the first that recognises `target`. Stage 6 writes through the
   * codec for the candidate's kind, and a target names only an address, so if two codecs map it to
   * different write addresses no single answer is safe: a precondition keyed under one of them could
   * be missed by a write under the other. That fails the item, naming both addresses.
   */
  private _writeAddressOf(target: IEdgeTarget): Result<IEdgeTarget> {
    const codecs: ReadonlyArray<IIdentityCodec> = [
      ...this._codecs.values(),
      ...(this._defaultCodec !== undefined ? [this._defaultCodec] : [])
    ];
    const found: Map<string, IIdentityCodecResult> = new Map<string, IIdentityCodecResult>();
    for (const codec of codecs) {
      const address: IIdentityCodecResult | undefined = MemoryIngestOrchestrator._codecWriteAddress(
        codec,
        target
      );
      if (address !== undefined) {
        found.set(`${address.scope}/${address.idStem}`, address);
      }
    }
    const named: string = MemoryIngestOrchestrator._formatTarget(target);
    const addresses: ReadonlyArray<IIdentityCodecResult> = [...found.values()];
    if (addresses.length === 0) {
      return fail(`'${named}' is not an address any registered identity codec produces`);
    }
    if (addresses.length > 1) {
      return fail(
        `'${named}' is ambiguous: registered identity codecs map it to different write addresses (${[
          ...found.keys()
        ]
          .map((key) => `'${key}'`)
          .join(', ')})`
      );
    }
    const [address] = addresses;
    return Convert.memoryId
      .convert(address.idStem)
      .onSuccess((id) => succeed<IEdgeTarget>({ scope: address.scope, id }));
  }

  /** `target`'s write address under `codec`, or `undefined` when `codec` does not produce it. */
  private static _codecWriteAddress(
    codec: IIdentityCodec,
    target: IEdgeTarget
  ): IIdentityCodecResult | undefined {
    const isTarget = (addr: IIdentityCodecResult): boolean =>
      addr.scope === target.scope && addr.idStem === target.id;
    // An entity address: the stem is the entity id itself (knowledge, a temporal entity), or decodes
    // to an entity id that encodes back to this address (an escaping codec such as MTM's).
    const entity: IIdentityCodecResult | undefined = [
      Convert.entityId.convert(target.id).onSuccess((entityId) => codec.encode(entityId)),
      codec.decode(target.scope, target.id).onSuccess((entityId) => codec.encode(entityId))
    ]
      .map((r) => r.orDefault())
      .find((addr): addr is IIdentityCodecResult => addr !== undefined && isTarget(addr));
    if (entity !== undefined || !isTemporalIdentityCodec(codec)) {
      return entity;
    }
    // A version address: the entity it decodes to must be versioned in this scope, and the
    // codec must form exactly this stem for that (entity, seq). This mirrors the store's own
    // version-stem check, so a custom codec whose round-trip ignores scope cannot map a
    // foreign address onto an entity.
    return codec
      .decodeVersion(target.scope, target.id)
      .onSuccess((version) =>
        codec
          .encode(version.entityId)
          .onSuccess((entity) =>
            codec
              .encodeVersion(version.entityId, version.seq)
              .onSuccess((stem) =>
                entity.isVersioned && entity.scope === target.scope && stem === target.id
                  ? succeed(entity)
                  : fail<IIdentityCodecResult>(`'${target.id}' is not a version stem in '${target.scope}'`)
              )
          )
      )
      .orDefault();
  }

  /** Stage 3b + 4 for one candidate: validate body, resolve address, resolve verdict. */
  private async _planCandidate(
    item: IIngestItem,
    candidate: ICandidateRecord,
    snapshot: IMemoryEntrySnapshot
  ): Promise<Result<CandidatePlan>> {
    const kind: Kind = candidate.envelope.kind;
    // Stage 3b: the typed validation boundary — no unchecked host body reaches the store.
    const bodyResult: Result<string> = this._registry
      .convert(kind, candidate.body)
      .withErrorFormat((msg) => `ingest '${item.id}': candidate body for kind '${kind}' is invalid: ${msg}`)
      .onSuccess(() => MemoryIngestOrchestrator._asStringBody(item, candidate));
    if (bodyResult.isFailure()) {
      return fail(bodyResult.message);
    }
    const body: string = bodyResult.value;

    const addrResult: Result<IIdentityCodecResult> = this._resolveAddress(
      candidate.envelope.entityId,
      kind
    ).onSuccess((addr) => this._requireStoreAgrees(kind, candidate.envelope.entityId, addr));
    if (addrResult.isFailure()) {
      return fail(`ingest '${item.id}': ${addrResult.message}`);
    }
    const addr: IIdentityCodecResult = addrResult.value;

    return (await this._resolveVerdict(candidate, kind, body, addr, snapshot)).onSuccess<CandidatePlan>(
      (outcome) =>
        outcome.kind === 'neighbour-moved'
          ? MemoryIngestOrchestrator._conflictPlan(candidate, addr, outcome.conflict)
          : this._planFromVerdict(item, candidate, addr, outcome.verdict, snapshot)
    );
  }

  /** The plan for a candidate whose layer-2 neighbour moved: reported, never written. */
  private static _conflictPlan(
    candidate: ICandidateRecord,
    addr: IIdentityCodecResult,
    conflict: IIngestNeighbourConflict
  ): Result<CandidatePlan> {
    return Convert.memoryId.convert(addr.idStem).onSuccess((refId) =>
      succeed<CandidatePlan>({
        kind: 'neighbour-conflict',
        candidate,
        refId,
        refTarget: { scope: addr.scope, id: refId },
        conflict
      })
    );
  }

  /**
   * The `seq` a merge into `target` expects: the target's own for a flat kind; for a versioned kind
   * the entity's current version in the snapshot, since the verdict may name a superseded one. An
   * entity's versions all live in its one scope (the store's scope invariant), so the target's scope
   * holds every candidate.
   */
  private static _expectedAt(
    target: IIndexedMemoryEntry,
    targetAddr: IIdentityCodecResult,
    snapshot: IMemoryEntrySnapshot
  ): MemoryWriteExpectation {
    if (!targetAddr.isVersioned) {
      return target.envelope.seq;
    }
    const current: IIndexedMemoryEntry | undefined = selectCurrentVersion(
      snapshot
        .inScope(target.scope)
        .filter(
          (e) => e.envelope.kind === target.envelope.kind && e.envelope.entityId === target.envelope.entityId
        )
    );
    return current?.envelope.seq ?? 'absent';
  }

  /**
   * Turn a resolved verdict into a candidate plan. A `new` verdict writes under the
   * candidate's own address. Every TARGET-bearing verdict
   * (`duplicate-of` / `supersede` / `merge-into`) is validated uniformly: the
   * target must be a real store record (fgv owns validation — a non-compliant host
   * resolver never smuggles a bogus id through) AND its kind must equal the
   * candidate's kind (a cross-kind target would write to the wrong scope). Only
   * `merge-into` re-addresses the write to the target's entity.
   */
  private _planFromVerdict(
    item: IIngestItem,
    candidate: ICandidateRecord,
    addr: IIdentityCodecResult,
    verdict: ResolutionVerdict,
    snapshot: IMemoryEntrySnapshot
  ): Result<ICandidatePlan> {
    if (verdict.verdict === 'new') {
      return Convert.memoryId.convert(addr.idStem).onSuccess((refId) =>
        succeed<ICandidatePlan>({
          kind: 'verdict',
          candidate,
          writeAddress: addr,
          writeEntityId: candidate.envelope.entityId,
          refId,
          refTarget: { scope: addr.scope, id: refId },
          verdict
        })
      );
    }
    // duplicate-of | supersede | merge-into: the target must exist and share the
    // candidate's kind. Lookup is on the canonical scoped key, so a stem reused
    // across scopes binds only the record the verdict actually named.
    const target: IIndexedMemoryEntry | undefined = snapshot.get(verdict.target);
    if (target === undefined) {
      return fail(
        `ingest '${item.id}': ${verdict.verdict} target '${MemoryIngestOrchestrator._formatTarget(
          verdict.target
        )}' does not exist in the store`
      );
    }
    if (target.envelope.kind !== candidate.envelope.kind) {
      return fail(
        `ingest '${item.id}': ${verdict.verdict} target '${MemoryIngestOrchestrator._formatTarget(
          verdict.target
        )}' is kind '${target.envelope.kind}' but the candidate is kind '${candidate.envelope.kind}'`
      );
    }
    // Every target is addressed through this orchestrator's codec, as every stored record was
    // before a snapshot existed: a target whose entity id the codec refuses is a misconfiguration
    // that fails the item, whichever verdict named it.
    const targetEntityId: EntityId = target.envelope.entityId;
    return this._resolveAddress(targetEntityId, target.envelope.kind)
      .withErrorFormat(
        (msg) =>
          `ingest '${item.id}': ${verdict.verdict} target '${MemoryIngestOrchestrator._formatTarget(
            verdict.target
          )}': ${msg}`
      )
      .onSuccess((targetAddr) => {
        if (verdict.verdict !== 'merge-into') {
          // duplicate-of | supersede: write under the candidate's own address.
          return Convert.memoryId.convert(addr.idStem).onSuccess((refId) =>
            succeed<ICandidatePlan>({
              kind: 'verdict',
              candidate,
              writeAddress: addr,
              writeEntityId: candidate.envelope.entityId,
              refId,
              refTarget: { scope: addr.scope, id: refId },
              verdict
            })
          );
        }
        // Re-address the write to the target's entity, carrying the target's envelope so stage 6
        // can UNION its existing tags/links (never overwrite them).
        return Convert.memoryId.convert(targetAddr.idStem).onSuccess((refId) =>
          succeed<ICandidatePlan>({
            kind: 'verdict',
            candidate,
            writeAddress: targetAddr,
            writeEntityId: targetEntityId,
            refId,
            refTarget: { scope: targetAddr.scope, id: refId },
            verdict,
            mergeTarget: target.envelope,
            mergeExpected: MemoryIngestOrchestrator._expectedAt(target, targetAddr, snapshot)
          })
        );
      });
  }

  /**
   * Stage 4 — resolve a dedup verdict. Layer 1: an exact `{ kind, body }` match in
   * the candidate's scope is a `duplicate-of`, at the granularity the kind's
   * {@link DedupScope} declares — scope-wide for `'content'`, restricted to the
   * candidate's own entity for `'entity'` (design note §1). Layer 2 (only when
   * a resolver + vector index + embedder are all wired): embed the candidate,
   * surface over-threshold neighbors, and dispatch to the {@link IEntityResolver}.
   * Otherwise the verdict is `new` (the exact-only fall-back path).
   */
  private async _resolveVerdict(
    candidate: ICandidateRecord,
    kind: Kind,
    body: string,
    addr: IIdentityCodecResult,
    snapshot: IMemoryEntrySnapshot
  ): Promise<Result<Stage4Outcome>> {
    return this._findExactMatch(kind, body, addr, snapshot).thenOnSuccess(async (matchId) => {
      if (matchId !== undefined) {
        // The exact-match cohort is filtered to `addr.scope`, so the match lives
        // under that scope — its scope-qualified target is `(addr.scope, matchId)`.
        return succeed<Stage4Outcome>({
          kind: 'verdict',
          verdict: { verdict: 'duplicate-of', target: { scope: addr.scope, id: matchId } }
        });
      }
      const layer2: ISimilarityWiring | undefined = this._similarity;
      if (layer2 === undefined) {
        // No layer-2: exact-only fall-back (the deterministic-identity host path).
        return succeed<Stage4Outcome>({ kind: 'verdict', verdict: { verdict: 'new' } });
      }
      return this._resolveViaSimilarity(candidate, addr, body, layer2, snapshot);
    });
  }

  /** Layer-2 similarity candidate-gen + resolver dispatch. */
  private async _resolveViaSimilarity(
    candidate: ICandidateRecord,
    addr: IIdentityCodecResult,
    body: string,
    wiring: ISimilarityWiring,
    snapshot: IMemoryEntrySnapshot
  ): Promise<Result<Stage4Outcome>> {
    return MemoryIngestOrchestrator._provisionalRecord(candidate, addr.idStem, body).thenOnSuccess(
      (provisional) => this._resolveViaSimilarityEmbedded(candidate, addr, wiring, snapshot, provisional)
    );
  }

  /** Layer-2 continuation once the candidate has a provisional record to embed. */
  private async _resolveViaSimilarityEmbedded(
    candidate: ICandidateRecord,
    addr: IIdentityCodecResult,
    wiring: ISimilarityWiring,
    snapshot: IMemoryEntrySnapshot,
    provisional: IMemoryRecord<unknown>
  ): Promise<Result<Stage4Outcome>> {
    const embedded: Result<Float32Array | undefined> = await this._capture(
      () => wiring.embed(provisional),
      `ingest '${candidate.envelope.entityId}': embed candidate`
    );
    if (embedded.isFailure()) {
      return fail(embedded.message);
    }
    // The embedder deliberately declined this candidate, so there is no vector to
    // search with and layer-2 similarity dedup cannot run for it. That is the same
    // position as a search that found nothing similar — `'new'` — and not an
    // error: declining to embed a kind must not make it un-ingestable.
    if (embedded.value === undefined) {
      return succeed({ kind: 'verdict', verdict: { verdict: 'new' } });
    }
    // Hoisted: the `undefined` check above does not narrow across the callback
    // boundary below, and a local keeps the non-null assertion out of the code.
    const vector: Float32Array = embedded.value;
    const queried = await this._capture(
      () => wiring.vectorIndex.query(vector, this._similarityTopK),
      `ingest '${candidate.envelope.entityId}': similarity query`
    );
    if (queried.isFailure()) {
      return fail(queried.message);
    }
    // Skip below-threshold hits and the candidate's OWN scope-qualified address
    // (a re-ingest of the same entity must not dedup against its prior version).
    // Both the scope AND the id must match to be "self" — a same-stem record in
    // another scope is a legitimate distinct neighbor. This field-equality is
    // exactly equivalent to comparing `edgeTargetKey(hit.target)` against the
    // candidate's own key (edgeTargetKey is pure and injective on `(scope, id)`).
    const neighbours: ReadonlyArray<{ hit: IVectorQueryHit; entry: IIndexedMemoryEntry | undefined }> =
      queried.value
        .filter(
          (hit) =>
            hit.score >= this._similarityThreshold &&
            !(hit.target.scope === addr.scope && hit.target.id === addr.idStem)
        )
        .map((hit) => ({ hit, entry: snapshot.get(hit.target) }));
    // The one place stage 4 reads a body: the resolver is handed whole records. A hit the
    // snapshot does not hold is not a record this pass reasons over, so it is not offered.
    return mapResults(
      neighbours
        .filter((n): n is { hit: IVectorQueryHit; entry: IIndexedMemoryEntry } => n.entry !== undefined)
        .map(({ hit, entry }) =>
          this._store
            .resolveRecord(entry.scope, entry.envelope.id)
            .withErrorFormat(
              (msg) =>
                `ingest '${
                  candidate.envelope.entityId
                }': similarity candidate '${MemoryIngestOrchestrator._formatTarget(hit.target)}': ${msg}`
            )
            .onSuccess((record) => succeed<ILayer2Read>({ hit, entry, record }))
        )
    ).thenOnSuccess(async (reads) => {
      // A neighbour rewritten or deleted since the snapshot — by another caller, or by a host hook
      // earlier in this item — is a conflict for this candidate: the resolver would otherwise judge
      // a body that disagrees with the precondition its verdict would be written under.
      const moved: ILayer2Read | undefined = reads.find(
        (r) => r.record === undefined || r.record.envelope.seq !== r.entry.envelope.seq
      );
      if (moved !== undefined) {
        return succeed<Stage4Outcome>({
          kind: 'neighbour-moved',
          conflict: {
            code: 'conflict',
            cause: 'neighbour-moved',
            neighbour: moved.hit.target,
            expected: moved.entry.envelope.seq,
            current: moved.record?.envelope.seq ?? 'absent'
          }
        });
      }
      // Every read holds its record here (a gone one was a conflict above); the guard only narrows.
      const similar: ReadonlyArray<IEntityResolutionCandidate> = reads
        .filter((r): r is ILayer2Read & { record: IMemoryRecord<unknown> } => r.record !== undefined)
        .map((r) => ({ target: r.hit.target, record: r.record, score: r.hit.score }));
      if (similar.length === 0) {
        return succeed<Stage4Outcome>({ kind: 'verdict', verdict: { verdict: 'new' } });
      }
      // Captured as the resolver's own type, then wrapped: whatever a (non-compliant, untyped)
      // resolver returns is treated as a verdict, never as the internal conflict arm.
      return (
        await this._capture<ResolutionVerdict>(
          () => wiring.resolver.resolve(candidate, similar),
          `ingest '${candidate.envelope.entityId}': resolve`
        )
      ).onSuccess((verdict) => succeed<Stage4Outcome>({ kind: 'verdict', verdict }));
    });
  }

  /**
   * Find an existing record whose `{ kind, body }` hash matches the candidate's
   * (layer-1 exact dedup, design note §1). Invalidated temporal versions are
   * excluded — only a live (non-temporal or current) record deduplicates a
   * candidate.
   *
   * @remarks
   * The cohort's granularity is the kind's DECLARED {@link DedupScope}, read
   * through {@link IMemoryStore.dedupScopeFor} so this layer and the store's own
   * write path can never disagree:
   *
   * - `'content'` — every live same-kind record in the candidate's scope,
   *   regardless of entity. A cross-id body collision IS a duplicate (the
   *   knowledge family; unchanged behavior).
   * - `'entity'` — only records at the candidate's OWN entity address. Two
   *   distinct entities with byte-identical bodies never collapse into one
   *   another, which is what the declaration has always meant on the direct-put
   *   path and now means here too.
   *
   * The snapshot answers with only the records of the scope and kind whose body has the
   * candidate's {@link exactBodyKey} — and every one whose body has none — so no body is read,
   * however large the scope. A stored body that is not a string fails the pass loudly, as a
   * store-integrity fault, whenever it falls in the cohort.
   *
   * The same-id collapse itself remains the store's job — this layer only decides
   * whether a cross-id body collision is eligible to be a `duplicate-of` at all.
   */
  private _findExactMatch(
    kind: Kind,
    body: string,
    addr: IIdentityCodecResult,
    snapshot: IMemoryEntrySnapshot
  ): Result<MemoryId | undefined> {
    const dedupScope: DedupScope = this._store.dedupScopeFor(kind);
    // LIVE (non-temporal or current) records at the candidate's scope are the exact
    // cohort, narrowed to the candidate's own entity address under `'entity'`
    // granularity. `_resolveAddress(...).orDefault()` collapses an unresolved
    // codec to `undefined` — a non-matching address — with no explicit failure branch.
    const inCohort = (entry: IIndexedMemoryEntry): boolean => {
      if (isTemporalRecord(entry) && !isVersionCurrent(entry)) {
        return false;
      }
      const recordAddr: IIdentityCodecResult | undefined = this._resolveAddress(
        entry.envelope.entityId,
        entry.envelope.kind
      ).orDefault();
      if (recordAddr === undefined || recordAddr.scope !== addr.scope) {
        return false;
      }
      return dedupScope === 'content' || recordAddr.idStem === addr.idStem;
    };
    return exactBodyKey(kind, body).onSuccess((key) => {
      const cohort = snapshot.exactBody(addr.scope, kind, key);
      return mapResults(
        cohort.unkeyable
          .filter((u) => inCohort(u.entry))
          .map((u) =>
            fail<true>(
              `ingest: stored record '${u.entry.envelope.id}' has a non-string body (got ${u.bodyType})`
            )
          )
      ).onSuccess(() => succeed(cohort.matches.find(inCohort)?.envelope.id));
    });
  }

  /** Stage 5 — relate (host), redirect collapsed targets, validate edges, and run the write-time cycle guard. */
  private async _relate(
    item: IIngestItem,
    writablePlans: ReadonlyArray<ICandidatePlan>,
    redirects: ReadonlyMap<string, IEdgeTarget>,
    snapshot: IMemoryEntrySnapshot
  ): Promise<Result<ReadonlyArray<ICandidateEdge>>> {
    const relationCandidates: IRelationCandidate[] = writablePlans.map((plan) => ({
      candidate: plan.candidate,
      id: plan.refTarget
    }));
    const proposed: Result<ReadonlyArray<ICandidateEdge>> = await this._capture(
      () => this._relationExtractor.relate({ item, candidates: relationCandidates }),
      `ingest '${item.id}': relate`
    );
    if (proposed.isFailure()) {
      return proposed;
    }
    // Redirect BEFORE validation and BEFORE the cycle guard: an edge naming a
    // collapsed candidate must be judged — and persisted — against the record it
    // collapsed into, not against the address that no longer gets written.
    const edges: ReadonlyArray<ICandidateEdge> = MemoryIngestOrchestrator._redirectEdges(
      proposed.value,
      redirects
    );
    // refIds and the existing-record view (the snapshot, shared with the verdict
    // path) both key on the canonical scoped address, so a stem reused across scopes
    // never aliases.
    const refIds: ReadonlySet<string> = new Set<string>(
      writablePlans.map((plan) => edgeTargetKey(plan.refTarget))
    );
    const validation: Result<true> = this._validateEdges(item, edges, refIds, snapshot);
    if (validation.isFailure()) {
      return fail(validation.message);
    }
    if (this._cycleGuard === 'reject') {
      // Reachability over the snapshot's own links, from the proposed edges only: the
      // walk visits what those edges can reach rather than unconditionally visiting every stored
      // edge (in the worst case the reachable chain holds them all).
      const guard: Result<true> = assertNoCyclesFrom(
        (node) => snapshot.get(node)?.envelope.links.map((link) => link.target) ?? [],
        edges.map((e) => ({ source: e.source, target: e.edge.target, type: e.edge.type }))
      );
      if (guard.isFailure()) {
        return fail(`ingest '${item.id}': ${guard.message}`);
      }
    }
    return succeed(edges);
  }

  /**
   * The stage-5 edge-target redirect map for this pass: every `duplicate-of`
   * candidate's OWN scoped address, mapped to the address of the record its
   * verdict collapsed it into (design note §3).
   *
   * @remarks
   * A `duplicate-of` verdict means "this candidate IS that record". The candidate
   * is therefore not written, and its address never becomes a live reference — so
   * a sibling edge built against it in the same pass would resolve to neither a
   * written candidate nor an existing record and would fail the WHOLE ingest item.
   * That is a second-order hazard of collapsing, not a defect in the edge: the
   * host related two candidates it was correctly told about, and one of them
   * turned out to already exist.
   *
   * Redirecting is the honest repair, and it is independent of {@link DedupScope}
   * — it applies equally to a `'content'` kind, where the collapse is exactly
   * right and the ingest still must not fail.
   *
   * A candidate whose layer-2 neighbour moved (`'neighbour-moved'` conflict) is **not** redirected:
   * there is no record it collapsed into, and it is withheld from `relate` like a duplicate. An
   * extractor edge naming its address fails the whole item — unless that address still resolves to a
   * writable sibling (another candidate at the same address) or an existing snapshot record — as an
   * edge sourced from a collapsed candidate does. That is deliberate: dropping the edge would persist
   * a graph the host never related, with nothing in the result to say an edge went missing.
   *
   * The map cannot chain: {@link MemoryIngestOrchestrator._planFromVerdict}
   * requires every target-bearing verdict's target to already exist in the store
   * snapshot, so a redirect destination is always a persisted record and never
   * another collapsed candidate. One pass is sufficient by construction.
   */
  private static _collapseRedirects(plans: ReadonlyArray<CandidatePlan>): ReadonlyMap<string, IEdgeTarget> {
    const redirects: Map<string, IEdgeTarget> = new Map<string, IEdgeTarget>();
    for (const plan of plans) {
      if (plan.kind === 'verdict' && plan.verdict.verdict === 'duplicate-of') {
        redirects.set(edgeTargetKey(plan.refTarget), plan.verdict.target);
      }
    }
    return redirects;
  }

  /**
   * Rewrite each edge whose TARGET names a collapsed candidate to point at the
   * record that candidate collapsed into.
   *
   * @remarks
   * Only the target is redirected. An edge whose SOURCE is a collapsed candidate
   * stays untouched and is still rejected by {@link
   * MemoryIngestOrchestrator._validateEdges}: sources are the records an edge is
   * written ONTO, a collapsed candidate is never written, and the relation
   * extractor is only ever offered writable candidates as edge sources in the
   * first place. Silently relocating such an edge onto an existing record would
   * attribute a link the host never asked for — the loud failure is correct there.
   */
  private static _redirectEdges(
    edges: ReadonlyArray<ICandidateEdge>,
    redirects: ReadonlyMap<string, IEdgeTarget>
  ): ReadonlyArray<ICandidateEdge> {
    if (redirects.size === 0) {
      return edges;
    }
    return edges.map((e) => {
      const to: IEdgeTarget | undefined = redirects.get(edgeTargetKey(e.edge.target));
      return to === undefined ? e : { ...e, edge: { ...e.edge, target: to } };
    });
  }

  /**
   * Validate stage-5 edges: each `source` must be a candidate being written; each
   * `target` must resolve to a sibling candidate or an existing store record. All
   * matching is on the canonical scope-qualified address.
   */
  private _validateEdges(
    item: IIngestItem,
    edges: ReadonlyArray<ICandidateEdge>,
    refIds: ReadonlySet<string>,
    snapshot: IMemoryEntrySnapshot
  ): Result<true> {
    return mapResults(
      edges.map((edge) => {
        if (!refIds.has(edgeTargetKey(edge.source))) {
          return fail(
            `ingest '${item.id}': edge source '${MemoryIngestOrchestrator._formatTarget(
              edge.source
            )}' is not a candidate being written`
          );
        }
        const targetKey: string = edgeTargetKey(edge.edge.target);
        if (!refIds.has(targetKey) && snapshot.get(edge.edge.target) === undefined) {
          return fail(
            `ingest '${item.id}': edge target '${MemoryIngestOrchestrator._formatTarget(
              edge.edge.target
            )}' resolves to neither a sibling candidate nor an existing record`
          );
        }
        return succeed(true);
      })
    ).onSuccess(() => succeed(true));
  }

  /** Stage 6 — stamp provenance + edges, admit through the store, record the outcome. */
  private async _loadCandidate(
    item: IIngestItem,
    plan: CandidatePlan,
    allEdges: ReadonlyArray<ICandidateEdge>,
    written: Map<string, number>,
    preconditions: KeyedPreconditions
  ): Promise<Result<IIngestedRecordResult>> {
    if (plan.kind === 'neighbour-conflict') {
      // No write and no verdict: a neighbour the resolver would have judged moved under it. The
      // `id` is the candidate's own, so a host retrying by `id` never touches the neighbour. It was
      // never offered to `relate`, so no edge is its — even one a sibling at the same address owns.
      return succeed<IIngestedRecordResult>({
        candidate: plan.candidate,
        disposition: 'conflict',
        id: plan.refId,
        edges: [],
        conflict: plan.conflict
      });
    }
    const refKey: string = edgeTargetKey(plan.refTarget);
    const myEdges: ReadonlyArray<ICandidateEdge> = allEdges.filter((e) => edgeTargetKey(e.source) === refKey);
    if (plan.verdict.verdict === 'duplicate-of') {
      // No write: the existing target satisfied the candidate. The target id is a
      // typed field of the narrowed `duplicate-of` verdict — no cast, no guard.
      return succeed({
        candidate: plan.candidate,
        resolution: plan.verdict,
        disposition: 'deduped',
        id: plan.verdict.target.id,
        edges: myEdges
      });
    }
    const entityKey: string = `${plan.candidate.envelope.kind}\0${plan.writeEntityId}`;
    // The caller's precondition for this write's address, if any (see `IIngestItem.expected`).
    const caller: IIngestWriteExpectation | undefined = preconditions.get(refKey);
    const ownSeq: number | undefined = written.get(entityKey);
    if (
      caller !== undefined &&
      ownSeq === undefined &&
      plan.mergeExpected !== undefined &&
      caller.expected !== plan.mergeExpected
    ) {
      // The merge's snapshot precondition and the caller's disagree, so the locked check could not
      // pass both: refuse without writing. The record moved between the caller's read and the
      // snapshot, so the caller's precondition is what failed; `current` is the snapshot's.
      return succeed<IIngestedRecordResult>({
        candidate: plan.candidate,
        resolution: plan.verdict,
        disposition: 'conflict',
        id: plan.refId,
        edges: myEdges,
        conflict: {
          code: 'conflict',
          cause: 'caller-expected',
          target: caller.target,
          expected: caller.expected,
          current: plan.mergeExpected
        }
      });
    }
    // A later write to an address this pass already wrote expects that write; otherwise the
    // caller's precondition, else the merge's. With neither, the write is unconditional, as before.
    const expected: MemoryWriteExpectation | undefined =
      caller === undefined && plan.mergeExpected === undefined
        ? undefined
        : ownSeq ?? caller?.expected ?? plan.mergeExpected;
    return this._buildRecord(item, plan, myEdges).thenOnSuccess(async (record) => {
      const put: MemoryWriteResult<IMemoryRecord<unknown>> = await this._store.put(
        record,
        expected === undefined ? undefined : { expected }
      );
      const failure: IMemoryWriteFailure | undefined = put.isFailure() ? put.detail : undefined;
      if (failure?.code === 'duplicate') {
        // The merged content already exists as another record, so nothing was written and that
        // record satisfies the candidate — the meaning of `deduped`. Not retried.
        return succeed<IIngestedRecordResult>({
          candidate: plan.candidate,
          resolution: plan.verdict,
          disposition: 'deduped',
          id: failure.existingId,
          edges: myEdges
        });
      }
      if (failure?.code === 'conflict') {
        // Reported, not retried: the record moved since the caller read it, or since the snapshot
        // this merge was planned from. A caller precondition is the more specific statement.
        return succeed<IIngestedRecordResult>({
          candidate: plan.candidate,
          resolution: plan.verdict,
          disposition: 'conflict',
          id: plan.refId,
          edges: myEdges,
          conflict:
            caller !== undefined
              ? { ...failure, cause: 'caller-expected', target: caller.target }
              : { ...failure, cause: 'merge-target-moved' }
        });
      }
      return put.asResult
        .withErrorFormat((msg) => `ingest '${item.id}': write failed: ${msg}`)
        .onSuccess((persisted) => {
          if (
            persisted.envelope.kind === plan.candidate.envelope.kind &&
            persisted.envelope.entityId === plan.writeEntityId
          ) {
            written.set(entityKey, persisted.envelope.seq);
          }
          const disposition: IngestDisposition = plan.verdict.verdict === 'merge-into' ? 'merged' : 'written';
          const interlock: 'temporal-versioned' | undefined =
            plan.writeAddress.isVersioned && myEdges.some((e) => e.edge.type === CONTRADICTS_LINK_TYPE)
              ? 'temporal-versioned'
              : undefined;
          return succeed({
            candidate: plan.candidate,
            resolution: plan.verdict,
            disposition,
            id: persisted.envelope.id,
            record: persisted,
            edges: myEdges,
            ...(interlock !== undefined ? { interlock } : {})
          });
        });
    });
  }

  /** Build the fully-stamped record to persist (provenance + edges + placeholder txn fields). */
  private _buildRecord(
    item: IIngestItem,
    plan: ICandidatePlan,
    myEdges: ReadonlyArray<ICandidateEdge>
  ): Result<IMemoryRecord<unknown>> {
    const base: Omit<IMemoryEnvelope, 'id' | 'seq' | 'contentHash' | 'created' | 'updated'> =
      plan.candidate.envelope;
    // For merge-into the store's `applyUpdate` REPLACES array fields wholesale, so
    // the persisted envelope must already carry the UNION of the target's existing
    // tags/links/provenance and the candidate's — otherwise the merge silently
    // wipes the target's prior links/tags.
    const target: IMemoryEnvelope | undefined = plan.mergeTarget;
    const priorLinks: ReadonlyArray<IEdge> = target !== undefined ? target.links : [];
    const priorTags: ReadonlyArray<Tag> = target !== undefined ? target.tags : [];
    const priorProvenance: IProvenance = target !== undefined ? target.provenance : { source: '' };
    return Convert.memoryId.convert(plan.writeAddress.idStem).onSuccess((id) =>
      // Dedup the combined links by canonical edge key: the target's prior links, the
      // candidate's own links, and the stage-5 edges (two candidates that resolve
      // merge-into the SAME target share a `refId` — hence the same `myEdges` — and a
      // relation extractor may repeat an edge) each appear exactly once.
      this._dedupEdges([...priorLinks, ...base.links, ...myEdges.map((e) => e.edge)]).onSuccess((links) => {
        const provenance: IProvenance = {
          // Preserve the target's provenance extension keys, overlay the candidate's,
          // then stamp the host-ingest source + derivedFrom (target present only for
          // merge-into; otherwise the seed is inert).
          ...(target !== undefined ? priorProvenance : {}),
          ...base.provenance,
          source: HOST_INGEST_PROVENANCE_SOURCE,
          ...(item.sourceId !== undefined ? { derivedFrom: item.sourceId } : {})
        };
        const envelope: IMemoryEnvelope = {
          ...base,
          id,
          entityId: plan.writeEntityId,
          seq: 0,
          contentHash: '',
          created: 0,
          updated: 0,
          provenance,
          tags: MemoryIngestOrchestrator._unionTags(priorTags, base.tags),
          links
        };
        return succeed({ envelope, body: plan.candidate.body });
      })
    );
  }

  /** Union two tag lists, de-duplicated, preserving first-occurrence order. */
  private static _unionTags(prior: ReadonlyArray<Tag>, incoming: ReadonlyArray<Tag>): ReadonlyArray<Tag> {
    const seen: Set<string> = new Set<string>();
    const out: Tag[] = [];
    for (const tag of [...prior, ...incoming]) {
      if (!seen.has(tag)) {
        seen.add(tag);
        out.push(tag);
      }
    }
    return out;
  }

  /** De-duplicate a link list by canonical edge hash, preserving first-occurrence order. */
  private _dedupEdges(edges: ReadonlyArray<IEdge>): Result<ReadonlyArray<IEdge>> {
    const seen: Set<string> = new Set<string>();
    const deduped: IEdge[] = [];
    return mapResults(
      edges.map((edge) =>
        this._hasher.computeHash(edge).onSuccess((key) => {
          if (!seen.has(key)) {
            seen.add(key);
            deduped.push(edge);
          }
          return succeed(key);
        })
      )
    ).onSuccess(() => succeed(deduped));
  }

  /**
   * Require the store to place `entityId` in the scope this orchestrator's codec does. Every
   * snapshot lookup is by the store's scope, so a disagreement would silently drop records out of the
   * dedup cohort and the cycle graph; it fails loudly instead. A store that cannot resolve the kind
   * at all is left to refuse the write itself.
   */
  private _requireStoreAgrees(
    kind: Kind,
    entityId: EntityId,
    addr: IIdentityCodecResult
  ): Result<IIdentityCodecResult> {
    const stored: Result<IIdentityCodecResult> = this._store.resolveIdentity(kind, entityId);
    return stored.isSuccess() && stored.value.scope !== addr.scope
      ? fail(
          `codec for kind '${kind}' places '${entityId}' in scope '${addr.scope}', ` +
            `but the store places it in '${stored.value.scope}'`
        )
      : succeed(addr);
  }

  /** Resolve a `(kind, entityId)` to its storage address via the registered codec. */
  private _resolveAddress(entityId: EntityId, kind: Kind): Result<IIdentityCodecResult> {
    const codec: IIdentityCodec | undefined = this._codecs.get(kind) ?? this._defaultCodec;
    if (codec === undefined) {
      return fail(`no identity codec registered for kind '${kind}'`);
    }
    return codec.encode(entityId);
  }

  /** Run a host hook, normalizing a thrown/rejected hook into a Failure (never throws across the seam). */
  private async _capture<T>(op: () => Promise<Result<T>>, label: string): Promise<Result<T>> {
    try {
      return await op();
    } catch (err) {
      const message: string = `${label} threw: ${String(err)}`;
      this._logger.warn(message);
      return fail(message);
    }
  }

  /**
   * Fail loudly if the store holds a kind this orchestrator has no codec for: the edge and dedup
   * paths cannot place such a record, and a missing codec for a stored kind is a real
   * misconfiguration, not something to paper over.
   *
   * @remarks
   * A per-kind check, so it costs the number of stored kinds rather than records. Only on failure
   * does it walk every stored record, to name each one it cannot scope.
   */
  private _requireStoredKindsScopable(snapshot: IMemoryEntrySnapshot): Result<true> {
    if (snapshot.kinds.every((kind) => (this._codecs.get(kind) ?? this._defaultCodec) !== undefined)) {
      return succeed(true);
    }
    return mapResults(
      snapshot
        .entries()
        .map((entry) =>
          scopedAddressOf(entry, this._identityResolver).withErrorFormat(
            (msg) => `cannot resolve scope for stored record '${entry.envelope.id}': ${msg}`
          )
        )
    ).onSuccess(() => succeed(true));
  }

  /** Human-readable `scope/id` rendering of a scoped target for edge-validation diagnostics. */
  private static _formatTarget(target: IEdgeTarget): string {
    return `${target.scope}/${target.id}`;
  }

  /** A provisional record for embedding a candidate (placeholder txn-time fields). */
  private static _provisionalRecord(
    candidate: ICandidateRecord,
    idStem: string,
    body: string
  ): Result<IMemoryRecord<unknown>> {
    return Convert.memoryId.convert(idStem).onSuccess((id) => {
      const envelope: IMemoryEnvelope = {
        ...candidate.envelope,
        id,
        seq: 0,
        contentHash: '',
        created: 0,
        updated: 0
      };
      return succeed({ envelope, body });
    });
  }

  /** Require a candidate body to be a string (the store persists only string bodies). */
  private static _asStringBody(item: IIngestItem, candidate: ICandidateRecord): Result<string> {
    if (typeof candidate.body !== 'string') {
      return fail(
        `ingest '${item.id}': candidate body for kind '${
          candidate.envelope.kind
        }' must be a string (got ${typeof candidate.body})`
      );
    }
    return succeed(candidate.body);
  }
}
