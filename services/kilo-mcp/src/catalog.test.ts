import { Validator, type Schema } from '@cfworker/json-schema';
import { describe, expect, it, vi } from 'vitest';
import bundledCatalog from '../catalog.json';
import { callCatalogEndpoint } from './call';
import { searchCatalog } from './search';
import type { Catalog, ForwardedAuth } from './types';

const catalog = bundledCatalog as Catalog;
const organizationId = '12345678-1234-4234-8234-123456789abc';
const cloudAgentSessionId = `workspace_${organizationId}`;

describe.each([
  { prefix: 'cloudAgentNext', scope: {} },
  { prefix: 'organizations.cloudAgentNext', scope: { organizationId } },
])('$prefix egress audit catalog', ({ prefix, scope }) => {
  it('publishes a discoverable, unguarded audit query with its input schema', async () => {
    const path = `${prefix}.getEgressAudit`;
    const [result] = await searchCatalog(path, { catalog, limit: 1 });

    expect(result).toMatchObject({
      path,
      kind: 'query',
      inputSchema: catalog[path].inputSchema,
      tags: expect.arrayContaining(['getegressaudit', 'cursor', 'limit', 'cloudagentsessionid']),
    });
    expect(result?.requiresApproval).toBeUndefined();
  });

  it('validates audit session scope and bounded cursor pagination', () => {
    const validator = new Validator(
      catalog[`${prefix}.getEgressAudit`].inputSchema as Schema,
      '2020-12'
    );
    const input = { ...scope, cloudAgentSessionId };

    for (const pagination of [
      {},
      { cursor: 0, limit: 1 },
      { cursor: Number.MAX_SAFE_INTEGER, limit: 100 },
    ]) {
      expect(validator.validate({ ...input, ...pagination }).valid).toBe(true);
    }

    for (const invalid of [
      scope,
      { ...input, cloudAgentSessionId: 'invalid' },
      { ...input, cursor: -1 },
      { ...input, cursor: 0.5 },
      { ...input, cursor: Number.MAX_SAFE_INTEGER + 1 },
      { ...input, limit: 0 },
      { ...input, limit: 101 },
      { ...input, limit: 1.5 },
      { ...input, limit: '50' },
      { ...input, unknown: true },
    ]) {
      expect(validator.validate(invalid).valid).toBe(false);
    }

    if (prefix.startsWith('organizations.')) {
      expect(validator.validate({ cloudAgentSessionId }).valid).toBe(false);
      expect(validator.validate({ ...input, organizationId: 'invalid' }).valid).toBe(false);
    }
  });

  it.each([{}, { egressMode: 'unrestricted' }, { egressMode: 'allowlist' }])(
    'publishes optional boolean auditing for new and cloned prepared sessions in any mode: %j',
    policy => {
      const row = catalog[`${prefix}.prepareSession`];
      const validator = new Validator(row.inputSchema as Schema, '2020-12');
      const input = {
        ...scope,
        githubRepo: 'Kilo-Org/kilocode',
        mode: 'code',
        model: 'anthropic/claude-sonnet-4.5',
        ...policy,
      };

      expect(row.kind).toBe('mutation');
      expect(row.tags).toContain('egressaudit');
      expect(row.searchBlob).toContain('egressAudit');
      expect(JSON.stringify(row.inputSchema)).toContain(
        'Opt in to egress auditing in any egress mode.'
      );

      for (const variant of [
        { prompt: 'Inspect the repository' },
        {
          cloneFromKiloSessionId: `ses_${'a'.repeat(26)}`,
          autoInitiate: true,
          operationKey: organizationId,
        },
      ]) {
        expect(validator.validate({ ...input, ...variant }).valid).toBe(true);
        expect(validator.validate({ ...input, ...variant, egressAudit: true }).valid).toBe(true);
        expect(validator.validate({ ...input, ...variant, egressAudit: false }).valid).toBe(true);
        expect(validator.validate({ ...input, ...variant, egressAudit: 'true' }).valid).toBe(false);
      }
    }
  );
});

describe('instruction name catalog schema', () => {
  const profileId = '00000000-0000-4000-8000-000000000001';

  it.each(['agentProfiles.createInstruction', 'agentProfiles.updateInstruction'])(
    'keeps the length and slug constraints on %s input names',
    path => {
      const row = catalog[path];
      const properties = row.inputSchema.properties as Record<string, unknown>;
      expect(properties.name).toEqual({
        type: 'string',
        minLength: 1,
        maxLength: 100,
        pattern: '^[a-z0-9][a-z0-9-]*$',
      });

      const validator = new Validator(row.inputSchema as Schema, '2020-12');
      const base = {
        profileId,
        ...(path.endsWith('.updateInstruction')
          ? { instructionId: '00000000-0000-4000-8000-000000000002' }
          : {}),
        name: 'rules-2024',
        content: '# Rules',
      };
      expect(validator.validate(base).valid).toBe(true);

      for (const name of ['', 'a'.repeat(101), 'Rules', 'path/like']) {
        expect(validator.validate({ ...base, name }).valid).toBe(false);
      }
    }
  );
});

describe('byok catalog', () => {
  const auth: ForwardedAuth = {
    credential: 'legacy',
    authorization: 'Bearer tok_byok',
    kiloUserId: 'user-byok',
    clientId: 'client-byok',
  };

  it('rejects unsupported provider ids in byok.create without an open schema branch', () => {
    const validator = new Validator(catalog['byok.create'].inputSchema as Schema, '2020-12');
    expect(validator.validate({ provider_id: 'anthropic', api_key: 'sk-test' }).valid).toBe(true);
    expect(
      validator.validate({ provider_id: 'private-a1b2c3d4e5', api_key: 'sk-test' }).valid
    ).toBe(true);
    expect(validator.validate({ provider_id: 'venice', api_key: 'sk-test' }).valid).toBe(false);
    expect(validator.validate({ provider_id: 'cloudflare', api_key: 'sk-test' }).valid).toBe(false);
    expect(
      validator.validate({ provider_id: 'xprivate-a1b2c3d4e5', api_key: 'sk-test' }).valid
    ).toBe(false);
    expect(
      validator.validate({ provider_id: 'private-a1b2c3d4e5x', api_key: 'sk-test' }).valid
    ).toBe(false);
  });

  it.each(['byok.list', 'byok.listProviders'])(
    'forwards ?input={} when %s is called without input',
    async path => {
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ result: { data: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );
      await callCatalogEndpoint({
        catalog,
        path,
        input: undefined,
        auth,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl,
      });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`https://app.kilo.ai/api/trpc/${path}?input=%7B%7D`);
      expect(init.method).toBe('GET');
    }
  );
});

describe('autoRoutingAnalytics.getSavings catalog', () => {
  it('describes the nullable clipped half-open usage window and gaps', () => {
    const row = catalog['autoRoutingAnalytics.getSavings'];
    for (const text of [row.summary, row.searchBlob]) {
      expect(text).toContain('nullable usageWindow is the half-open part');
      expect(text).toContain('null means no verified hour is readable');
      expect(text).toContain('It can contain gaps without verified hours');
    }
  });

  it('rejects the window bounds the server rejects: not a whole UTC hour or over 40 characters', () => {
    const validator = new Validator(
      catalog['autoRoutingAnalytics.getSavings'].inputSchema as Schema,
      '2020-12',
      false
    );
    const input = (startDate: string) => ({
      organizationId,
      router: 'efficient',
      startDate,
      endDate: '2026-11-21T00:00:00Z',
    });

    for (const accepted of [
      '2026-11-20T10:00:00Z',
      '2026-11-20T10:00:00.000Z',
      '2026-11-20T10:00:00.0000000000000000000Z',
    ]) {
      expect(validator.validate(input(accepted)).valid).toBe(true);
    }
    for (const rejected of [
      '2026-11-20T10:30:00.000Z',
      '2026-11-20T10:00:01Z',
      '2026-11-20T10:00:00.5Z',
      '2026-11-20T10:00:00.00000000000000000000Z',
    ]) {
      expect(validator.validate(input(rejected)).valid).toBe(false);
    }
  });
});

describe('todos.items.sessionCandidates catalog', () => {
  it('publishes the linkable-session query with its UUID input contract', () => {
    const row = catalog['todos.items.sessionCandidates'];
    expect(row).toBeDefined();
    expect(row.kind).toBe('query');
    expect(row.tags).toEqual(['todos', 'items', 'sessioncandidates', 'todoid']);
    expect(row.searchBlob).toBe(
      `todos.items.sessionCandidates ${row.summary} todos items sessioncandidates todoid todoId`
    );

    const validator = new Validator(row.inputSchema as Schema, '2020-12');
    expect(validator.validate({ todoId: organizationId }).valid).toBe(true);
    expect(validator.validate({}).valid).toBe(false);
    expect(validator.validate({ todoId: 'not-a-uuid' }).valid).toBe(false);
  });
});

describe('cloud agent session id catalog schemas', () => {
  it.each([
    'cliSessions.create',
    'cliSessions.createV2',
    'cliSessions.getByCloudAgentSessionId',
    'cliSessions.linkCloudAgent',
    'cliSessionsV2.getByCloudAgentSessionId',
  ])('limits %s cloud_agent_session_id to the stored 256-character contract', path => {
    const schema = catalog[path].inputSchema;
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.cloud_agent_session_id).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: 256,
    });

    const validator = new Validator(schema as Schema, '2020-12');
    const base =
      path === 'cliSessions.linkCloudAgent'
        ? { kilo_session_id: organizationId }
        : path === 'cliSessions.create' || path === 'cliSessions.createV2'
          ? { created_on_platform: 'vscode' }
          : {};
    expect(validator.validate({ ...base, cloud_agent_session_id: 'a'.repeat(256) }).valid).toBe(
      true
    );
    expect(validator.validate({ ...base, cloud_agent_session_id: 'a'.repeat(257) }).valid).toBe(
      false
    );
    expect(validator.validate({ ...base, cloud_agent_session_id: '' }).valid).toBe(false);
  });

  it.each([
    'cloudAgentNext.getBackgroundActivity',
    'cloudAgentNext.getAgentBoard',
    'organizations.cloudAgentNext.getBackgroundActivity',
    'organizations.cloudAgentNext.getAgentBoard',
  ])('publishes the stored 256-character contract on %s', path => {
    const schema = catalog[path].inputSchema;
    const validator = new Validator(schema as Schema, '2020-12');
    const base = path.startsWith('organizations.') ? { organizationId } : {};

    expect(validator.validate({ ...base, cloudAgentSessionId }).valid).toBe(true);
    expect(
      validator.validate({ ...base, cloudAgentSessionId: 'workspace_legacy-session-id' }).valid
    ).toBe(true);
    expect(validator.validate({ ...base, cloudAgentSessionId: '' }).valid).toBe(false);
    expect(validator.validate({ ...base, cloudAgentSessionId: 'a'.repeat(257) }).valid).toBe(false);
  });
});
