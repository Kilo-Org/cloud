import { createExecutionContext } from 'cloudflare:test';
import { UTS_ACCOUNT_IMPORT_PATH, utsScopeEntry } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { handleRequest } from '../../src/http';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { config, env } from './test-env';

/**
 * The development entry seeds `mint.ssoAuthority` so a local end-to-end run answers SSO without
 * Web. These tests pin that the `/internal/` subject and import dependencies receive it, including
 * the bulk readiness dependencies that build an import store of their own, and that a request
 * without one leaves them on their deployed defaults.
 */

const captured = vi.hoisted(() => ({
  subject: [] as unknown[],
  importSubjects: [] as unknown[],
}));

vi.mock('../../src/subjects/deps', () => ({
  subjectDeps: (...args: unknown[]) => {
    captured.subject.push(args[3]);
    return null;
  },
  accountImportDeps: (...args: unknown[]) => {
    captured.importSubjects.push(args[5]);
    return null;
  },
}));

const stub: SsoAuthority = async () => ({ outcome: 'not_found' });
const refusing = async () => ({ status: 'invalid' as const });

const importRequest = () =>
  new Request(`${config.endpoints.issuer}${UTS_ACCOUNT_IMPORT_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer fixture' },
    body: '{}',
  });

describe('the internal subject dependencies', () => {
  const options = {
    authorizationHandoff: null,
    signer: null,
    scopes: utsScopeEntry,
    recordingMailer: null,
    serviceTokens: refusing,
    botTokenCallers: refusing,
    runtimeDelegationCallers: refusing,
    metadataFetcher: async () => {
      throw new Error('unexpected metadata fetch');
    },
    stsCallers: null,
    ssoAuthority: stub,
  };

  it('take the mint override on the subject and import dependencies, bulk readiness included', async () => {
    await handleRequest(importRequest(), env, createExecutionContext(), options);
    expect(captured.subject.at(-1)).toBe(stub);
    // The route's own import deps and the bulk readiness deps both build through this builder.
    expect(captured.importSubjects.slice(-2)).toEqual([stub, stub]);
  });

  it('leave every dependency on its deployed default when no override is given', async () => {
    await handleRequest(importRequest(), env, createExecutionContext());
    expect(captured.subject.at(-1)).toBeUndefined();
    expect(captured.importSubjects.slice(-2)).toEqual([undefined, undefined]);
  });
});
