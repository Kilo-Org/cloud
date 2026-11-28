import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';

// The Chat SDK adapters ship as ESM only; the adapter getters only need the factories to exist.
jest.mock('@chat-adapter/slack', () => ({ createSlackAdapter: jest.fn() }), { virtual: true });
jest.mock('@chat-adapter/linear', () => ({ createLinearAdapter: jest.fn() }), { virtual: true });
jest.mock('@chat-adapter/github', () => ({ createGitHubAdapter: jest.fn() }), { virtual: true });

/**
 * A Vercel function presents its STS identity only inside a request, so a module that read a
 * secret while loading would fail under `SECRETS_SOURCE=sts`. Each loader below imports one module
 * whose secrets moved to the per-request reader; its first load must read nothing.
 *
 * The imports are dynamic on purpose: each runs in a fresh module registry so it is a first load.
 * `./integrations/platforms/github/adapter` is imported by relative path because Jest maps the
 * `@/` alias of that module to a stub.
 */
const MODULE_LOADERS: Array<[string, () => Promise<unknown>]> = [
  ['web-config.server', () => import('./web-config.server')],
  ['bot/slack-adapter', () => import('./bot/slack-adapter')],
  ['bot/linear-adapter', () => import('./bot/linear-adapter')],
  ['bot/github-adapter', () => import('./bot/github-adapter')],
  ['github/app-selector', () => import('./integrations/platforms/github/app-selector')],
  ['github/adapter', () => import('./integrations/platforms/github/adapter')],
  ['slack/credential-keyset', () => import('./integrations/platforms/slack/credential-keyset')],
  [
    'slack/credential-encryption',
    () => import('./integrations/platforms/slack/credential-encryption'),
  ],
  ['deletion-hmac', () => import('./user/deletion-queue/deletion-hmac')],
  ['deletion-crypto', () => import('./user/deletion-queue/deletion-crypto')],
  ['bitbucket/adapter', () => import('./integrations/platforms/bitbucket/adapter')],
  [
    'bitbucket/code-review-webhooks',
    () => import('./integrations/platforms/bitbucket/code-review-webhooks'),
  ],
  ['cloudflare/container-usage-analytics', () => import('./cloudflare/container-usage-analytics')],
  ['code-indexing/milvus', () => import('./code-indexing/milvus')],
  ['discord-guild-membership', () => import('./integrations/discord-guild-membership')],
  ['dolthub-service', () => import('./integrations/dolthub-service')],
  ['kiloclaw/google-oauth-connections', () => import('./kiloclaw/google-oauth-connections')],
];

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('converted secret readers', () => {
  it.each(MODULE_LOADERS)('%s reads no secret when it loads', async (_name, load) => {
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => {
      throw new Error('secret read at module load');
    });
    installServerSecretRead(read);

    await jest.isolateModulesAsync(async () => {
      await load();
    });

    expect(read.mock.calls.map(([name]) => name)).toEqual([]);
  });
});
