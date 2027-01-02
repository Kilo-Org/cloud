import { describe, expect, it } from 'vitest';
import { PREVIEW_HOST_TEMPLATE_PORT } from '../../preview/host.js';
import type { Env, TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { getPreviewOptions } from './preview-options.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
const HOST_TEMPLATE = `p${PREVIEW_HOST_TEMPLATE_PORT}-11111111111141118111111111111111.preview.test`;
const WORKTREE_HOST_TEMPLATE = `w${PREVIEW_HOST_TEMPLATE_PORT}-22222222222242228222222222222222.preview.test`;

function callerFor(env: Partial<Env>, userId = 'user-1', overrides: Partial<TRPCContext> = {}) {
  return router({ getPreviewOptions }).createCaller({
    env: { PREVIEW_HOST_SUFFIX: 'preview.test', ...env } as Env,
    userId,
    authToken: 'token',
    request: new Request('http://worker.test/trpc'),
    ...overrides,
  } satisfies TRPCContext);
}

describe('getPreviewOptions', () => {
  it('offers preview to every owner when the suffix is configured', async () => {
    const result = await callerFor({}).getPreviewOptions({ cloudAgentSessionId: SESSION_ID });
    expect(result).toEqual({ enabled: true, hostTemplate: HOST_TEMPLATE });
  });

  it('stays off without a preview suffix', async () => {
    const caller = callerFor({ PREVIEW_HOST_SUFFIX: '' });
    await expect(caller.getPreviewOptions({ cloudAgentSessionId: SESSION_ID })).resolves.toEqual({
      enabled: false,
    });
  });

  it('returns the w host template for a workspace target', async () => {
    const caller = callerFor({});
    await expect(caller.getPreviewOptions({ worktreeId: WORKTREE_ID })).resolves.toEqual({
      enabled: true,
      hostTemplate: WORKTREE_HOST_TEMPLATE,
    });
  });

  it('rejects an ambiguous target that names both a session and a worktree', async () => {
    const caller = callerFor({});
    await expect(
      caller.getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        worktreeId: WORKTREE_ID,
      } as never)
    ).rejects.toThrow();
  });

  it('rejects a malformed target id', async () => {
    const caller = callerFor({});
    await expect(caller.getPreviewOptions({ worktreeId: 'worktree_nope' })).rejects.toThrow();
  });

  it('rejects unknown keys and non-UUID organization ids', async () => {
    const caller = callerFor({});
    await expect(
      caller.getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        extra: true,
      } as never)
    ).rejects.toThrow();
    await expect(
      caller.getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        organizationId: 'not-a-uuid',
      })
    ).rejects.toThrow();
  });

  it('rejects an organization-bound legacy token naming another organization or personal scope', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const caller = callerFor({}, 'user-1', { legacyTokenOrganizationId: organizationId });
    for (const input of [
      { cloudAgentSessionId: SESSION_ID, organizationId: '22222222-2222-4222-8222-222222222222' },
      { cloudAgentSessionId: SESSION_ID },
    ]) {
      await expect(caller.getPreviewOptions(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('admits the bound organization case-insensitively', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    await expect(
      callerFor({}, 'user-1', { legacyTokenOrganizationId: organizationId }).getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        organizationId: organizationId.toUpperCase(),
      })
    ).resolves.toEqual({ enabled: true, hostTemplate: HOST_TEMPLATE });
  });
});
