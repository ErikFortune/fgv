/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import { Hash, Result, fail, mapResults, succeed } from '@fgv/ts-utils';
import { IEdgeTarget, LinkType, edgeTargetKey } from '../types';

/**
 * A directed edge in the link graph the cycle guard reasons over: scope-qualified
 * `source` links to scope-qualified `target` under relation `type`.
 * @public
 */
export interface ICycleGuardEdge {
  readonly source: IEdgeTarget;
  readonly target: IEdgeTarget;
  readonly type: LinkType;
}

/** Human-readable `scope/id` rendering of a scoped node, for cycle-guard diagnostics. */
function formatNode(node: IEdgeTarget): string {
  return `${node.scope}/${node.id}`;
}

/**
 * Build the design's `buildCycleKey` — a deterministic, canonical (RFC-8785,
 * via `Crc32Normalizer` from `@fgv/ts-utils`) identity for a directed edge. Used
 * to de-duplicate proposed edges so a repeated `(source, target, type)` proposal
 * contributes a single graph edge (and never spuriously "re-closes" a cycle).
 * @public
 */
export function buildCycleKey(edge: ICycleGuardEdge): Result<string> {
  return new Hash.Crc32Normalizer().computeHash({
    source: edge.source,
    target: edge.target,
    type: edge.type
  });
}

/**
 * The existing graph the cycle guard walks, as a successor function: the targets `node`'s own
 * stored links point at (none when no record lives at `node`). Only nodes reachable from a proposed
 * edge are ever asked about, so the guard's cost follows the reachable subgraph rather than
 * unconditionally covering the vault (in the worst case that subgraph is the whole vault).
 * @public
 */
export type CycleGuardSuccessors = (node: IEdgeTarget) => ReadonlyArray<IEdgeTarget>;

/**
 * Write-time cycle guard over an explicit list of existing edges. Builds the adjacency once and
 * delegates to {@link assertNoCyclesFrom}; see it for the semantics.
 * @public
 */
export function assertNoCycles(
  existing: ReadonlyArray<ICycleGuardEdge>,
  proposed: ReadonlyArray<ICycleGuardEdge>
): Result<true> {
  const adjacency: Map<string, IEdgeTarget[]> = new Map<string, IEdgeTarget[]>();
  for (const edge of existing) {
    const source: string = edgeTargetKey(edge.source);
    appendTo(adjacency, source, edge.target);
  }
  return assertNoCyclesFrom((node) => adjacency.get(edgeTargetKey(node)) ?? [], proposed);
}

/**
 * Write-time cycle guard. Given the graph's EXISTING directed edges (as a successor function) plus
 * a set of PROPOSED edges, verify that adding the proposed edges keeps the union graph a DAG. Fails
 * loudly, naming the first proposed edge that would close a directed cycle.
 *
 * @remarks
 * Distinct from the read-time BFS in `LinkTraversalRetriever` (which tolerates
 * cycles via a visited-set): this is a WRITE-time admission check. Cycle
 * detection is DFS reachability — a proposed `source -> target` edge closes a
 * cycle iff `target` already reaches `source` in the graph built so far. Proposed
 * edges are folded in one at a time (in order), so an intra-batch cycle
 * (`A->B`, `B->A` both proposed) is caught as well as a batch-vs-existing cycle.
 * Nodes are scope-qualified, so a stem shared across scopes is never one node.
 *
 * See the design note §4: this enforces GLOBAL directed-acyclicity over all link
 * types (conservative — a mutual associative pair is rejected). Callers that need
 * mutual links disable the guard.
 * @public
 */
export function assertNoCyclesFrom(
  existing: CycleGuardSuccessors,
  proposed: ReadonlyArray<ICycleGuardEdge>
): Result<true> {
  // Canonically key every proposed edge up front (the only fallible step); the
  // graph walk + cycle detection below is then pure.
  return keyEdges(proposed).onSuccess((proposedKeyed) => {
    // The proposed arcs added so far, de-duplicated by canonical edge key so a
    // repeated proposal is one arc. Each is checked BEFORE it is inserted.
    const added: Map<string, IEdgeTarget[]> = new Map<string, IEdgeTarget[]>();
    const seenKeys: Set<string> = new Set<string>();
    // A node's successors are its stored links, then the proposed arcs added from it so far.
    const successors = (node: IEdgeTarget): ReadonlyArray<ReadonlyArray<IEdgeTarget>> => [
      existing(node),
      added.get(edgeTargetKey(node)) ?? []
    ];
    for (const keyed of proposedKeyed) {
      const edge: ICycleGuardEdge = keyed.edge;
      // A self-loop is the degenerate one-node cycle.
      if (edgeTargetKey(edge.source) === edgeTargetKey(edge.target)) {
        return fail(
          `ingest cycle guard: edge '${formatNode(edge.source)}' -${edge.type}-> '${formatNode(
            edge.target
          )}' is a self-loop`
        );
      }
      // Reachability: does `target` already reach `source`? If so, adding
      // `source -> target` closes a directed cycle.
      if (reaches(successors, edge.target, edge.source)) {
        return fail(
          `ingest cycle guard: edge '${formatNode(edge.source)}' -${edge.type}-> '${formatNode(
            edge.target
          )}' would create a cycle`
        );
      }
      if (!seenKeys.has(keyed.key)) {
        seenKeys.add(keyed.key);
        const source: string = edgeTargetKey(edge.source);
        appendTo(added, source, edge.target);
      }
    }
    return succeed(true);
  });
}

/** An edge paired with its canonical cycle key. */
interface IKeyedEdge {
  readonly edge: ICycleGuardEdge;
  readonly key: string;
}

/** Canonically key a set of edges (the guard's only fallible step). */
function keyEdges(edges: ReadonlyArray<ICycleGuardEdge>): Result<ReadonlyArray<IKeyedEdge>> {
  return mapResults(edges.map((edge) => buildCycleKey(edge).onSuccess((key) => succeed({ edge, key }))));
}

/** Append `target` to `source`'s list, starting the list when it has none. */
function appendTo(lists: Map<string, IEdgeTarget[]>, source: string, target: IEdgeTarget): void {
  const list: IEdgeTarget[] | undefined = lists.get(source);
  if (list === undefined) {
    lists.set(source, [target]);
  } else {
    list.push(target);
  }
}

/** DFS reachability: is `to` reachable from `from` over the union of `successors`' lists? */
function reaches(
  successors: (node: IEdgeTarget) => ReadonlyArray<ReadonlyArray<IEdgeTarget>>,
  from: IEdgeTarget,
  to: IEdgeTarget
): boolean {
  const goal: string = edgeTargetKey(to);
  const visited: Set<string> = new Set<string>();
  const stack: IEdgeTarget[] = [from];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const key: string = edgeTargetKey(node);
    if (key === goal) {
      return true;
    }
    if (!visited.has(key)) {
      visited.add(key);
      for (const list of successors(node)) {
        for (const next of list) {
          if (!visited.has(edgeTargetKey(next))) {
            stack.push(next);
          }
        }
      }
    }
  }
  return false;
}
