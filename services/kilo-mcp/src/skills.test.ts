import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import {
  KILO_MCP_SKILL_DIR_URI,
  KILO_MCP_SKILL_URI,
  PUBLIC_SKILL_TTL_MS,
  SKILLS_EXTENSION_ID,
  parseSkillFrontmatter,
} from './skills';
import type { ForwardedAuth } from './types';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DISK_SKILL_MD = readFileSync(
  join(REPO_ROOT, '.kilo', 'skills', 'kilo-mcp', 'SKILL.md'),
  'utf8'
);

const AUTH: ForwardedAuth = {
  authorization: 'Bearer kilo-token',
  kiloUserId: 'user-1',
  clientId: 'client-1',
  adminEnabled: false,
};

function modernRpc(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
) {
  return new Request('https://kilo-mcp.test/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
      'Mcp-Method': method,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
          [META_CLIENT_INFO]: { name: 'skills-client', version: '1.0.0' },
          [META_CLIENT_CAPABILITIES]: { extensions: { [SKILLS_EXTENSION_ID]: {} } },
        },
      },
    }),
  });
}

describe('Skills over MCP (io.modelcontextprotocol/skills, SEP-2640)', () => {
  const handler = createMcpHandler({ catalog: {}, webBaseUrl: 'https://app.kilo.ai' });

  it('advertises resources and io.modelcontextprotocol/skills in server/discover and initialize', async () => {
    const discoverRes = await handler(modernRpc('server/discover'), AUTH);
    expect(discoverRes.status).toBe(200);
    const discover = (await discoverRes.json()) as {
      result: { capabilities: { resources?: unknown; extensions?: Record<string, unknown> } };
    };
    expect(discover.result.capabilities.resources).toEqual({});
    expect(discover.result.capabilities.extensions?.[SKILLS_EXTENSION_ID]).toEqual({
      directoryRead: true,
    });
    expect((discover.result as unknown as { instructions?: string }).instructions).toContain(
      KILO_MCP_SKILL_URI
    );

    const legacyInit = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {} },
        }),
      }),
      AUTH
    );
    const initBody = (await legacyInit.json()) as {
      result: {
        instructions?: string;
        capabilities: { resources?: unknown; extensions?: Record<string, unknown> };
      };
    };
    expect(initBody.result.capabilities.resources).toEqual({});
    expect(initBody.result.capabilities.extensions?.[SKILLS_EXTENSION_ID]).toEqual({
      directoryRead: true,
    });
    expect(initBody.result.instructions).toContain(KILO_MCP_SKILL_URI);
  });

  it('serves skills/list, skills/get, resources/list, resources/templates/list, and resources/read matching disk SKILL.md', async () => {
    const expectedSize = Buffer.byteLength(DISK_SKILL_MD, 'utf8');
    const expectedDigest = `sha256:${createHash('sha256').update(DISK_SKILL_MD, 'utf8').digest('hex')}`;

    const listRes = await handler(modernRpc('skills/list'), AUTH);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        skills: Array<{
          uri: string;
          frontmatter: Record<string, string>;
          resources: Array<{ uri: string; digest: string; size: number }>;
        }>;
      };
    };
    expect(listBody.result.resultType).toBe('complete');
    expect(listBody.result.ttlMs).toBe(PUBLIC_SKILL_TTL_MS);
    expect(listBody.result.cacheScope).toBe('public');
    expect(listBody.result.skills).toHaveLength(1);
    const skill = listBody.result.skills[0]!;
    expect(skill.uri).toBe(KILO_MCP_SKILL_URI);
    expect(skill.frontmatter['name']).toBe('kilo-mcp');
    expect(skill.frontmatter['description']).toContain('Kilo MCP');
    expect(skill.resources).toEqual([
      { uri: KILO_MCP_SKILL_URI, digest: expectedDigest, size: expectedSize },
    ]);

    const getRes = await handler(modernRpc('skills/get', { uri: KILO_MCP_SKILL_URI }), AUTH);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { result: { skill: typeof skill; ttlMs: number } };
    expect(getBody.result.skill).toEqual(skill);
    expect(getBody.result.ttlMs).toBe(PUBLIC_SKILL_TTL_MS);

    const missingSkill = await handler(
      modernRpc('skills/get', { uri: 'skill://unknown/SKILL.md' }),
      AUTH
    );
    expect(((await missingSkill.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const resourcesRes = await handler(modernRpc('resources/list'), AUTH);
    expect(resourcesRes.status).toBe(200);
    const resourcesBody = (await resourcesRes.json()) as {
      result: {
        resources: Array<{ uri: string; mimeType: string; size: number }>;
        ttlMs: number;
        cacheScope: string;
      };
    };
    expect(resourcesBody.result.ttlMs).toBe(PUBLIC_SKILL_TTL_MS);
    expect(resourcesBody.result.cacheScope).toBe('public');
    expect(resourcesBody.result.resources[0]).toMatchObject({
      uri: KILO_MCP_SKILL_URI,
      name: 'kilo-mcp',
      mimeType: 'text/markdown',
      size: expectedSize,
    });

    const templatesRes = await handler(modernRpc('resources/templates/list'), AUTH);
    expect(templatesRes.status).toBe(200);
    const templatesBody = (await templatesRes.json()) as {
      result: {
        resourceTemplates: Array<{ uriTemplate: string }>;
        ttlMs: number;
        cacheScope: string;
      };
    };
    expect(templatesBody.result.resourceTemplates.map(t => t.uriTemplate)).toEqual([
      'kilo://catalog/{area}',
      'kilo://catalog/endpoint/{path}',
    ]);
    expect(templatesBody.result.cacheScope).toBe('private');

    // SEP-2640 resources/directory/read for skill://kilo-mcp
    const dirRes = await handler(
      modernRpc('resources/directory/read', { uri: KILO_MCP_SKILL_DIR_URI }),
      AUTH
    );
    expect(dirRes.status).toBe(200);
    const dirBody = (await dirRes.json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        resources: Array<{ uri: string; mimeType: string; size: number }>;
      };
    };
    expect(dirBody.result.resultType).toBe('complete');
    expect(dirBody.result.ttlMs).toBe(PUBLIC_SKILL_TTL_MS);
    expect(dirBody.result.cacheScope).toBe('public');
    expect(dirBody.result.resources).toHaveLength(1);
    expect(dirBody.result.resources[0]?.uri).toBe(KILO_MCP_SKILL_URI);

    // Non-directory URI on resources/directory/read returns -32602
    const fileAsDir = await handler(
      modernRpc('resources/directory/read', { uri: KILO_MCP_SKILL_URI }),
      AUTH
    );
    expect(((await fileAsDir.json()) as { error: { code: number } }).error.code).toBe(-32602);

    // Unknown cursor on skills/list returns -32602
    const badCursor = await handler(modernRpc('skills/list', { cursor: 'bogus' }), AUTH);
    expect(((await badCursor.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const readRes = await handler(
      modernRpc('resources/read', { uri: KILO_MCP_SKILL_URI }, { 'Mcp-Name': KILO_MCP_SKILL_URI }),
      AUTH
    );
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    expect(readBody.result.resultType).toBe('complete');
    expect(readBody.result.contents).toEqual([
      {
        uri: KILO_MCP_SKILL_URI,
        mimeType: 'text/markdown',
        text: DISK_SKILL_MD,
      },
    ]);

    // SEP-2164: unknown resource returns -32602 (Invalid Params) with data.uri on 2026-07-28
    const missingResource = await handler(
      modernRpc(
        'resources/read',
        { uri: 'skill://does-not-exist/SKILL.md' },
        { 'Mcp-Name': 'skill://does-not-exist/SKILL.md' }
      ),
      AUTH
    );
    const missingBody = (await missingResource.json()) as {
      error: { code: number; data?: { uri?: string } };
    };
    expect(missingBody.error.code).toBe(-32602);
    expect(missingBody.error.data?.uri).toBe('skill://does-not-exist/SKILL.md');

    // Legacy 2025-11-25 returns -32002 for unknown resource
    const legacyMissing = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'resources/read',
          params: { uri: 'skill://does-not-exist/SKILL.md' },
        }),
      }),
      AUTH
    );
    const legacyMissingBody = (await legacyMissing.json()) as {
      error: { code: number; data?: { uri?: string } };
    };
    expect(legacyMissingBody.error.code).toBe(-32002);
    expect(legacyMissingBody.error.data?.uri).toBe('skill://does-not-exist/SKILL.md');
  });

  it('parses nested YAML mappings, sequences, flow collections, typed scalars, and block scalars verbatim', () => {
    const parsed = parseSkillFrontmatter(
      [
        '---',
        'name: complex-skill',
        'description: >-',
        '  Multi-line folded',
        '  skill description',
        'license: Apache-2.0',
        'metadata:',
        '  author: kilo',
        '  revision: 3',
        '  verified: true',
        'allowed-tools:',
        '- search',
        '- call',
        'notes: first plain line',
        '  continued on next line',
        'tags: [cloud, mcp]',
        'steps:',
        '  - name: discover',
        '    required: true',
        'literal: |+',
        '  line 1',
        '',
        '---',
        '# Body',
      ].join('\n')
    );
    expect(parsed).toEqual({
      name: 'complex-skill',
      description: 'Multi-line folded skill description',
      license: 'Apache-2.0',
      metadata: { author: 'kilo', revision: 3, verified: true },
      'allowed-tools': ['search', 'call'],
      notes: 'first plain line continued on next line',
      tags: ['cloud', 'mcp'],
      steps: [{ name: 'discover', required: true }],
      literal: 'line 1\n\n',
    });
  });

  it('rejects malformed frontmatter in parseSkillFrontmatter', () => {
    expect(() => parseSkillFrontmatter('# no frontmatter')).toThrow();
    expect(() => parseSkillFrontmatter('---\nname: only-name\n---\nbody')).toThrow();
  });
});
