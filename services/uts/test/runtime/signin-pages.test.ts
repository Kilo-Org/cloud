import { describe, expect, it } from 'vitest';
import {
  confirmAppPage,
  deviceApprovalPage,
  deviceCodeEntryPage,
  messagePage,
  passkeysPage,
  signInPage,
  type SignInChoices,
} from '../../src/signin/pages';
import type { PendingDevice } from '../../src/signin/store';

const RP_ID = 'app.kilo.ai';
const PASSKEY_CONNECT = "connect-src 'self' https://app.kilo.ai/.well-known/webauthn;";
const APPROVAL_SESSION = 'a'.repeat(43);

const device: PendingDevice = {
  accountEmail: 'user@example.test',
  clientId: 'kilo-cli',
  scopes: ['gateway:models.read'],
  createdAt: new Date('2026-11-26T10:00:00Z'),
  expiresAt: new Date('2026-11-26T10:10:00Z'),
  userAgent: null,
  country: null,
  city: null,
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
    email: methods.email,
    sso: false,
    device: null,
  };
}

/** The sign-in page's whole policy, with `formAction` as its `form-action` sources. */
function signInPolicy(formAction: string): string {
  return `default-src 'none'; script-src 'self'; ${PASSKEY_CONNECT} img-src 'self'; style-src 'self'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

describe('sign-in page policy', () => {
  it('lets the passkey pages reach the relying party well-known URL, and nothing else on its host', () => {
    for (const response of [
      signInPage(choices({ email: RECORDING_EMAIL })),
      passkeysPage(RP_ID),
      deviceApprovalPage('ABCD-EFGH', 'link', 'Kilo', device, RP_ID, APPROVAL_SESSION),
      deviceApprovalPage('ABCD-EFGH', 'typed', 'Kilo', device, RP_ID, APPROVAL_SESSION),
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
      confirmAppPage('Kilo', 'com.kilocode.kiloapp:/oauth/callback'),
    ]) {
      expect(response.headers.get('Content-Security-Policy')).toContain("connect-src 'self';");
    }
  });

  it('gives the confirm page its app scheme in form-action and no relying-party entry', () => {
    const policy = confirmAppPage('Kilo', 'com.kilocode.kiloapp:/oauth/callback').headers.get(
      'Content-Security-Policy'
    );
    expect(policy).toContain("form-action 'self' com.kilocode.kiloapp:;");
    expect(policy).not.toContain('well-known');
  });

  it('lets Cloudflare Turnstile run only on a sign-in page whose email form carries the widget', async () => {
    const response = signInPage(choices({ email: { turnstileSiteKey: '0x4AAAAAAA-test_key' } }));
    const policy = response.headers.get('Content-Security-Policy');
    expect(policy).toContain(
      "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com;"
    );
    const html = await response.text();
    expect(html).toContain(
      '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    );
    expect(html).toContain(
      '<div class="cf-turnstile" data-sitekey="0x4AAAAAAA-test_key" data-action="email-sign-in" data-response-field-name="cf-turnstile-response" data-theme="dark" data-size="compact"></div>'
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
      APPROVAL_SESSION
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
      APPROVAL_SESSION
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

describe('device sign-in markup', () => {
  it('escapes the signed-in account email as text', async () => {
    const accountEmail = `<b>&"'@example.test`;
    const html = await deviceApprovalPage(
      'ABCD-EFGH',
      'typed',
      'Kilo',
      { ...device, accountEmail },
      RP_ID,
      APPROVAL_SESSION
    ).text();
    expect(html).toContain('Signed in as <strong>&lt;b&gt;&amp;&quot;&#39;@example.test</strong>');
    expect(html).not.toContain(accountEmail);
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
});
