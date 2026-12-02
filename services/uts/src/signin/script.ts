import {
  UTS_DEVICE_DECISION_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_EMAIL_LINK_PATH,
  UTS_PASSKEY_OPTIONS_PATH,
  UTS_PASSKEY_VERIFY_PATH,
  UTS_SIGNIN_SCRIPT_PATH,
} from '@kilocode/uts-contracts';
import { createHash } from 'node:crypto';
import { RANDOM_CREDENTIAL } from '../token/credentials';

/**
 * The one script of the sign-in pages (src/signin/pages.ts), served from the issuer origin so the
 * pages' Content-Security-Policy allows only `script-src 'self'`. It converts WebAuthn options
 * and responses between JSON and the browser's binary form, and posts JSON to the passkey and
 * device endpoints with the session cookie. It moves the email link's token from the URL fragment
 * into a form post, and keeps the tab's device code from a link (below). It runs in every browser
 * that supports passkeys, so it uses no newer JSON helpers of the WebAuthn API.
 *
 * In production the relying-party id (`data-rp-id`) is the app host. On another host a ceremony
 * needs the browser's related-origin support (WebAuthn Level 3, section 5.11; design 5.14). The
 * script asks `PublicKeyCredential.getClientCapabilities()` first (section 5.1.7):
 * `relatedOrigins: false`, or no WebAuthn at all, hides every `data-passkey` element and shows the
 * page's `passkey-unavailable` notice before any challenge is asked for. A missing key means "not
 * known", and older browsers lack the method; such a browser finds out at the ceremony: when rp.id
 * is not the page's host, `SecurityError` means that the browser has no related-origin support or
 * the related-origin check failed (sections 5.1.3.1 and 5.1.4.3), and the page then shows the same
 * notice. `NotAllowedError` stays an ordinary failure the user can retry, because the
 * specification also uses it for a cancelled ceremony. So a passkey sign-in or registration on
 * such a browser never fails without saying why.
 */
const SCRIPT = `'use strict';
(() => {
  const OPTIONS = ${JSON.stringify(UTS_PASSKEY_OPTIONS_PATH)};
  const VERIFY = ${JSON.stringify(UTS_PASSKEY_VERIFY_PATH)};
  const DECISION = ${JSON.stringify(UTS_DEVICE_DECISION_PATH)};
  const DEVICE = ${JSON.stringify(UTS_DEVICE_VERIFICATION_PATH)};
  const EMAIL_LINK = ${JSON.stringify(UTS_EMAIL_LINK_PATH)};
  const CREDENTIAL = new RegExp(${JSON.stringify(RANDOM_CREDENTIAL.source)});
  const TRANSPORTS = ['ble', 'hybrid', 'internal', 'nfc', 'usb', 'smart-card', 'cable'];
  const PAGE = document.body.dataset.page;
  if (PAGE === 'guided-return') document.getElementById('guided-return')?.requestSubmit();

  const toBytes = value => {
    const text = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4));
    return Uint8Array.from(text, character => character.charCodeAt(0));
  };
  const fromBytes = buffer => {
    let text = '';
    for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
    return btoa(text).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  const status = message => {
    const element = document.getElementById('status');
    if (element) element.textContent = message;
  };

  const RP_ID = document.body.dataset.rpId;
  const HOST = window.location.hostname;
  const RELATED = typeof RP_ID === 'string' && HOST !== RP_ID && !HOST.endsWith('.' + RP_ID);
  const UNAVAILABLE = 'passkey_unavailable';

  // 'available', 'unavailable', or 'unknown' when only a ceremony can tell.
  const support = (async () => {
    if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) return 'unavailable';
    if (!RELATED) return 'available';
    if (typeof PublicKeyCredential.getClientCapabilities !== 'function') return 'unknown';
    try {
      const capabilities = await PublicKeyCredential.getClientCapabilities();
      if (capabilities.relatedOrigins === true) return 'available';
      if (capabilities.relatedOrigins === false) return 'unavailable';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  })();

  const showUnavailable = () => {
    for (const element of document.querySelectorAll('[data-passkey]')) element.hidden = true;
    const notice = document.getElementById('passkey-unavailable');
    if (notice) notice.hidden = false;
    status('');
  };
  if (RP_ID !== undefined) {
    support.then(state => {
      if (state === 'unavailable') showUnavailable();
    });
  }

  // Before a challenge is asked for: refuses at once where the browser said it cannot.
  const requireSupport = async () => {
    if ((await support) === 'unavailable') throw new Error(UNAVAILABLE);
  };
  // One WebAuthn call: a SecurityError on another host than the relying party means the browser
  // cannot use its passkeys here.
  const webauthn = async call => {
    try {
      return await call();
    } catch (error) {
      if (RELATED && error && error.name === 'SecurityError') throw new Error(UNAVAILABLE);
      throw error;
    }
  };

  const post = async (path, body) => {
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, data };
  };
  const failure = data => new Error(typeof data.error === 'string' ? data.error : 'failed');

  const assertionJson = credential => ({
    id: credential.id,
    rawId: fromBytes(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment || undefined,
    clientExtensionResults: {},
    response: {
      clientDataJSON: fromBytes(credential.response.clientDataJSON),
      authenticatorData: fromBytes(credential.response.authenticatorData),
      signature: fromBytes(credential.response.signature),
      userHandle: credential.response.userHandle ? fromBytes(credential.response.userHandle) : undefined,
    },
  });
  const attestationJson = credential => ({
    id: credential.id,
    rawId: fromBytes(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment || undefined,
    clientExtensionResults: {},
    response: {
      clientDataJSON: fromBytes(credential.response.clientDataJSON),
      attestationObject: fromBytes(credential.response.attestationObject),
      transports: (credential.response.getTransports ? credential.response.getTransports() : [])
        .filter(transport => TRANSPORTS.includes(transport)),
    },
  });

  const assertion = async (ceremony, continuation) => {
    await requireSupport();
    const options = await post(OPTIONS, { ceremony, continuation });
    if (!options.ok) throw failure(options.data);
    const publicKey = options.data.options;
    const credential = await webauthn(() => navigator.credentials.get({
      publicKey: {
        ...publicKey,
        challenge: toBytes(publicKey.challenge),
        allowCredentials: (publicKey.allowCredentials || []).map(item => ({ ...item, id: toBytes(item.id) })),
      },
    }));
    const verified = await post(VERIFY, { ceremony, continuation, response: assertionJson(credential) });
    if (!verified.ok) throw failure(verified.data);
    return verified.data;
  };

  const register = async name => {
    await requireSupport();
    const options = await post(OPTIONS, { ceremony: 'registration' });
    if (!options.ok) throw failure(options.data);
    const publicKey = options.data.options;
    const credential = await webauthn(() => navigator.credentials.create({
      publicKey: {
        ...publicKey,
        challenge: toBytes(publicKey.challenge),
        user: { ...publicKey.user, id: toBytes(publicKey.user.id) },
        excludeCredentials: (publicKey.excludeCredentials || []).map(item => ({ ...item, id: toBytes(item.id) })),
      },
    }));
    const verified = await post(VERIFY, { ceremony: 'registration', response: attestationJson(credential), name });
    if (!verified.ok) throw failure(verified.data);
    return verified.data;
  };

  const decide = async approve => {
    const element = document.getElementById('device-user-code');
    const decision = {
      user_code: element.dataset.userCode,
      source: element.dataset.codeSource,
      approval_session: element.dataset.approvalSession,
      approve,
    };
    let result = await post(DECISION, decision);
    if (!result.ok && result.data.error === 'gate_required') {
      status('Confirm with your passkey.');
      await assertion('step_up');
      result = await post(DECISION, decision);
    }
    if (result.data.error === 'session_changed') {
      throw new Error('Your sign-in changed. Go back and enter the code again.');
    }
    if (!result.ok) throw failure(result.data);
    return result.data.outcome;
  };

  const on = (id, handler) => {
    const element = document.getElementById(id);
    if (!element) return;
    element.addEventListener('click', async () => {
      element.disabled = true;
      try {
        await handler();
      } catch (error) {
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        const previousSignIn = id === 'passkey-sign-in' && document.getElementById('previous-sign-in');
        if (previousSignIn && error instanceof Error && error.message === 'unknown_passkey') {
          status('Use your previous sign-in method once to move your account.');
          element.disabled = false;
          return;
        }
        status('That did not work: ' + (error instanceof Error ? error.message : 'failed'));
        element.disabled = false;
      }
    });
  };

  on('passkey-sign-in', async () => {
    status('Waiting for your passkey.');
    await assertion('sign_in');
    status('Signed in.');
    window.location.reload();
  });
  on('passkey-register', async () => {
    const name = document.getElementById('passkey-name').value;
    status('Waiting for your passkey.');
    await register(name);
    status('Passkey added.');
  });
  on('staff-step-up', async () => {
    const continuation = new URLSearchParams(window.location.hash.slice(1)).get('continuation');
    if (!continuation) throw new Error('Start verification from the staff tools.');
    status('Waiting for your passkey.');
    const result = await assertion('staff_step_up', continuation);
    window.location.assign(result.return_to);
  });
  on('device-approve', async () => {
    await decide(true);
    status('Device approved. You can return to your device.');
  });
  on('device-deny', async () => {
    await decide(false);
    status('Device sign-in denied.');
  });

  // The tab's device code from a link (src/signin/device/continuation.ts). The fragment of
  // verification_uri_complete (\`#user_code=\`) or a continuation's handoff puts it in
  // sessionStorage, which belongs to this tab alone, for 10 minutes, the life of a device code.
  // The entry page and the device sign-in page's email form read it; a page after a lookup ends
  // it. A browser that refuses storage fills nothing, and the user types the code.
  const DEVICE_CODE_KEY = 'uts.device_code';
  const DEVICE_CODE_LIFE_MS = 600000;
  const storage = (() => {
    try {
      return window.sessionStorage || null;
    } catch {
      return null;
    }
  })();
  // Keeps a well-formed code (RFC 8628 section 6.1: case, spaces and dashes do not count), and
  // ends the kept one for anything else.
  const keepDeviceCode = value => {
    const plain = typeof value === 'string' ? value.toUpperCase().replace(/[\\s-]/g, '') : '';
    try {
      if (/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/.test(plain)) {
        const code = plain.slice(0, 4) + '-' + plain.slice(4);
        storage.setItem(DEVICE_CODE_KEY, JSON.stringify({ code, expires: Date.now() + DEVICE_CODE_LIFE_MS }));
      } else {
        storage.removeItem(DEVICE_CODE_KEY);
      }
    } catch {
      // No storage: nothing is kept.
    }
  };
  const deviceCode = () => {
    try {
      const kept = JSON.parse(storage.getItem(DEVICE_CODE_KEY) || 'null');
      return kept && typeof kept.code === 'string' && kept.expires > Date.now() ? kept.code : null;
    } catch {
      return null;
    }
  };
  // A fragment with \`user_code\` leaves the address bar and the history entry once its code is kept.
  const takeDeviceFragment = () => {
    const code = new URLSearchParams(window.location.hash.slice(1)).get('user_code');
    if (code === null) return false;
    keepDeviceCode(code);
    window.history.replaceState(null, '', DEVICE + window.location.search);
    return true;
  };
  if (window.location.pathname === DEVICE) {
    takeDeviceFragment();
    const handoff = document.getElementById('device-code-handoff');
    if (handoff) {
      keepDeviceCode(handoff.dataset.code);
      // The code is kept, so the continuation's id (\`?flow=\`, no secret) leaves the address bar.
      window.history.replaceState(null, '', DEVICE);
    } else if (window.location.search !== '') {
      // Without a handoff only one well-formed continuation id stays: after a store failure the
      // server kept its cookie, and a reload of the same URL hands the code over then. Anything
      // else, such as a query-form \`user_code\` the page could not answer, leaves the address bar.
      const flows = new URLSearchParams(window.location.search).getAll('flow');
      const kept = flows.length === 1 && /^[0-9a-f]{32}$/.test(flows[0]) ? '?flow=' + flows[0] : '';
      if (window.location.search !== kept) window.history.replaceState(null, '', DEVICE + kept);
    }
    // A device link pasted into a tab already on this path changes only the fragment; the page
    // then loads again, filled with the new code.
    window.addEventListener('hashchange', () => {
      if (takeDeviceFragment()) window.location.assign(DEVICE);
    });
  }
  if (PAGE === 'device-approval' || PAGE === 'device-retry' || PAGE === 'device-message') {
    keepDeviceCode(null);
  }
  const linkedCode = deviceCode();
  if (PAGE === 'device-entry' && linkedCode !== null) {
    document.getElementById('user-code').value = linkedCode;
    document.getElementById('linked-code').value = linkedCode;
    document.getElementById('linked-code-note').hidden = false;
  }
  const emailDeviceCode = document.getElementById('email-device-code');
  if (emailDeviceCode && linkedCode !== null) emailDeviceCode.value = linkedCode;

  // The email link: the token is the fragment's \`t\`, which the browser never sends. The
  // fragment leaves the address bar and the history entry first; then a form posts the token for
  // the confirmation page. A fragment that a mail scanner or link rewriter dropped or cut shows
  // the landing page's notice instead. A link pasted into a tab already on this path (the landing,
  // confirmation or refusal page) changes only the fragment and loads nothing, so \`hashchange\`
  // runs the same steps.
  const postLinkToken = token => {
    const form = document.createElement('form');
    form.method = 'post';
    form.action = EMAIL_LINK;
    for (const [name, value] of [['step', 'review'], ['token', token]]) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
  };
  const openLinkFragment = () => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get('t');
    if (window.location.hash !== '') window.history.replaceState(null, '', EMAIL_LINK);
    if (token !== null && CREDENTIAL.test(token)) {
      postLinkToken(token);
      return;
    }
    const opening = document.getElementById('email-link-opening');
    const missing = document.getElementById('email-link-missing');
    if (opening && missing) {
      opening.hidden = true;
      missing.hidden = false;
    } else {
      status('This link is incomplete or expired. Request a new link.');
    }
  };
  if (window.location.pathname === EMAIL_LINK) {
    if (PAGE === 'email-link-landing') openLinkFragment();
    window.addEventListener('hashchange', () => {
      if (window.location.hash !== '') openLinkFragment();
    });
  }

  // The consent form's Allow button when the session needs the tier B passkey check first: the
  // step-up runs, then the same button submits the form, which the page checked already.
  const consentForm = document.getElementById('consent-form');
  if (consentForm) {
    consentForm.addEventListener('submit', async event => {
      const submitter = event.submitter;
      if (!submitter || !submitter.hasAttribute('data-step-up')) return;
      event.preventDefault();
      submitter.disabled = true;
      try {
        status('Confirm with your passkey.');
        await assertion('step_up');
        submitter.removeAttribute('data-step-up');
        submitter.disabled = false;
        consentForm.requestSubmit(submitter);
      } catch (error) {
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        status('That did not work: ' + (error instanceof Error ? error.message : 'failed'));
        submitter.disabled = false;
      }
    });
  }
})();
`;

/**
 * The script's version, a hash of its text. The pages load `SIGNIN_SCRIPT_URL`, so a page always
 * names the script it was rendered with, and a browser never runs a cached older script on a newer
 * page. Only the current version is cached, for a year and as immutable; any other `v` (a page of
 * another deployment, during a gradual rollout) is answered with this script and `no-store`, so no
 * cache keeps this text under another version's URL.
 */
const SCRIPT_VERSION = createHash('sha256').update(SCRIPT, 'utf8').digest('base64url').slice(0, 16);

export const SIGNIN_SCRIPT_URL = `${UTS_SIGNIN_SCRIPT_PATH}?v=${SCRIPT_VERSION}`;

export function signInScript(request: Request): Response {
  const current = new URL(request.url).searchParams.get('v') === SCRIPT_VERSION;
  return new Response(SCRIPT, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
