import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { subjectSsoAuthority } from '../../src/subjects/deps';
import { config, env } from '../runtime/test-env';

/**
 * Only the development entry passes a subject SSO authority (`src/dev.ts`); every deployed
 * request leaves it unset. This pins the choice between that override and this environment's STS.
 */
describe('the subject SSO authority', () => {
  const stub: SsoAuthority = async () => ({ outcome: 'not_found' });

  it('answers with the caller override, and with this environment STS when there is none', async () => {
    const context = createExecutionContext();
    expect(subjectSsoAuthority(env, config, context, stub)).toBe(stub);
    const deployed = subjectSsoAuthority(env, config, context);
    expect(deployed).not.toBe(stub);
    // No STS binding answers in the test pool, so the deployed port refuses with a retry.
    await expect(deployed({ kind: 'domain', domain: 'example.test' })).resolves.toEqual({
      outcome: 'retry',
    });
  });
});
