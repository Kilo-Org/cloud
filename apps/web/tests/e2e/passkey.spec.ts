import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from '@chromatic-com/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import { utsEndPreparedResponseSchema } from '@/lib/auth/uts-end-contract';
import {
  PASSKEY_BROWSER_SESSION_CURRENT,
  PASSKEY_WEB_SIGN_IN_HEADER,
} from '@/lib/auth/passkey-browser-session';
import { createE2eUser, signInAs } from '../uts/session';

/**
 * Passkey enrollment and passkey authentication, end to end against the repo's own
 * dev server. A browser signs in at UTS, so here a passkey confirms the current browser session
 * or gives a native client its sign-in ticket.
 *
 * The authenticator is the browser's own platform authenticator: a CDP virtual
 * authenticator is installed on the page, so the proof needs no phone, no
 * security key, and no committed credential fixture. The enrollment code is
 * read from the local email outbox that the Playwright web server writes
 * (`LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST` in playwright.config.ts).
 */

const AUTHENTICATE_ROUTE = '/api/auth/passkey/authenticate';
const REGISTER_ROUTE = '/api/auth/passkey/register';
const PASSKEY_CODE_SUBJECT = 'Your Kilo code to add a passkey';
// The web server runs in apps/web and writes to the workspace root's outbox.
const OUTBOX_DIRECTORY = path.resolve(process.cwd(), '..', '..', 'dev', 'logs', 'emails');

/**
 * The code in the newest passkey enrollment email to `email` written at or
 * after `sentAfterMs`, or null while none has arrived.
 */
async function readEnrollmentCode(email: string, sentAfterMs: number): Promise<string | null> {
  const names = await readdir(OUTBOX_DIRECTORY).catch(() => []);
  const candidates = await Promise.all(
    names
      .filter(name => name.endsWith('.html'))
      .map(async name => {
        const file = path.join(OUTBOX_DIRECTORY, name);
        return { file, modifiedAt: (await stat(file)).mtimeMs };
      })
  );
  const recent = candidates
    .filter(candidate => candidate.modifiedAt >= sentAfterMs)
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
  for (const { file } of recent) {
    const html = await readFile(file, 'utf8');
    if (!html.includes(`Intended recipient: ${email}`) || !html.includes(PASSKEY_CODE_SUBJECT)) {
      continue;
    }
    const code = />\s*(\d{6})\s*<\/span>/.exec(html)?.[1];
    if (code) return code;
  }
  return null;
}

/** The browser's platform authenticator, provisioned with a resident passkey. */
async function installVirtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

/** The app's own two-step sign-out: a receipt for this session, then its commit. */
async function signOut(request: APIRequestContext, origin: string): Promise<void> {
  const prepared = await request.post('/api/auth/uts/end', {
    headers: { origin },
    data: { action: 'prepare', revokeAllBrowsers: false },
  });
  expect(prepared.status()).toBe(200);
  const { receipt } = utsEndPreparedResponseSchema.parse(await prepared.json());
  const committed = await request.post('/api/auth/uts/end', {
    headers: { origin },
    data: { action: 'commit', receipt },
  });
  expect(await committed.json()).toEqual({ status: 'ended' });
}

type AuthenticationOptions = {
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
};

/** Signs `options` with the page's passkey: the JSON of `navigator.credentials.get()`. */
async function signAssertion(page: Page, options: PublicKeyCredentialRequestOptionsJSON) {
  return page.evaluate(async optionsJson => {
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(optionsJson),
    });
    return (credential as PublicKeyCredential).toJSON();
  }, options);
}

test('authenticate with a passkey, and refuse a replayed or wrong challenge', async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  if (!baseURL) throw new Error('Playwright baseURL is required');
  // This test signs out, which ends the session at UTS, so it never uses the shared one.
  const testEmail = await createE2eUser('test-e2e-passkey');
  await signInAs(page.context(), testEmail);
  await installVirtualAuthenticator(page);

  // (1) Add a passkey from Connected Accounts and show the row.
  await page.goto('/connected-accounts');
  await expect(page.getByText('No passkeys yet')).toBeVisible();

  // The registration boundary refuses a body that is not a WebAuthn attestation
  // as a bad request: it names a credential but no attestation object, so no
  // ceremony runs and nothing is stored.
  const malformedAttestation = await page.request.post(REGISTER_ROUTE, {
    headers: { origin: baseURL },
    data: {
      action: 'verify',
      challengeId: '11111111-1111-4111-8111-111111111111',
      response: { id: 'credential-1', rawId: 'credential-1', type: 'public-key', response: {} },
    },
  });
  expect(malformedAttestation.status()).toBe(400);

  // Adding a passkey takes a code emailed to the account.
  const sentAfter = Date.now() - 1000;
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a passkey' });
  await expect(dialog.getByText(`We sent a 6-digit code to ${testEmail}`)).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() => readEnrollmentCode(testEmail, sentAfter), { timeout: 30_000 })
    .not.toBeNull();
  const code = await readEnrollmentCode(testEmail, sentAfter);
  if (!code) throw new Error('the enrollment code email was not captured');
  await page.screenshot({ path: testInfo.outputPath('passkey-code-step.png'), fullPage: true });
  await dialog.getByLabel('Code').fill(code);
  await dialog.getByRole('button', { name: 'Add passkey' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  const rows = page.getByRole('list', { name: 'Your passkeys' }).getByRole('listitem');
  await expect(rows).toHaveCount(1, { timeout: 30_000 });
  await expect(rows.first()).toContainText('Added');
  await page.screenshot({ path: testInfo.outputPath('passkey-row.png'), fullPage: true });

  // (2) A signed-in browser confirms its current session, and gets no ticket.
  const authenticateInBrowser = (data: unknown) =>
    page.request.post(AUTHENTICATE_ROUTE, {
      headers: { origin: baseURL, [PASSKEY_WEB_SIGN_IN_HEADER]: '1' },
      data,
    });
  const browserOptions = await authenticateInBrowser({ action: 'options' });
  expect(browserOptions.status()).toBe(200);
  const browserChallenge = (await browserOptions.json()) as AuthenticationOptions;
  const confirmed = await authenticateInBrowser({
    action: 'verify',
    challengeId: browserChallenge.challengeId,
    response: await signAssertion(page, browserChallenge.options),
  });
  expect(confirmed.status()).toBe(200);
  const { receipt, ...confirmation } = (await confirmed.json()) as { receipt: string };
  expect(confirmation).toEqual({ outcome: PASSKEY_BROWSER_SESSION_CURRENT });
  const continued = await authenticateInBrowser({ action: 'continue', receipt });
  expect(await continued.json()).toEqual({ outcome: PASSKEY_BROWSER_SESSION_CURRENT });
  expect((await authenticateInBrowser({ action: 'continue', receipt })).status()).toBe(409);

  // (3) A native client, which has no cookies, gets a ticket. The same assertion is usable
  // exactly once, and an assertion signed for another challenge is refused.
  const native = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  try {
    const authenticate = (data: unknown) => native.post(AUTHENTICATE_ROUTE, { data });
    const nativeOptions = async () => {
      const response = await authenticate({ action: 'options' });
      expect(response.status()).toBe(200);
      return (await response.json()) as AuthenticationOptions;
    };
    const { challengeId, options } = await nativeOptions();
    const response = await signAssertion(page, options);
    const captured = { action: 'verify', challengeId, response };
    const verified = await authenticate(captured);
    expect(verified.status()).toBe(200);
    expect(await verified.json()).toEqual({ ticket: expect.any(String) });
    expect((await authenticate(captured)).status()).toBe(401);
    expect((await authenticate(captured)).status()).toBe(401);

    // The same well-formed assertion, signed for the previous challenge.
    const next = await nativeOptions();
    const wrongChallenge = await authenticate({ ...captured, challengeId: next.challengeId });
    expect(wrongChallenge.status()).toBe(401);

    // A body that is not a WebAuthn assertion is a bad request, not a refusal.
    // The inner response alone has no credential id, so it never reaches the
    // verifier.
    const malformed = await authenticate({
      action: 'verify',
      challengeId: next.challengeId,
      response: response.response,
    });
    expect(malformed.status()).toBe(400);
  } finally {
    await native.dispose();
  }

  // (4) After sign-out the browser has no session for a passkey to confirm.
  expect((await page.request.get('/api/auth/uts/session')).status()).toBe(200);
  await signOut(page.request, baseURL);
  expect((await page.request.get('/api/auth/uts/session')).status()).toBe(401);
  const signedOut = await authenticateInBrowser({ action: 'options' });
  expect(signedOut.status()).toBe(409);
  expect(await signedOut.json()).toEqual({ error: 'browser_session_ended' });
});

test('refuse a passkey enrollment without an emailed code', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('Playwright baseURL is required');
  await page.goto('/connected-accounts');

  const options = await page.request.post(REGISTER_ROUTE, {
    headers: { origin: baseURL },
    data: { action: 'options' },
  });
  expect(options.status()).toBe(401);
  expect(await options.json()).toEqual({ error: 'EMAIL_CODE_REQUIRED' });
});
