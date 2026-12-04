import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, so a key the environment
// silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('cloud-agent-next wrangler.jsonc', () => {
  it('ships the worktree-chat UTS receiver off until its activation change', () => {
    const production = unstable_readConfig({ config });

    expect(production.vars?.UTS_WORKTREE_CHAT_ACCEPT).not.toBe('true');
  });
});
