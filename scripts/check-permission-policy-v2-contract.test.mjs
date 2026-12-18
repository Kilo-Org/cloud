import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  acceptsEncoded,
  action,
  authored,
  bytes,
  documentLimit,
  layer,
  response,
  responseLimit,
  rule,
  ruleList,
  stored,
} from './permission-policy-v2-contract.mjs';

const contractDir = new URL(
  '../packages/web-shared/src/lib/organizations/group-policies/permission-policy/',
  import.meta.url
);
const read = name => readFileSync(new URL(name, contractDir), 'utf8');
const fixtures = JSON.parse(read('v2-fixtures.json'));
for (const [cases, check] of [
  [fixtures.authored, ({ kind, document }) => authored[kind].safeParse(document)],
  [fixtures.stored, ({ data }) => stored.safeParse(data)],
  [fixtures.responses, ({ data }) => response.safeParse(data)],
]) {
  for (const fixture of cases) {
    test(fixture.id, () => {
      const result = check(fixture);
      assert.equal(
        result.success,
        fixture.accepted,
        result.success ? undefined : result.error.message
      );
      if (result.success) assert.deepEqual(result.data, fixture.data ?? fixture.document);
    });
  }
}

const responses = new Map(fixtures.responses.map(item => [item.id, item]));
const example = id => responses.get(id).data;

for (const { id, kind, accepted, json } of fixtures.encoded) {
  test(id, () => {
    assert.equal(
      kind ? acceptsEncoded(json, authored[kind]) : acceptsEncoded(json, response, responseLimit),
      accepted
    );
  });
}

test('Markdown JSON examples are complete accepted fixtures', () => {
  const accepted = [...fixtures.authored, ...fixtures.stored, ...fixtures.responses]
    .filter(item => item.accepted)
    .map(item => item.data ?? item.document);
  const examples = [...read('policy-v2.md').matchAll(/```json\n([\s\S]*?)\n```/g)];
  assert.ok(examples.length > 0);
  for (const [, body] of examples) {
    assert.ok(
      accepted.some(data => isDeepStrictEqual(data, JSON.parse(body))),
      body
    );
  }
});

test('strict decoder rejects malformed envelopes and selected policy fields', () => {
  const { managed: _managed, ...withoutManaged } = example('managed-empty');
  for (const data of [
    withoutManaged,
    { ...withoutManaged, managed: null },
    { ...withoutManaged, managed: 'true' },
    { ...example('managed-empty'), max_age_seconds: 301 },
    { ...example('managed-empty'), revision: -1 },
    {
      ...example('unmanaged-v1'),
      policy: { client_configuration: { disable_auto_approve: true } },
    },
    ...[
      { client_configuration: {} },
      { client_configuration: { disable_auto_approve: false } },
      { agent_permissions: { layers: [] } },
      { agent_permissions: { layers: [{ tools: {} }] } },
      { agent_permissions: { layers: [{ schema_version: 2, by_os: {} }] } },
      { agent_permissions: { layers: [{ schema_version: 2, id: 'private-source-id' }] } },
      { unexpected: true },
    ].map(policy => ({ ...example('managed-empty'), policy })),
  ]) {
    assert.equal(response.safeParse(data).success, false, JSON.stringify(data));
  }
});

test('wire tolerates distinct future shell IDs without tolerating malformed lists', () => {
  const data = example('future-wire-shell');
  for (const [ids, accepted] of [
    [['bash', 'future-shell'], true],
    [['future-shell', 'future-shell'], false],
    [['Future Shell'], false],
    [Array.from({ length: 17 }, (_, index) => `shell-${index}`), false],
  ]) {
    const copy = structuredClone(data);
    copy.policy.agent_permissions.layers[0].shell.allowed_shells = ids;
    assert.equal(response.safeParse(copy).success, accepted);
  }
});

test('wire remote URLs match the production hostname restrictions', () => {
  for (const [url, accepted] of [
    ['https://mcp.example.com/api', true],
    ['https://mcp.example.com:/api', false],
    ['https://exa"mple.com/api', false],
    ['https://exa`mple.com/api', false],
    ['https://exa{mple}.com/api', false],
    ['https://exa*mple.com/api', false],
  ]) {
    const result = layer.safeParse({
      schema_version: 2,
      mcp_tools: {
        fallback: 'ask',
        rules: [{ pattern: 'read', action: 'ask', server: { url } }],
      },
    });
    assert.equal(result.success, accepted, url);
  }
});

test('per-list, tool and pattern caps reject one over the boundary', () => {
  for (const exceed of [0, 1]) {
    const accepted = exceed === 0;
    const entries = Array.from({ length: 100 + exceed }, (_, index) => [`tool${index}`, 'ask']);
    assert.equal(
      authored.agent_permissions.safeParse({ tools: Object.fromEntries(entries) }).success,
      accepted
    );
    const command = { pattern: 'é'.repeat(512 + exceed), action: 'ask' };
    assert.equal(rule.safeParse(command).success, accepted);
    const rules = Array.from({ length: 100 + exceed }, () => ({ pattern: 'pwd', action: 'ask' }));
    assert.equal(ruleList(rule).safeParse(rules).success, accepted);
  }
});

test('wire accepts both layers per applicable policy and rejects a 203rd layer', () => {
  const [allOs, selectedOs] = example('shared-managed').policy.agent_permissions.layers;
  const layers = Array.from({ length: 101 }, () => [allOs, selectedOs]).flat();
  const withLayers = layers => ({
    ...example('managed-empty'),
    policy: { agent_permissions: { layers } },
  });
  assert.equal(response.safeParse(withLayers(layers)).success, true);
  assert.equal(response.safeParse(withLayers([...layers, allOs])).success, false);
});

test('UTF-8 size caps apply independently to authored documents, layers and responses', () => {
  const withMultibyteRules = count => ({
    tools: {
      read: {
        rules: Array.from({ length: count }, () => ({ pattern: 'é'.repeat(500), action: 'ask' })),
      },
    },
  });
  assert.equal(authored.agent_permissions.safeParse(withMultibyteRules(31)).success, true);
  const oversizedDocument = withMultibyteRules(32);
  assert.ok(JSON.stringify(oversizedDocument).length < documentLimit);
  assert.ok(bytes(oversizedDocument) > documentLimit);
  assert.equal(authored.agent_permissions.safeParse(oversizedDocument).success, false);
  assert.equal(layer.safeParse({ schema_version: 2, ...oversizedDocument }).success, false);

  const sizedLayer = { schema_version: 2, ...withMultibyteRules(30) };
  assert.equal(layer.safeParse(sizedLayer).success, true);
  for (const [layerCount, accepted] of [
    [8, true],
    [9, false],
  ]) {
    const data = {
      ...example('managed-empty'),
      policy: { agent_permissions: { layers: Array(layerCount).fill(sizedLayer) } },
    };
    assert.equal(response.safeParse(data).success, accepted);
  }
});

test('decompressed wire limit includes JSON whitespace', () => {
  const body = JSON.stringify(example('managed-empty'));
  const padded = body.padEnd(responseLimit);
  assert.equal(acceptsEncoded(padded, response, responseLimit), true);
  assert.equal(acceptsEncoded(padded + ' ', response, responseLimit), false);
});

test('shared response retains authored rule order and has anonymous selected Windows layers', () => {
  const { by_os, ...allOs } = fixtures.authored.find(
    item => item.id === 'shared-permissions'
  ).document;
  const { agent_permissions, client_configuration } = example('shared-managed').policy;
  assert.deepEqual(agent_permissions.layers.slice(0, 2), [
    { schema_version: 2, ...allOs },
    { schema_version: 2, ...by_os.windows },
  ]);
  const config = fixtures.authored.find(item => item.id === 'client-config').document;
  assert.deepEqual(
    client_configuration,
    Object.fromEntries(Object.entries(config).filter(([, flag]) => flag))
  );
});

test('decision vectors reference accepted responses and cover every runtime path', () => {
  const ids = new Set();
  const paths = new Set();
  const shells = new Set();
  for (const vector of fixtures.decisions) {
    assert.equal(ids.has(vector.id), false, vector.id);
    ids.add(vector.id);
    assert.equal(responses.get(vector.response)?.accepted, true, vector.id);
    assert.equal(action.nullable().safeParse(vector.expected).success, true, vector.id);
    paths.add(vector.input.path);
    if (vector.input.path === 'shell') shells.add(vector.input.interpreter);
  }
  assert.deepEqual(
    paths,
    new Set(['shell', 'mcp-direct', 'mcp-code-mode', 'mcp-resource', 'custom', 'builtin'])
  );
  for (const interpreter of ['bash', 'powershell', 'zsh']) assert.ok(shells.has(interpreter));
});
