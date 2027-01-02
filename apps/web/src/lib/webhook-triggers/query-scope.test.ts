import { afterEach, describe, expect, it } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';
import { initTRPC } from '@trpc/server';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { z } from 'zod';
import {
  scopeWebhookTriggerQueryKey,
  shouldClearWebhookTriggerQuery,
  type WebhookTriggerViewerScope,
} from './query-scope';

const t = initTRPC.create();
const router = t.router({
  webhookTriggers: t.router({
    list: t.procedure
      .input(z.object({ organizationId: z.string().optional(), withEditability: z.boolean() }))
      .query(({ input }) => ({ triggers: [], input })),
    listRequests: t.procedure.query(() => ({ requests: true })),
  }),
});

const scope = (
  viewerId: string,
  viewerSession: string | null,
  identityReset: number
): WebhookTriggerViewerScope => ({ viewerId, viewerSession, identityReset });

describe('webhook trigger query scope', () => {
  let queryClient: QueryClient;

  afterEach(() => {
    queryClient.clear();
  });

  it('scopes list keys without breaking tRPC request lookup', async () => {
    queryClient = new QueryClient();
    const trpc = createTRPCOptionsProxy({ router, ctx: {}, queryClient });
    const options = trpc.webhookTriggers.list.queryOptions({
      organizationId: 'org-1',
      withEditability: true,
    });
    const scopedKey = scopeWebhookTriggerQueryKey(
      options.queryKey,
      scope('viewer-1', 'session-1', 2)
    );

    expect(scopedKey).toHaveLength(2);
    expect(Array.isArray(scopedKey[0])).toBe(true);
    await expect(queryClient.fetchQuery({ ...options, queryKey: scopedKey })).resolves.toEqual({
      triggers: [],
      input: { organizationId: 'org-1', withEditability: true },
    });
  });

  it('appends the scope when the key has no trailing args object', () => {
    const listOnlyKey = [['webhookTriggers', 'list']] as const;
    expect(scopeWebhookTriggerQueryKey(listOnlyKey, scope('viewer-1', 'session-1', 2))).toEqual([
      ['webhookTriggers', 'list'],
      { webhookTriggerScope: scope('viewer-1', 'session-1', 2) },
    ]);

    const stringTrailingKey = ['webhookTriggers', 'list', 'input'] as const;
    expect(scopeWebhookTriggerQueryKey(stringTrailingKey, scope('viewer-1', null, 0))).toEqual([
      'webhookTriggers',
      'list',
      'input',
      { webhookTriggerScope: scope('viewer-1', null, 0) },
    ]);
  });

  it('matches only list keys and clears entries outside the kept scope', () => {
    const baseKey = [['webhookTriggers', 'list'], { input: {}, type: 'query' }] as const;
    const keptKey = scopeWebhookTriggerQueryKey(baseKey, scope('viewer-1', 'session-1', 2));
    const otherViewerKey = scopeWebhookTriggerQueryKey(baseKey, scope('viewer-2', 'session-1', 2));
    const otherSessionKey = scopeWebhookTriggerQueryKey(baseKey, scope('viewer-1', 'session-2', 2));
    const otherResetKey = scopeWebhookTriggerQueryKey(baseKey, scope('viewer-1', 'session-1', 3));
    const unscopedKey = [['webhookTriggers', 'list'], { input: {}, type: 'query' }] as const;
    const otherProcedureKey = [
      ['webhookTriggers', 'listRequests'],
      { input: {}, type: 'query' },
    ] as const;

    expect(shouldClearWebhookTriggerQuery(keptKey, scope('viewer-1', 'session-1', 2))).toBe(false);
    expect(shouldClearWebhookTriggerQuery(otherViewerKey, scope('viewer-1', 'session-1', 2))).toBe(
      true
    );
    expect(shouldClearWebhookTriggerQuery(otherSessionKey, scope('viewer-1', 'session-1', 2))).toBe(
      true
    );
    expect(shouldClearWebhookTriggerQuery(otherResetKey, scope('viewer-1', 'session-1', 2))).toBe(
      true
    );
    expect(shouldClearWebhookTriggerQuery(unscopedKey, scope('viewer-1', 'session-1', 2))).toBe(
      true
    );
    expect(shouldClearWebhookTriggerQuery(otherProcedureKey)).toBe(false);
    expect(shouldClearWebhookTriggerQuery(keptKey)).toBe(true);
  });
});
