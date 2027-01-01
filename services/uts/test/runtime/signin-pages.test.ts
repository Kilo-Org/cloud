import { describe, expect, it, vi } from 'vitest';
import { UTS_SIGN_IN_PROVIDERS } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { type SignInMethods, lazyImportRefusal, signInChoices } from '../../src/signin/flows';
import { LAST_METHOD_COOKIE, lastMethodCookie, lastMethodOf } from '../../src/signin/last-method';
import { EMAIL_CODE_DIGITS, newCode } from '../../src/signin/email/codes';
import { codeEntryPage } from '../../src/signin/email/routes';
import {
  cliOrgSsoPage,
  confirmAppPage,
  consentPage,
  deviceApprovalPage,
  deviceCodeEntryPage,
  deviceMessagePage,
  emailCheckPage,
  emailLinkLandingPage,
  ipv6LoopbackRedirectPage,
  messagePage,
  passkeyStepUpPage,
  passkeysPage,
  signInPage,
  signUpCardPage,
  signUpStepUpPage,
  type SignInChoices,
  unavailablePage,
} from '../../src/signin/pages';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { PendingDevice } from '../../src/signin/store';
import { type FlatSettings, signInInput } from '../secrets-support';
import { SIGNIN_SCRIPT_URL } from '../../src/signin/script';
import { SIGNIN_NOSCRIPT_STYLE_URL, SIGNIN_STYLE_URL, signInStyle } from '../../src/signin/style';
import { config } from './test-env';

const RP_ID = 'app.kilo.ai';
const PASSKEY_CONNECT = "connect-src 'self' https://app.kilo.ai/.well-known/webauthn;";
const APPROVAL_SESSION = 'a'.repeat(43);

const device: PendingDevice = {
  deviceCodeId: '7c1e7f1e-6a4e-4d4e-9c1e-000000000001',
  accountId: 'oauth/page-user',
  accountEmail: 'user@example.test',
  clientId: 'kilo-cli',
  scopes: ['gateway:models.read'],
  createdAt: new Date('2026-11-26T10:00:00Z'),
  expiresAt: new Date('2026-11-26T10:10:00Z'),
  userAgent: null,
  country: null,
  city: null,
  recent: true,
  sso: false,
  hasPasskey: true,
  hasFreshStepUp: false,
  sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
};

const RECORDING_EMAIL = { turnstileSiteKey: null };

function choices(
  methods: { email: SignInChoices['email'] },
  clientOrigin: string | null = null
): SignInChoices {
  return {
    returnTo: '/signin/done',
    clientOrigin,
    rpId: RP_ID,
    providers: [],
    otherProviders: [],
    email: methods.email,
    sso: false,
    device: null,
    lastUsed: null,
  };
}

/** The sign-in page's whole policy, with `formAction` as its `form-action` sources. */
function signInPolicy(formAction: string): string {
  return `default-src 'none'; script-src 'self'; ${PASSKEY_CONNECT} img-src 'self'; style-src 'self'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

describe('email code format', () => {
  it('derives code generation and the entry form from one digit length', async () => {
    const digits = EMAIL_CODE_DIGITS;
    expect(digits).toBe(6);
    expect(newCode()).toMatch(new RegExp(`^\\d{${digits}}$`));
    const html = await codeEntryPage('user@example.test', true, null, null).text();
    expect(html).toContain(`pattern="[\\s\\-]*(?:[0-9][\\s\\-]*){${digits}}"`);
    expect(html).toContain(`maxlength="${digits * 2}"`);
  });
});

describe('sign-in page policy', () => {
  it('lets the passkey pages reach the relying party well-known URL, and nothing else on its host', () => {
    for (const response of [
      signInPage(choices({ email: RECORDING_EMAIL })),
      passkeysPage(RP_ID),
      deviceApprovalPage('ABCD-EFGH', 'link', 'Kilo', device, RP_ID, APPROVAL_SESSION, false),
      deviceApprovalPage('ABCD-EFGH', 'typed', 'Kilo', device, RP_ID, APPROVAL_SESSION, false),
    ]) {
      const policy = response.headers.get('Content-Security-Policy');
      expect(policy).toContain(PASSKEY_CONNECT);
      expect(policy).toContain("default-src 'none'; script-src 'self';");
      expect(policy).toContain("form-action 'self';");
      expect(response.headers.get('Permissions-Policy')).toBeNull();
    }
  });

  it('keeps connect-src to the issuer on pages that run no passkey ceremony', () => {
    for (const response of [
      deviceCodeEntryPage(null, null),
      messagePage('Signed in', 'You are signed in.', 200, null),
      confirmAppPage({ appName: 'Kilo', redirectUri: 'com.kilocode.kiloapp:/oauth/callback' }),
    ]) {
      expect(response.headers.get('Content-Security-Policy')).toContain("connect-src 'self';");
    }
  });

  it('gives the confirm page its app scheme in form-action and no relying-party entry', () => {
    const policy = confirmAppPage({
      appName: 'Kilo',
      redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
    }).headers.get('Content-Security-Policy');
    expect(policy).toContain("form-action 'self' com.kilocode.kiloapp:;");
    expect(policy).not.toContain('well-known');
  });

  it('shows the organization the grant binds even without a selected-organization preflight', async () => {
    const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const html = await confirmAppPage({
      appName: 'Kilo',
      redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
      organizationId: orgId,
    }).text();
    expect(html).toContain(`Organization: <code>${orgId}</code>`);
    const personal = await confirmAppPage({
      appName: 'Kilo',
      redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
    }).text();
    expect(personal).not.toContain('Organization:');
  });

  it('lets Cloudflare Turnstile run only on a sign-in page whose email form carries the widget', async () => {
    const response = signInPage(choices({ email: { turnstileSiteKey: '0x4AAAAAAA-test_key' } }));
    const policy = response.headers.get('Content-Security-Policy');
    expect(policy).toContain(
      "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com;"
    );
    const html = await response.text();
    // `defer` alone: the page script runs first, and its `onload` callback renders the widget
    // itself, at the width of the card.
    expect(html).toContain(
      `<script src="${SIGNIN_SCRIPT_URL}" defer></script>\n<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=utsTurnstileReady" defer></script>`
    );
    expect(html).toContain(
      '<div class="cf-turnstile" data-sitekey="0x4AAAAAAA-test_key" data-action="email-sign-in" data-response-field-name="cf-turnstile-response" data-theme="dark" data-size="flexible" data-appearance="interaction-only"></div>'
    );
    for (const page of [
      signInPage(choices({ email: RECORDING_EMAIL })),
      signInPage(choices({ email: null })),
    ]) {
      expect(page.headers.get('Content-Security-Policy')).not.toContain(
        'challenges.cloudflare.com'
      );
      expect(await page.text()).not.toContain('cf-turnstile');
    }
  });

  it("names only the request's registered client origin beside 'self' in form-action, and changes no other directive", () => {
    const withClient = signInPage(choices({ email: RECORDING_EMAIL }, 'https://app.kilo.ai'));
    expect(withClient.headers.get('Content-Security-Policy')).toBe(
      signInPolicy("'self' https://app.kilo.ai")
    );
    const withoutClient = signInPage(choices({ email: RECORDING_EMAIL }));
    expect(withoutClient.headers.get('Content-Security-Policy')).toBe(signInPolicy("'self'"));
  });
});

describe('passkey fallback markup', () => {
  it('names the relying party for the script and keeps the unavailable notice hidden', async () => {
    const html = await signInPage(choices({ email: RECORDING_EMAIL })).text();
    expect(html).toContain('<body data-page="sign-in" data-rp-id="app.kilo.ai">');
    expect(html).toContain(
      '<p id="passkey-unavailable" class="notice notice-warning" role="alert" hidden>This browser cannot use a Kilo passkey on this page. Sign in another way below.</p>'
    );
    expect(html).toContain('<div class="stack" data-passkey>');
  });

  it('gives the passkey button the page’s selector-free return path', async () => {
    const html = await signInPage({
      ...choices({ email: RECORDING_EMAIL }),
      returnTo: '/authorize?client_id=kilo-web&connection_id=conn_1',
    }).text();
    // A completed passkey sign-in navigates here as a GET: the request without the connection hint
    // or the picker's explicit choice, so it is approved instead of showing the picker again.
    expect(html).toContain(
      'id="passkey-sign-in" data-return-to="/authorize?client_id=kilo-web&amp;connection_id=conn_1"'
    );
  });

  it('tells a sign-in page without other methods to change the browser', async () => {
    const html = await signInPage(choices({ email: null })).text();
    expect(html).toContain('Update the browser or use another one.</p>');
  });

  it('marks the passkey-only controls of the add and approve pages', async () => {
    const passkeys = await passkeysPage(RP_ID).text();
    expect(passkeys).toContain('This browser cannot add a passkey for your Kilo account');
    expect(passkeys).toMatch(
      /<div class="stack" data-passkey>\n<div class="field">\n<label for="passkey-name">/
    );
    const link = await deviceApprovalPage(
      'ABCD-EFGH',
      'link',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(link).toContain(
      '<button type="button" id="device-approve" data-passkey>Approve</button>'
    );
    expect(link).toContain('cannot approve a code that came in a link');
    const typed = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(typed).toContain('<button type="button" id="device-approve">Approve</button>');
    expect(typed).toContain('more than 10 minutes ago');
  });

  it('adds no relying party or notice to other pages', async () => {
    const html = await deviceCodeEntryPage(null, null).text();
    expect(html).not.toContain('data-rp-id');
    expect(html).not.toContain('passkey-unavailable');
  });
});

describe('device code entry markup', () => {
  it('renders eight hidden code boxes beside the plain field', async () => {
    const html = await deviceCodeEntryPage(null, null).text();
    expect(html).toContain('data-page="device-entry"');
    expect(html).toContain('name="user_code" value=""');
    expect(html).toContain('required>');
    expect(html).toContain(
      '<div class="code-slots" id="user-code-slots" role="group" aria-labelledby="user-code-label" hidden>'
    );
    for (let character = 1; character <= 8; character += 1) {
      expect(html).toContain(`id="user-code-${character}"`);
    }
    expect(html).toContain('<span class="code-dash" aria-hidden="true">-</span>');
    expect(html).not.toContain('aria-invalid="true"');
  });

  it('marks every box, and the plain field, with the retry error', async () => {
    const html = await deviceCodeEntryPage('That code is unknown or has expired.', null).text();
    expect(html).toContain('data-page="device-retry"');
    expect(html).toContain('id="device-code-error"');
    // Eight boxes and the plain field the script replaces them with.
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(9);
    expect(html.match(/aria-describedby="device-code-error"/g)).toHaveLength(9);
  });
});

describe('passkey SSO notice markup', () => {
  it('keeps the notice hidden at the top of the card', async () => {
    const html = await signInPage({ ...choices({ email: RECORDING_EMAIL }), sso: true }).text();
    expect(html).toContain(
      '<div class="notice notice-error stack" id="passkey-sso-notice" role="alert" hidden>'
    );
    expect(html).toContain('<p><strong>Your organization requires single sign-on.</strong></p>');
    expect(html).toContain('<p id="passkey-sso-body">');
    // Below the title and the passkey fallback notice, above the card's sign-in methods.
    expect(html.indexOf('id="passkey-sso-notice"')).toBeGreaterThan(
      html.indexOf('id="passkey-unavailable"')
    );
    expect(html.indexOf('id="passkey-sso-notice"')).toBeLessThan(
      html.indexOf('id="passkey-sign-in"')
    );
  });

  it('offers the SSO action only on a page that can start SSO', async () => {
    // A page with an address form and SSO, and an SSO-only page, both start SSO from the field.
    for (const response of [
      signInPage({ ...choices({ email: RECORDING_EMAIL }), sso: true }),
      signInPage({ ...choices({ email: null }), sso: true }),
    ]) {
      expect(await response.text()).toContain(
        '<button type="button" id="passkey-sso-continue">Continue with SSO</button>'
      );
    }
    // An email-only page and a page without an address form cannot start SSO: no action.
    for (const response of [
      signInPage(choices({ email: RECORDING_EMAIL })),
      signInPage(choices({ email: null })),
    ]) {
      const html = await response.text();
      expect(html).toContain('id="passkey-sso-notice"');
      expect(html).toContain('Your organization requires single sign-on.');
      expect(html).not.toContain('passkey-sso-continue');
    }
  });
});

describe('device sign-in markup', () => {
  it('labels a first-party code with no bound organization as a personal account', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(html).toContain(
      '<dt>Organization</dt><dd id="device-organization">Personal account</dd>'
    );
    expect(html).toContain('id="device-approve"');
  });

  it('shows the organization a first-party code is bound to and offers Approve', async () => {
    const organization = {
      id: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      name: 'Acme <Org> & Co',
      member: true,
      roleDenied: false,
      ssoRequired: false,
      eligible: true,
      ssoAvailable: false,
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false,
      undefined,
      undefined,
      organization
    ).text();
    expect(html).toContain('<dt>Organization</dt>');
    expect(html).toContain(
      'Acme &lt;Org&gt; &amp; Co <code>3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b</code>'
    );
    expect(html).toContain('id="device-approve"');
    expect(html).not.toContain('id="device-no-first-party-organization"');
  });

  it('offers the organization SSO when a required SSO is unsatisfied', async () => {
    const organization = {
      id: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      name: null,
      member: true,
      roleDenied: false,
      ssoRequired: true,
      eligible: false,
      ssoAvailable: true,
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false,
      undefined,
      undefined,
      organization
    ).text();
    expect(html).toContain(
      '<p class="notice notice-warning" id="device-no-first-party-organization">Approving this device asks for your organization&#39;s single sign-on. Continue with your organization to return and approve this device.</p>'
    );
    expect(html).toContain(
      `<form method="post" action="/device" id="device-organization-sso-form">\n<input type="hidden" name="user_code" value="ABCD-EFGH">\n<input type="hidden" name="approval_session" value="${APPROVAL_SESSION}">\n<input type="hidden" name="sso_org" value="1">\n<input type="hidden" name="approval_binding" value="">\n<button type="submit" id="device-organization-sso">Continue with SSO</button>\n</form>`
    );
    expect(html).not.toContain('id="device-approve"');
    expect(html).not.toContain('id="device-no-passkey-notice"');
  });

  it('refuses an organization the account does not belong to without an SSO recovery', async () => {
    const organization = {
      id: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      name: null,
      member: false,
      roleDenied: false,
      ssoRequired: false,
      eligible: false,
      ssoAvailable: false,
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false,
      undefined,
      undefined,
      organization
    ).text();
    expect(html).toContain(
      'Your account is not a member of this organization. Deny this request, or sign in with another account.'
    );
    expect(html).not.toContain('device-organization-sso-form');
    expect(html).not.toContain('id="device-approve"');
    expect(html).toContain('id="device-deny"');
  });

  it('names a role that cannot approve and offers no SSO recovery', async () => {
    const organization = {
      id: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      name: null,
      member: true,
      roleDenied: true,
      ssoRequired: true,
      eligible: false,
      ssoAvailable: false,
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false,
      undefined,
      undefined,
      organization
    ).text();
    expect(html).toContain(
      'Your role in this organization cannot approve the requested access. Deny this request, or ask an organization owner to change your role.'
    );
    expect(html).not.toContain('device-organization-sso-form');
    expect(html).not.toContain('id="device-approve"');
  });

  it('escapes the signed-in account email as text', async () => {
    const accountEmail = `<b>&"'@example.test`;
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, accountEmail },
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(html).toContain('Signed in as <strong>&lt;b&gt;&amp;&quot;&#39;@example.test</strong>');
    expect(html).not.toContain(accountEmail);
  });

  it('escapes the account address only once in the no-passkey notice', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, accountEmail: "o'reilly&co@corp.example", recent: false, hasPasskey: false },
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(html).toContain(
      'Sign in again as o&#39;reilly&amp;co@corp.example, then type the code from your device.'
    );
    expect(html).not.toContain('o&amp;#39;reilly');
  });

  it('renders the no-passkey notice hidden for a session that can approve', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'link',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    // The notice is in the page for the script's reactive fallback, and adds nothing to the card
    // while the session can approve.
    expect(html).toContain(
      '<div class="notice notice-error stack" id="device-no-passkey-notice" role="alert" data-account-email="user@example.test" hidden>'
    );
    expect(html).toContain('<p><strong>This account has no passkey.</strong></p>');
    expect(html).toContain('data-session-id="9f0a1f5e-6f5e-4f5e-8f5e-000000000001"');
    expect(html).toContain(
      '<p id="device-no-passkey-body">Approving a link for user@example.test requires a passkey. Type the code from your device instead.</p>'
    );
    expect(html).toContain(
      '<a class="button" id="device-no-passkey-type-code" href="/device">Type the code instead</a>'
    );
    expect(html).not.toContain('device-no-passkey-sso-form');
    expect(html).toContain(
      '<form method="post" action="/device/sign-out" id="device-no-passkey-sign-in-form" hidden>'
    );
    expect(html).toContain('id="device-link-notice"');
    expect(html).toContain('id="device-approve"');
    // The notice sits right below the title, above the page's warning.
    expect(html.indexOf('id="device-no-passkey-notice"')).toBeGreaterThan(
      html.indexOf('id="page-title"')
    );
    expect(html.indexOf('id="device-no-passkey-notice"')).toBeLessThan(
      html.indexOf('Only approve')
    );
  });

  it('offers typing the code instead on a fresh link page without a passkey', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'link',
      'Kilo',
      { ...device, recent: true, hasPasskey: false },
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(html).toContain(
      '<div class="notice notice-error stack" id="device-no-passkey-notice" role="alert" data-account-email="user@example.test">'
    );
    expect(html).toContain(
      '<p id="device-no-passkey-body">Approving a link for user@example.test requires a passkey. Type the code from your device instead.</p>'
    );
    expect(html).toContain(
      '<a class="button" id="device-no-passkey-type-code" href="/device">Type the code instead</a>'
    );
    expect(html).toContain(
      '<form method="post" action="/device/sign-out" id="device-no-passkey-sign-in-form" hidden>'
    );
    // No Approve to press, so no passkey ceremony and no second banner; Deny and sign-out stay.
    expect(html).not.toContain('id="device-approve"');
    expect(html).not.toContain('id="device-link-notice"');
    expect(html).not.toContain('id="passkey-unavailable"');
    expect(html).not.toContain('data-rp-id');
    expect(html).toContain('id="device-deny"');
    expect(html).toContain('id="device-sign-out"');
    expect(html).toContain('Denying a device needs JavaScript.');
  });

  it('offers SSO where it is configured, for a stale session without a passkey', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, recent: false, sso: true, hasPasskey: false },
      RP_ID,
      APPROVAL_SESSION,
      true
    ).text();
    expect(html).toContain(
      '<p id="device-no-passkey-body">Approving requires a passkey or a recent sign-in. Continue with SSO for user@example.test, then type the code from your device.</p>'
    );
    expect(html).toContain(
      `<form method="post" action="/signin/sso/start" id="device-no-passkey-sso-form">\n<input type="hidden" name="email" value="user@example.test">\n<input type="hidden" name="return_to" value="/device">\n<input type="hidden" name="approval_session" value="${APPROVAL_SESSION}">\n<button type="submit" id="device-no-passkey-sso">Continue with SSO</button>\n</form>`
    );
    expect(html).toContain(
      '<a class="button" id="device-no-passkey-type-code" href="/device" hidden>Type the code instead</a>'
    );
    expect(html).toContain('id="device-no-passkey-sign-in-form" hidden');
    expect(html).not.toContain('id="device-approve"');
  });

  it('offers a new sign-in when SSO is off or the session never used it', async () => {
    for (const [sso, ssoAvailable] of [
      [true, false],
      [false, true],
    ] as const) {
      const html = await deviceApprovalPage(
        'ABCD-EFGH',
        'typed',
        'Kilo',
        { ...device, recent: false, sso, hasPasskey: false },
        RP_ID,
        APPROVAL_SESSION,
        ssoAvailable
      ).text();
      expect(html).toContain(
        '<p id="device-no-passkey-body">Approving requires a passkey or a recent sign-in. Sign in again as user@example.test, then type the code from your device.</p>'
      );
      expect(html).toContain(
        `<form method="post" action="/device/sign-out" id="device-no-passkey-sign-in-form">\n<input type="hidden" name="approval_session" value="${APPROVAL_SESSION}">\n<button type="submit" id="device-no-passkey-sign-in">Sign in again</button>\n</form>`
      );
      expect(html).not.toContain('device-no-passkey-sso-form');
      expect(html).not.toContain('id="device-approve"');
    }
  });

  it('offers Approve to a session that holds the fresh gate step-up', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, recent: false, hasPasskey: false, hasFreshStepUp: true },
      RP_ID,
      APPROVAL_SESSION,
      false
    ).text();
    expect(html).toContain('id="device-approve"');
    expect(html).toContain(
      'id="device-no-passkey-notice" role="alert" data-account-email="user@example.test" hidden'
    );
    expect(html).not.toContain('Denying a device needs JavaScript.');
  });

  it('shows a third-party access read-only when the session cannot approve', async () => {
    const request = {
      ...device,
      recent: false,
      hasPasskey: false,
      scopes: ['kilo-mcp:catalog.read'],
    };
    const thirdParty = {
      deviceCodeId: 'device-code',
      page: 'p'.repeat(43),
      deny: 'd'.repeat(43),
      personal: 'e'.repeat(43),
      organizations: new Map<string, string>(),
      lines: [{ scope: 'kilo-mcp:catalog.read', text: 'Read the catalog' }],
      picker: { organizations: [], selected: null, allowPersonal: true },
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Example',
      request,
      RP_ID,
      APPROVAL_SESSION,
      false,
      thirdParty
    ).text();
    // No Approve, so no scope boxes and no organization picker: only what Deny needs.
    expect(html).toContain(
      '<dt>Access</dt><dd><ul><li><code>kilo-mcp:catalog.read</code></li></ul></dd>'
    );
    expect(html).not.toContain('name="consent"');
    expect(html).not.toContain('id="consent-organization"');
    expect(html).toContain(
      '<div id="device-consent" data-device-code-id="device-code" data-page-binding="ppp'
    );
    expect(html).toContain('data-denial-binding="dddd');
    expect(html).not.toContain('data-personal-binding');
    expect(html).not.toContain('id="device-approve"');
    expect(html).toContain('id="device-deny"');
    expect(html).toContain('id="device-no-passkey-notice"');
  });

  it('never shows the no-passkey notice for an organization-only request it refuses', async () => {
    const request = {
      ...device,
      clientId: 'https://client.example.com/oauth/client.json',
      scopes: ['kilo-mcp:catalog.read'],
      recent: false,
      hasPasskey: false,
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Example',
      request,
      RP_ID,
      APPROVAL_SESSION,
      false,
      {
        deviceCodeId: 'device-code',
        page: 'p'.repeat(43),
        deny: 'd'.repeat(43),
        personal: undefined,
        organizations: new Map<string, string>(),
        lines: [{ scope: 'kilo-mcp:catalog.read', text: 'Read the catalog' }],
        picker: { organizations: [], selected: null, allowPersonal: false },
      }
    ).text();
    expect(html).not.toContain('device-no-passkey-notice');
    expect(html).toContain('id="device-no-organization"');
    expect(html).not.toContain('id="device-approve"');
  });

  it("gives only the device page's email form the tab's code field, and returns to /device", async () => {
    const device = await signInPage({
      ...choices({ email: RECORDING_EMAIL }),
      returnTo: '/device',
      device: { handoff: 'BCDF-GHJK' },
    }).text();
    expect(device).toContain(
      '<input type="hidden" name="return_to" value="/device">\n<input type="hidden" id="email-device-code" name="device_code" value="">'
    );
    expect(device).toContain('<div id="device-code-handoff" data-code="BCDF-GHJK" hidden></div>');
    const other = await signInPage(choices({ email: RECORDING_EMAIL })).text();
    expect(other).not.toContain('device_code');
    expect(other).not.toContain('device-code-handoff');
  });

  it('refuses an organization-only device request with no eligible organization', async () => {
    const request = {
      ...device,
      clientId: 'https://client.example.com/oauth/client.json',
      scopes: ['kilo-mcp:catalog.read'],
    };
    const thirdParty = {
      deviceCodeId: 'device-code',
      page: 'p'.repeat(43),
      deny: 'd'.repeat(43),
      personal: undefined,
      organizations: new Map<string, string>(),
      lines: [{ scope: 'kilo-mcp:catalog.read', text: 'Read the catalog' }],
      picker: { organizations: [], selected: null, allowPersonal: false },
    };
    const refused = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Example',
      request,
      RP_ID,
      APPROVAL_SESSION,
      false,
      thirdParty
    ).text();
    expect(refused).toContain('Your account has no organization this app can use.');
    expect(refused).not.toContain('id="device-approve"');
    expect(refused).not.toContain('id="consent-organization"');
    expect(refused).not.toContain('name="consent"');
    // Deny still needs the page's denial binding.
    expect(refused).toContain('data-denial-binding="dddd');
    expect(refused).toContain('id="device-deny"');
    expect(refused).toContain('id="device-sign-out"');
    expect(refused).toContain('kilo-mcp:catalog.read');
    // A request that allows a personal account still offers Approve.
    expect(
      await deviceApprovalPage(
        'ABCD-EFGH',
        'typed',
        'Example',
        request,
        RP_ID,
        APPROVAL_SESSION,
        false,
        {
          ...thirdParty,
          picker: { ...thirdParty.picker, allowPersonal: true },
        }
      ).text()
    ).toContain('id="device-approve"');
  });
});

/** Every provider configured, with synthetic values. */
const EVERY_PROVIDER: FlatSettings = {
  SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
  SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
  SIGNIN_OPENAI_CLIENT_ID: 'openai-client',
  SIGNIN_OPENAI_CLIENT_SECRET: 'openai-secret',
  SIGNIN_ANACONDA_CLIENT_ID: 'anaconda-client',
  SIGNIN_ANACONDA_CLIENT_SECRET: 'anaconda-secret',
  SIGNIN_GITHUB_CLIENT_ID: 'github-client',
  SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
  SIGNIN_GITLAB_CLIENT_ID: 'gitlab-client',
  SIGNIN_GITLAB_CLIENT_SECRET: 'gitlab-secret',
  SIGNIN_DISCORD_CLIENT_ID: 'discord-client',
  SIGNIN_DISCORD_CLIENT_SECRET: 'discord-secret',
  SIGNIN_LINKEDIN_CLIENT_ID: 'linkedin-client',
  SIGNIN_LINKEDIN_CLIENT_SECRET: 'linkedin-secret',
  SIGNIN_APPLE_CLIENT_ID: 'apple-client',
  SIGNIN_APPLE_TEAM_ID: 'TEAM',
  SIGNIN_APPLE_KEY_ID: 'KEY',
  SIGNIN_APPLE_PRIVATE_KEY: 'apple-key',
  SIGNIN_ANTHROPIC_CLIENT_ID: 'claude-client',
  SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE: 'audience',
  SIGNIN_ANTHROPIC_ASSERTION_ISSUER: 'issuer',
  SIGNIN_ANTHROPIC_ASSERTION_SUBJECT: 'subject',
  SIGNIN_ANTHROPIC_ASSERTION_KEY_ID: 'KEY',
  SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'claude-key',
};

/**
 * The page `signInChoices` builds from `vars` for a request with `cookie`, with the email sign-in
 * on and SSO as `vars` set it.
 */
async function configuredPage(vars: FlatSettings, cookie?: string): Promise<string> {
  const methods: SignInMethods = {
    config,
    settings: readSignInConfig(signInInput(vars), config),
    store: async () => {
      throw new Error('the sign-in page reads no store');
    },
    email: {
      status: 'on',
      hashKey: new Uint8Array(32),
      delivery: { kind: 'recording', mailer: async () => 'sent' },
    },
  };
  const request = new Request(`${config.endpoints.issuer}/signin/done`, {
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });
  return await signInPage(signInChoices(methods, request, '/signin/done')).text();
}

/** The labels of the provider tiles, in page order. */
const tileLabels = (html: string) =>
  [...html.matchAll(/href="\/signin\/oauth\/[^"]+">.*?<span>([^<]+)<\/span>/g)].map(
    match => match[1]
  );

const BADGE = ' <span class="badge">Last used</span>';
const SSO_ON: FlatSettings = {
  SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
  SIGNIN_WORKOS_API_KEY: 'sk_test',
};

describe('sign-in page tiles', () => {
  it('puts Anaconda, Google, GitHub, ChatGPT and Claude first, and the rest under Other', async () => {
    const html = await configuredPage(EVERY_PROVIDER);
    expect(html).toContain('<div class="provider-views" id="provider-views" data-view="main">');
    expect(html).not.toContain('<details');
    const [, afterMain] = html.split(
      '<div class="provider-view provider-view-main" id="provider-view-main">'
    );
    const [main, other] = afterMain.split(
      '<div class="provider-view provider-view-other" id="provider-view-other">'
    );
    expect(tileLabels(main)).toEqual([
      'Continue with Anaconda',
      'Continue with Google',
      'Continue with GitHub',
      'Continue with ChatGPT',
      'Continue with Claude',
    ]);
    expect(tileLabels(other.split('</div>')[0])).toEqual([
      'Continue with Apple',
      'Continue with GitLab',
      'Continue with Discord',
      'Continue with LinkedIn',
    ]);
    // Each tile still starts its own provider flow, returning to the page's request.
    for (const provider of ['anaconda', 'google', 'github', 'openai', 'anthropic']) {
      expect(main).toContain(`href="/signin/oauth/${provider}/start?return_to=%2Fsignin%2Fdone"`);
    }
    for (const provider of ['apple', 'gitlab', 'discord', 'linkedin']) {
      expect(other).toContain(`href="/signin/oauth/${provider}/start?return_to=%2Fsignin%2Fdone"`);
    }
  });

  it('shows only configured providers, and no switcher without both lists', async () => {
    const some = await configuredPage({
      SIGNIN_GITHUB_CLIENT_ID: 'github-client',
      SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
      SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
      SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
    });
    expect(tileLabels(some)).toEqual(['Continue with Google', 'Continue with GitHub']);
    expect(some).not.toContain('id="provider-views"');
    const otherOnly = await configuredPage({
      SIGNIN_DISCORD_CLIENT_ID: 'discord-client',
      SIGNIN_DISCORD_CLIENT_SECRET: 'discord-secret',
    });
    expect(tileLabels(otherOnly)).toEqual(['Continue with Discord']);
    expect(otherOnly).not.toContain('id="provider-views"');
    expect(await configuredPage({})).not.toContain('class="providers"');
  });

  it('has one address field that posts to the email start while SSO is on too', async () => {
    const html = await configuredPage({
      SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
      SIGNIN_WORKOS_API_KEY: 'sk_test',
    });
    expect(html.match(/type="email"/g)).toHaveLength(1);
    expect(html).toContain('<form method="post" action="/signin/email/start" id="email-form">');
    expect(html).not.toContain('/signin/sso/start');
    expect(html).toContain('aria-describedby="email-sso-note"');
    expect(html).toContain('<p class="hint" id="email-sso-note">');
    const ssoOnly = await signInPage({ ...choices({ email: null }), sso: true }).text();
    expect(ssoOnly.match(/type="email"/g)).toHaveLength(1);
    expect(ssoOnly).toContain('<form method="post" action="/signin/sso/start" id="sso-form">');
    expect(ssoOnly).not.toContain('email-sso-note');
  });

  it('puts the address form first for a Web SSO hint', async () => {
    const html = await signInPage({
      ...choices({ email: RECORDING_EMAIL }),
      providers: [{ provider: 'google', name: 'Google' }],
      sso: true,
      ssoHint: { domain: 'corp.example' },
    }).text();
    expect(html.indexOf('id="email-form"')).toBeLessThan(html.indexOf('Continue with Google'));
    expect(html).toContain('placeholder="you@corp.example"');
  });

  it('keeps the marks decorative, the switcher accessible, and every field labelled', async () => {
    const html = await configuredPage({
      ...EVERY_PROVIDER,
      SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
      SIGNIN_WORKOS_API_KEY: 'sk_test',
    });
    const marks = html.match(/<svg\b[^>]*>/g) ?? [];
    // The Kilo brand mark, nine providers, two chevrons, the SSO note, the email and the passkey.
    expect(marks).toHaveLength(15);
    for (const mark of marks) expect(mark).toMatch(/ aria-hidden="true" focusable="false"/);
    // The page's style-src 'self' would block an inline style; the marks use attributes only.
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).toContain(
      'd="M0,0v100h100V0H0ZM92.5925926,92.5925926H7.4074074V7.4074074h85.1851852v85.1851852ZM61.1111044'
    );
    expect(html).toContain('h-9.2592593v-7.4074074h11.6402116');
    expect(html).not.toContain('h9.2592593v-7.4074074h11.6402116');
    expect(html).toContain(
      '<input type="checkbox" id="other-providers-state" class="provider-views-state" aria-controls="provider-view-other">'
    );
    expect(html).toContain(
      '<label for="other-providers-state" class="button button-ghost provider-views-toggle" id="other-providers-toggle">'
    );
    expect(html).toContain('<span>Other sign-in options</span>');
    expect(html).toContain('<span>Back to main options</span>');
    // Never emit `inert` statically, so scripting-disabled browsers keep every provider link usable.
    expect(html).not.toContain(' inert');
    for (const [, id] of html.matchAll(/<input id="([^"]+)"/g)) {
      expect(html).toContain(`<label for="${id}">`);
    }
    expect(html).toContain('<span>Sign in with a passkey</span>');
    expect(html).toContain('<span>Continue with email</span>');
  });

  it('stacks provider views in one grid cell and reveals both without scripting', async () => {
    const css = await signInStyle(new Request(`https://uts.test${SIGNIN_STYLE_URL}`)).text();
    expect(css).toContain('@supports selector(:has(*))');
    expect(css).toContain('.provider-view { grid-area: 1 / 1; min-inline-size: 0; }');
    expect(css).toContain('.provider-views:has(.provider-views-state:checked) .provider-view-main');
    expect(css).toContain('@media (scripting: none)');
    expect(css).not.toContain('.more-providers');
    const withSwitcher = await configuredPage(EVERY_PROVIDER);
    expect(withSwitcher).toContain(
      `<noscript><link rel="stylesheet" href="${SIGNIN_NOSCRIPT_STYLE_URL.replace('&', '&amp;')}"></noscript>`
    );
    const withoutSwitcher = await configuredPage({
      SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
      SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
    });
    expect(withoutSwitcher).not.toContain('noscript=1');
    const noscriptResponse = signInStyle(
      new Request(`https://uts.test${SIGNIN_NOSCRIPT_STYLE_URL}`)
    );
    expect(noscriptResponse.headers.get('Cache-Control')).toBe(
      'public, max-age=31536000, immutable'
    );
    const noscriptCss = await noscriptResponse.text();
    expect(noscriptCss).toContain('.provider-view { grid-area: auto; }');
    expect(noscriptCss).toContain('.provider-views-control { display: none; }');
    expect(noscriptCss).not.toContain('@media');
    const staleNoscript = signInStyle(
      new Request('https://uts.test/signin/assets/signin.css?noscript=1&v=stale')
    );
    expect(staleNoscript.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('last used badge', () => {
  it('reads one known method from the cookie, and nothing else', () => {
    const request = (cookie: string) =>
      new Request('https://uts.test/', { headers: { Cookie: cookie } });
    expect(lastMethodOf(request(`a=1; ${LAST_METHOD_COOKIE}=linkedin`))).toBe('linkedin');
    // Every provider the shared sign-in contract admits, plus passkey, must round-trip the cookie:
    // the parser cannot drift when the contract adds or moves a provider.
    for (const method of [...UTS_SIGN_IN_PROVIDERS, 'passkey'] as const) {
      expect(lastMethodOf(request(lastMethodCookie(method)))).toBe(method);
    }
    expect(lastMethodOf(request(`${LAST_METHOD_COOKIE}=evil`))).toBeNull();
    expect(
      lastMethodOf(request(`${LAST_METHOD_COOKIE}=google; ${LAST_METHOD_COOKIE}=github`))
    ).toBeNull();
    expect(lastMethodOf(new Request('https://uts.test/'))).toBeNull();
    expect(lastMethodCookie('passkey')).toBe(
      `${LAST_METHOD_COOKIE}=passkey; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`
    );
  });

  it('derives the accepted methods from the shared sign-in provider contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof UtsContracts>();
      return {
        ...actual,
        UTS_SIGN_IN_PROVIDERS: [...actual.UTS_SIGN_IN_PROVIDERS, 'synthetic-provider'],
      };
    });
    try {
      const lastMethod = await import('../../src/signin/last-method');
      const request = new Request('https://uts.test/', {
        headers: { Cookie: `${lastMethod.LAST_METHOD_COOKIE}=synthetic-provider` },
      });
      expect(lastMethod.lastMethodOf(request)).toBe('synthetic-provider');
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('badges the last provider and starts on Other when the provider sits in it', async () => {
    const html = await configuredPage(EVERY_PROVIDER, `${LAST_METHOD_COOKIE}=linkedin`);
    expect(html.match(/class="badge"/g)).toHaveLength(1);
    expect(html).toContain(`<span>Continue with LinkedIn</span>${BADGE}</a>`);
    expect(html).toContain('<div class="provider-views" id="provider-views" data-view="other">');
    expect(html).toContain(
      '<input type="checkbox" id="other-providers-state" class="provider-views-state" aria-controls="provider-view-other" checked>'
    );
    const google = await configuredPage(EVERY_PROVIDER, `${LAST_METHOD_COOKIE}=google`);
    expect(google).toContain(`<span>Continue with Google</span>${BADGE}</a>`);
    expect(google).toContain('<div class="provider-views" id="provider-views" data-view="main">');
    expect(google).toContain(
      '<input type="checkbox" id="other-providers-state" class="provider-views-state" aria-controls="provider-view-other">'
    );
  });

  it('badges the address button for email and SSO, and the passkey tile for a passkey', async () => {
    for (const method of ['email', 'workos']) {
      const html = await configuredPage(SSO_ON, `${LAST_METHOD_COOKIE}=${method}`);
      expect(html).toContain(`<span>Continue with email</span>${BADGE}</button>`);
    }
    const passkey = await configuredPage({}, `${LAST_METHOD_COOKIE}=passkey`);
    expect(passkey).toContain(`<span>Sign in with a passkey</span>${BADGE}</button>`);
    expect(passkey.match(/class="badge"/g)).toHaveLength(1);
    const ssoOnly = await signInPage({
      ...choices({ email: null }),
      sso: true,
      lastUsed: 'workos',
    }).text();
    expect(ssoOnly).toContain(`<span>Continue with SSO</span>${BADGE}</button>`);
    // With SSO off, the address button cannot start SSO: a last SSO sign-in badges nothing.
    const ssoOff = await signInPage({
      ...choices({ email: RECORDING_EMAIL }),
      sso: false,
      lastUsed: 'workos',
    }).text();
    expect(ssoOff).not.toContain('class="badge"');
  });

  it('shows no badge for a method the page does not offer', async () => {
    const html = await configuredPage(
      { SIGNIN_GOOGLE_CLIENT_ID: 'google-client', SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret' },
      `${LAST_METHOD_COOKIE}=linkedin`
    );
    expect(html).not.toContain('class="badge"');
    expect(html).not.toContain('id="provider-views"');
  });
});

describe('passkey autofill markup', () => {
  it('marks the address field for the browser passkey autofill', async () => {
    expect(await configuredPage(SSO_ON)).toContain(
      '<input id="email-address" name="email" type="email" autocomplete="email webauthn"'
    );
    expect(await signInPage({ ...choices({ email: null }), sso: true }).text()).toContain(
      '<input id="sso-email" name="email" type="email" autocomplete="email webauthn"'
    );
  });
});

describe('login_hint pre-fill', () => {
  it('starts both address fields with the hinted address, escaped', async () => {
    const loginHint = "o'brien&co@example.com";
    const escaped = 'value="o&#39;brien&amp;co@example.com"';
    const email = await signInPage({ ...choices({ email: RECORDING_EMAIL }), loginHint }).text();
    expect(email).toMatch(new RegExp(`<input id="email-address" [^>]*${escaped}`));
    const sso = await signInPage({ ...choices({ email: null }), sso: true, loginHint }).text();
    expect(sso).toMatch(new RegExp(`<input id="sso-email" [^>]*${escaped}`));
  });

  it('keeps the SSO hint domain beside the pre-filled address', async () => {
    const html = await signInPage({
      ...choices({ email: null }),
      sso: true,
      ssoHint: { domain: 'corp.example' },
      loginHint: 'user@corp.example',
    }).text();
    expect(html).toContain('Continue with your company account at corp.example.');
    expect(html).toContain('placeholder="you@corp.example" value="user@corp.example"');
  });

  it('leaves the address fields empty without a hint', async () => {
    const html = await signInPage(choices({ email: RECORDING_EMAIL })).text();
    expect(html).not.toMatch(/<input id="email-address" [^>]*value=/);
  });
});

describe('noscript notices', () => {
  const noscript = (html: string) =>
    /<noscript><p class="notice">([^<]*)<\/p><\/noscript>/.exec(html)?.[1] ?? null;

  it('names what needs JavaScript on each page, and says nothing where nothing does', async () => {
    // Only methods that work without a script earn the second sentence.
    expect(noscript(await signInPage(choices({ email: { turnstileSiteKey: 'key' } })).text())).toBe(
      'The passkey and the email code need JavaScript.'
    );
    expect(
      noscript(
        await signInPage({ ...choices({ email: { turnstileSiteKey: 'key' } }), sso: true }).text()
      )
    ).toBe(
      'The passkey and the email code need JavaScript. The other sign-in methods work without it.'
    );
    expect(noscript(await signInPage(choices({ email: RECORDING_EMAIL })).text())).toBe(
      'The passkey sign-in needs JavaScript. The other sign-in methods work without it.'
    );
    expect(noscript(await signInPage(choices({ email: null })).text())).toBe(
      'The passkey sign-in needs JavaScript.'
    );
    expect(noscript(await emailLinkLandingPage().text())).toBe(
      'Opening the link needs JavaScript. If the email has a code, enter it on the sign-in page; otherwise turn on JavaScript or sign in another way.'
    );
    expect(
      noscript(
        await emailCheckPage({
          email: 'a@example.com',
          returnTo: '/signin/done',
          deviceCode: null,
          siteKey: 'key',
          refused: false,
        }).text()
      )
    ).toBe('The check needs JavaScript. Go back and sign in another way.');
    expect(noscript(await passkeysPage(RP_ID).text())).toBe('Adding a passkey needs JavaScript.');
    expect(
      noscript(
        await deviceApprovalPage(
          'ABCD-EFGH',
          'typed',
          'Kilo',
          device,
          RP_ID,
          APPROVAL_SESSION,
          false
        ).text()
      )
    ).toBe('Approving or denying a device needs JavaScript.');
    const consent = (state: 'ask' | 'gate', stepUp = false) =>
      consentPage({
        clientName: 'Example App',
        clientId: 'https://app.example/client',
        lines: [{ scope: 'profile', text: 'Read your profile' }],
        orgId: null,
        redirectUri: 'https://app.example/callback',
        rpId: RP_ID,
        sessionId: '11111111-1111-4111-8111-111111111111',
        state,
        stepUp,
      }).text();
    expect(noscript(await consent('gate'))).toBe(
      'Allowing this app needs a passkey check, which needs JavaScript.'
    );
    // A stale sign-in pre-arms the step-up on the first view, so the page needs the notice then.
    expect(noscript(await consent('ask', true))).toBe(
      'Allowing this app needs a passkey check, which needs JavaScript.'
    );
    for (const html of [
      await consent('ask'),
      await messagePage('Signed in', 'You are signed in.', 200, null).text(),
      await deviceCodeEntryPage(null, null).text(),
    ]) {
      expect(html).not.toContain('<noscript>');
    }
  });
});

describe('consent step-up per organization', () => {
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const organizations = [
    { id: ORG_A, name: 'Org A' },
    { id: ORG_B, name: 'Org B' },
  ];
  const page = (view: Partial<Parameters<typeof consentPage>[0]> = {}) =>
    consentPage({
      clientName: 'Example App',
      clientId: 'https://app.example/client',
      lines: [{ scope: 'profile', text: 'Read your profile' }],
      orgId: null,
      redirectUri: 'https://app.example/callback',
      rpId: RP_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      state: 'ask',
      stepUp: true,
      ...view,
    }).text();

  it('pre-arms the step-up only for the organizations the store would gate', async () => {
    const html = await page({
      picker: { organizations, selected: ORG_B, allowPersonal: true },
      consentedOrgs: new Set([ORG_A]),
    });
    expect(html).toContain(`<option value="${ORG_A}">Org A</option>`);
    expect(html).toContain(`<option value="${ORG_B}" selected data-step-up="true">Org B</option>`);
    expect(html).toContain(
      `<option value="personal" data-step-up="true">Personal account</option>`
    );
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain(
      '<p id="consent-step-up-notice" class="notice" role="status" data-passkey>'
    );
    expect(html).toContain(
      '<noscript><p class="notice">Allowing this app needs a passkey check, which needs JavaScript.</p></noscript>'
    );
  });

  it('keeps a plain Allow, a hidden notice and no noscript for a consented selection', async () => {
    const html = await page({
      picker: { organizations, selected: ORG_A, allowPersonal: true },
      consentedOrgs: new Set([ORG_A, null]),
    });
    expect(html).toContain(`<option value="${ORG_A}" selected>Org A</option>`);
    expect(html).toContain(`<option value="${ORG_B}" data-step-up="true">Org B</option>`);
    expect(html).toContain('<option value="personal">Personal account</option>');
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-passkey');
    expect(html).toContain('<p id="consent-step-up-notice" class="notice" role="status" hidden>');
    expect(html).not.toContain('<noscript>');
  });

  it('gates a page the store answered with a gate, whatever the consent set says', async () => {
    const html = await page({ state: 'gate', consentedOrgs: new Set([null]) });
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain(
      '<p id="consent-step-up-notice" class="notice notice-warning" role="alert" data-passkey>You signed in more than 10 minutes ago. Select Allow with passkey to confirm.</p>'
    );
    expect(html).toContain(
      '<noscript><p class="notice">Allowing this app needs a passkey check, which needs JavaScript.</p></noscript>'
    );
  });

  it('treats an organization the picker does not list as the personal selection', async () => {
    const former = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const html = await page({
      picker: { organizations, selected: former, allowPersonal: true },
      consentedOrgs: new Set([null]),
    });
    // No listed option carries `selected`, so a browser selects the first one, Personal account,
    // whose exact consent makes the page plain.
    expect(html).toContain('<option value="personal">Personal account</option>');
    expect(html).not.toContain(' selected');
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-passkey');
    expect(html).toContain('<p id="consent-step-up-notice" class="notice" role="status" hidden>');
  });

  it('marks each stale-sign-in notice as a passkey control only while it is visible', async () => {
    expect(await page()).toContain(
      '<p id="consent-step-up-notice" class="notice" role="status" data-passkey>'
    );
    expect(await page({ consentedOrgs: new Set([null]) })).toContain(
      '<p id="consent-step-up-notice" class="notice" role="status" hidden>'
    );
    expect(await page({ state: 'gate' })).toContain(
      '<p id="consent-step-up-notice" class="notice notice-warning" role="alert" data-passkey>'
    );
  });

  it('does not pre-arm a fresh session even with consented organizations', async () => {
    const html = await page({ stepUp: false, consentedOrgs: new Set([ORG_A]) });
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-step-up');
  });

  it('offers a fresh sign-in instead of a doomed passkey Allow when the account has no passkey', async () => {
    const html = await page({
      stepUpBlocked: true,
      signInAgainHref: '/authorize?client_id=example&choose_method=1',
      signedInAs: 'person@example.test',
    });
    expect(html).toContain('Signed in as <strong>person@example.test</strong>');
    expect(html).toContain(
      'id="consent-sign-in-again" href="/authorize?client_id=example&amp;choose_method=1">Sign in again to allow</a>'
    );
    // Both actions render: Allow is hidden for the blocked initial selection, so the picker can
    // reveal it for an organization whose consent the store reuses.
    expect(html).toContain('id="consent-allow" hidden>Allow</button>');
    expect(html).not.toContain('Allow with passkey');
    expect(html).not.toContain('private window');
    expect(html).not.toContain('<noscript>');
  });

  it('shows Allow and hides Sign in again when the initial blocked selection reuses a consent', async () => {
    const html = await page({
      picker: { organizations, selected: ORG_A, allowPersonal: true },
      consentedOrgs: new Set([ORG_A]),
      stepUpBlocked: true,
      signInAgainHref: '/authorize?client_id=example&choose_method=1',
    });
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).toContain(
      'id="consent-sign-in-again" href="/authorize?client_id=example&amp;choose_method=1" hidden>'
    );
  });

  it('keeps Allow with passkey and hides the fallback when a step-up is possible', async () => {
    const html = await page({
      signedInAs: 'person@example.test',
      signInAgainHref: '/authorize?client_id=example&choose_method=1',
    });
    expect(html).toContain('Signed in as <strong>person@example.test</strong>');
    expect(html).toContain('>Allow with passkey</button>');
    expect(html).toContain(
      'id="consent-sign-in-again" href="/authorize?client_id=example&amp;choose_method=1" hidden>'
    );
  });

  describe('confirm app page identity', () => {
    it('shows whose account continues the app sign-in', async () => {
      const html = await confirmAppPage({
        appName: 'Example App',
        redirectUri: 'https://app.example/callback',
        confirmation: 'confirmation-value',
        signedInAs: 'person@example.test',
      }).text();
      expect(html).toContain('Signed in as <strong>person@example.test</strong>');
      const anonymous = await confirmAppPage({
        appName: 'Example App',
        redirectUri: 'https://app.example/callback',
      }).text();
      expect(anonymous).not.toContain('Signed in as');
    });
  });

  describe('switch account', () => {
    const switchAccount = {
      returnTo: '/authorize?client_id=example&state=s&scope=a+b',
      approvalSession: APPROVAL_SESSION,
    };
    const switchForm = `<form method="post" action="/signin/switch-account" id="switch-account-form">
<input type="hidden" name="return_to" value="/authorize?client_id=example&amp;state=s&amp;scope=a+b">
<input type="hidden" name="approval_session" value="${APPROVAL_SESSION}">
<button type="submit" class="button-outline" id="switch-account">Switch account</button>
</form>`;
    /** The switch form renders beside "Signed in as" and closes before the page's own form opens. */
    const expectSwitchBefore = (html: string, mainForm: string) => {
      const signedIn = html.indexOf('Signed in as <strong>person@example.test</strong>');
      const form = html.indexOf(switchForm);
      expect(signedIn).toBeGreaterThanOrEqual(0);
      expect(form).toBeGreaterThan(signedIn);
      expect(form + switchForm.length).toBeLessThan(html.indexOf(mainForm));
    };

    it('offers the switch form on the confirm app page, outside its Continue form', async () => {
      const html = await confirmAppPage({
        appName: 'Example App',
        redirectUri: 'https://app.example/callback',
        confirmation: 'confirmation-value',
        signedInAs: 'person@example.test',
        switchAccount,
      }).text();
      expectSwitchBefore(html, 'id="confirm-app-form"');
    });

    it('offers the switch form on the consent page, outside its Allow form', async () => {
      const html = await consentPage({
        clientName: 'Example App',
        clientId: 'https://app.example/client',
        lines: [{ scope: 'profile', text: 'Read your profile' }],
        orgId: null,
        redirectUri: 'https://app.example/callback',
        rpId: RP_ID,
        sessionId: '11111111-1111-4111-8111-111111111111',
        state: 'ask',
        signedInAs: 'person@example.test',
        switchAccount,
      }).text();
      expectSwitchBefore(html, 'id="consent-form"');
    });

    it('renders no switch form without one', async () => {
      const html = await confirmAppPage({
        appName: 'Example App',
        redirectUri: 'https://app.example/callback',
        signedInAs: 'person@example.test',
      }).text();
      expect(html).not.toContain('switch-account');
    });
  });
});

describe('consent permissions grouping', () => {
  const consent = (view: Partial<Parameters<typeof consentPage>[0]> = {}) =>
    consentPage({
      clientName: 'Example App',
      clientId: 'https://app.example/client',
      lines: [{ scope: 'profile', text: 'Read your profile' }],
      orgId: null,
      redirectUri: 'https://app.example/callback',
      rpId: RP_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      state: 'ask',
      ...view,
    });

  it('groups a single requested permission in a labelled fieldset with an upfront hint', async () => {
    const html = await consent().text();
    expect(html).toContain(
      '<fieldset class="consent-permissions" aria-describedby="consent-permissions-hint">\n<legend>Requested permission</legend>\n<p class="hint" id="consent-permissions-hint">The listed permission must be checked to allow access, or select Deny.</p>\n<label class="consent-option" for="consent-0"><input type="checkbox" id="consent-0" name="consent" value="profile" required><span>Read your profile</span></label>\n</fieldset>'
    );
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('uses plural copy and preserves checked scopes on a multi-scope retry', async () => {
    const response = consent({
      lines: [
        { scope: 'profile', text: 'Read your profile' },
        { scope: 'write', text: 'Update your profile' },
      ],
      state: 'untick',
      checkedScopes: new Set(['profile']),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('<legend>Requested permissions</legend>');
    expect(html).toContain(
      'Every listed permission must be checked to allow access, or select Deny.'
    );
    expect(html).toContain(
      '<label class="consent-option" for="consent-0"><input type="checkbox" id="consent-0" name="consent" value="profile" checked required>'
    );
    expect(html).toContain(
      '<label class="consent-option" for="consent-1"><input type="checkbox" id="consent-1" name="consent" value="write" required>'
    );
    expect(html).toContain(
      '<p class="notice notice-error" role="alert">Tick each box to allow this access, or deny it.</p>'
    );
  });

  it('omits the fieldset when no consent lines are requested or none can be approved', async () => {
    const empty = await consent({ lines: [] }).text();
    expect(empty).not.toContain('consent-permissions');
    expect(empty).not.toContain('<fieldset');
    const refused = await consent({
      picker: { organizations: [], selected: null, allowPersonal: false },
    }).text();
    expect(refused).not.toContain('consent-permissions');
    expect(refused).not.toContain('name="consent"');
  });

  it('groups third-party device approval scopes without Allow-specific wording', async () => {
    const thirdParty = {
      deviceCodeId: 'device-code',
      page: 'p'.repeat(43),
      deny: 'd'.repeat(43),
      personal: 'e'.repeat(43),
      organizations: new Map<string, string>(),
      lines: [{ scope: 'kilo-mcp:catalog.read', text: 'Read the catalog' }],
      picker: { organizations: [], selected: null, allowPersonal: true },
    };
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Example',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false,
      thirdParty
    ).text();
    expect(html).toContain(
      '<fieldset class="consent-permissions" aria-describedby="consent-permissions-hint">\n<legend>Requested permission</legend>\n<p class="hint" id="consent-permissions-hint">The listed permission must be checked to allow access, or select Deny.</p>'
    );
    expect(html).toContain('id="consent-0" name="consent" value="kilo-mcp:catalog.read" required');
    expect(html).not.toMatch(/\sstyle=/);
    const cannotApprove = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Example',
      { ...device, recent: false, hasPasskey: false },
      RP_ID,
      APPROVAL_SESSION,
      false,
      thirdParty
    ).text();
    expect(cannotApprove).not.toContain('consent-permissions');
    expect(cannotApprove).not.toContain('name="consent"');
  });

  it('styles the permission fieldset without browser borders or mobile overflow', async () => {
    const css = await signInStyle(new Request(`https://uts.test${SIGNIN_STYLE_URL}`)).text();
    expect(css).toContain(
      '.consent-permissions {\n  display: grid;\n  gap: 0.5rem;\n  min-inline-size: 0;\n  margin: 0;\n  padding: 0;\n  border: 0;\n}'
    );
    expect(css).toContain(
      '.consent-permissions legend { padding: 0; font-size: 0.8125rem; font-weight: 500; line-height: 1.4; color: var(--foreground); }'
    );
  });
});

describe('unavailable page', () => {
  it('links back to where the step started, and keeps Retry-After', async () => {
    const page = unavailablePage(true, '/authorize?client_id=kilo-cli&state=a"b');
    expect(page.status).toBe(503);
    expect(page.headers.get('Retry-After')).toBe('2');
    expect(await page.text()).toContain(
      '<p><a href="/authorize?client_id=kilo-cli&amp;state=a&quot;b" class="back-link">Back</a></p>'
    );
    expect(await unavailablePage(false).text()).not.toContain('back-link');
  });

  it('stops a permanent failure with restart copy and the safe exit, never the failing URL', async () => {
    const page = unavailablePage(
      false,
      '/authorize?client_id=kilo-cli',
      null,
      'https://app.kilo.ai/users/sign_in'
    );
    expect(page.status).toBe(500);
    expect(page.headers.get('Retry-After')).toBeNull();
    const html = await page.text();
    expect(html).toContain(
      'Sign-in could not complete because of a server error. Start again to continue.'
    );
    expect(html).toContain(
      '<a href="https://app.kilo.ai/users/sign_in" class="back-link">Return to Kilo</a>'
    );
    expect(html).not.toContain('href="/authorize?client_id=kilo-cli"');
    const retryable = await unavailablePage(
      true,
      '/authorize?client_id=kilo-cli',
      null,
      'https://app.kilo.ai/users/sign_in'
    ).text();
    expect(retryable).toContain('Sign-in is not available right now. Try again in a moment.');
    expect(retryable).toContain(
      '<a href="/authorize?client_id=kilo-cli" class="back-link">Back</a>'
    );
  });
});

describe('terms line', () => {
  it("closes the sign-in page with Web's terms wording and the terms and privacy links", async () => {
    const html = await configuredPage({});
    expect(html).toContain(
      '<p class="legal">By continuing, you are agreeing to the <a href="https://kilo.ai/terms" target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a> and the <a href="https://kilo.ai/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>'
    );
    expect(html.indexOf('class="legal"')).toBeGreaterThan(html.indexOf('id="passkey-sign-in"'));
  });
});

describe('create card', () => {
  const card = (view: Partial<Parameters<typeof signUpCardPage>[0]> = {}) =>
    signUpCardPage({
      id: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
      provider: 'google',
      email: 'person@example.test',
      returnTo: '/authorize?client_id=kilo-web',
      siteKey: '0x4AAAAAAA-test_key',
      clientOrigin: 'https://app.kilo.ai',
      notice: null,
      ...view,
    });

  it('warns only a ChatGPT sign-up that the identity stays with this account', async () => {
    const warning = "You can't use this ChatGPT account with a different Kilo account later";
    expect(await card({ provider: 'openai' }).text()).toContain(warning);
    expect(await card().text()).not.toContain(warning);
  });

  it('runs the quiet create widget and names the client origin in form-action', async () => {
    const response = card();
    const policy = response.headers.get('Content-Security-Policy');
    expect(policy).toContain("form-action 'self' https://app.kilo.ai;");
    expect(policy).toContain('frame-src https://challenges.cloudflare.com;');
    const html = await response.text();
    expect(html).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    expect(html).toContain(
      '<div class="cf-turnstile" data-sitekey="0x4AAAAAAA-test_key" data-action="create-account"'
    );
    expect(html).toContain('data-appearance="interaction-only"');
    expect(html).toContain(
      '<form method="post" action="/signin/create" id="signup-form" data-turnstile="required">'
    );
    expect(html).toContain('with <strong>Google</strong> as p…@example.test');
    expect(html).not.toContain('person@example.test');
    expect(html).toContain('Use another sign-in method');
  });

  it('shows no widget for an email card and keeps the card form waiting', async () => {
    const response = card({
      provider: 'email',
      siteKey: null,
      clientOrigin: null,
      email: 'a@example.test',
    });
    expect(response.headers.get('Content-Security-Policy')).not.toContain(
      'challenges.cloudflare.com'
    );
    const html = await response.text();
    expect(html).not.toContain('cf-turnstile');
    expect(html).toContain('action="/signin/create"');
    expect(html).toContain('with <strong>email</strong> as a…@example.test');
  });

  it('tells the create wording on the sign-in page only with mode=signup', async () => {
    const ordinary = await signInPage(choices({ email: RECORDING_EMAIL })).text();
    expect(ordinary).toContain('<h1 id="page-title">Sign in or create an account</h1>');
    const create = await signInPage({
      ...choices({ email: RECORDING_EMAIL }),
      mode: 'signup',
    }).text();
    expect(create).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    expect(create).toContain('Choose a method to create your Kilo account.');
  });

  it('links the step-up tiles to the provider start with the same return path', async () => {
    const html = await signUpStepUpPage({
      providers: ['google', 'apple'],
      returnTo: '/authorize?client_id=kilo-web&state=a',
    }).text();
    expect(html).toContain(
      'href="/signin/oauth/google/start?return_to=%2Fauthorize%3Fclient_id%3Dkilo-web%26state%3Da"'
    );
    expect(html).toContain('href="/signin/oauth/apple/start?return_to=');
    expect(html).toContain('Continue with Google');
    expect(html).toContain('Continue with Apple');
  });
});

describe('lazy import refusal', () => {
  const returnTo = '/authorize?client_id=kilo-web&state=a';

  it('asks for a safe retry when the resolver cannot bind recovery to an account', async () => {
    const response = lazyImportRefusal('mailbox_unverified', returnTo, 'person@example.test', true);
    expect(response.status).toBe(503);
    expect(response.headers.has('Retry-After')).toBe(true);
    const html = await response.text();
    expect(html).not.toContain('id="email-recovery-form"');
    expect(html).not.toContain('person@example.test');
  });

  it('pre-fills the existing-account email form without recovery authority', async () => {
    const inUse = await lazyImportRefusal(
      'email_in_use',
      returnTo,
      'person@example.test',
      true
    ).text();
    expect(inUse).toContain('id="email-recovery-form"');
    expect(inUse).toContain('id="recovery-email" name="email" type="email"');
    expect(inUse).toContain('value="person@example.test"');
    expect(inUse).not.toContain('name="mailbox_recovery"');
    // The address is an editable pre-fill, not a fixed identity.
    expect(inUse).not.toContain('readonly');
  });

  it('stops with a next step when this server offers no email sign-in', async () => {
    const response = lazyImportRefusal(
      'mailbox_unverified',
      returnTo,
      'person@example.test',
      false
    );
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain('email sign-in is unavailable on this server');
    expect(html).not.toContain('email-recovery-form');
  });

  it('opens the organization SSO page prefilled with the address the sign-in proved', async () => {
    const response = lazyImportRefusal(
      'sso_required',
      returnTo,
      'person@example.test',
      true,
      'signup_unavailable',
      true
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/signin/sso/start"');
    expect(html).toContain('name="return_to" value="/authorize?client_id=kilo-web&amp;state=a"');
    expect(html).toContain('value="person@example.test"');
    // A required-SSO organization refuses the email sign-in, so the page offers no such form.
    expect(html).not.toContain('/signin/email/start');
  });

  it('keeps the SSO refusal when this server runs no SSO start', async () => {
    const response = lazyImportRefusal('sso_required', returnTo, 'person@example.test', true);
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain('requires single sign-on');
    expect(html).not.toContain('sso-continuation-form');
  });

  it("keeps the device tab's flow on the SSO continuation, and no code with it", async () => {
    const flow = 'f'.repeat(32);
    const response = lazyImportRefusal(
      'sso_required',
      `/device?flow=${flow}&user_code=ABCD-EFGH`,
      'person@example.test',
      true,
      'signup_unavailable',
      true
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`name="return_to" value="/device?flow=${flow}"`);
  });

  it('keeps the SSO refusal when this sign-in proved no address', async () => {
    const response = lazyImportRefusal(
      'sso_required',
      returnTo,
      null,
      true,
      'signup_unavailable',
      true
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('requires single sign-on');
  });

  it('shows an SSO access-denied message instead of link_required when a WorkOS sign-in is refused', async () => {
    const workos = lazyImportRefusal(
      'refused',
      returnTo,
      'person@example.test',
      true,
      'signup_unavailable',
      true,
      'workos'
    );
    expect(workos.status).toBe(403);
    const workosHtml = await workos.text();
    expect(workosHtml).toContain('organization single sign-on account cannot sign in right now');
    expect(workosHtml).not.toContain('already exists');

    const google = lazyImportRefusal(
      'refused',
      returnTo,
      'person@example.test',
      true,
      'signup_unavailable',
      true,
      'google'
    );
    expect(google.status).toBe(409);
    const googleHtml = await google.text();
    expect(googleHtml).toContain('The sign-in was refused.');
    expect(googleHtml).not.toContain('An account with this email address already exists.');
  });

  describe('styled surfaces and next steps', () => {
    it('hides the empty passkey step-up dataset marker', async () => {
      const html = await passkeyStepUpPage(
        'https://app.kilo.ai/admin',
        RP_ID,
        'https://app.kilo.ai/admin/secrets?reauth_required=1',
        '11111111-1111-4111-8111-111111111111'
      ).text();
      expect(html).toContain(
        '<div id="passkey-step-up" data-return-to="https://app.kilo.ai/admin" data-session-id="11111111-1111-4111-8111-111111111111" hidden></div>'
      );
    });

    it('renders requested access in the details grid, not a bare list', async () => {
      const html = await confirmAppPage({
        appName: 'Kilo',
        redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
        scopes: ['chat:read', 'chat:write'],
      }).text();
      expect(html).toContain('<dl class="details"><dt>Access requested</dt><dd><ul>');
      expect(html).toContain('<li><code>chat:read</code></li>');
      expect(html).not.toContain('<p>Access requested by the app:</p><ul>');
    });

    it('hides the empty device-consent marker when the session cannot approve', async () => {
      const html = await deviceApprovalPage(
        'ABCD-EFGH',
        'typed',
        'App',
        device,
        RP_ID,
        APPROVAL_SESSION,
        false,
        {
          deviceCodeId: 'device-code-1',
          page: 'page-binding',
          deny: 'deny-binding',
          personal: undefined,
          organizations: new Map(),
          lines: [{ scope: 'chat:read', text: 'Read chat' }],
          picker: { organizations: [], selected: null, allowPersonal: false },
        }
      ).text();
      expect(html).toContain('data-denial-binding="deny-binding" hidden></div>');
    });

    it('gives a device message a way back to entering a code', async () => {
      const html = await deviceMessagePage('Open this page again.', 403).text();
      expect(html).toContain('<a href="/device" class="back-link">Open device sign-in</a>');
      const bare = await deviceMessagePage('Open this page again.', 403, null).text();
      expect(bare).not.toContain('back-link');
    });

    it('gives an unavailable page without a retry target its fallback next step', async () => {
      const fallback = await unavailablePage(
        false,
        null,
        null,
        'https://app.kilo.ai/users/sign_in'
      ).text();
      expect(fallback).toContain(
        '<a href="https://app.kilo.ai/users/sign_in" class="back-link">Return to Kilo</a>'
      );
    });

    it('links the add-a-passkey page back to account settings', async () => {
      const html = await passkeysPage(RP_ID, 'https://app.kilo.ai/profile').text();
      expect(html).toContain(
        '<a href="https://app.kilo.ai/profile" class="back-link">Return to account settings</a>'
      );
      expect(await passkeysPage(RP_ID).text()).not.toContain('Return to account settings');
    });

    it('links an incomplete email link to a fresh sign-in', async () => {
      const html = await emailLinkLandingPage('https://app.kilo.ai/users/sign_in').text();
      expect(html).toContain('This link is incomplete or expired. Request a new link.');
      expect(html).toContain(
        '<a href="https://app.kilo.ai/users/sign_in" class="back-link">Start sign-in again</a>'
      );
    });

    it('links an exhausted email code to a fresh sign-in', async () => {
      const html = await codeEntryPage(
        'user@example.test',
        false,
        null,
        'No code is waiting for this address. Request a new email.',
        400,
        'https://app.kilo.ai/users/sign_in'
      ).text();
      expect(html).toContain('No code is waiting for this address.');
      expect(html).toContain(
        '<a href="https://app.kilo.ai/users/sign_in" class="back-link">Use another email or sign-in method</a>'
      );
      const retryable = await codeEntryPage(
        'user@example.test',
        true,
        null,
        'That code is not right.'
      ).text();
      expect(retryable).not.toContain('Use another email or sign-in method');
      const fresh = await codeEntryPage(
        'user@example.test',
        true,
        null,
        null,
        200,
        null,
        '/device'
      ).text();
      expect(fresh).toContain('maxlength="12"');
      // Valid under the HTML pattern `v` flag: separators may surround each of the six digits.
      expect(fresh).toContain('pattern="[\\s\\-]*(?:[0-9][\\s\\-]*){6}"');
      expect(fresh).toContain('<input type="hidden" name="return_to" value="/device">');
    });

    it('names credential ids for the passkey signal only where UTS manages the account', async () => {
      const users = [{ userId: 'dXNlcg', credentialIds: ['Y3JlZDE', 'Y3JlZDI'] }];
      const owned = await passkeysPage(RP_ID, null, {
        name: 'a&b@example.test',
        users,
        accepted: true,
      }).text();
      expect(owned).toContain(
        '<div id="passkey-signal" data-name="a&amp;b@example.test" data-user-ids="dXNlcg" data-accepted="dXNlcg:Y3JlZDE,Y3JlZDI" hidden></div>'
      );
      const mirrored = await passkeysPage(RP_ID, null, {
        name: 'a@example.test',
        users,
        accepted: false,
      }).text();
      expect(mirrored).toContain('data-user-ids="dXNlcg"');
      expect(mirrored).not.toContain('Y3JlZDE');
      expect(
        await passkeysPage(RP_ID, null, {
          name: 'a@example.test',
          users: [],
          accepted: true,
        }).text()
      ).not.toContain('passkey-signal');
    });

    it('wraps the passkey name and register button in a form', async () => {
      const html = await passkeysPage(RP_ID).text();
      expect(html).toContain('<form method="post" id="passkey-register-form">');
      expect(html).toContain('id="passkey-name"');
      expect(html).toContain('<button type="submit" id="passkey-register">');
      expect(html).toContain('<span>Add a passkey</span></button>');
    });

    it('renders plain-English scopes, org display name, collapsible redirect details, and Deny on confirmAppPage', async () => {
      const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const html = await confirmAppPage({
        appName: 'Kilo CLI',
        redirectUri: 'http://127.0.0.1:50276/callback',
        scopes: [
          'kilo-api:permission-policy.read',
          'session-sync:grants.exchange',
          'auto-routing:custom-router.decide',
          'auto-routing:custom-router.eval-plan',
          'auto-routing:custom-router.eval-case',
          'auto-routing:future.unknown',
        ],
        selected: { organizationId: orgId, binding: 'bind-1' },
        allowDenial: true,
        organizationName: 'Acme Corp',
      }).text();
      expect(html).toContain('Selected organization: <strong>Acme Corp</strong>');
      expect(html).not.toContain(`<code>${orgId}</code>`);
      expect(html).toContain('<li>Read organization rules and settings</li>');
      expect(html).toContain('<li>Sync chat sessions across your devices</li>');
      expect(html).toContain('<li>Use Kilo Auto Routing</li>');
      expect(html).toContain('<li>Run Kilo Auto Routing evaluations</li>');
      expect(html.match(/Run Kilo Auto Routing evaluations/g)).toHaveLength(1);
      expect(html).toContain('<li><code>auto-routing:future.unknown</code></li>');
      expect(html).not.toContain('kilo-api:permission-policy.read');
      expect(html).toContain(
        '<details><summary>Sign-in destination: <code>127.0.0.1:50276</code></summary><p>The app receives the sign-in at <code>http://127.0.0.1:50276/callback</code>.</p></details>'
      );
      expect(html).toContain('<button type="submit" name="decision" value="deny"');
    });

    it('renders organization display name on cliOrgSsoPage when provided', async () => {
      const orgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const html = await cliOrgSsoPage(
        orgId,
        'bind-2',
        'http://127.0.0.1:50276/callback',
        'Anaconda'
      ).text();
      expect(html).toContain('organization <strong>Anaconda</strong>');
      expect(html).not.toContain(orgId);
    });
  });
});

describe('device approval page cross-device safeguards (RFC 10027)', () => {
  it('warns against approving a relayed code on every approval page', async () => {
    for (const source of ['link', 'typed'] as const) {
      const html = await deviceApprovalPage(
        'ABCD-EFGH',
        source,
        'Kilo',
        device,
        RP_ID,
        APPROVAL_SESSION,
        false
      ).text();
      expect(html).toContain('id="device-phishing-warning"');
      expect(html).toContain('Never approve a code someone sent you or asked you to enter');
    }
  });

  it('flags a requester country that differs from the approving browser', async () => {
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, country: 'RU' },
      RP_ID,
      APPROVAL_SESSION,
      false,
      undefined,
      undefined,
      undefined,
      'DE'
    ).text();
    expect(html).toContain('id="device-location-mismatch"');
    expect(html).toContain('requested from RU, but you are in DE');
  });

  it('shows no mismatch when the countries match or either is unknown', async () => {
    for (const [requester, approver] of [
      ['DE', 'DE'],
      [null, 'DE'],
      ['DE', null],
    ] as const) {
      const html = await deviceApprovalPage(
        'ABCD-EFGH',
        'typed',
        'Kilo',
        { ...device, country: requester },
        RP_ID,
        APPROVAL_SESSION,
        false,
        undefined,
        undefined,
        undefined,
        approver
      ).text();
      expect(html).not.toContain('device-location-mismatch');
    }
  });

  it('never auto-approves a link code: it shows the code and waits for a passkey-gated press', async () => {
    const response = deviceApprovalPage(
      'ABCD-EFGH',
      'link',
      'Kilo',
      device,
      RP_ID,
      APPROVAL_SESSION,
      false
    );
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
    const html = await response.text();
    expect(html).toMatch(
      /<span class="code-hero-value" id="device-user-code"[^>]*>ABCD-EFGH<\/span>/
    );
    expect(html).toContain('<div class="details-panel">');
    expect(html).toContain(
      '<button type="button" id="device-approve" data-passkey>Approve</button>'
    );
    expect(html).not.toMatch(/<form[^>]*action="\/device\/decision"/);
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it('wraps ipv6LoopbackRedirectPage in the standard Kilo auth-shell and card', async () => {
    const html = await ipv6LoopbackRedirectPage(new URL('http://[::1]:54321/cb?code=abc')).text();
    expect(html).toContain('<main class="auth-shell">');
    expect(html).toContain('<section class="card" aria-labelledby="page-title">');
    expect(html).toContain('<span>Kilo</span>');
  });
});
