import {
  CLIENT_CONFIGURATION_FLAG_KEYS,
  EffectiveNamedClientConfigurationSchema,
  NAMED_POLICY_V2_SCHEMA_VERSION,
  NamedMemberPermissionPolicyV2Schema,
  NamedPolicyKindSchema,
  NamedPolicyV2DocumentSchema,
  parseNamedMemberPermissionPolicyV2Json,
  parseNamedPolicyV2DocumentJson,
  StoredNamedPolicyV2DocumentSchema,
} from './named-policy.schema';
import { PERMISSION_POLICY_EXECUTION_OSES } from './permission-policy.schema';
import fixtures from './v2-fixtures.json';

const managed = {
  schema_version: 2,
  organization_id: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
  managed: true,
  revision: 14,
  max_age_seconds: 300,
};
const neutral = { ...managed, schema_version: 1, managed: false, policy: {} };
const agentDocument = (document: unknown) => ({ kind: 'agent_permissions', document });
const storedDocument = (document: unknown) => ({
  ...agentDocument(document),
  schema_version: NAMED_POLICY_V2_SCHEMA_VERSION,
});
const withLayers = (layers: unknown[]) => ({
  ...managed,
  policy: { agent_permissions: { layers } },
});
const layer = (permissionSet = {}) => ({ schema_version: 2, ...permissionSet });
const shell = (allowed_shells: unknown) => ({ allowed_shells, fallback: 'allow', rules: [] });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function expectResult(
  result: { success: boolean; data?: unknown },
  accepted: boolean,
  data?: unknown
) {
  expect(result.success).toBe(accepted);
  if (accepted && data !== undefined) expect(result.data).toStrictEqual(data);
}

test.each(fixtures.authored)('authored fixture: $id', ({ kind, document, accepted }) => {
  const payload = { kind, document };
  expectResult(NamedPolicyV2DocumentSchema.safeParse(payload), accepted, payload);
  expectResult(
    parseNamedPolicyV2DocumentJson(NamedPolicyKindSchema.parse(kind), JSON.stringify(document)),
    accepted,
    payload
  );
});

test.each(fixtures.stored)('stored fixture: $id', ({ data, accepted }) => {
  expectResult(StoredNamedPolicyV2DocumentSchema.safeParse(data), accepted, data);
});

test.each(fixtures.responses)('member response fixture: $id', ({ data, accepted }) => {
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(data), accepted, data);
  expectResult(parseNamedMemberPermissionPolicyV2Json(JSON.stringify(data)), accepted, data);
});

test.each(fixtures.encoded)('raw JSON fixture: $id', ({ kind, json, accepted }) => {
  const result = kind
    ? parseNamedPolicyV2DocumentJson(NamedPolicyKindSchema.parse(kind), json)
    : parseNamedMemberPermissionPolicyV2Json(json);
  expectResult(result, accepted);
});

test('rejects non-JSON syntax and duplicate decoded keys inside rules', () => {
  for (const text of [
    '/* comment */ {}',
    '{} {}',
    '{"tools":{"read":{"rules":[{"pattern":"x","\\u0070attern":"y","action":"ask"}]}}}',
    '{"by_os":{"linux":{},"l\\u0069nux":{}}}',
    '{"by_os":{"\\u005f_proto__":{}}}',
  ]) {
    expectResult(parseNamedPolicyV2DocumentJson('agent_permissions', text), false);
  }
  const valid = JSON.stringify(
    withLayers([layer({ tools: { read: 'deny' } }), layer({ tools: { read: 'ask' } })])
  );
  expectResult(parseNamedMemberPermissionPolicyV2Json(valid), true);
  expectResult(
    parseNamedMemberPermissionPolicyV2Json(
      valid.replace('"read":"ask"', '"read":"allow","r\\u0065ad":"ask"')
    ),
    false
  );
  expectResult(parseNamedMemberPermissionPolicyV2Json(`${valid}// comment`), false);
  expectResult(
    parseNamedMemberPermissionPolicyV2Json('['.repeat(20_000) + ']'.repeat(20_000)),
    false
  );
});

test('returns a validation issue when the JSON parser hits a nesting limit', () => {
  const parse = jest.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Parser nesting limit');
  });

  try {
    const result = parseNamedMemberPermissionPolicyV2Json('{}');
    expect(result.error?.issues[0]?.message).toBe('JSON document is nested too deeply');
  } finally {
    parse.mockRestore();
  }
});

test('preserves exact own tool names, and rejects invalid keys before they can be dropped', () => {
  const tools = {
    constructor: 'deny',
    toString: 'ask',
    '*': 'deny',
    'catalog_*': { rules: [] },
    'a.B:9-_*': 'allow',
    ['x'.repeat(128)]: 'deny',
  };
  const payload = agentDocument({ tools });
  expectResult(NamedPolicyV2DocumentSchema.safeParse(payload), true, payload);
  expectResult(
    parseNamedPolicyV2DocumentJson('agent_permissions', JSON.stringify(payload.document)),
    true,
    payload
  );
  for (const key of [
    '__proto__',
    'x'.repeat(129),
    '',
    'tool\n',
    'tool\u2028',
    'tool/other',
    '\u00e9',
  ]) {
    const invalid = { tools: { [key]: 'deny' } };
    expectResult(StoredNamedPolicyV2DocumentSchema.safeParse(storedDocument(invalid)), false);
    expectResult(
      NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([layer(invalid)])),
      false
    );
  }
});

test('rejects unknown fields, legacy fields, and invalid sets even in another OS', () => {
  for (const document of [
    null,
    { tools: null },
    { shell: { bash: { fallback: 'deny', rules: [] } } },
    { tools: { bash: { rules: [] } } },
    { tools: { read: { fallback: 'deny' } } },
    { type: 'agent_permissions', data: {} },
    { ['__proto__']: {} },
    { by_os: { ['__proto__']: {} } },
    { by_os: { other: {} } },
    { by_os: { linux: { by_os: {} } } },
    { by_os: { macos: null } },
    { by_os: { windows: { shell: shell(['cmd']) } } },
  ]) {
    expectResult(NamedPolicyV2DocumentSchema.safeParse(agentDocument(document)), false);
    expectResult(StoredNamedPolicyV2DocumentSchema.safeParse(storedDocument(document)), false);
  }
  for (const document of [
    { by_os: {} },
    { auto_approve: true },
    { show_session_dollar_values: true },
    { disable_telemetry: null },
    { restrict_to_organization: true },
  ]) {
    expectResult(
      NamedPolicyV2DocumentSchema.safeParse({ kind: 'client_configuration', document }),
      false
    );
  }
});

test('authored shell IDs are supported and unique, while readers preserve valid future IDs', () => {
  const authoredShell = shell(['powershell', 'zsh', 'bash']);
  expectResult(
    NamedPolicyV2DocumentSchema.safeParse(agentDocument({ shell: authoredShell })),
    true,
    agentDocument({ shell: authoredShell })
  );
  for (const ids of [['cmd'], ['bash', 'bash']]) {
    expectResult(
      NamedPolicyV2DocumentSchema.safeParse(agentDocument({ shell: shell(ids) })),
      false
    );
  }
  const ids = ['x'.repeat(32), ...Array.from({ length: 15 }, (_, index) => `shell-${index}`)];
  const supported = withLayers([layer({ shell: shell(ids) })]);
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(supported), true, supported);
  for (const invalid of [
    [...ids, 'future-shell'],
    ['x'.repeat(33)],
    ['bash', 'bash'],
    ['-bash'],
    ['bash\n'],
    ['bash\r'],
    ['bash\u2028'],
    ['Bash'],
    ['power_shell'],
    'bash',
  ]) {
    expectResult(
      NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([layer({ shell: shell(invalid) })])),
      false
    );
  }
});

test('enforces tool and rule-list counts independently', () => {
  for (const count of [100, 101]) {
    const rules = Array.from({ length: count }, () => ({ pattern: 'pwd', action: 'ask' }));
    for (const document of [
      { tools: Object.fromEntries(rules.map((_, index) => [`tool-${index}`, 'ask'])) },
      { tools: { read: { rules } } },
      { shell: { ...shell(['bash']), rules } },
      { mcp_tools: { fallback: 'deny', rules } },
      { custom_tools: { fallback: 'deny', rules } },
    ]) {
      expectResult(NamedPolicyV2DocumentSchema.safeParse(agentDocument(document)), count === 100);
    }
  }
});

test('counts patterns in UTF-16 code units without trimming or normalizing', () => {
  const document = (pattern: string) =>
    agentDocument({ tools: { read: { rules: [{ pattern, action: 'ask' }] } } });
  for (const pattern of ['  *  ', '\u{1f600}'.repeat(256), 'x'.repeat(512)]) {
    const payload = document(pattern);
    expectResult(NamedPolicyV2DocumentSchema.safeParse(payload), true, payload);
  }
  for (const pattern of [
    '',
    '  \u00a0',
    'x\u0085',
    'x\t',
    'x'.repeat(513),
    '\u{1f600}'.repeat(257),
  ]) {
    expectResult(NamedPolicyV2DocumentSchema.safeParse(document(pattern)), false);
  }
});

test('accepts only literal HTTP origins and serialized URI path patterns without rewriting', () => {
  const document = (url: string) =>
    agentDocument({
      mcp_tools: {
        fallback: 'deny',
        rules: [{ pattern: 'catalog_*', action: 'allow', server: { url } }],
      },
    });
  const origin = 'https://mcp.example.com';
  for (const url of [
    origin,
    'HTTP://EXAMPLE.com:80/A%2fb/*',
    'http://[::1]:8080/A*',
    origin.padEnd(512, '/'),
    `${origin}/~!$&'()*+,;=:@`,
  ]) {
    const payload = document(url);
    expectResult(NamedPolicyV2DocumentSchema.safeParse(payload), true, payload);
  }
  for (const url of [
    origin.padEnd(513, '/'),
    'ftp://mcp.example.com/',
    'https:///api',
    'https://user:password@mcp.example.com/',
    'https://*.example.com/',
    'https://%2a.example.com/',
    'https://\uff0a.example.com/',
    'https://mcp%22.example.com/',
    `${origin}:65536/`,
    `${origin}:/`,
    `${origin}/api?view=public`,
    `${origin}/#`,
    `${origin}/api\\x`,
    `${origin}/a b`,
    `${origin}/\u00e9`,
    `${origin}/%z0`,
    `${origin}/%2`,
    `${origin}/a/../b`,
    `${origin}/a/.%2E`,
    `${origin}/a/%2e/b`,
  ]) {
    expectResult(NamedPolicyV2DocumentSchema.safeParse(document(url)), false);
  }
});

test('rejects invalid member envelopes, anonymous layers, and non-effective flags', () => {
  for (const response of [
    { ...neutral, policy: { ['__proto__']: {} } },
    { ...neutral, policy: { client_configuration: { disable_telemetry: true } } },
    { ...neutral, extra: true },
    { ...managed, organization_id: 'not-a-guid', policy: {} },
    { ...managed, revision: Number.MAX_SAFE_INTEGER + 1, policy: {} },
    { ...managed, max_age_seconds: 0, policy: {} },
    { ...managed, max_age_seconds: 301, policy: {} },
    withLayers([]),
    withLayers([{ tools: {} }]),
    withLayers([layer({ by_os: {} })]),
    withLayers([layer({ policy_id: 'private-id' })]),
    ...[
      {},
      { disable_auto_approve: false },
      { disable_telemetry: undefined },
      { disable_telemetry: true, disable_auto_approve: undefined },
      { disable_telemetry: true, restrict_to_organization: true },
    ].map(client_configuration => ({ ...managed, policy: { client_configuration } })),
  ]) {
    expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(response), false);
  }
  const flags = {
    ...managed,
    policy: { client_configuration: { disable_telemetry: true, disable_client_byok: true } },
  };
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(flags), true, flags);
  const maxRevision = {
    ...managed,
    revision: Number.MAX_SAFE_INTEGER,
    max_age_seconds: 1,
    policy: {},
  };
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(maxRevision), true, maxRevision);
});

test('derives by_os fields and client configuration flags from the shared keys', () => {
  for (const os of PERMISSION_POLICY_EXECUTION_OSES) {
    const payload = agentDocument({ by_os: { [os]: {} } });
    expectResult(NamedPolicyV2DocumentSchema.safeParse(payload), true, payload);
  }
  expectResult(
    NamedPolicyV2DocumentSchema.safeParse(agentDocument({ by_os: { other: {} } })),
    false
  );
  expect(EffectiveNamedClientConfigurationSchema.keyof().options).toEqual([
    ...CLIENT_CONFIGURATION_FLAG_KEYS,
  ]);
  for (const key of CLIENT_CONFIGURATION_FLAG_KEYS) {
    const authored = { kind: 'client_configuration', document: { [key]: true } };
    expectResult(NamedPolicyV2DocumentSchema.safeParse(authored), true, authored);
    const effective = { ...managed, policy: { client_configuration: { [key]: true } } };
    expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(effective), true, effective);
  }
});

test('allows 202 selected layers but not 203', () => {
  const layers = Array.from({ length: 202 }, () => layer());
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(withLayers(layers)), true);
  expectResult(
    NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([...layers, layer()])),
    false
  );
});

function sizedPolicy<T>(
  target: number,
  wrap: (permissionSet: { tools: { read: { rules: { pattern: string; action: 'ask' }[] } } }) => T
) {
  const rule = (pattern: string) => ({ pattern, action: 'ask' as const });
  const baseRules = Array.from({ length: 31 }, () => rule('\u00e9'.repeat(500)));
  const payload = (end: string) => wrap({ tools: { read: { rules: [...baseRules, rule(end)] } } });
  const extra = target - bytes(payload(''));
  return payload('\u00e9'.repeat(Math.floor(extra / 2)) + 'x'.repeat(extra % 2));
}

test('counts all OS scopes toward the exact compact document byte limit', () => {
  for (const limit of [32 * 1024, 32 * 1024 + 1]) {
    const document = sizedPolicy(limit, windows => ({
      tools: { write: 'deny' },
      by_os: { windows },
    }));
    expect(bytes(document)).toBe(limit);
    expect(JSON.stringify(document).length).toBeLessThan(32 * 1024);
    expectResult(
      NamedPolicyV2DocumentSchema.safeParse(agentDocument(document)),
      limit === 32 * 1024
    );
    expectResult(
      StoredNamedPolicyV2DocumentSchema.safeParse(storedDocument(document)),
      limit === 32 * 1024
    );
  }
});

test('enforces the exact compact layer and response UTF-8 limits independently', () => {
  const fullLayer = sizedPolicy(32 * 1024, layer);
  expect(bytes(fullLayer)).toBe(32 * 1024);
  expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([fullLayer])), true);

  const fullDocument = sizedPolicy(32 * 1024, document => document);
  expectResult(StoredNamedPolicyV2DocumentSchema.safeParse(storedDocument(fullDocument)), true);
  expectResult(
    NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([layer(fullDocument)])),
    false
  );
  expectResult(
    NamedMemberPermissionPolicyV2Schema.safeParse(withLayers([sizedPolicy(32 * 1024 + 1, layer)])),
    false
  );

  const firstLayers = Array.from({ length: 7 }, () => fullLayer);
  for (const limit of [256 * 1024, 256 * 1024 + 1]) {
    const response = sizedPolicy(limit, last => withLayers([...firstLayers, layer(last)]));
    expect(bytes(response)).toBe(limit);
    expectResult(NamedMemberPermissionPolicyV2Schema.safeParse(response), limit === 256 * 1024);
  }
});

test('raw wire counts UTF-8 and whitespace independently of the compact limit', () => {
  const payload = withLayers([
    layer({ tools: { read: { rules: [{ pattern: '\u00e9', action: 'ask' }] } } }),
  ]);
  const json = JSON.stringify(payload);
  const padded = json + ' '.repeat(256 * 1024 - Buffer.byteLength(json));
  expect(Buffer.byteLength(padded)).toBe(256 * 1024);
  expectResult(parseNamedMemberPermissionPolicyV2Json(padded), true, payload);
  expectResult(parseNamedMemberPermissionPolicyV2Json(padded + ' '), false);
  expect(
    parseNamedMemberPermissionPolicyV2Json('x'.repeat(256 * 1024 + 1)).error?.issues[0]?.message
  ).toBe('Effective policy body too large');
});

test('bounds raw authored UTF-8 text before parsing and allows formatting whitespace', () => {
  const document = { tools: { read: { rules: [{ pattern: '\u00e9', action: 'ask' }] } } };
  const json = JSON.stringify(document);
  const padded = json + ' '.repeat(64 * 1024 - Buffer.byteLength(json));
  expectResult(
    parseNamedPolicyV2DocumentJson('agent_permissions', padded),
    true,
    agentDocument(document)
  );

  for (const text of [padded + ' ', 'x'.repeat(64 * 1024 + 1)]) {
    expect(
      parseNamedPolicyV2DocumentJson('agent_permissions', text).error?.issues[0]?.message
    ).toBe('Authored policy JSON too large');
  }
});
