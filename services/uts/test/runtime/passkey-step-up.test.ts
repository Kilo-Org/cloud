import {
  ADMIN_STEP_UP_PATHS,
  UTS_PASSKEY_STEP_UP_PATH,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import { requestSession } from '../../src/signin/handoff';
import { handlePasskeyOptions, handlePasskeyVerify } from '../../src/signin/passkey/ceremonies';
import { handlePasskeyStepUpPage, stepUpReturnUrl } from '../../src/signin/passkey-step-up';
import {
  STAFF_STEP_UP_PURPOSE_METADATA,
  STAFF_STEP_UP_PURPOSES,
  staffStepUpPurposeForAdminPath,
  staffStepUpPurposeForScope,
} from '../../src/signin/passkey/step-up-purpose';
import type { BrowserSession } from '../../src/signin/store';
import { randomCredential, sha256 } from '../../src/token/credentials';
import { passkeyAssertion } from '../passkey-support';
import { ORIGIN, fakeSignIn, pageJson } from './signin-support';

const COOKIE = randomCredential();
const STEP_UP_PATH = UTS_PASSKEY_STEP_UP_PATH;

function session(): BrowserSession {
  return {
    sessionId: crypto.randomUUID(),
    accountId: 'oauth/runtime-user',
    authTime: new Date(Date.now() - 60_000),
    amr: ['sso'],
    hasHandle: true,
  };
}

function pageRequest(query = ''): Request {
  return new Request(`${ORIGIN}${STEP_UP_PATH}${query}`, {
    headers: { Cookie: `__Host-uts_session=${COOKIE}` },
  });
}

describe('passkey step-up page', () => {
  it('renders the ceremony for a handle-backed session and returns to the admin path', async () => {
    const live = session();
    const { deps } = fakeSignIn({ readSession: async () => live });
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api');
    const returnTo = '/admin/signing-keys?view=revoked';
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent(returnTo)}&session_id=${live.sessionId}`),
      deps
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Security-Policy')).toContain(
      `connect-src 'self' https://${deps.config.relyingParty.rpId}/.well-known/webauthn`
    );
    const html = await response.text();
    expect(html).toContain('id="passkey-step-up-button"');
    expect(html).toContain(`data-return-to="${webOrigin}${returnTo}"`);
    expect(html).toContain(`data-session-id="${live.sessionId}"`);
    expect(html).toContain('data-step-up-purpose="staff:uts:keys.revoke-kid"');
    expect(html).toContain('authorize signing-key revocation');
    expect(html).toContain(`data-rp-id="${deps.config.relyingParty.rpId}"`);
    expect(html).toContain('id="passkey-unavailable"');
    expect(html).toContain('id="passkey-step-up-failed"');
    expect(html).toContain(`href="${webOrigin}${returnTo}&amp;reauth_required=1"`);
  });

  it('derives the staff step-up purpose for privileged admin paths and their nested paths', async () => {
    const cases = [
      ['/admin/secrets', 'staff:sts:secret-crud.manage', 'authorize secret changes'],
      ['/admin/secrets/', 'staff:sts:secret-crud.manage', 'authorize secret changes'],
      ['/admin/secrets/nested', 'staff:sts:secret-crud.manage', 'authorize secret changes'],
      [
        '/admin/read-proxy',
        'staff:internal-read-proxy:staff.manage',
        'authorize internal read-proxy',
      ],
      [
        '/admin/read-proxy/',
        'staff:internal-read-proxy:staff.manage',
        'authorize internal read-proxy',
      ],
      [
        '/admin/read-proxy/nested',
        'staff:internal-read-proxy:staff.manage',
        'authorize internal read-proxy',
      ],
      ['/admin/signing-keys', 'staff:uts:keys.revoke-kid', 'authorize signing-key revocation'],
      ['/admin/signing-keys/', 'staff:uts:keys.revoke-kid', 'authorize signing-key revocation'],
      [
        '/admin/signing-keys/nested',
        'staff:uts:keys.revoke-kid',
        'authorize signing-key revocation',
      ],
    ] as const;
    for (const [returnTo, purpose, copy] of cases) {
      const live = session();
      const { deps } = fakeSignIn({ readSession: async () => live });
      const html = await (
        await handlePasskeyStepUpPage(
          pageRequest(`?return_to=${encodeURIComponent(returnTo)}`),
          deps
        )
      ).text();
      expect(html).toContain(`data-step-up-purpose="${purpose}"`);
      expect(html).toContain(copy);
    }
    for (const returnTo of [
      '/admin',
      '/admin/staff',
      '/admin/secrets-other',
      '/admin/read-proxy-v2',
      '/admin/signing-keys-other',
    ]) {
      const live = session();
      const { deps } = fakeSignIn({ readSession: async () => live });
      const html = await (
        await handlePasskeyStepUpPage(
          pageRequest(`?return_to=${encodeURIComponent(returnTo)}`),
          deps
        )
      ).text();
      expect(html).not.toContain('data-step-up-purpose');
      expect(html).toContain('continue to the admin page');
    }
  });

  it('round-trips every staff purpose through its metadata scope and renders each admin path prompt and label', async () => {
    for (const purpose of STAFF_STEP_UP_PURPOSES) {
      const metadata = STAFF_STEP_UP_PURPOSE_METADATA[purpose];
      expect(staffStepUpPurposeForScope(metadata.scope)).toBe(purpose);
    }
    for (const pathname of ADMIN_STEP_UP_PATHS) {
      const purpose = staffStepUpPurposeForAdminPath(pathname);
      expect(purpose).not.toBeNull();
      if (purpose === null) continue;
      const metadata = STAFF_STEP_UP_PURPOSE_METADATA[purpose];
      const live = session();
      const pageHtml = await (
        await handlePasskeyStepUpPage(
          pageRequest(`?return_to=${encodeURIComponent(pathname)}`),
          fakeSignIn({ readSession: async () => live }).deps
        )
      ).text();
      expect(pageHtml).toContain(metadata.prompt);
      expect(pageHtml).toContain(`data-step-up-purpose="${purpose}"`);
      const handleLess = fakeSignIn({
        readSession: async () => ({ ...session(), hasHandle: false }),
      });
      const recoveryHtml = await (
        await handlePasskeyStepUpPage(
          pageRequest(`?return_to=${encodeURIComponent(pathname)}`),
          handleLess.deps
        )
      ).text();
      expect(recoveryHtml).toContain(`Return to the ${metadata.pageLabel} page`);
    }
  });

  it('answers 405 to a POST before any session is read', async () => {
    const { deps, calls } = fakeSignIn({ readSession: async () => session() });
    const request = pageRequest('?return_to=%2Fadmin');
    const response = await handlePasskeyStepUpPage(
      new Request(request.url, { method: 'POST', headers: request.headers }),
      deps
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
    expect(calls).toEqual([]);
  });

  it('renews a session only on a same-origin POST, never on a page view or cross-site POST', async () => {
    const renewals: unknown[] = [];
    const { deps } = fakeSignIn({
      readSession: async (_hash, _selected, options) => {
        renewals.push(options?.renew);
        return session();
      },
    });
    const cookie = { Cookie: `__Host-uts_session=${COOKIE}` };
    await requestSession(new Request(`${ORIGIN}${STEP_UP_PATH}`, { headers: cookie }), deps);
    await requestSession(
      new Request(`${ORIGIN}${STEP_UP_PATH}`, {
        method: 'POST',
        headers: { ...cookie, Origin: 'https://evil.test' },
      }),
      deps
    );
    await requestSession(
      new Request(`${ORIGIN}${STEP_UP_PATH}`, {
        method: 'POST',
        headers: { ...cookie, Origin: ORIGIN },
      }),
      deps
    );
    expect(renewals).toEqual([false, false, true]);
  });

  it('recovers when the Web session id is not the issuer session', async () => {
    const live = session();
    const webOrigin = resourceOriginOf('development', 'kilo-api');
    for (const sessionId of [crypto.randomUUID(), 'not-a-uuid']) {
      const { deps } = fakeSignIn({ readSession: async () => live });
      const response = await handlePasskeyStepUpPage(
        pageRequest(`?return_to=%2Fadmin&session_id=${sessionId}`),
        deps
      );
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).not.toContain('passkey-step-up-button');
      expect(html).toContain(
        `href="${webOrigin}/admin/secrets?tab=production&amp;reauth_required=1"`
      );
    }
  });

  it('accepts an absolute admin URL on the web origin and nothing else', () => {
    const origin = resourceOriginOf('development', 'kilo-api');
    expect(stepUpReturnUrl('development', '/admin')).toBe(`${origin}/admin`);
    expect(stepUpReturnUrl('development', '/admin/users?tab=1')).toBe(
      `${origin}/admin/users?tab=1`
    );
    expect(stepUpReturnUrl('development', `${origin}/admin/signing-keys`)).toBe(
      `${origin}/admin/signing-keys`
    );
    const maxLengthCandidate = `/admin?pad=${'a'.repeat(2048 - '/admin?pad='.length)}`;
    expect(stepUpReturnUrl('development', maxLengthCandidate)).toBe(
      `${origin}${maxLengthCandidate}`
    );
    expect(stepUpReturnUrl('development', `${maxLengthCandidate}a`)).toBe(`${origin}/admin`);
    expect(stepUpReturnUrl('development', '/admin/secrets%2F%2Fevil')).toBe(
      `${origin}/admin/secrets%2F%2Fevil`
    );
    for (const candidate of [
      null,
      '',
      'https://evil.test/admin',
      '//evil.test/admin',
      '/users/sign_in',
      '/admin/../users',
      '/admin@evil.test',
      '/admin//evil.test',
      '/admin?next=//evil.test',
      '/admin#//evil.test',
      `${origin}/admin?next=//evil.test`,
      `${origin}/admin#//evil.test`,
      `${origin}/admin/../users`,
      String.raw`/\evil.test/admin`,
    ]) {
      expect(stepUpReturnUrl('development', candidate)).toBe(`${origin}/admin`);
    }
  });

  it('falls back to /admin for an open-redirect attempt instead of echoing it', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api');
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent('https://evil.test/admin')}`),
      deps
    );
    const html = await response.text();
    expect(html).toContain(`data-return-to="${webOrigin}/admin"`);
    expect(html).not.toContain('evil.test');
  });

  it('recovers to the Web admin re-auth flow without a handle-backed session', async () => {
    const webOrigin = resourceOriginOf('development', 'kilo-api');
    const anonymous = fakeSignIn({});
    const anonymousResponse = await handlePasskeyStepUpPage(
      new Request(`${ORIGIN}${STEP_UP_PATH}?return_to=%2Fadmin`),
      anonymous.deps
    );
    expect(anonymousResponse.status).toBe(200);
    const anonymousHtml = await anonymousResponse.text();
    expect(anonymousHtml).toContain(
      `href="${webOrigin}/admin/secrets?tab=production&amp;reauth_required=1"`
    );
    expect(anonymousHtml).toContain(`href="${webOrigin}/users/sign_in?callbackPath=%2Fadmin"`);
    expect(anonymousHtml).not.toContain('passkey-step-up-button');

    const handleLess = fakeSignIn({
      readSession: async () => ({ ...session(), hasHandle: false }),
    });
    const handleLessResponse = await handlePasskeyStepUpPage(
      pageRequest('?return_to=%2Fadmin'),
      handleLess.deps
    );
    expect(handleLessResponse.status).toBe(200);
    expect(await handleLessResponse.text()).toContain(
      `href="${webOrigin}/admin/secrets?tab=production&amp;reauth_required=1"`
    );
  });

  it('preserves the path and adds the re-auth flag for a handle-less privileged admin page', async () => {
    const webOrigin = resourceOriginOf('development', 'kilo-api');
    const handleLess = fakeSignIn({
      readSession: async () => ({ ...session(), hasHandle: false }),
    });
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent('/admin/signing-keys?view=revoked')}`),
      handleLess.deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      `href="${webOrigin}/admin/signing-keys?view=revoked&amp;reauth_required=1"`
    );
    expect(html).toContain('Return to the admin signing-keys page');
  });

  it('preserves the read-proxy query and replaces an existing re-auth flag', async () => {
    const webOrigin = resourceOriginOf('development', 'kilo-api');
    const live = session();
    const { deps } = fakeSignIn({ readSession: async () => ({ ...live, hasHandle: false }) });
    const returnTo = '/admin/read-proxy?service=db&reauth_required=0#tokens';
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent(returnTo)}`),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      `href="${webOrigin}/admin/read-proxy?service=db&amp;reauth_required=1#tokens"`
    );
    expect(html).toContain(
      `href="${webOrigin}/users/sign_in?callbackPath=${encodeURIComponent('/admin/read-proxy?service=db&reauth_required=0')}"`
    );
    expect(html).toContain('Return to the admin read-proxy page');
  });

  it('preserves the production tab and other query params on the secrets recovery link', async () => {
    const live = session();
    const { deps } = fakeSignIn({ readSession: async () => ({ ...live, hasHandle: false }) });
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api');
    const returnTo = '/admin/secrets?tab=production&filter=web';
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent(returnTo)}`),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Return to the admin secrets page');
    expect(html).toContain(
      `href="${webOrigin}/admin/secrets?tab=production&amp;filter=web&amp;reauth_required=1"`
    );
  });

  it('labels nested and trailing-slash privileged admin recovery pages', async () => {
    const cases = [
      ['/admin/read-proxy/', '', '', 'admin read-proxy'],
      ['/admin/read-proxy/nested', '?service=db', '#tokens', 'admin read-proxy'],
      ['/admin/secrets/', '', '', 'admin secrets'],
      ['/admin/secrets/nested', '?tab=production', '#section', 'admin secrets'],
      ['/admin/signing-keys/', '', '', 'admin signing-keys'],
      ['/admin/signing-keys/nested', '?view=revoked', '#detail', 'admin signing-keys'],
    ] as const;
    for (const [pathname, search, hash, label] of cases) {
      const handleLess = fakeSignIn({
        readSession: async () => ({ ...session(), hasHandle: false }),
      });
      const webOrigin = resourceOriginOf(handleLess.deps.config.environment, 'kilo-api');
      const response = await handlePasskeyStepUpPage(
        pageRequest(`?return_to=${encodeURIComponent(`${pathname}${search}${hash}`)}`),
        handleLess.deps
      );
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(
        `Return to the ${label} page and sign in again through Kilo, then retry this action.`
      );
      expect(html).toContain(`Return to the ${label} page</a>`);
      const separator = search === '' ? '?' : '&';
      const recoveryHref = `${webOrigin}${pathname}${search}${separator}reauth_required=1${hash}`;
      expect(html).toContain(`href="${recoveryHref.replaceAll('&', '&amp;')}"`);
      const callbackPath = `${pathname}${search}`;
      expect(html).toContain(
        `href="${webOrigin}/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}"`
      );
    }
  });

  it('rejects sibling admin prefixes and preserves the sign-in callback path', async () => {
    const cases = [
      ['/admin/read-proxy-v2', 'admin read-proxy'],
      ['/admin/secrets-other', 'admin secrets'],
      ['/admin/signing-keys-other', 'admin signing-keys'],
      ['/admin/staff', 'admin staff'],
    ] as const;
    for (const [pathname, label] of cases) {
      const handleLess = fakeSignIn({
        readSession: async () => ({ ...session(), hasHandle: false }),
      });
      const webOrigin = resourceOriginOf(handleLess.deps.config.environment, 'kilo-api');
      const callbackPath = `${pathname}?view=1`;
      const response = await handlePasskeyStepUpPage(
        pageRequest(`?return_to=${encodeURIComponent(`${callbackPath}#detail`)}`),
        handleLess.deps
      );
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).not.toContain('passkey-step-up-button');
      expect(html).toContain(
        'Return to the admin re-authentication page and sign in again through Kilo'
      );
      expect(html).toContain('Return to the admin re-authentication page</a>');
      expect(html).not.toContain(label);
      expect(html).toContain(
        `href="${webOrigin}/admin/secrets?tab=production&amp;reauth_required=1"`
      );
      expect(html).toContain(
        `href="${webOrigin}/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}"`
      );
    }
  });

  it('answers a retryable session read with 503 and the validated retry target', async () => {
    const { deps } = fakeSignIn({
      readSession: async () => {
        throw new IdentityStoreError('retryable', {
          sqlState: '08006',
          constraint: undefined,
          table: undefined,
          systemCode: 'ECONNRESET',
        });
      },
    });
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api');
    const sessionId = crypto.randomUUID();
    const response = await handlePasskeyStepUpPage(
      pageRequest(
        `?return_to=${encodeURIComponent('/admin/signing-keys')}&session_id=${sessionId}`
      ),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const html = await response.text();
    expect(html).toContain('Sign-in is not available right now. Try again in a moment.');
    const retry = `${webOrigin}/admin/signing-keys`;
    expect(html).toContain(`return_to=${encodeURIComponent(retry)}&amp;session_id=${sessionId}`);
  });

  it('returns to the validated admin URL instead of retrying a permanent store failure', async () => {
    const { deps } = fakeSignIn({
      readSession: async () => {
        throw new IdentityStoreError('permanent', {
          sqlState: '42P01',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      },
    });
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api');
    const returnTo = '/admin/signing-keys?view=revoked';
    const response = await handlePasskeyStepUpPage(
      pageRequest(`?return_to=${encodeURIComponent(returnTo)}&session_id=${crypto.randomUUID()}`),
      deps
    );

    expect(response.status).toBe(500);
    expect(response.headers.get('Retry-After')).toBeNull();
    const html = await response.text();
    expect(html).toContain(
      `href="${webOrigin}${returnTo}" class="back-link">Return to the admin page</a>`
    );
    expect(html).not.toContain(`href="${STEP_UP_PATH}?`);
  });

  it('refuses passkey options for a session the page did not name', async () => {
    const expectedSessionId = crypto.randomUUID();
    const { deps, calls } = fakeSignIn({
      createChallenge: async () => ({ outcome: 'session_mismatch' }),
    });
    const response = await handlePasskeyOptions(
      pageJson(
        '/signin/passkey/options',
        { ceremony: 'step_up', expectedSessionId },
        { cookie: COOKIE }
      ),
      deps
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'session_mismatch' });
    expect(calls.map(call => call.method)).toEqual(['createChallenge']);
    expect(calls[0].input[0]).toMatchObject({ ceremony: 'step_up', expectedSessionId });
  });

  it('answers a retryable options store failure with 503', async () => {
    const { deps } = fakeSignIn({
      createChallenge: async () => {
        throw new IdentityStoreError('retryable', {
          sqlState: '08006',
          constraint: undefined,
          table: undefined,
          systemCode: 'ECONNRESET',
        });
      },
    });
    const response = await handlePasskeyOptions(
      pageJson(
        '/signin/passkey/options',
        { ceremony: 'step_up', expectedSessionId: crypto.randomUUID() },
        { cookie: COOKIE }
      ),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
  });

  it('refuses passkey verification for a session the page did not name', async () => {
    const { deps, calls } = fakeSignIn({
      readAssertion: async () => ({ outcome: 'session_mismatch' }),
    });
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: randomCredential(), origin: ORIGIN })
    ).toString('base64url');
    const response = await handlePasskeyVerify(
      pageJson(
        '/signin/passkey/verify',
        {
          ceremony: 'step_up',
          expectedSessionId: crypto.randomUUID(),
          response: {
            id: 'AAAA',
            rawId: 'AAAA',
            type: 'public-key',
            clientExtensionResults: {},
            response: {
              clientDataJSON,
              authenticatorData: 'AAAA',
              signature: 'AAAA',
            },
          },
        },
        { cookie: COOKIE }
      ),
      deps
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'session_mismatch' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion']);
  });

  /** A step-up JSON call of the page, with the step-up context header when given. */
  function stepUpCall(path: string, body: unknown, context?: string): Request {
    const request = pageJson(path, body, { cookie: COOKIE });
    if (context !== undefined) request.headers.set('X-UTS-Step-Up-Context', context);
    return request;
  }

  it('B3-33: binds each staff scope purpose into the stored challenge hash', async () => {
    const stored = async (context?: string) => {
      const { deps, calls } = fakeSignIn({
        createChallenge: async () => ({ outcome: 'created', registration: null, passkeys: [] }),
      });
      const response = await handlePasskeyOptions(
        stepUpCall('/signin/passkey/options', { ceremony: 'step_up' }, context),
        deps
      );
      expect(response.status).toBe(200);
      const { options } = (await response.json()) as { options: { challenge: string } };
      const input = calls[0]?.input[0] as { challengeHash: Uint8Array };
      return { challenge: options.challenge, hash: Buffer.from(input.challengeHash) };
    };
    for (const purpose of [
      'staff:sts:secret-crud.manage',
      'staff:internal-read-proxy:staff.manage',
      'staff:uts:keys.revoke-kid',
    ] as const) {
      const staff = await stored(purpose);
      expect(staff.hash).toEqual(Buffer.from(await sha256(`${purpose}:${staff.challenge}`)));
    }
    for (const context of [undefined, 'device', 'staff', 'staff:unknown'] as const) {
      const generic = await stored(context);
      expect(generic.hash).toEqual(Buffer.from(await sha256(generic.challenge)));
    }
  });

  it('B3-33: verifies a staff step-up under its purpose-bound hash and forwards purpose to completion', async () => {
    const run = async (context?: string) => {
      const assertion = await passkeyAssertion();
      const challenge = (
        JSON.parse(
          Buffer.from(assertion.response.response.clientDataJSON, 'base64url').toString()
        ) as { challenge: string }
      ).challenge;
      const passkeyId = crypto.randomUUID();
      const { deps, calls } = fakeSignIn({
        readAssertion: async () => ({
          outcome: 'ok',
          passkeyId,
          accountId: 'account-1',
          publicKey: assertion.publicKey,
          signCount: 0n,
          userHandle: assertion.userHandle,
          transports: [],
          backupEligible: false,
        }),
        completeStepUp: async () => ({
          outcome: 'completed',
          stepUpId: crypto.randomUUID(),
          expiresAt: new Date('2026-12-22T12:10:00Z'),
          handleUpdated: false,
        }),
      });
      const response = await handlePasskeyVerify(
        stepUpCall('/signin/passkey/verify', { ...assertion.body, ceremony: 'step_up' }, context),
        deps
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: 'step_up_completed' });
      expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
      const readInput = calls[0]?.input[0] as { challengeHash: Uint8Array };
      const completeInput = calls[1]?.input[0] as { purpose: string };
      return {
        challenge,
        readHash: Buffer.from(readInput.challengeHash),
        purpose: completeInput.purpose,
      };
    };
    for (const purpose of [
      'staff:sts:secret-crud.manage',
      'staff:internal-read-proxy:staff.manage',
      'staff:uts:keys.revoke-kid',
    ] as const) {
      const completed = await run(purpose);
      expect(completed.readHash).toEqual(
        Buffer.from(await sha256(`${purpose}:${completed.challenge}`))
      );
      expect(completed.purpose).toBe(purpose);
    }
    for (const context of [undefined, 'staff', 'device', 'staff:unknown'] as const) {
      const completed = await run(context);
      expect(completed.readHash).toEqual(Buffer.from(await sha256(completed.challenge)));
      expect(completed.purpose).toBe('generic');
    }
  });

  it('B3-33: looks a staff verification up under its own purpose-bound hash', async () => {
    const lookedUp = async (context?: string) => {
      const { deps, calls } = fakeSignIn({
        readAssertion: async () => ({ outcome: 'unknown_challenge' }),
      });
      const challenge = randomCredential();
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN })
      ).toString('base64url');
      const response = await handlePasskeyVerify(
        stepUpCall(
          '/signin/passkey/verify',
          {
            ceremony: 'step_up',
            response: {
              id: 'AAAA',
              rawId: 'AAAA',
              type: 'public-key',
              clientExtensionResults: {},
              response: { clientDataJSON, authenticatorData: 'AAAA', signature: 'AAAA' },
            },
          },
          context
        ),
        deps
      );
      expect(response.status).toBe(400);
      expect(calls.map(call => call.method)).toEqual(['readAssertion']);
      const input = calls[0]?.input[0] as { challengeHash: Uint8Array };
      return { challenge, hash: Buffer.from(input.challengeHash) };
    };
    for (const purpose of [
      'staff:sts:secret-crud.manage',
      'staff:internal-read-proxy:staff.manage',
      'staff:uts:keys.revoke-kid',
    ] as const) {
      const staff = await lookedUp(purpose);
      expect(staff.hash).toEqual(Buffer.from(await sha256(`${purpose}:${staff.challenge}`)));
    }
    for (const context of [undefined, 'staff'] as const) {
      const generic = await lookedUp(context);
      expect(generic.hash).toEqual(Buffer.from(await sha256(generic.challenge)));
    }
  });
});
