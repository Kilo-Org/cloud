import { describe, expect, it } from 'vitest';
import catalogJson from '../catalog.json';
import { assertInputMatchesSchema, callCatalogEndpoint, requestProtectedCall } from './call';
import { searchCatalog, stemToken, suggestSimilarPaths } from './search';
import type { Catalog, ForwardedAuth } from './types';

const liveCatalog = catalogJson as unknown as Catalog;

const DEV_BENCHMARK: Array<{ query: string; expect: string[] }> = [
  { query: 'check my credit balance', expect: ['user.getBalance', 'user.getContextBalance'] },
  {
    query: 'get remaining credits for my org',
    expect: ['user.getContextBalance', 'organizations.getCreditBlocks'],
  },
  { query: 'list my credit blocks', expect: ['user.getCreditBlocks'] },
  {
    query: 'check auto topup settings',
    expect: ['user.getAutoTopUpPaymentMethod', 'organizations.autoTopUp.getConfig'],
  },
  { query: 'list linked oauth providers', expect: ['user.getAuthProviders'] },
  { query: 'remove passkey from my account', expect: ['user.deletePasskey'] },
  {
    query: 'list available ai models',
    expect: ['models.list', 'models.preferred', 'models.selectorList'],
  },
  { query: 'list my organizations', expect: ['organizations.list'] },
  { query: 'get organization audit logs', expect: ['organizations.auditLogs.list'] },
  { query: 'list child cloud agent sessions', expect: ['cloudAgentNext.listChildSessions'] },
  { query: 'prepare a new cloud agent session', expect: ['cloudAgentNext.prepareSession'] },
  { query: 'stop running cloud agent session', expect: ['cloudAgentNext.interruptSession'] },
  { query: 'list cloud environments', expect: ['cloudEnvironments.list'] },
  { query: 'create webhook trigger', expect: ['webhookTriggers.create'] },
  { query: 'delete a webhook', expect: ['webhookTriggers.delete'] },
  { query: 'add my own api key byok', expect: ['byok.create', 'byok.upsertPrivateProvider'] },
  { query: 'list byok api keys', expect: ['byok.list'] },
  { query: 'set spend alert threshold', expect: ['spendAlerts.save'] },
  { query: 'get usage analytics summary', expect: ['usageAnalytics.getSummary'] },
  { query: 'list my code reviews', expect: ['codeReviews.listForUser'] },
  { query: 'retry failed code review', expect: ['codeReviews.retrigger'] },
  { query: 'list github pr ci checks', expect: ['githubPrReview.listChecks'] },
  { query: 'test slack connection', expect: ['slack.testConnection'] },
  { query: 'create a todo item', expect: ['todos.items.create'] },
  {
    query: 'check my kilo pass billing history',
    expect: ['kiloPass.getBillingHistory', 'kiloPass.getState'],
  },
];

const HELDOUT_BENCHMARK: Array<{ query: string; expect: string[] }> = [
  { query: 'cancel my coding plan subscription', expect: ['codingPlans.cancel'] },
  { query: 'list available coding plans and pricing', expect: ['codingPlans.catalog'] },
  { query: 'check coding plan usage limits', expect: ['codingPlans.getUsage'] },
  { query: 'add favorite model', expect: ['modelPreferences.addFavorite'] },
  { query: 'get my favorite models', expect: ['modelPreferences.get'] },
  { query: 'create workspace folder', expect: ['workspaceFolders.create'] },
  { query: 'move chat session to folder', expect: ['workspaceFolders.moveSession'] },
  { query: 'check linear integration installed', expect: ['linear.getInstallation'] },
  { query: 'test discord integration', expect: ['discord.testConnection'] },
  { query: 'connect gitlab with personal access token', expect: ['gitlab.connectWithPAT'] },
  { query: 'resync gitlab repos', expect: ['gitlab.refreshRepositories'] },
  { query: 'block github user', expect: ['moderation.blockUser'] },
  {
    query: 'start manual code review on pr',
    expect: ['personalReviewAgent.createManualReviewJob'],
  },
  { query: 'request account data export', expect: ['userExports.request'] },
  { query: 'disconnect chatgpt account', expect: ['openAiChatGpt.disconnect'] },
];

const UNKNOWN_PATH_RECOVERY: Array<{ bad: string; expect: string[] }> = [
  { bad: 'credits.balance', expect: ['user.getBalance', 'user.getContextBalance'] },
  { bad: 'org.auditLogs.list', expect: ['organizations.auditLogs.list'] },
  { bad: 'webhooks.create', expect: ['webhookTriggers.create'] },
  { bad: 'webhook.delete', expect: ['webhookTriggers.delete'] },
  { bad: 'todos.create', expect: ['todos.items.create'] },
  { bad: 'byok.add', expect: ['byok.create'] },
  { bad: 'byok.keys', expect: ['byok.list'] },
  { bad: 'slack.test', expect: ['slack.testConnection'] },
  { bad: 'gitlab.repos', expect: ['gitlab.listRepositories'] },
  { bad: 'codingPlan.usage', expect: ['codingPlans.getUsage'] },
  { bad: 'github.pr.checks', expect: ['githubPrReview.listChecks'] },
  { bad: 'chatgpt.disconnect', expect: ['openAiChatGpt.disconnect'] },
];

const USER_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok_test',
  kiloUserId: 'user_1',
  clientId: 'client_1',
};

describe('agent-friendliness ergonomics', () => {
  it('stems plural and verb forms consistently and idempotently', () => {
    expect(stemToken('webhooks')).toBe('webhook');
    expect(stemToken('repositories')).toBe('repository');
    expect(stemToken('deleting')).toBe(stemToken('delete'));
    expect(stemToken('updated')).toBe(stemToken('update'));
    expect(stemToken('creating')).toBe(stemToken('create'));
    expect(stemToken('saving')).toBe(stemToken('save'));
    expect(stemToken('saved')).toBe(stemToken('save'));
    expect(stemToken('moving')).toBe(stemToken('move'));
    expect(stemToken('moved')).toBe(stemToken('move'));
    expect(stemToken('using')).toBe(stemToken('use'));
    expect(stemToken('used')).toBe(stemToken('use'));
    expect(stemToken('renaming')).toBe(stemToken('rename'));
    expect(stemToken('resuming')).toBe(stemToken('resume'));
    expect(stemToken('subscribing')).toBe(stemToken('subscribe'));
    expect(stemToken('padding')).toBe(stemToken('pad'));
    expect(stemToken('padded')).toBe(stemToken('pad'));
    expect(stemToken('adding')).toBe(stemToken('add'));
    expect(stemToken('added')).toBe(stemToken('add'));
    expect(stemToken('running')).toBe(stemToken('run'));
    expect(stemToken('applied')).toBe(stemToken('apply'));
    expect(stemToken('settings')).toBe(stemToken('setting'));
    expect(stemToken('linked')).toBe('link');
    expect(stemToken('pass')).toBe('pass');
    expect(stemToken('status')).toBe('status');
  });

  it('matches exact full paths even when camelCase segmentation has zero token overlap', async () => {
    const customCatalog: Catalog = {
      'fooBarBaz.quxQuuxCorge': {
        path: 'fooBarBaz.quxQuuxCorge',
        kind: 'query',
        summary: '',
        tags: [],
        searchBlob: '',
        inputSchema: {},
      },
    };
    const results = await searchCatalog('foobarbaz.quxquuxcorge', {
      catalog: customCatalog,
      limit: 5,
    });
    expect(results.map(r => r.path)).toEqual(['fooBarBaz.quxQuuxCorge']);
  });

  it('handles Object.prototype property names in queries without throwing', async () => {
    const results = await searchCatalog('constructor toString valueOf __proto__', {
      catalog: liveCatalog,
      limit: 5,
    });
    expect(Array.isArray(results)).toBe(true);
    expect(
      Array.isArray(suggestSimilarPaths(liveCatalog, 'constructor.toString', { limit: 3 }))
    ).toBe(true);
  });

  it('skips unknown-path suggestions when the path exceeds MAX_SEARCH_QUERY_LENGTH', () => {
    const hugePath = 'a.'.repeat(600) + 'balance';
    expect(suggestSimilarPaths(liveCatalog, hugePath, { includeGuarded: false, limit: 3 })).toEqual(
      []
    );
  });

  it('achieves high Recall@1 (>=80%) and Recall@5 (100%) on natural-language dev queries against live catalog.json', async () => {
    let r1 = 0;
    const misses: Array<{ query: string; got: string[] }> = [];
    for (const item of DEV_BENCHMARK) {
      const results = await searchCatalog(item.query, { catalog: liveCatalog, limit: 5 });
      const paths = results.map(r => r.path);
      if (item.expect.includes(paths[0] ?? '')) r1 += 1;
      if (!paths.some(p => item.expect.includes(p))) {
        misses.push({ query: item.query, got: paths });
      }
    }
    expect(misses).toEqual([]);
    expect(r1 / DEV_BENCHMARK.length).toBeGreaterThanOrEqual(0.8);
  });

  it('generalizes to unseen held-out domains (Recall@1 >=90%, Recall@5 = 100%)', async () => {
    let r1 = 0;
    let r5 = 0;
    for (const item of HELDOUT_BENCHMARK) {
      const results = await searchCatalog(item.query, { catalog: liveCatalog, limit: 5 });
      const paths = results.map(r => r.path);
      if (item.expect.includes(paths[0] ?? '')) r1 += 1;
      if (paths.some(p => item.expect.includes(p))) r5 += 1;
    }
    expect(r1 / HELDOUT_BENCHMARK.length).toBeGreaterThanOrEqual(0.9);
    expect(r5 / HELDOUT_BENCHMARK.length).toBe(1);
  });

  it('recovers guessed/misspelled catalog paths in top-3 suggestions (>=90%) and never leaks guarded paths', async () => {
    let recovered = 0;
    for (const item of UNKNOWN_PATH_RECOVERY) {
      const suggestions = suggestSimilarPaths(liveCatalog, item.bad, {
        includeGuarded: false,
        limit: 3,
      });
      if (suggestions.some(s => item.expect.includes(s.path))) recovered += 1;
    }
    expect(recovered / UNKNOWN_PATH_RECOVERY.length).toBeGreaterThanOrEqual(0.9);
    expect(
      suggestSimilarPaths(liveCatalog, 'credits.balance', { includeGuarded: false, limit: 3 })[0]
        ?.path
    ).toBe('user.getBalance');

    await expect(
      callCatalogEndpoint({
        catalog: liveCatalog,
        path: 'credits.balance',
        input: undefined,
        auth: USER_AUTH,
        webBaseUrl: 'https://app.kilo.ai',
      })
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Closest catalog paths:'),
      data: {
        path: 'credits.balance',
        suggestions: expect.arrayContaining([
          expect.objectContaining({ path: 'user.getBalance', kind: 'query' }),
        ]),
      },
    });

    // Guarded admin/debug rows must never leak in unknown-path suggestions on `call`.
    const adminSuggestions = suggestSimilarPaths(liveCatalog, 'admin.users', {
      includeGuarded: false,
      limit: 5,
    });
    for (const s of adminSuggestions) {
      const row = liveCatalog[s.path];
      expect(row?.admin).not.toBe(true);
      expect(row?.debug).not.toBe(true);
    }

    // `call_protected` without adminEnabled must not emit any `suggestions` field.
    let protectedErr: unknown;
    try {
      await requestProtectedCall({
        catalog: liveCatalog,
        path: 'admin.nope',
        input: undefined,
        auth: USER_AUTH,
        webBaseUrl: 'https://app.kilo.ai',
      });
    } catch (err) {
      protectedErr = err;
    }
    expect(protectedErr).toMatchObject({
      code: -32602,
      data: { path: 'admin.nope' },
    });
    expect((protectedErr as { data?: Record<string, unknown> }).data).not.toHaveProperty(
      'suggestions'
    );
  });

  it('includes a static expected-fields summary on schema mismatch without echoing caller values', () => {
    const row = liveCatalog['webhookTriggers.create'];
    if (!row) throw new Error('Expected webhookTriggers.create in catalog.json');
    let caught: unknown;
    try {
      assertInputMatchesSchema(row, 'webhookTriggers.create', {
        secretCallerKey: 'SECRET_CALLER_VALUE_12345',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('Expected fields:');
    expect(message).toContain('* = required');
    expect(message).not.toContain('SECRET_CALLER_VALUE_12345');

    // Required fields must appear before optional fields so >10-field schemas never truncate them.
    const wideRow = {
      path: 'wide.test',
      kind: 'mutation' as const,
      summary: 'Wide schema test',
      tags: ['wide'],
      searchBlob: 'wide.test',
      inputSchema: {
        type: 'object',
        properties: {
          opt1: { type: 'string' },
          opt2: { type: 'string' },
          opt3: { type: 'string' },
          opt4: { type: 'string' },
          opt5: { type: 'string' },
          opt6: { type: 'string' },
          opt7: { type: 'string' },
          opt8: { type: 'string' },
          opt9: { type: 'string' },
          opt10: { type: 'string' },
          opt11: { type: 'string' },
          criticalRequiredField: { type: 'string' },
        },
        required: ['criticalRequiredField'],
      },
    };
    let wideCaught: unknown;
    try {
      assertInputMatchesSchema(wideRow, 'wide.test', {});
    } catch (err) {
      wideCaught = err;
    }
    expect((wideCaught as Error).message).toContain('criticalRequiredField* (string)');

    // Composed allOf schemas (e.g. organizations.* endpoints) must still emit Expected fields.
    const composedRow = liveCatalog['organizations.bitbucket.connect'];
    if (!composedRow) throw new Error('Expected organizations.bitbucket.connect in catalog.json');
    let composedCaught: unknown;
    try {
      assertInputMatchesSchema(composedRow, 'organizations.bitbucket.connect', {});
    } catch (err) {
      composedCaught = err;
    }
    expect((composedCaught as Error).message).toContain('Expected fields:');
    expect((composedCaught as Error).message).toContain('organizationId*');
  });

  it('enforces the exactly-one preview target contract from the published catalog', () => {
    const path = 'cloudAgentNext.getPreviewOptions';
    const row = liveCatalog[path];
    if (!row) throw new Error(`Expected ${path} in catalog.json`);
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const cloudAgentSessionId = 'workspace_22222222-2222-4222-8222-222222222222';

    expect(assertInputMatchesSchema(row, path, { worktreeId })).toBe(true);
    expect(assertInputMatchesSchema(row, path, { cloudAgentSessionId })).toBe(true);
    expect(() => assertInputMatchesSchema(row, path, {})).toThrow(/published schema/);
    expect(() => assertInputMatchesSchema(row, path, { worktreeId, cloudAgentSessionId })).toThrow(
      /published schema/
    );
  });
});
