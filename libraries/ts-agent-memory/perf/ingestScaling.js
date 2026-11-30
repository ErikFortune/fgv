/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 *
 * Per-item ingest cost against vault size, for the `agent-memory-ingest-snapshot` stream.
 *
 * Deliberately NOT a jest test: it prints machine-dependent numbers and its runtime is a function of
 * N, so it would put noise behind the coverage gate. Run it on demand and paste the tables into the
 * stream's `result.md`.
 *
 *   node perf/ingestScaling.js [sizes] [trees]
 *     sizes  comma-separated seeded claim counts       (default 0,100,1000)
 *     trees  comma-separated subset of memory,fs        (default memory,fs)
 *
 * Requires a built `lib/` (`rushx build` first).
 *
 * The shape follows the consumer's "arm A":
 *
 * - **Seed.** N claims (a temporal kind, one directory per claim under `claims/entities/`), about 50
 *   per stored document, one version each, in fragments of 5 claims that share a new subject entity.
 *   Each claim links to its subject and its document. Seeding goes through `store.put` directly, not
 *   the orchestrator: what is measured is the probe, and the stored shape is what the probe sees.
 * - **Probe.** One document item, then 10 fragments x 5 claims, one `ingestItem` per claim. Each claim
 *   item extracts its fragment's subject entity and the claim, and relates the claim to both the
 *   subject and the document. The first claim of a fragment writes the subject; the other four find
 *   it by layer-1 exact dedup and their edge is redirected onto it.
 *
 * Every count comes from a counting proxy over the root's accessors, so it sees exactly what the
 * store asked the backend for, whichever layer asked: `getChildren` calls and the entries they
 * returned, single-child lookups (`getChildItem`, where the accessors have it), and file reads with
 * the bytes they returned. Reported per claim item: the means over the 50 claim items. The document
 * item is excluded, as the consumer's tables do.
 */

/* eslint-disable no-console */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FileTree } = require('@fgv/ts-json-base');
const { Converters, succeed } = require('@fgv/ts-utils');
const {
  BodyConverterRegistry,
  FileTreeMemoryStore,
  KnowledgeIdentityCodec,
  MemoryIngestOrchestrator,
  TemporalIdentityCodec,
  TemporalVersionedPolicy
} = require('../lib/index');

const SIZES = (process.argv[2] ?? '0,100,1000').split(',').map(Number);
const TREES = (process.argv[3] ?? 'memory,fs').split(',');

const CLAIMS_PER_DOC = 50;
const CLAIMS_PER_FRAGMENT = 5;
const PROBE_FRAGMENTS = 10;

const docKind = 'doc';
const entKind = 'ent';
const claimKind = 'claim';

/** Incompressible and distinct, so no body is shared or accidentally deduplicated. */
function text(label) {
  return `${label} ${crypto.randomBytes(48).toString('hex')}`;
}

function newCounters() {
  return { listings: 0, entries: 0, lookups: 0, reads: 0, bytes: 0 };
}

/**
 * Wrap an accessors object so every call the store's items make through it is counted. Items the
 * accessors mint carry `this`, which is the proxy, so everything reached from the root is counted.
 */
function counting(hal, counters) {
  return new Proxy(hal, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      if (prop === 'getChildren') {
        return function (...args) {
          counters.listings++;
          const result = value.apply(this, args);
          if (result.isSuccess()) {
            counters.entries += result.value.length;
          }
          return result;
        };
      }
      if (prop === 'getChildItem') {
        return function (...args) {
          counters.lookups++;
          return value.apply(this, args);
        };
      }
      if (prop === 'getFileContents' || prop === 'getFileTextStrict' || prop === 'getFileBytes') {
        return function (...args) {
          counters.reads++;
          const result = value.apply(this, args);
          if (result.isSuccess()) {
            counters.bytes +=
              typeof result.value === 'string' ? Buffer.byteLength(result.value) : result.value.length;
          }
          return result;
        };
      }
      return value;
    }
  });
}

function makeRoot(tree, counters) {
  if (tree === 'memory') {
    const hal = FileTree.inMemory([], { mutable: true }).orThrow().hal;
    return { root: FileTree.DirectoryItem.create('/', counting(hal, counters)).orThrow(), cleanup: () => {} };
  }
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-ingest-scaling-'));
  const hal = new FileTree.FsFileTreeAccessors({ prefix: at, mutable: true });
  return {
    root: FileTree.DirectoryItem.create(at, counting(hal, counters)).orThrow(),
    cleanup: () => fs.rmSync(at, { recursive: true, force: true })
  };
}

function wiring() {
  const registry = BodyConverterRegistry.create().orThrow();
  registry.register(docKind, Converters.string);
  registry.register(entKind, Converters.string);
  registry.register(claimKind, Converters.string);
  const codecs = new Map([
    [docKind, new KnowledgeIdentityCodec()],
    [entKind, new KnowledgeIdentityCodec()],
    [claimKind, TemporalIdentityCodec.create('claims').orThrow()]
  ]);
  const writePolicies = new Map([[claimKind, TemporalVersionedPolicy.create().orThrow()]]);
  return { registry, codecs, writePolicies };
}

function envelope(kind, entityId, links = []) {
  return {
    id: entityId,
    entityId,
    kind,
    tags: [],
    links,
    created: 0,
    updated: 0,
    seq: 0,
    contentHash: '',
    provenance: { source: 'seed' }
  };
}

function knowledgeTarget(id) {
  return { scope: 'knowledge', id };
}

async function seed(store, claims) {
  const docs = Math.ceil(claims / CLAIMS_PER_DOC);
  let written = 0;
  for (let d = 0; d < docs && written < claims; d++) {
    const docId = `doc-${d}`;
    (await store.put({ envelope: envelope(docKind, docId), body: text(docId) })).orThrow();
    for (let f = 0; f * CLAIMS_PER_FRAGMENT < CLAIMS_PER_DOC && written < claims; f++) {
      const entId = `ent-${d}-${f}`;
      (await store.put({ envelope: envelope(entKind, entId), body: text(entId) })).orThrow();
      for (let c = 0; c < CLAIMS_PER_FRAGMENT && written < claims; c++, written++) {
        const claimId = `claim-${d}-${f}-${c}`;
        const links = [
          { type: 'about', target: knowledgeTarget(entId) },
          { type: 'from', target: knowledgeTarget(docId) }
        ];
        (await store.put({ envelope: envelope(claimKind, claimId, links), body: text(claimId) })).orThrow();
      }
    }
  }
}

function candidate(kind, entityId, body) {
  return { envelope: { entityId, kind, tags: [], links: [], provenance: { source: 'probe' } }, body };
}

/** The probe's host stages: deterministic, no model, no network. */
function probeStages(store) {
  const subjects = new Map();
  return {
    classifier: { classify: (item) => Promise.resolve(succeed({ kind: item.content.kind })) },
    extractor: {
      extract: (item) => {
        const c = item.content;
        if (c.kind === docKind) {
          return Promise.resolve(succeed([candidate(docKind, c.docId, c.body)]));
        }
        if (!subjects.has(c.subjectId)) {
          subjects.set(c.subjectId, text(c.subjectId));
        }
        return Promise.resolve(
          succeed([
            candidate(entKind, c.subjectId, subjects.get(c.subjectId)),
            candidate(claimKind, c.claimId, c.body)
          ])
        );
      }
    },
    relationExtractor: {
      relate: (ctx) => {
        const c = ctx.item.content;
        if (c.kind === docKind) {
          return Promise.resolve(succeed([]));
        }
        const claim = ctx.candidates.find((x) => x.candidate.envelope.kind === claimKind).id;
        const subject = ctx.candidates.find((x) => x.candidate.envelope.kind === entKind)?.id;
        return Promise.resolve(
          succeed([
            {
              source: claim,
              edge: { type: 'about', target: subject ?? knowledgeTarget(c.subjectId) }
            },
            { source: claim, edge: { type: 'from', target: knowledgeTarget(c.docId) } }
          ])
        );
      }
    },
    store
  };
}

async function measure(tree, claims) {
  const counters = newCounters();
  const { root, cleanup } = makeRoot(tree, counters);
  let clock = 1;
  try {
    const { registry, codecs, writePolicies } = wiring();
    const open = () =>
      FileTreeMemoryStore.create({ root, registry, codecs, writePolicies, clock: () => clock++ }).orThrow();
    const seeder = open();
    await seed(seeder, claims);
    seeder.dispose();

    const store = open();
    const stages = probeStages(store);
    const orchestrator = MemoryIngestOrchestrator.create({ registry, codecs, ...stages }).orThrow();
    const docId = 'doc-probe';
    (
      await orchestrator.ingestItem({ id: docId, content: { kind: docKind, docId, body: text(docId) } })
    ).orThrow();

    const items = [];
    for (let f = 0; f < PROBE_FRAGMENTS; f++) {
      for (let c = 0; c < CLAIMS_PER_FRAGMENT; c++) {
        const claimId = `claim-probe-${f}-${c}`;
        const before = { ...counters };
        const started = process.hrtime.bigint();
        const result = await orchestrator.ingestItem({
          id: claimId,
          content: { kind: claimKind, claimId, subjectId: `ent-probe-${f}`, docId, body: text(claimId) }
        });
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        result.orThrow();
        items.push({
          ms,
          listings: counters.listings - before.listings,
          entries: counters.entries - before.entries,
          lookups: counters.lookups - before.lookups,
          reads: counters.reads - before.reads,
          bytes: counters.bytes - before.bytes
        });
      }
    }
    const records = (await store.listEntries()).orThrow().length;
    store.dispose();
    const mean = (key) => items.reduce((sum, item) => sum + item[key], 0) / items.length;
    return {
      tree,
      claims,
      records,
      ms: mean('ms'),
      listings: mean('listings'),
      entries: mean('entries'),
      lookups: mean('lookups'),
      reads: mean('reads'),
      kb: mean('bytes') / 1024
    };
  } finally {
    cleanup();
  }
}

function fmt(n, digits = 1) {
  return n.toFixed(digits);
}

async function main() {
  console.log(
    `node ${process.version}, ${
      os.cpus().length
    } cpus, probe ${PROBE_FRAGMENTS}x${CLAIMS_PER_FRAGMENT} claims\n`
  );
  console.log(
    '| tree | N claims | records after | ms/claim item | getChildren/item | entries listed/item | child lookups/item | file reads/item | KB read/item |'
  );
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const tree of TREES) {
    for (const claims of SIZES) {
      const r = await measure(tree, claims);
      console.log(
        `| ${r.tree} | ${r.claims} | ${r.records} | ${fmt(r.ms, 2)} | ${fmt(r.listings)} | ${fmt(
          r.entries
        )} | ${fmt(r.lookups)} | ${fmt(r.reads)} | ${fmt(r.kb)} |`
      );
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
