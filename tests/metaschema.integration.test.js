'use strict';

// The real thing: metaschema entities as syncom entity definitions — the
// Standard Schema path, the sid field and the indexes read off a Schema, with
// nothing configured. Skips (never fails) when @alexify/metaschema is not
// installed; nothing under src/ requires it.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { normalizeSchema } = require('../src/schema/define.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');

const optional = (name) => {
  try {
    return require(name);
  } catch {
    return null;
  }
};

const metaschema = optional('@alexify/metaschema');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

describe('syncom with metaschema', { skip: metaschema ? false : '@alexify/metaschema unavailable' }, () => {
  let Model = null;
  let Schema = null;
  let entities = null;
  let model = null;
  let Project = null;
  before(() => {
    ({ Model, Schema } = metaschema);
    entities = new Map(
      Object.entries({
        Project: {
          Registry: {},
          orgId: 'string',
          name: { type: 'string', aliases: ['title'] },
          slug: { type: 'string', unique: true },
          'desc?': { type: 'string', default: '' },
          byOrg: { index: ['orgId'] },
          byOrgName: { unique: ['orgId', 'name'] },
        },
      }),
    );
    model = new Model({}, entities);
    Project = model.entities.get('Project');
  });

  it('should validate an entity of a model through ~standard, under its own id key', async (t2) => {
    const storage = await openTemp(t2, { schema: { entities: { Project: { schema: Project } } } });
    const project = await storage.Project.insert({ title: 'Alioth', slug: 'alioth', orgId: 'org1' });
    assert.deepStrictEqual(await storage.get(project.sid), {
      name: 'Alioth',
      slug: 'alioth',
      orgId: 'org1',
      desc: '',
      $type: 'Project',
    });
    // `projectId` is what the Registry kind adds; handed over as `sid`, the
    // sid would be an unexpected key.
    const checked = await storage.check('Project', { projectId: project.sid, name: 'A', slug: 'a', orgId: 'o' });
    assert.deepStrictEqual(checked, { projectId: project.sid, name: 'A', slug: 'a', orgId: 'o', desc: '' });
    const unexpected = await storage.Project.insert({ name: 'x', slug: 'x', orgId: 'o', extra: 1 }).catch((e) => e);
    assert.strictEqual(unexpected.name, 'ValidationError');
    assert.strictEqual(unexpected.entity, 'Project');
    assert.deepStrictEqual(unexpected.issues, [
      { path: [], message: 'has unexpected keys: extra', code: 'unexpected' },
    ]);
    const missing = await storage.Project.insert({ name: 'x' }).catch((e) => e);
    assert.deepStrictEqual(
      missing.issues.map((issue) => [issue.code, issue.path]),
      [
        ['required', ['orgId']],
        ['required', ['slug']],
      ],
    );
    await storage.Project.update(project.sid, { desc: 'd' });
    assert.strictEqual((await storage.get(project.sid)).desc, 'd');
    // `slug: { unique: true }` and `byOrgName: { unique: [...] }` are the keys the catalog keeps.
    const duplicate = await storage.Project.insert({ name: 'Other', slug: 'alioth', orgId: 'org2' }).catch((e) => e);
    assert.strictEqual(duplicate.name, 'ValidationError');
    assert.deepStrictEqual(duplicate.issues, [
      { path: ['slug'], message: `is not unique (held by ${project.sid})`, code: 'unique', conflict: project.sid },
    ]);
    const sameName = await storage.Project.insert({ name: 'Alioth', slug: 'other', orgId: 'org1' }).catch((e) => e);
    assert.deepStrictEqual(sameName.issues[0].path, ['orgId', 'name']);
    assert.deepStrictEqual(
      (await storage.Project.select({ orgId: 'org1' }).fetch()).map((r) => r.sid),
      [project.sid],
    );
    await assert.rejects(() => storage.Project.update(project.sid, { orgId: 7 }), { name: 'ValidationError' });
    assert.strictEqual((await storage.get(project.sid)).orgId, 'org1');
  });

  it('should read the id field and the indexes off the schema as metaschema lays them out', () => {
    const { entities: definitions } = normalizeSchema({ entities: { Project: { schema: Project } } });
    const def = definitions.get('Project');
    assert.strictEqual(def.sidField, 'projectId');
    assert.strictEqual(def.standard, true);
    assert.deepStrictEqual(def.index, ['orgId']);
    assert.deepStrictEqual(def.unique, [['orgId', 'name'], ['slug']]);
  });

  it('should take model.toJSON() as the snapshot: the same model hashes the same, another one is drift', async (t2) => {
    const v2 = new Model({}, new Map([...entities, ['Tag', { Registry: {}, name: 'string' }]]));
    const dirs = new Map();
    const createStorage = async (t3, name, options = {}) => {
      const key = `${t3.name}:${name}`;
      if (!dirs.has(key)) {
        dirs.set(key, await createTemp());
        t3.after(() => cleanupTemp(dirs.get(key)));
      }
      const storage = await syncom.createDatabase({ path: dirs.get(key), logger: false, ...options });
      t3.after(() => storage.close().catch(() => {}));
      return storage;
    };
    const schemaOf = (m) => ({
      version: 1,
      snapshot: m.toJSON(),
      entities: Object.fromEntries([...m.entities].map(([name, schema]) => [name, { schema }])),
    });
    const mesh = await createMesh(
      t2,
      ['A', 'B', 'C'],
      [
        ['A', 'B'],
        ['C', 'B'],
      ],
      createStorage,
      { nodes: { A: { schema: schemaOf(model) }, B: { schema: schemaOf(model) }, C: { schema: schemaOf(v2) } } },
    );
    const [a, b, c] = ['A', 'B', 'C'].map((name) => mesh.get(name));
    const drifts = [];
    b.on('schema', (event) => drifts.push(event));
    await waitUntil(() => [a, c].every((s) => s.sync.peers()[0]?.subscribed));
    assert.strictEqual(a.schemaInfo.hash, b.schemaInfo.hash, 'the snapshot is deterministic across processes');
    assert.notStrictEqual(c.schemaInfo.hash, b.schemaInfo.hash);
    assert.deepStrictEqual(
      drifts.map((e) => [e.kind, e.peer.node, e.version]),
      [['drift', c.nodeId, 1]],
    );
    const project = await a.Project.insert({ title: 'Alioth', slug: 'alioth', orgId: 'org1' });
    await settle([a, b, c]);
    assert.strictEqual((await c.get(project.sid)).name, 'Alioth', 'ops still flow');
  });

  it('should read v1 records with a v2 model through aliases and defaults; migrate() rewrites them', async (t2) => {
    const { diff, compatibility } = require('@alexify/metaschema/model');
    const v1 = new Model(
      {},
      new Map([['Project', { Registry: {}, orgId: 'string', title: 'string', slug: 'string' }]]),
    );
    const dirs = new Map();
    const createStorage = async (t3, name, options = {}) => {
      const key = `${t3.name}:${name}`;
      if (!dirs.has(key)) {
        dirs.set(key, await createTemp());
        t3.after(() => cleanupTemp(dirs.get(key)));
      }
      const storage = await syncom.createDatabase({ path: dirs.get(key), logger: false, ...options });
      t3.after(() => storage.close().catch(() => {}));
      return storage;
    };
    const schemaOf = (m, version) => ({
      version,
      snapshot: m.toJSON(),
      entities: Object.fromEntries([...m.entities].map(([name, schema]) => [name, { schema }])),
    });
    const mesh = await createMesh(t2, ['A', 'B'], [['A', 'B']], createStorage, {
      nodes: { A: { schema: schemaOf(v1, 1) }, B: { schema: schemaOf(model, 2) } },
    });
    const [a, b] = ['A', 'B'].map((name) => mesh.get(name));
    await waitUntil(() => a.sync.peers()[0]?.subscribed);
    const project = await a.Project.insert({ title: 'Alioth', slug: 'alioth', orgId: 'org1' });
    const other = await a.Project.insert({ title: 'Mizar', slug: 'mizar', orgId: 'org1' });
    await settle([a, b]);
    assert.deepStrictEqual(await b.get(project.sid), {
      name: 'Alioth',
      slug: 'alioth',
      orgId: 'org1',
      desc: '',
      $type: 'Project',
    });
    assert.deepStrictEqual((await b.snapshot()).records.find((record) => record.sid === project.sid).data, {
      title: 'Alioth',
      slug: 'alioth',
      orgId: 'org1',
      $type: 'Project',
    });
    // B's first write to a v1 record migrates it first: the v2 shape, then the field.
    await b.Project.update(project.sid, { desc: 'A data modeler' });
    await settle([a, b]);
    const written = { name: 'Alioth', slug: 'alioth', orgId: 'org1', desc: 'A data modeler', $type: 'Project' };
    assert.deepStrictEqual(await b.get(project.sid), written);
    assert.deepStrictEqual(await a.get(project.sid), written, 'A (v1) applies the v2 ops as they are');
    // migrate() migrates the rest.
    assert.deepStrictEqual(await b.migrate(), { migrated: 1, counters: 0, sets: 0, lists: 0, texts: 0, trees: 0 });
    await settle([a, b]);
    const migrated = { name: 'Mizar', slug: 'mizar', orgId: 'org1', desc: '', $type: 'Project' };
    assert.deepStrictEqual(await b.get(other.sid), migrated);
    assert.deepStrictEqual(await a.get(other.sid), migrated, 'A (v1) applies the v2 op as it is');
    // What metaschema says of the change: a reader on v2 reads v1 data.
    assert.strictEqual(compatibility(diff(v1, model)), 'backward');
  });

  it('should hand a struct no id and await an async validator', async (t2) => {
    const Address = Schema.from({
      Struct: {},
      city: 'string',
      country: { type: 'string', validate: async (value) => value.length === 2 || 'is two letters' },
    });
    const storage = await openTemp(t2, { schema: { entities: { Address: { schema: Address } } } });
    const address = await storage.Address.insert({ city: 'Kyiv', country: 'UA' });
    assert.deepStrictEqual(await storage.get(address.sid), { city: 'Kyiv', country: 'UA', $type: 'Address' });
    const error = await storage.Address.insert({ city: 'Kyiv', country: 'Ukraine' }).catch((e) => e);
    assert.strictEqual(error.name, 'ValidationError');
    assert.deepStrictEqual(error.issues, [{ path: ['country'], message: 'is two letters', code: 'custom' }]);
  });
});
