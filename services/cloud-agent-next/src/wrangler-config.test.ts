import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, so a key the environment
// silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('cloud-agent-next wrangler.jsonc', () => {
  it('leaves the production wakeup allowlist to the Worker secret', () => {
    expect(unstable_readConfig({ config }).vars).not.toHaveProperty('CLOUD_WAKEUP_ORG_IDS');
    expect(unstable_readConfig({ config, env: 'dev' }).vars?.CLOUD_WAKEUP_ORG_IDS).toBe('');
  });

  it('ships no UTS or credential rollback switch', () => {
    const production = unstable_readConfig({ config });

    for (const name of [
      'RUNTIME_TOKEN_AUDIENCE_MODE',
      'SESSION_INGEST_CALLER_AUTH',
      'UTS_WORKTREE_CHAT_ACCEPT',
      'UTS_ENTRY_TICKET_ACCEPT',
      'PREVIEW_SESSION_ISSUER',
    ]) {
      expect(production.vars, name).not.toHaveProperty(name);
    }
    // The handle and grant paths stay Worker-signed until the STS scopes and UTS routes deploy.
    expect(production.vars?.RUNTIME_HANDLE_ISSUER).toBe('legacy');
    expect(production.vars?.SANDBOX_GRANT_ISSUER).toBe('legacy');
  });

  it('sends code review status callbacks with STS and Security Auto Analysis over the binding', () => {
    const production = unstable_readConfig({ config });
    const development = unstable_readConfig({ config, env: 'dev' });

    expect(production.vars?.CALLBACK_SENDER_AUTH_CODE_REVIEW).toBe('sts');
    expect(production.vars?.CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS).toBe('binding');
    expect(development.vars?.CALLBACK_SENDER_AUTH_CODE_REVIEW).toBeUndefined();
    expect(development.vars?.CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS).toBeUndefined();
  });
});
