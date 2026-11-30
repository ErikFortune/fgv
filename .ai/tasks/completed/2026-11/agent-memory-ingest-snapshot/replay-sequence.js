// Replay snapshotSequence.json against the ts-agent-memory build at argv[2]; print outcomes + tree.
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const pkg = path.resolve(process.argv[2]);
const need = (m) => require(require.resolve(m, { paths: [pkg] }));
const { FileTree } = need('@fgv/ts-json-base');
const { Converters, succeed } = need('@fgv/ts-utils');
const M = require(path.join(pkg, 'lib/index'));
const seq = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const backend = process.argv[4] ?? 'memory';

function root() {
  if (backend === 'memory')
    return {
      dir: FileTree.inMemory([], { mutable: true }).orThrow().getDirectory('/').orThrow(),
      done: () => {}
    };
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-replay-'));
  const done = () => fs.rmSync(at, { recursive: true, force: true });
  try {
    return {
      dir: FileTree.DirectoryItem.create(
        at,
        new FileTree.FsFileTreeAccessors({ prefix: at, mutable: true })
      ).orThrow(),
      done
    };
  } catch (e) {
    done(); // the temp dir exists even though the root could not be made
    throw e;
  }
}
const tgt = ([scope, id]) => ({ scope, id });
// An own-property check, so a body such as 'constructor' never reads the prototype chain.
const vec = (body) =>
  Float32Array.from(
    Object.prototype.hasOwnProperty.call(seq.vectors, body) ? seq.vectors[body] : seq.defaultVector
  );
function cand([kind, entityId, body]) {
  return { envelope: { entityId, kind, tags: [], links: [], provenance: { source: 'agent' } }, body };
}
async function main() {
  const r = root();
  try {
    console.log(JSON.stringify(await replay(r), null, 1));
  } finally {
    r.done();
  }
}
async function replay(r) {
  const reg = M.BodyConverterRegistry.create().orThrow();
  for (const k of ['note', 'fact', 'ltm']) reg.register(k, Converters.string);
  const codecs = new Map([
    ['note', new M.KnowledgeIdentityCodec()],
    ['ltm', new M.LtmIdentityCodec()],
    ['fact', M.TemporalIdentityCodec.create('facts').orThrow()]
  ]);
  const vectorIndex = M.InMemoryCosineIndex.create().orThrow();
  const embed = (record) => Promise.resolve(succeed(vec(record.body)));
  let clock = 1;
  const store = M.FileTreeMemoryStore.create({
    root: r.dir,
    registry: reg,
    codecs,
    clock: () => clock++,
    vectorIndex,
    embed,
    writePolicies: new Map([
      ['fact', M.TemporalVersionedPolicy.create().orThrow()],
      ['ltm', M.MemoryCapCullPolicy.create({ mutableFields: ['body', 'links'] }).orThrow()]
    ])
  }).orThrow();
  const script = (item) => seq.items.find((i) => i.id === item.id);
  // The item being ingested: the resolver acts on its `resolve`, not on the first item whose
  // candidate tuple happens to match.
  let active;
  const orch = M.MemoryIngestOrchestrator.create({
    store,
    registry: reg,
    codecs,
    vectorIndex,
    embed,
    classifier: { classify: (item) => Promise.resolve(succeed({ kind: script(item).candidates[0][0] })) },
    extractor: { extract: (item) => Promise.resolve(succeed(script(item).candidates.map(cand))) },
    relationExtractor: {
      relate: (ctx) =>
        Promise.resolve(
          succeed(
            (script(ctx.item).edges ?? []).map(([s, t]) => ({
              source: tgt(s),
              edge: { type: 'rel', target: tgt(t) }
            }))
          )
        )
    },
    entityResolver: {
      resolve: (c, hits) => {
        const want = active?.resolve;
        const ok =
          want !== undefined &&
          hits.some((h) => h.target.scope === want.target[0] && h.target.id === want.target[1]);
        return Promise.resolve(
          succeed(ok ? { verdict: want.verdict, target: tgt(want.target) } : { verdict: 'new' })
        );
      }
    }
  }).orThrow();
  const outcomes = [];
  for (const item of seq.items) {
    active = item;
    const res = await orch.ingestItem({ id: item.id, content: item.id });
    outcomes.push(
      res.isFailure()
        ? { failed: res.message }
        : res.value.records.map((x) => ({
            disposition: x.disposition,
            verdict: x.resolution?.verdict,
            id: x.id,
            edges: x.edges.map(
              (e) => `${e.source.scope}/${e.source.id}->${e.edge.target.scope}/${e.edge.target.id}`
            )
          }))
    );
  }
  const tree = {};
  const walk = (d, p) => {
    for (const c of d.getChildren().orThrow()) {
      if (c.type === 'directory') walk(c, `${p}${c.name}/`);
      else
        tree[`${p}${c.name}`] = crypto
          .createHash('sha256')
          .update(c.getRawContents().orThrow())
          .digest('hex')
          .slice(0, 16);
    }
  };
  walk(r.dir, '');
  store.dispose();
  return { outcomes, tree: Object.fromEntries(Object.entries(tree).sort()) };
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
