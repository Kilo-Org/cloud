import {
  DEFAULT_PASSKEY_NAME,
  PASSKEY_TRANSPORTS,
  UTS_DEVICE_CODE_LIFETIME_SECONDS,
  UTS_DEVICE_DECISION_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_EMAIL_LINK_PATH,
  UTS_PASSKEY_OPTIONS_PATH,
  UTS_PASSKEY_STEP_UP_CONTEXT_HEADER,
  UTS_WEB_EMAIL_MAX_LENGTH,
  UTS_PASSKEY_VERIFY_PATH,
  UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
  UTS_SECRET_CRUD_CONFIRM_START_PATH,
  UTS_SIGNIN_SCRIPT_PATH,
} from '@kilocode/uts-contracts';
import { createHash } from 'node:crypto';
import { PERSONAL_ORG_VALUE, SERVICE_ACCOUNT_CREATE_VALUE } from './consent-form';
import { DEVICE_FLOW_FORMAT, DEVICE_FLOW_PARAM } from './device/continuation';
import { USER_CODE_ALPHABET, USER_CODE_GROUP_SIZE, USER_CODE_LENGTH } from './device/user-code';
import { TURNSTILE_RESPONSE_FIELD } from './email/turnstile';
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
 * the related-origin check failed (sections 5.1.3.1 and 5.1.4.3), and the page then shows the
 * same notice. A cancelled ceremony (`NotAllowedError` or `AbortError`) is quiet: the user
 * changed their mind, so the page says nothing and re-enables its controls. Every other
 * refusal shows the friendly line for its reason (`PASSKEY_ERRORS`). So a passkey sign-in or
 * registration on such a browser never fails without saying why.
 */
const SCRIPT = `'use strict';
(() => {
  const OPTIONS = ${JSON.stringify(UTS_PASSKEY_OPTIONS_PATH)};
  const VERIFY = ${JSON.stringify(UTS_PASSKEY_VERIFY_PATH)};
  const DECISION = ${JSON.stringify(UTS_DEVICE_DECISION_PATH)};
  const DEVICE = ${JSON.stringify(UTS_DEVICE_VERIFICATION_PATH)};
  const EMAIL_LINK = ${JSON.stringify(UTS_EMAIL_LINK_PATH)};
  const CONFIRM_START = ${JSON.stringify(UTS_SECRET_CRUD_CONFIRM_START_PATH)};
  const CONFIRM_FINISH = ${JSON.stringify(UTS_SECRET_CRUD_CONFIRM_FINISH_PATH)};
  const STEP_UP_CONTEXT = ${JSON.stringify(UTS_PASSKEY_STEP_UP_CONTEXT_HEADER)};
  const DEFAULT_NAME = ${JSON.stringify(DEFAULT_PASSKEY_NAME)};
  const TURNSTILE_FIELD = ${JSON.stringify(TURNSTILE_RESPONSE_FIELD)};
  const PERSONAL_ORG_VALUE = ${JSON.stringify(PERSONAL_ORG_VALUE)};
  const SERVICE_ACCOUNT_CREATE_VALUE = ${JSON.stringify(SERVICE_ACCOUNT_CREATE_VALUE)};
  const TURNSTILE_FIELD_SELECTOR = 'input[name="' + TURNSTILE_FIELD + '"]';
  const CREDENTIAL = new RegExp(${JSON.stringify(RANDOM_CREDENTIAL.source)});
  const FLOW_PARAM = ${JSON.stringify(DEVICE_FLOW_PARAM)};
  const FLOW_FORMAT = new RegExp(${JSON.stringify(DEVICE_FLOW_FORMAT.source)});
  const CODE_ALPHABET = ${JSON.stringify(USER_CODE_ALPHABET)};
  const CODE_LENGTH = ${JSON.stringify(USER_CODE_LENGTH)};
  const CODE_GROUP_SIZE = ${JSON.stringify(USER_CODE_GROUP_SIZE)};
  const CODE_EXACT = new RegExp('^[' + CODE_ALPHABET + ']{' + CODE_LENGTH + '}$');
  const formatCode = code =>
    code.length === CODE_LENGTH
      ? code.slice(0, CODE_GROUP_SIZE) + '-' + code.slice(CODE_GROUP_SIZE)
      : code;
  const TRANSPORTS = ${JSON.stringify(PASSKEY_TRANSPORTS)};
  const PAGE = document.body.dataset.page;

  const toBytes = value => {
    const text = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4));
    return Uint8Array.from(text, character => character.charCodeAt(0));
  };
  const fromBytes = buffer => {
    let text = '';
    for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
    return btoa(text).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  const status = (message, tone = 'info') => {
    const element = document.getElementById('status');
    if (!element) return;
    element.textContent = message;
    if (message === '') element.removeAttribute('data-tone');
    else element.setAttribute('data-tone', tone);
  };
  // An operation that disables its controls registers how to release them: a page the browser
  // restores from its history cache runs \`pageshow\` and asks each operation, never every button.
  const restorations = [];
  const onRestore = reset => restorations.push(reset);
  // Show ceremony progress inside the pressed button instead of duplicating it in #status.
  const setBusy = (button, label) => {
    if (!button) return () => {};
    const previous = typeof button.innerHTML === 'string' ? button.innerHTML : null;
    const previousText = button.textContent;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (typeof button.replaceChildren === 'function' && typeof document.createElement === 'function') {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      spinner.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.textContent = label;
      button.replaceChildren(spinner, text);
    } else {
      button.textContent = label;
    }
    let released = false;
    return (reenable = true) => {
      if (released) return;
      released = true;
      button.removeAttribute('aria-busy');
      if (previous !== null) button.innerHTML = previous;
      else button.textContent = previousText;
      if (reenable) button.disabled = false;
    };
  };

  // In-place swap between primary and secondary provider tiles: both views share one CSS grid
  // cell and visibility is driven by #other-providers-state:checked, so pointer clicks and
  // keyboard Space switch views even if this script fails to load. Wired at the top of the script
  // so nothing later can block Enter/Escape support, aria-expanded, focus management or inert
  // synchronization. \`inert\` is set here (never in static HTML) so scripting-disabled browsers
  // keep every link interactive under the noscript fallback rules.
  const hasSelectorSupport =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('selector(:has(*))');
  const providerViews = document.getElementById('provider-views');
  const providerViewsState = document.getElementById('other-providers-state');
  const providerViewMain = document.getElementById('provider-view-main');
  const providerViewOther = document.getElementById('provider-view-other');
  if (
    hasSelectorSupport &&
    providerViews &&
    providerViewsState &&
    providerViewMain &&
    providerViewOther
  ) {
    let keyboardToggle = false;
    // Upgrade the native checkbox to a disclosure button only once script handlers (Enter,
    // Escape and live aria-expanded) are wired; if the script fails to load, the native
    // checkbox role keeps Space activation and live checked state accurate on its own.
    providerViewsState.setAttribute('role', 'button');
    const syncProviderViews = (focusMode = null) => {
      const showOther = Boolean(providerViewsState.checked);
      providerViews.dataset.view = showOther ? 'other' : 'main';
      providerViewMain.inert = showOther;
      providerViewOther.inert = !showOther;
      providerViewsState.setAttribute('aria-expanded', showOther ? 'true' : 'false');
      if (focusMode !== 'keyboard') return;
      const focusTarget = showOther
        ? providerViewOther.querySelector('a') || providerViewsState
        : providerViewsState;
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus({ preventScroll: true });
      }
    };
    syncProviderViews(null);
    onRestore(() => syncProviderViews(null));
    providerViewsState.addEventListener('change', () => {
      const mode = keyboardToggle ? 'keyboard' : null;
      keyboardToggle = false;
      syncProviderViews(mode);
    });
    providerViewsState.addEventListener('keydown', event => {
      if (!event) return;
      if (event.key === ' ') {
        keyboardToggle = true;
        return;
      }
      if (event.key === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        providerViewsState.checked = !providerViewsState.checked;
        syncProviderViews('keyboard');
      }
    });
    providerViewOther.addEventListener('keydown', event => {
      if (event && event.key === 'Escape') {
        providerViewsState.checked = false;
        syncProviderViews('keyboard');
      }
    });
  }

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

  let passkeysUnavailable = false;
  let syncConsentStepUp = null;
  const showUnavailable = () => {
    passkeysUnavailable = true;
    const passkeys = document.querySelectorAll('[data-passkey]');
    for (const element of passkeys) element.hidden = true;
    // A consent page whose selected organization needs no passkey has no such control: the notice
    // would say the page cannot do what it is waiting to do, so it stays hidden there.
    if (passkeys.length > 0 || PAGE !== 'consent') {
      const notice = document.getElementById('passkey-unavailable');
      if (notice) notice.hidden = false;
    }
    if (syncConsentStepUp) syncConsentStepUp();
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

  const post = async (path, body, headers = {}) => {
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, data };
  };
  const failure = data => {
    const error = new Error(typeof data.error === 'string' ? data.error : 'failed');
    // Only a verified sso_required answer names the address; every other refusal answers with
    // its reason alone, so a payload without one changes nothing.
    if (typeof data.email === 'string' && data.email !== '') error.email = data.email;
    // Only an authenticated step_up refusal says whether the session is fresh or signed in
    // through SSO; the device page picks the recovery that can approve with it.
    if (typeof data.recent === 'boolean') error.recent = data.recent;
    if (typeof data.sso === 'boolean') error.sso = data.sso;
    return error;
  };

  // The WebAuthn Level 3 signals (section 5.1.10) tell the browser's passkey provider which of its
  // passkeys the relying party still accepts and under which name. Each is a hint: a browser
  // without the method, or a provider that refuses it, changes nothing on the page.
  const signalPasskeys = (method, options) => {
    if (typeof RP_ID !== 'string' || typeof PublicKeyCredential === 'undefined') return;
    const signal = PublicKeyCredential[method];
    if (typeof signal !== 'function') return;
    try {
      Promise.resolve(signal.call(PublicKeyCredential, { rpId: RP_ID, ...options })).catch(() => {});
    } catch {}
  };
  // Every passkey a user handle still has: the provider hides the handle's others.
  const signalAccepted = (userId, credentialIds) => {
    if (typeof userId !== 'string' || userId === '' || !Array.isArray(credentialIds)) return;
    if (!credentialIds.every(id => typeof id === 'string' && id !== '')) return;
    signalPasskeys('signalAllAcceptedCredentials', { userId, allAcceptedCredentialIds: credentialIds });
  };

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

  // One passkey sign-in ceremony at a time. The passkey tile and the page's autofill both start
  // one; from the moment a credential is picked, its ceremony owns the sign-in, the tile is
  // disabled, and no second ceremony may post a verification beside it. An autofill request that
  // aborts before a pick never claims, so its abort cannot release a claim the tile holds.
  let signInOwner = null;
  const passkeyTile = document.getElementById('passkey-sign-in');
  // Where a completed passkey sign-in goes: the page's own selector-free return path (the
  // authorization request, or the device page), never the page that showed the picker, so a
  // picker reached from "Use another sign-in method" cannot come back after the sign-in. Only a
  // same-origin relative path is navigated to: another origin, a scheme, a backslash or a control
  // character a browser folds into one reloads the page instead.
  const SAFE_RETURN = /^\\/(?![\\/\\\\])[^\\x00-\\x20\\\\]*$/;
  // The passkey step-up page returns to the absolute admin URL its server validated; only that
  // shape is navigated to, so a rewritten attribute cannot leave for another origin.
  const SAFE_ADMIN_RETURN = /^https?:\\/\\/[^/?#@\\\\]+\\/admin(?:[/?#]|$)/;
  const finishSignIn = () => {
    const returnTo = passkeyTile === null ? null : passkeyTile.dataset.returnTo;
    if (typeof returnTo === 'string' && SAFE_RETURN.test(returnTo)) {
      window.location.assign(returnTo);
      return;
    }
    window.location.reload();
  };
  const claimSignIn = owner => {
    if (signInOwner !== null) return signInOwner === owner;
    signInOwner = owner;
    if (passkeyTile) passkeyTile.disabled = true;
    return true;
  };
  const releaseSignIn = owner => {
    if (signInOwner !== owner) return;
    signInOwner = null;
    if (passkeyTile) passkeyTile.disabled = false;
  };

  // \`request\` adds to the get call: the passkey autofill passes \`mediation\` and its \`signal\`.
  // An aborted signal stops the ceremony before each step, so no get starts after the abort.
  // \`owner\` is the ceremony that claims the sign-in once a credential is picked (above).
  const assertion = async (ceremony, request = {}, owner = null) => {
    const stopIfAborted = () => {
      if (request.signal && request.signal.aborted) throw Object.assign(new Error('Aborted.'), { name: 'AbortError' });
    };
    await requireSupport();
    stopIfAborted();
    // A step-up's context is a header, never part of the JSON body: a page served by this script
    // must still pass the previous Worker's strict body schema during a rollout. The device
    // approval names itself on the options call only; a staff step-up names its exact
    // scope-bound purpose on both calls, because it is bound into the stored challenge hash and
    // written to the session's handle proof.
    const staffContext =
      typeof request.stepUpPurpose === 'string' && request.stepUpPurpose !== ''
        ? { [STEP_UP_CONTEXT]: request.stepUpPurpose }
        : {};
    const options = await post(
      OPTIONS,
      {
        ceremony,
        ...(request.mediation === 'conditional' ? { autofill: true } : {}),
        ...(typeof request.expectedSessionId === 'string' ? { expectedSessionId: request.expectedSessionId } : {}),
      },
      request.device === true ? { [STEP_UP_CONTEXT]: 'device' } : staffContext
    );
    if (!options.ok) throw failure(options.data);
    stopIfAborted();
    const publicKey = options.data.options;
    const credential = await webauthn(() => navigator.credentials.get({
      ...request,
      publicKey: {
        ...publicKey,
        challenge: toBytes(publicKey.challenge),
        allowCredentials: (publicKey.allowCredentials || []).map(item => ({ ...item, id: toBytes(item.id) })),
      },
    }));
    // The user picked a passkey: claim the sign-in before its verification goes out.
    if (ceremony === 'sign_in' && owner !== null && !claimSignIn(owner)) {
      throw Object.assign(new Error('Aborted.'), { name: 'AbortError' });
    }
    const verified = await post(VERIFY, {
      ceremony,
      response: assertionJson(credential),
      ...(typeof request.expectedSessionId === 'string' ? { expectedSessionId: request.expectedSessionId } : {}),
    }, staffContext);
    if (!verified.ok) {
      // The relying party holds no such credential: the provider may stop offering it.
      if (ceremony === 'sign_in' && verified.data && verified.data.unknown_credential === true) {
        signalPasskeys('signalUnknownCredential', { credentialId: fromBytes(credential.rawId) });
      }
      // \`picked\`: the user chose a passkey and the server refused it, the one autofill failure
      // the page reports.
      throw Object.assign(failure(verified.data), { picked: true });
    }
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
    // The account's passkeys after this one, as the server read them under the account lock.
    if (verified.data && Array.isArray(verified.data.accepted)) {
      for (const user of verified.data.accepted) {
        if (user) signalAccepted(user.user_id, user.credential_ids);
      }
    }
    return verified.data;
  };

  // The friendly line for each passkey refusal reason; an unlisted reason keeps its own text.
  // A user who cancels the browser prompt (NotAllowedError) or whose request was aborted
  // (AbortError) changed nothing and gets no error line at all.
  const PASSKEY_ERRORS = {
    unknown_passkey: 'That passkey is not recognized for this account. Use another sign-in method.',
    passkey_refused: 'That passkey was refused. Try again, or use another sign-in method.',
    account_managed_by_web:
      'This account is managed in your Kilo account settings, so a passkey cannot be added here.',
    gate_required: 'Passkey enrollment must be started from your account settings.',
    wrong_account: 'This approval was started by another account.',
    no_passkey: 'This account has no passkey. Sign in another way.',
    no_session: 'Your sign-in ended. Start again.',
    unknown_challenge: 'That passkey check expired. Try again.',
    challenge_used: 'That passkey check was already used. Try again.',
    limit_reached: 'This account already has the most passkeys it can hold.',
    already_registered: 'That passkey is already on this account.',
    account_inactive: 'This account cannot sign in right now.',
    session_mismatch: 'Your sign-in changed. Reload this page and try again.',
    hardware_passkey_required:
      'This check needs a passkey that stays on one device, such as a security key. Add one, then try again.',
    rate_limited: 'Too many attempts. Wait a moment and try again.',
    temporarily_unavailable: 'Passkeys are not available right now. Try again in a moment.',
  };
  const passkeyCancelled = error =>
    error !== null &&
    typeof error === 'object' &&
    (error.name === 'NotAllowedError' || error.name === 'AbortError');
  // A listed refusal keeps its friendly line; any other error keeps its own message, so a caller
  // that prefixes "That did not work: " never repeats it.
  const passkeyMessage = error =>
    error instanceof Error && Object.hasOwn(PASSKEY_ERRORS, error.message)
      ? PASSKEY_ERRORS[error.message]
      : error instanceof Error && error.message !== ''
        ? error.message
        : 'failed';

  // A refused decision, with whether the code is still pending: only then can the user try again.
  const DECISION_ERRORS = {
    no_session: 'Your sign-in ended. Enter the code again.',
    unknown_code: 'That code is unknown or has expired. Check the code on your device.',
    too_many_attempts: 'Too many wrong codes. Try again in an hour.',
    rate_limited: 'Too many recent authorizations. Wait a minute and retry.',
    grant_limit:
      'This account has too many active sign-ins and apps. Remove one you no longer use, wait about 20 minutes, then start a new sign-in on your device.',
    session_changed: 'Your sign-in changed. Go back and enter the code again.',
    gate_required: 'This sign-in needs a passkey check first. Try again.',
    consent_required: 'Tick each box to allow this access.',
    org_denied: 'You cannot approve access for that organization. Check your selection and sign-in.',
    client_denied: 'This app can no longer use this sign-in request. Start again on your device.',
    server_error: 'The decision did not go through. Try again.',
    temporarily_unavailable: 'The decision did not go through. Try again in a moment.',
  };
  const DECISION_SETTLED = ['no_session', 'unknown_code', 'too_many_attempts', 'session_changed', 'client_denied'];
  const decisionFailure = data => {
    const code = typeof data.error === 'string' ? data.error : 'failed';
    const error = new Error(DECISION_ERRORS[code] || 'The decision did not go through.');
    error.settled = DECISION_SETTLED.includes(code);
    if (typeof data.manage_url === 'string') error.manageUrl = data.manage_url;
    return error;
  };

  const decide = async approve => {
    const element = document.getElementById('device-user-code');
    const decision = {
      user_code: element.dataset.userCode,
      source: element.dataset.codeSource,
      approval_session: element.dataset.approvalSession,
      approval_binding: element.dataset.approvalBinding,
      device_code_id: element.dataset.deviceCodeId,
      approve,
    };
    const consent = document.getElementById('device-consent');
    if (consent) {
      const boxes = [...consent.querySelectorAll('input[name="consent"]')];
      const org = document.getElementById('consent-organization');
      if (approve && boxes.some(box => !box.checked)) throw decisionFailure({ error: 'consent_required' });
      if (approve && org && org.required && !org.value) throw decisionFailure({ error: 'org_denied' });
      const organization = approve ? org?.value || null : null;
      const binding = !approve ? consent.dataset.denialBinding : organization === null
        ? consent.dataset.personalBinding
        : org.selectedOptions[0].dataset.approvalBinding;
      if (!binding) throw decisionFailure({ error: 'org_denied' });
      decision.third_party = {
        device_code_id: consent.dataset.deviceCodeId,
        page_binding: consent.dataset.pageBinding,
        binding,
        organization,
        consent: boxes.filter(box => box.checked).map(box => box.value),
      };
    }
    let result = await post(DECISION, decision);
    if (!result.ok && result.data.error === 'gate_required') {
      status('Confirm with your passkey.');
      // The step-up belongs to the session this page showed: another tab's cookie never
      // completes it for the account named here. device marks the one page whose refusal
      // offers the SSO recovery; the assertion sends it as a header, never in the body.
      const expectedSessionId = element.dataset.sessionId;
      await assertion('step_up', {
        device: true,
        ...(typeof expectedSessionId === 'string' ? { expectedSessionId } : {}),
      });
      result = await post(DECISION, decision);
    }
    if (!result.ok) throw decisionFailure(result.data);
    return result.data.outcome;
  };

  const on = (id, handler, busyLabel = null) => {
    const element = document.getElementById(id);
    if (!element) return;
    let releaseBusy = () => {};
    onRestore(() => releaseBusy(true));
    element.addEventListener('click', async () => {
      releaseBusy = busyLabel === null ? () => {} : setBusy(element, busyLabel);
      element.disabled = true;
      try {
        await handler(() => releaseBusy(false));
      } catch (error) {
        releaseBusy(true);
        element.disabled = false;
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        if (passkeyCancelled(error)) {
          status('');
          return;
        }
        status('That did not work: ' + passkeyMessage(error), 'error');
        if (typeof element.focus === 'function') element.focus();
      }
    });
  };

  // Passkey autofill (WebAuthn conditional mediation): where the browser offers it and can use
  // this relying party's passkeys here, one pending request lets the address field's autofill
  // (\`autocomplete="email webauthn"\`) list the account's passkeys; picking one signs in as the
  // passkey tile does. The tile stays for browsers without conditional UI. The tile, or a page
  // restored from the history cache, aborts the pending request first: a browser runs one WebAuthn
  // request at a time. Aborting, or the user dismissing the list, changes nothing on the page.
  // The request is claimed before its first wait, so a tile click during the wait aborts it too.
  // Its challenge lasts five minutes: a request older than four is replaced only while the page
  // is visible, after recent user interaction, and at most a bounded number of times per page
  // load. The periodic check starts only once the user interacts, stops after each refresh or
  // once the five-minute idle window passes, and the address field refreshes immediately on
  // focus or press while a stale request is pending.
  const AUTOFILL_REFRESH_MS = 4 * 60 * 1000;
  const AUTOFILL_CHECK_MS = 30 * 1000;
  const AUTOFILL_IDLE_MS = 5 * 60 * 1000;
  const AUTOFILL_MAX_REFRESHES = 5;
  const emailField = document.getElementById('email-address');
  const lengthNote = document.getElementById('email-length-note');
  const updateLengthNote = () => {
    if (emailField && lengthNote) {
      lengthNote.hidden = emailField.value.trim().length <= ${UTS_WEB_EMAIL_MAX_LENGTH};
    }
  };
  if (emailField && lengthNote) {
    emailField.addEventListener('input', updateLengthNote);
    updateLengthNote();
  }
  const autofillField = emailField || document.getElementById('sso-email');
  const fillAddress = email => {
    if (!autofillField) return;
    autofillField.value = email;
    updateLengthNote();
  };
  // The passkey refusal of an address whose organization requires SSO. The server verified the
  // passkey first, so the notice may name the address and pre-fill the page's own field. The
  // button submits the address form the page already has: an email form hands an SSO domain to
  // its organization before Turnstile (src/signin/email/routes.ts), and an SSO-only page posts
  // its SSO form. Nothing redirects by itself: every other method and passkey stays usable, so
  // someone who picked a work passkey by mistake can pick another.
  const ssoNotice = document.getElementById('passkey-sso-notice');
  const ssoBody = document.getElementById('passkey-sso-body');
  const ssoContinue = document.getElementById('passkey-sso-continue');
  const addressForm = document.getElementById('email-form') || document.getElementById('sso-form');
  let ssoEmail = null;
  const SSO_REQUIRED =
    'Your organization requires single sign-on. Continue through your organization instead.';
  const hideSsoNotice = () => {
    if (ssoNotice) ssoNotice.hidden = true;
  };
  const showSsoNotice = email => {
    ssoEmail = typeof email === 'string' && email !== '' ? email : null;
    // The address form is posting, or waiting on Turnstile: its own submit owns the field and the
    // next page, so nothing here rewrites the value, moves the focus or starts a submit.
    const busy = addressForm !== null && addressForm.getAttribute('aria-busy') === 'true';
    if (ssoContinue) {
      // Without a verified address the button would submit whatever the field already holds.
      ssoContinue.hidden = ssoEmail === null;
      ssoContinue.disabled = busy;
    }
    if (!busy && addressForm && ssoEmail !== null) fillAddress(ssoEmail);
    status('');
    // A page from an older deployment may have no notice: it still says why, in plain words.
    if (!ssoNotice) {
      status(SSO_REQUIRED);
      return;
    }
    if (ssoBody) {
      ssoBody.textContent =
        ssoEmail === null
          ? 'Passkeys cannot sign in to this account. Continue through your organization instead.'
          : 'Passkeys cannot sign in to ' + ssoEmail + '. Continue through your organization instead.';
    }
    ssoNotice.hidden = false;
    if (busy) return;
    // Without a verified address the button is hidden, so the user types it instead.
    const target =
      ssoEmail === null && autofillField ? autofillField : ssoContinue || autofillField;
    if (target && typeof target.focus === 'function') target.focus();
  };
  // Each form's own \`lock\`, so the legacy submit path (no \`requestSubmit\`) sets the same busy
  // state the submit event would.
  const formLocks = new Map();
  if (ssoContinue) {
    const reenable = () => {
      ssoContinue.disabled = false;
    };
    onRestore(reenable);
    if (addressForm) addressForm.addEventListener('input', reenable);
    ssoContinue.addEventListener('click', () => {
      if (!addressForm || ssoEmail === null) return;
      // A click while the form checks its Turnstile token, or posts, starts nothing new: the
      // form's own lock answers the first submit.
      if (addressForm.getAttribute('aria-busy') === 'true') return;
      fillAddress(ssoEmail);
      // A form that fails its required-field check must leave the button usable for the next
      // click; only a form that can submit posts and keeps the button out until the answer.
      if (typeof addressForm.checkValidity === 'function' && !addressForm.checkValidity()) return;
      ssoContinue.disabled = true;
      if (typeof addressForm.requestSubmit === 'function') {
        addressForm.requestSubmit();
        return;
      }
      // \`submit()\` runs no submit event, so the form's own lock (which the event would run) is
      // applied here: its button and aria-busy keep a second press out.
      const lock = formLocks.get(addressForm);
      if (lock) lock();
      addressForm.submit();
    });
  }
  let autofill = null;
  let armedAt = 0;
  let refresher = null;
  let refreshes = 0;
  let interactedAt = 0;
  const stopRefresher = () => {
    if (refresher !== null) {
      clearInterval(refresher);
      refresher = null;
    }
  };
  const endAutofill = () => {
    if (autofill !== null) autofill.abort();
    autofill = null;
    stopRefresher();
  };
  const refreshAutofill = () => {
    if (autofill === null) {
      stopRefresher();
      return;
    }
    if (signInOwner !== null) return;
    if (document.visibilityState === 'hidden' || Date.now() - armedAt < AUTOFILL_REFRESH_MS) return;
    if (refreshes >= AUTOFILL_MAX_REFRESHES) {
      stopRefresher();
      return;
    }
    interactedAt = 0;
    endAutofill();
    startAutofill(true);
  };
  const checkAutofill = () => {
    if (interactedAt === 0 || Date.now() - interactedAt >= AUTOFILL_IDLE_MS) {
      interactedAt = 0;
      stopRefresher();
      return;
    }
    refreshAutofill();
  };
  const noteInteraction = () => {
    if (PAGE !== 'sign-in' || !autofillField || autofill === null || signInOwner !== null) return;
    if (refreshes >= AUTOFILL_MAX_REFRESHES) {
      stopRefresher();
      return;
    }
    interactedAt = Date.now();
    if (refresher === null) refresher = setInterval(checkAutofill, AUTOFILL_CHECK_MS);
  };
  const noteFieldInteraction = () => {
    noteInteraction();
    if (autofill === null || signInOwner !== null) return;
    refreshAutofill();
  };
  const startAutofill = async refresh => {
    if (PAGE !== 'sign-in' || !autofillField || autofill !== null || signInOwner !== null) return;
    if (refresh && refreshes >= AUTOFILL_MAX_REFRESHES) {
      stopRefresher();
      return;
    }
    const controller = new AbortController();
    autofill = controller;
    armedAt = Date.now();
    try {
      if ((await support) !== 'available' || controller.signal.aborted) return;
      if (typeof PublicKeyCredential.isConditionalMediationAvailable !== 'function') return;
      const offered = await PublicKeyCredential.isConditionalMediationAvailable().catch(() => false);
      if (!offered || controller.signal.aborted) return;
      if (refresh) refreshes += 1;
      await assertion('sign_in', { mediation: 'conditional', signal: controller.signal }, controller);
      hideSsoNotice();
      status('Signed in.');
      finishSignIn();
    } catch (error) {
      // A pick owns the sign-in until its verification settles; a failure hands the tile back.
      releaseSignIn(controller);
      // The request runs at page load, before the user asks for anything: an abort, a list the
      // user dismissed, a browser or authenticator that cannot serve it, or a refused challenge
      // says nothing, and the passkey tile still works. Only a passkey the user picked and the
      // server refused says why.
      if (error && error.picked === true) {
        if (error.message === 'sso_required') showSsoNotice(error.email);
        else {
          hideSsoNotice();
          status('That did not work: ' + passkeyMessage(error), 'error');
        }
      }
    } finally {
      if (autofill === controller) {
        autofill = null;
        stopRefresher();
      }
    }
  };
  let releaseTile = () => {};
  onRestore(() => {
    releaseTile(false);
    if (signInOwner !== null) releaseSignIn(signInOwner);
    interactedAt = 0;
    endAutofill();
    startAutofill(true);
  });
  if (PAGE === 'sign-in' && autofillField) {
    autofillField.addEventListener('focus', noteFieldInteraction);
    autofillField.addEventListener('pointerdown', noteFieldInteraction);
    window.addEventListener('pointerdown', event => {
      if (event && event.target === autofillField) return;
      noteInteraction();
    });
    window.addEventListener('keydown', noteInteraction);
  }
  startAutofill(false);

  const TILE = 'passkey-tile';
  // The passkey tile is wired here rather than through \`on\`: an \`sso_required\` refusal is an
  // explanation, not a failure. It keeps the tile enabled, clears the status line, and moves the
  // user on to their organization instead of focusing the tile again.
  if (passkeyTile) {
    passkeyTile.addEventListener('click', async () => {
      // The tile waits while a ceremony owns the sign-in (it is disabled then); this guard blocks
      // a press that still reaches the listener from starting a second verification.
      if (!claimSignIn(TILE)) return;
      hideSsoNotice();
      releaseTile = setBusy(passkeyTile, 'Waiting for passkey…');
      try {
        endAutofill();
        status('');
        await assertion('sign_in', {}, TILE);
        status('Signed in.', 'success');
        finishSignIn();
      } catch (error) {
        releaseTile(false);
        releaseSignIn(TILE);
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        if (error instanceof Error && error.message === 'sso_required') {
          showSsoNotice(error.email);
          return;
        }
        if (passkeyCancelled(error)) {
          status('');
          return;
        }
        status('That did not work: ' + passkeyMessage(error), 'error');
        if (typeof passkeyTile.focus === 'function') passkeyTile.focus();
      }
    });
  }
  // The passkey page names the account's passkeys (src/signin/pages.ts, \`passkeySignalMarkup\`):
  // the provider learns the account's current address for each user handle, and, where the page
  // lists them, the passkeys each handle still has.
  const passkeySignal = document.getElementById('passkey-signal');
  if (passkeySignal) {
    const { name, userIds, accepted } = passkeySignal.dataset;
    if (typeof name === 'string' && name !== '') {
      for (const userId of (userIds || '').split(' ')) {
        if (userId !== '') signalPasskeys('signalCurrentUserDetails', { userId, name, displayName: '' });
      }
    }
    for (const entry of (accepted || '').split(' ')) {
      const [userId, credentialIds] = entry.split(':');
      if (typeof credentialIds === 'string') signalAccepted(userId, credentialIds.split(','));
    }
  }
  // The add-a-passkey form. An empty name is sent as the generic default, which every Worker
  // version accepts: the server then names the passkey after its authenticator where it can.
  const passkeyRegisterForm = document.getElementById('passkey-register-form');
  if (passkeyRegisterForm) {
    const registerButton = document.getElementById('passkey-register');
    passkeyRegisterForm.addEventListener('submit', async event => {
      event.preventDefault();
      const nameField = document.getElementById('passkey-name');
      const typed = nameField && typeof nameField.value === 'string' ? nameField.value.trim() : '';
      const name = typed === '' ? DEFAULT_NAME : typed;
      const releaseRegister = setBusy(registerButton, 'Waiting for passkey…');
      try {
        status('');
        await register(name);
        releaseRegister(false);
        status('Passkey added.', 'success');
      } catch (error) {
        releaseRegister(true);
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        if (passkeyCancelled(error)) {
          status('Passkey adding cancelled. Try again when you are ready.', 'warning');
          return;
        }
        status('That did not work: ' + passkeyMessage(error), 'error');
        if (registerButton && typeof registerButton.focus === 'function') registerButton.focus();
      }
    });
  }
  // The approval page's decision: Approve, Deny and sign out are one guarded state. All three
  // are disabled while a decision or a sign-out is in flight, stay disabled once a decision
  // settled, and come back only after a failure the user can retry or a restored page.
  const deviceControls = ['device-approve', 'device-deny', 'device-sign-out']
    .map(id => document.getElementById(id))
    .filter(element => element !== null);
  // The no-passkey notice and the one recovery it shows: typing the code instead, SSO, or a new
  // sign-in. They post while the notice is up, so they share the decision's in-flight guard.
  const deviceNoPasskeyNotice = document.getElementById('device-no-passkey-notice');
  const deviceNoPasskeyBody = document.getElementById('device-no-passkey-body');
  const deviceNoPasskeyTypeCode = document.getElementById('device-no-passkey-type-code');
  const deviceNoPasskeySsoForm = document.getElementById('device-no-passkey-sso-form');
  const deviceNoPasskeySignInForm = document.getElementById('device-no-passkey-sign-in-form');
  // The refusal of a first-party organization's SSO offer navigates away the same way.
  const deviceOrganizationSsoForm = document.getElementById('device-organization-sso-form');
  const deviceRecoveryButtons = [];
  for (const form of [deviceNoPasskeySsoForm, deviceNoPasskeySignInForm, deviceOrganizationSsoForm]) {
    if (!form) continue;
    for (const button of form.querySelectorAll('button')) deviceRecoveryButtons.push(button);
  }
  const deviceLinkNotice = document.getElementById('device-link-notice');
  const deviceApprove = document.getElementById('device-approve');
  const deviceActions = document.getElementById('device-actions');
  const deviceConsent = document.getElementById('device-consent');
  const deviceManage = document.getElementById('device-manage-devices');
  const signOutForm = document.getElementById('device-sign-out-form');
  // The approval controls of a third-party page: nothing there can be ticked or chosen once the
  // session cannot approve, while Deny stays usable.
  const deviceConsentControls = () => {
    const controls = [];
    if (deviceConsent) {
      for (const box of deviceConsent.querySelectorAll('input[name="consent"]')) controls.push(box);
    }
    const organization = document.getElementById('consent-organization');
    if (organization) controls.push(organization);
    return controls;
  };
  let deviceDecided = false;
  let deviceInFlight = false;
  // A session without a passkey cannot approve: Approve is gone for good, while Deny, sign out
  // and the recovery stay usable.
  let deviceNoPasskey = false;
  const deviceSet = disabled => {
    for (const element of deviceControls) element.disabled = disabled;
    for (const element of deviceRecoveryButtons) element.disabled = disabled;
  };
  const deviceRelease = () => {
    deviceInFlight = false;
    if (!deviceDecided) deviceSet(false);
    // Approve never comes back for a session without a passkey; every other control does, while
    // the consent the approval would have sent stays uneditable.
    if (deviceNoPasskey) {
      if (deviceApprove) deviceApprove.disabled = true;
      for (const element of deviceConsentControls()) element.disabled = true;
    }
    if (deviceActions) deviceActions.setAttribute('aria-busy', 'false');
  };
  const deviceSettle = () => {
    deviceDecided = true;
    for (const element of deviceControls) element.dataset.decided = 'true';
  };
  onRestore(deviceRelease);

  // The refusal that says the session cannot approve. The server's answer names whether it
  // signed in within 10 minutes and through SSO; a page from an older deployment carries
  // neither, so a link page assumes its own, and the notice's presence decides the rest. Returns
  // the control to focus once the caller released the page, never before: a disabled button
  // takes no focus.
  const showNoPasskey = error => {
    deviceNoPasskey = true;
    status('');
    const code = document.getElementById('device-user-code');
    const source = code === null ? null : code.dataset.codeSource;
    const recent = typeof error.recent === 'boolean' ? error.recent : source === 'link';
    const mode =
      source === 'link' && recent
        ? 'type_code'
        : error.sso === true && deviceNoPasskeySsoForm
          ? 'sso'
          : 'sign_in';
    const email =
      deviceNoPasskeyNotice === null ? '' : deviceNoPasskeyNotice.dataset.accountEmail || '';
    const address = email === '' ? '' : mode === 'sign_in' ? ' as ' + email : ' for ' + email;
    const copy =
      mode === 'type_code'
        ? 'Approving a link' + address + ' requires a passkey. Type the code from your device instead.'
        : mode === 'sso'
          ? 'Approving requires a passkey or a recent sign-in. Continue with SSO' + address + ', then type the code from your device.'
          : 'Approving requires a passkey or a recent sign-in. Sign in again' + address + ', then type the code from your device.';
    if (deviceNoPasskeyTypeCode) deviceNoPasskeyTypeCode.hidden = mode !== 'type_code';
    if (deviceNoPasskeySsoForm) deviceNoPasskeySsoForm.hidden = mode !== 'sso';
    if (deviceNoPasskeySignInForm) deviceNoPasskeySignInForm.hidden = mode !== 'sign_in';
    // A page from an older deployment may have no notice: it keeps the link it already shows and
    // says the same in plain words.
    if (deviceNoPasskeyNotice === null) {
      status(copy);
      return null;
    }
    if (deviceLinkNotice) deviceLinkNotice.hidden = true;
    if (deviceNoPasskeyBody) deviceNoPasskeyBody.textContent = copy;
    deviceNoPasskeyNotice.hidden = false;
    return mode === 'type_code'
      ? deviceNoPasskeyTypeCode
      : document.getElementById(
          mode === 'sso' ? 'device-no-passkey-sso' : 'device-no-passkey-sign-in'
        );
  };

  const deviceDecision = async (approve, source) => {
    if (deviceInFlight || deviceDecided) return;
    deviceInFlight = true;
    // Only the refusal that names a management page shows it: every attempt starts without one.
    if (deviceManage) {
      deviceManage.hidden = true;
      deviceManage.removeAttribute('href');
    }
    deviceSet(true);
    if (deviceActions) deviceActions.setAttribute('aria-busy', 'true');
    try {
      const outcome = await decide(approve);
      deviceSettle();
      status(
        outcome === 'approved'
          ? 'Device approved. You can return to your device.'
          : 'Device sign-in denied.',
        outcome === 'approved' ? 'success' : 'info'
      );
    } catch (error) {
      // The passkey check found no passkey this session can approve with: the notice names the
      // recovery, which does not need a retry of Approve. Release first, then focus: a disabled
      // control takes no focus.
      if (error instanceof Error && error.message === 'no_passkey') {
        const target = showNoPasskey(error);
        deviceRelease();
        if (target && typeof target.focus === 'function') target.focus();
        return;
      }
      // The step-up found another session, or none: nothing here can decide for the account the
      // page showed, so the decision settles with the words a changed session gets.
      if (
        error instanceof Error &&
        (error.message === 'session_mismatch' || error.message === 'no_session')
      ) {
        const changed = decisionFailure({
          error: error.message === 'session_mismatch' ? 'session_changed' : 'no_session',
        });
        status(changed.message);
        deviceSettle();
        return;
      }
      // A cancelled passkey prompt changed nothing: release quietly, with no error line.
      if (passkeyCancelled(error)) {
        status('');
        deviceRelease();
        return;
      }
      const settled = error instanceof Error && error.settled === true;
      if (error instanceof Error && error.message === UNAVAILABLE) {
        showUnavailable();
      } else {
        status('That did not work: ' + passkeyMessage(error), 'error');
        if (deviceManage && error instanceof Error && typeof error.manageUrl === 'string') {
          deviceManage.setAttribute('href', error.manageUrl);
          deviceManage.hidden = false;
        }
      }
      if (settled) deviceSettle();
      else {
        deviceRelease();
        if (typeof source?.focus === 'function') source.focus();
      }
    } finally {
      if (deviceActions) deviceActions.setAttribute('aria-busy', 'false');
    }
  };
  for (const [id, approve] of [['device-approve', true], ['device-deny', false]]) {
    const element = document.getElementById(id);
    if (element) element.addEventListener('click', () => deviceDecision(approve, element));
  }
  // Signing out ends the session the decision is made in, and a recovery form leaves the page
  // the same way: the decision's in-flight guard covers each of them, so a double submit or a
  // racing Deny starts nothing. A restored page releases every control (above).
  for (const form of [
    signOutForm,
    deviceNoPasskeySsoForm,
    deviceNoPasskeySignInForm,
    deviceOrganizationSsoForm,
  ]) {
    if (!form) continue;
    form.addEventListener('submit', event => {
      if (deviceInFlight || deviceDecided) {
        event.preventDefault();
        return;
      }
      deviceInFlight = true;
      deviceSet(true);
      if (deviceActions) deviceActions.setAttribute('aria-busy', 'true');
    });
  }

  // The tab's device code from a link (src/signin/device/continuation.ts). The fragment of
  // verification_uri_complete (\`#user_code=\`) or a continuation's handoff puts it in
  // sessionStorage, which belongs to this tab alone, for 10 minutes, the life of a device code.
  // The entry page and the device sign-in page's email form read it; a page after a lookup ends
  // it. A browser that refuses storage fills nothing, and the user types the code.
  const DEVICE_CODE_KEY = 'uts.device_code';
  const DEVICE_CODE_LIFE_MS = ${UTS_DEVICE_CODE_LIFETIME_SECONDS} * 1000;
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
      if (CODE_EXACT.test(plain)) {
        const code = formatCode(plain);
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
  // A page that drops a link code (data-drop-link-code, pages.ts) discards the fragment and any
  // tab-kept code instead of keeping them, and shows the notice when a code was actually dropped
  // (unless the server already rendered \`#device-code-error\`).
  const dropLinkCode =
    document.getElementById('device-code-form')?.dataset.dropLinkCode === '1';
  const LINK_DROP_NOTICE =
    'Approving a code from a link needs a passkey this account does not have. Type the code shown on your device instead.';
  const notifyLinkDropped = () => {
    if (!document.getElementById('device-code-error')) status(LINK_DROP_NOTICE);
  };
  // A fragment with \`user_code\` leaves the address bar and the history entry once its code is kept.
  const takeDeviceFragment = () => {
    const code = new URLSearchParams(window.location.hash.slice(1)).get('user_code');
    if (code === null) return false;
    if (dropLinkCode) {
      keepDeviceCode(null);
      window.history.replaceState(null, '', DEVICE + window.location.search);
      notifyLinkDropped();
      return false;
    }
    keepDeviceCode(code);
    window.history.replaceState(null, '', DEVICE + window.location.search);
    return true;
  };
  if (window.location.pathname === DEVICE) {
    if (dropLinkCode) {
      const hadKept = deviceCode() !== null;
      keepDeviceCode(null);
      if (hadKept) notifyLinkDropped();
    }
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
      const flows = new URLSearchParams(window.location.search).getAll(FLOW_PARAM);
      const kept =
        flows.length === 1 && FLOW_FORMAT.test(flows[0]) ? '?' + FLOW_PARAM + '=' + flows[0] : '';
      if (window.location.search !== kept) window.history.replaceState(null, '', DEVICE + kept);
    }
    // A device link pasted into a tab already on this path changes only the fragment; the page
    // then loads again, filled with the new code.
    window.addEventListener('hashchange', () => {
      if (takeDeviceFragment()) window.location.assign(DEVICE);
    });
  }
  if (PAGE === 'secret-crud-confirm') {
    on('secret-crud-confirm-button', async stopBusy => {
      const box = document.getElementById('secret-crud-confirm');
      if (!box) {
        stopBusy();
        return;
      }
      const refuse = data => {
        stopBusy();
        const error = failure(data);
        // An ended issuer session does not tell us if the operator is still signed in on Web,
        // so offer both admin re-authentication and direct Web sign-in.
        const recoveries = {
          no_passkey: [
            'secret-crud-account-settings',
            'This account has no passkey. Add one in your Kilo account settings, then start this approval again.',
          ],
          hardware_passkey_required: [
            'secret-crud-account-settings',
            'This approval needs a passkey that stays on one device, such as a security key. Add one in your Kilo account settings, then start this approval again.',
          ],
          no_session: [
            'secret-crud-admin-recovery',
            'Your sign-in ended. Sign in to Kilo again, then start this approval again.',
            'secret-crud-sign-in',
          ],
          wrong_account: [
            'secret-crud-admin-recovery',
            'This approval was started by another account. Return to the admin secrets page and sign in again through Kilo, then start this approval again.',
          ],
          unknown_challenge: [
            'secret-crud-admin-secrets',
            'This confirmation link has expired. Return to the admin secrets page and start this approval again.',
          ],
          challenge_used: [
            'secret-crud-admin-secrets',
            'This confirmation was already used. Return to the admin secrets page and start this approval again.',
          ],
          server_error: [
            'secret-crud-admin-secrets',
            'Something went wrong while confirming this change. Return to the admin secrets page and start the approval again.',
          ],
        };
        const [primary, message, alternate] = Object.hasOwn(recoveries, error.message)
          ? recoveries[error.message]
          : [];
        for (const id of [
          'secret-crud-account-settings',
          'secret-crud-sign-in',
          'secret-crud-admin-recovery',
          'secret-crud-admin-secrets',
        ]) {
          const link = document.getElementById(id);
          if (link) link.hidden = id !== primary && id !== alternate;
        }
        if (primary === undefined) throw error;
        const button = document.getElementById('secret-crud-confirm-button');
        if (button) button.hidden = true;
        const recovery = document.getElementById(primary);
        if (recovery && typeof recovery.focus === 'function') recovery.focus();
        status(message);
      };
      const binding = {
        requestId: box.dataset.requestId,
        nonce: box.dataset.nonce,
      };
      await requireSupport();
      status('');
      const started = await post(CONFIRM_START, binding);
      if (!started.ok) return refuse(started.data);
      const publicKey = started.data.options;
      const credential = await webauthn(() => navigator.credentials.get({
        publicKey: {
          ...publicKey,
          challenge: toBytes(publicKey.challenge),
          allowCredentials: (publicKey.allowCredentials || []).map(item => ({ ...item, id: toBytes(item.id) })),
        },
      }));
      const finished = await post(CONFIRM_FINISH, { ...binding, response: assertionJson(credential) });
      if (!finished.ok) return refuse(finished.data);
      window.location.assign(finished.data.redirect_to);
    }, 'Waiting for passkey…');
  }
  if (PAGE === 'passkey-step-up') {
    on('passkey-step-up-button', async stopBusy => {
      const box = document.getElementById('passkey-step-up');
      const expectedSessionId = box === null ? undefined : box.dataset.sessionId;
      const stepUpPurpose = box === null ? undefined : box.dataset.stepUpPurpose;
      const fail = () => {
        stopBusy();
        const button = document.getElementById('passkey-step-up-button');
        const failed = document.getElementById('passkey-step-up-failed');
        if (button) button.hidden = true;
        if (failed) failed.hidden = false;
        status('');
      };
      status('');
      let verified;
      try {
        verified = await assertion('step_up', { stepUpPurpose, expectedSessionId });
      } catch (error) {
        // Another tab replaced or cleared the issuer cookie: this page's session is gone.
        if (
          error instanceof Error &&
          (error.message === 'session_mismatch' || error.message === 'no_session')
        ) {
          fail();
          return;
        }
        // No passkey of this account: asking again cannot succeed, so the button stays disabled
        // (the \`on\` helper re-enables only a thrown failure) and the status says what to do.
        if (error instanceof Error && error.message === 'no_passkey') {
          stopBusy();
          status(
            'This account has no passkey. Add a passkey in your Kilo account settings, then try again.',
            'warning'
          );
          return;
        }
        // Only a device-bound passkey may answer, and asking again with the same ones cannot.
        if (error instanceof Error && error.message === 'hardware_passkey_required') {
          stopBusy();
          status(
            'This check needs a passkey that stays on one device, such as a security key. Add one in your Kilo account settings, then try again.',
            'warning'
          );
          return;
        }
        throw error;
      }
      // A handle-less session still completes the ceremony but cannot mint the staff token.
      if (verified.handle_updated !== true) {
        fail();
        return;
      }
      const returnTo = box === null ? undefined : box.dataset.returnTo;
      if (typeof returnTo === 'string' && SAFE_ADMIN_RETURN.test(returnTo)) {
        window.location.assign(returnTo);
        return;
      }
      window.location.reload();
    }, 'Waiting for passkey…');
  }
  if (PAGE === 'device-approval' || PAGE === 'device-retry' || PAGE === 'device-message') {
    keepDeviceCode(null);
  }
  // The page that leaves for the automatic device SSO ends the tab's code: after the sign-in the
  // device page asks for it again, and replaying the submitted one would only add a round trip.
  if (PAGE === 'continue' && document.getElementById('device-code-clear') !== null) {
    keepDeviceCode(null);
  }
  // The device code's eight boxes (src/signin/pages.ts): four, a dash, four. Without this script
  // the plain field posts the code. Here that field becomes the hidden value the boxes keep in
  // step with, so the form still posts what the user typed, and the boxes decide whether Continue
  // is enabled.
  const setupDeviceCode = () => {
    const form = document.getElementById('device-code-form');
    const field = document.getElementById('user-code');
    const boxes = document.getElementById('user-code-slots');
    if (form === null || field === null || boxes === null) return null;
    const slots = [];
    for (let index = 1; index <= CODE_LENGTH; index += 1) {
      const slot = document.getElementById('user-code-' + index);
      if (slot === null) return null;
      slots.push(slot);
    }
    const existing = field.value;
    const hadFocus = document.activeElement === field;
    // The script can arrive after the user has typed (a slow or repeated download). Only an
    // entry the eight boxes can hold exactly is imported; anything else keeps the plain field,
    // so no character the user typed is lost and the focus stays where it was.
    if (existing.trim() !== '') {
      const importable = new RegExp(
        '^[\\\\s-]*([' + CODE_ALPHABET + '][\\\\s-]*){1,' + CODE_LENGTH + '}$'
      );
      if (!importable.test(existing.toUpperCase())) return null;
    }
    // The plain field stays in the form as its hidden value, so the server receives the code. It
    // takes no focus and never blocks the submission that its boxes now decide.
    field.hidden = true;
    field.removeAttribute('required');
    field.setAttribute('aria-hidden', 'true');
    boxes.hidden = false;
    // The label now names the first box rather than the hidden field, so a screen reader and a
    // click both reach a control the user can use.
    const label = document.getElementById('user-code-label');
    if (label) label.setAttribute('for', 'user-code-1');
    const submit = form.querySelector('button');
    // What each box holds once its entry is accepted, so an invalid keystroke or paste restores
    // the character it replaced instead of emptying the box.
    const accepted = slots.map(() => '');
    const value = () => slots.map(slot => slot.value).join('');
    const sync = () => {
      const code = value();
      field.value = formatCode(code);
      if (submit !== null) {
        submit.disabled = code.length !== CODE_LENGTH || form.getAttribute('aria-busy') === 'true';
      }
    };
    const clearInvalid = () => {
      for (const slot of slots) {
        if (slot.getAttribute('aria-invalid') === 'true') {
          slot.removeAttribute('aria-invalid');
          slot.removeAttribute('aria-describedby');
        }
      }
    };
    const focusSlot = index => {
      const slot = slots[Math.min(Math.max(index, 0), slots.length - 1)];
      if (slot && typeof slot.focus === 'function') slot.focus();
    };
    const firstEmpty = () => {
      for (let index = 0; index < slots.length; index += 1) {
        if (slots[index].value === '') return index;
      }
      return slots.length - 1;
    };
    // Every character of the RFC 8628 alphabet in what the user typed or pasted, upper case; a
    // vowel, a digit or a separator is dropped rather than stored.
    const alphabet = raw =>
      [...String(raw).toUpperCase()].filter(character => CODE_ALPHABET.includes(character));
    const writeOne = (index, raw) => {
      const characters = alphabet(raw);
      if (characters.length !== 1) return false;
      slots[index].value = characters[0];
      accepted[index] = characters[0];
      return true;
    };
    // A whole code fills from the first box; a partial one from the box it was typed or pasted
    // into. More characters than boxes is not a code this form holds, so it is refused whole
    // rather than truncated.
    const write = (raw, from, focus) => {
      const characters = alphabet(raw);
      if (characters.length === 0) return false;
      const start = characters.length === slots.length ? 0 : from;
      // A paste that would run past the last box is refused whole rather than truncated.
      if (start + characters.length > slots.length) return false;
      for (let offset = 0; offset < characters.length && start + offset < slots.length; offset += 1) {
        slots[start + offset].value = characters[offset];
        accepted[start + offset] = characters[offset];
      }
      clearInvalid();
      sync();
      // The box after the entry, so a partial paste continues from where it ended.
      if (focus !== false) focusSlot(Math.min(start + characters.length, slots.length - 1));
      return true;
    };
    // One entry, from a keypress, an autofill, a paste or an IME's committed text: a character
    // replaces the box's character, longer text spreads from the box, and a refused entry leaves
    // the box as it was.
    const commit = (index, text) => {
      if (text.length > 1) {
        if (!write(text, index)) {
          slots[index].value = accepted[index];
          sync();
        }
        return;
      }
      if (text === '') {
        accepted[index] = '';
        sync();
        return;
      }
      if (writeOne(index, text)) {
        clearInvalid();
        sync();
        focusSlot(index + 1);
      } else {
        slots[index].value = accepted[index];
        sync();
      }
    };
    for (let index = 0; index < slots.length; index += 1) {
      const slot = slots[index];
      // An IME composes its text inside the box: nothing provisional is accepted or moves the
      // focus, and a cancelled composition gives the box back its accepted character.
      let composing = false;
      slot.addEventListener('compositionstart', () => {
        composing = true;
      });
      slot.addEventListener('compositionend', event => {
        composing = false;
        const text = event && typeof event.data === 'string' ? event.data : '';
        slot.value = accepted[index];
        if (text === '') sync();
        else commit(index, text);
      });
      // A keypress, an autofill, an IME and a programmatic fill all arrive as an input event. The
      // events of a composition, and the one that repeats its committed text afterwards, belong
      // to the IME and change nothing here.
      slot.addEventListener('input', event => {
        if (
          composing ||
          (event && event.isComposing) ||
          (event &&
            typeof event.inputType === 'string' &&
            event.inputType.endsWith('Composition'))
        ) {
          return;
        }
        const typed = event && typeof event.data === 'string' ? event.data : null;
        if (typed !== null && typed.length === 1) {
          commit(index, typed);
          return;
        }
        const raw = slot.value;
        slot.value = '';
        commit(index, typed !== null && typed.length > 1 ? typed : raw);
      });
      slot.addEventListener('keydown', event => {
        // The IME owns the keys of its session, and a browser shortcut belongs to the browser:
        // Cmd+ArrowLeft is Back on macOS, not a move between boxes.
        if (event.isComposing || composing || event.key === 'Process' || event.keyCode === 229) {
          return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const key = event.key;
        if (key === 'Backspace') {
          event.preventDefault();
          if (slot.value !== '') {
            slot.value = '';
            accepted[index] = '';
          } else if (index > 0) {
            slots[index - 1].value = '';
            accepted[index - 1] = '';
            focusSlot(index - 1);
          }
          clearInvalid();
          sync();
        } else if (key === 'Delete') {
          event.preventDefault();
          slot.value = '';
          accepted[index] = '';
          clearInvalid();
          sync();
        } else if (key === 'ArrowLeft') {
          event.preventDefault();
          focusSlot(index - 1);
        } else if (key === 'ArrowRight') {
          event.preventDefault();
          focusSlot(index + 1);
        } else if (key === 'Home') {
          event.preventDefault();
          focusSlot(0);
        } else if (key === 'End') {
          event.preventDefault();
          focusSlot(slots.length - 1);
        } else if (key === 'Enter') {
          if (value().length !== CODE_LENGTH) {
            event.preventDefault();
            focusSlot(firstEmpty());
            return;
          }
          event.preventDefault();
          // A post already in flight owns the form: another Enter starts nothing.
          if (form.getAttribute('aria-busy') === 'true') return;
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
            return;
          }
          // Without \`requestSubmit\` the submit event never runs, so the form's own lock takes
          // the busy state that keeps a second press out.
          const lock = formLocks.get(form);
          if (lock) lock();
          form.submit();
        } else if (key === '-' || key === ' ') {
          // The dash is a separator, not a box: after the fourth box it steps over itself.
          event.preventDefault();
          if (index === CODE_GROUP_SIZE - 1) focusSlot(CODE_GROUP_SIZE);
        }
      });
      slot.addEventListener('paste', event => {
        const text = event.clipboardData ? event.clipboardData.getData('text') : '';
        if (text === '') return;
        event.preventDefault();
        // The box keeps its character unless the paste brings one for it.
        if (!write(text, index)) {
          slot.value = accepted[index];
          sync();
        }
      });
    }
    // A code typed into the plain field before the script ran is imported here, and the focus
    // follows it to the box after its last character.
    if (existing.trim() !== '') {
      const count = alphabet(existing).length;
      write(existing, 0, false);
      if (hadFocus) focusSlot(Math.min(count, slots.length - 1));
    } else if (hadFocus) {
      focusSlot(0);
    }
    if (label) {
      label.addEventListener('click', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        focusSlot(firstEmpty());
      });
    }
    sync();
    return { fill: code => write(code, 0, false), sync };
  };
  const setupEmailCode = () => {
    const form = document.getElementById('email-code-form');
    const field = document.getElementById('email-code');
    const boxes = document.getElementById('email-code-slots');
    if (form === null || field === null || boxes === null) return;
    const slots = [];
    for (let index = 1; index <= 6; index += 1) {
      const slot = document.getElementById('email-code-' + index);
      if (slot === null) return;
      slots.push(slot);
    }
    const existing = field.value;
    const hadFocus = document.activeElement === field;
    field.hidden = true;
    field.removeAttribute('required');
    field.removeAttribute('pattern');
    field.setAttribute('aria-hidden', 'true');
    boxes.hidden = false;
    const label = document.getElementById('email-code-label');
    if (label) label.setAttribute('for', 'email-code-1');
    const sync = () => {
      field.value = slots.map(slot => slot.value).join('');
    };
    const fillFrom = (start, raw, moveFocus = true) => {
      const digits = String(raw).replace(/[^0-9]/g, '');
      if (digits === '') return;
      const begin = digits.length >= slots.length ? 0 : start;
      for (let i = 0; i < digits.length && begin + i < slots.length; i += 1) {
        slots[begin + i].value = digits[i];
      }
      sync();
      if (!moveFocus) return;
      const next = slots[Math.min(begin + digits.length, slots.length - 1)];
      if (next && typeof next.focus === 'function') next.focus();
    };
    for (let index = 0; index < slots.length; index += 1) {
      const slot = slots[index];
      slot.addEventListener('input', () => {
        const digits = slot.value.replace(/[^0-9]/g, '');
        if (digits.length > 1) {
          fillFrom(index, digits);
          return;
        }
        slot.value = digits;
        sync();
        if (digits !== '' && index < slots.length - 1) slots[index + 1].focus();
      });
      slot.addEventListener('keydown', event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === 'Backspace' && slot.value === '' && index > 0) {
          event.preventDefault();
          slots[index - 1].value = '';
          sync();
          slots[index - 1].focus();
        } else if (event.key === 'ArrowLeft' && index > 0) {
          event.preventDefault();
          slots[index - 1].focus();
        } else if (event.key === 'ArrowRight' && index < slots.length - 1) {
          event.preventDefault();
          slots[index + 1].focus();
        }
      });
      slot.addEventListener('paste', event => {
        const text = event.clipboardData ? event.clipboardData.getData('text') : '';
        if (text === '') return;
        event.preventDefault();
        fillFrom(index, text);
      });
    }
    if (existing.trim() !== '') fillFrom(0, existing, hadFocus);
    else sync();
  };
  if (PAGE === 'email-code') setupEmailCode();
  const deviceCodeInput =
    PAGE === 'device-entry' || PAGE === 'device-retry' ? setupDeviceCode() : null;
  const linkedCode = deviceCode();
  if (PAGE === 'device-entry' && linkedCode !== null) {
    document.getElementById('user-code').value = linkedCode;
    document.getElementById('linked-code').value = linkedCode;
    document.getElementById('linked-code-note').hidden = false;
    if (deviceCodeInput !== null) deviceCodeInput.fill(linkedCode);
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

  // A form that posts a decision or a step: the browser leaves the page when the post succeeds,
  // so locking it only matters while the post is in flight or when a failure returns the same
  // page. The pressed button's choice is kept in a hidden field, because a disabled control is
  // not part of the form's data; a restored page removes that field again, so it never adds a
  // second choice to the next post. A restored page asks every operation to release its own
  // controls (above); nothing here touches the document's buttons as a set.
  const keepChoice = (form, submitter) => {
    if (!submitter || typeof submitter.name !== 'string' || submitter.name === '') return null;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = submitter.name;
    input.value = submitter.value;
    form.appendChild(input);
    return input;
  };
  const dropChoice = choice => {
    if (choice !== null && typeof choice.remove === 'function') choice.remove();
  };
  // A form with Turnstile's widget also waits a moment for the widget's token: the widget shows
  // only when Cloudflare needs the visitor, so a submit just after the page loaded would post no
  // token. The form locks and says it is checking; it posts itself once the token is there, and
  // after about 3 seconds posts without it, so the server routes the address: an SSO domain needs
  // no check, and the email branch answers with its check step. The check step's form
  // (\`data-turnstile="required"\`) never posts without the token; it waits up to 10 seconds for a
  // slow network or an interactive challenge, then stops waiting, resets the widget, and says so.
  // Editing the form cancels the wait. Without this script the form posts at once, as before.
  const TURNSTILE_POLL_MS = 250;
  const TURNSTILE_WAIT_TICKS = 12;
  const TURNSTILE_REQUIRED_WAIT_TICKS = 40;
  const TURNSTILE_RETRY_MESSAGE =
    'The check did not finish. Try again, or go back and sign in another way.';
  const turnstileWidgets = new Map();
  const turnstileForms = new Map();
  const turnstileInterrupts = new Map();
  const clearTurnstileToken = form => {
    if (!form) return;
    for (const field of form.querySelectorAll(TURNSTILE_FIELD_SELECTOR)) {
      field.value = '';
    }
  };
  const resetTurnstileWidget = box => {
    clearTurnstileToken(turnstileForms.get(box));
    const held = turnstileWidgets.get(box);
    const turnstile = window.turnstile;
    if (!held || !turnstile || typeof turnstile.reset !== 'function') return;
    try {
      turnstile.reset(held.id);
    } catch {
      // A reset that fails leaves the widget for the next submit to render again.
    }
  };
  // An error or timeout clears the stale token and asks for a retry; it never resets the widget
  // itself, because a persistent failure (offline, blocker, misconfiguration) would trigger the
  // callback again on every reset. The explicit retry press resets the widget once.
  const interruptTurnstile = box => {
    clearTurnstileToken(turnstileForms.get(box));
    const interrupt = turnstileInterrupts.get(box);
    if (interrupt) interrupt();
  };
  const lockForm = form => {
    let locked = false;
    let choice = null;
    let waiting = null;
    let untokened = false;
    let resetOnRetry = false;
    const widget = form.querySelector('.cf-turnstile');
    const required = form.getAttribute('data-turnstile') === 'required';
    const token = () => {
      for (const field of form.querySelectorAll(TURNSTILE_FIELD_SELECTOR)) {
        if (field.value !== '') return field.value;
      }
      return '';
    };
    if (widget) turnstileForms.set(widget, form);
    const lock = () => {
      locked = true;
      for (const button of form.querySelectorAll('button')) button.disabled = true;
      form.setAttribute('aria-busy', 'true');
    };
    formLocks.set(form, lock);
    const release = () => {
      locked = false;
      clearInterval(waiting);
      waiting = null;
      dropChoice(choice);
      choice = null;
      form.removeAttribute('aria-busy');
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    };
    const stopWaiting = () => {
      if (waiting === null) return;
      release();
      status('');
    };
    if (widget) {
      turnstileInterrupts.set(widget, () => {
        resetOnRetry = true;
        if (required && waiting !== null) {
          stopWaiting();
          status(TURNSTILE_RETRY_MESSAGE);
        }
      });
    }
    let clickedSubmitter = null;
    for (const button of form.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        clickedSubmitter = button;
      });
    }
    onRestore(() => {
      if (waiting !== null) status('');
      release();
      clickedSubmitter = null;
      resetOnRetry = false;
      if (widget) resetTurnstileWidget(widget);
    });
    form.addEventListener('input', stopWaiting);
    form.addEventListener('submit', event => {
      if (locked) {
        event.preventDefault();
        return;
      }
      const submitter = event.submitter || clickedSubmitter;
      clickedSubmitter = null;
      const bypassTurnstile =
        submitter &&
        submitter.getAttribute &&
        submitter.getAttribute('data-turnstile-bypass') === 'true';
      if (widget && !bypassTurnstile && token() === '' && !untokened) {
        event.preventDefault();
        if (resetOnRetry) {
          resetOnRetry = false;
          resetTurnstileWidget(widget);
        }
        lock();
        status('Checking your browser…');
        let ticks = 0;
        const waitTicks = required ? TURNSTILE_REQUIRED_WAIT_TICKS : TURNSTILE_WAIT_TICKS;
        waiting = setInterval(() => {
          ticks += 1;
          if (token() !== '' || (ticks >= waitTicks && !required)) {
            untokened = token() === '';
            stopWaiting();
            form.requestSubmit(submitter);
            untokened = false;
          } else if (ticks >= waitTicks) {
            stopWaiting();
            resetOnRetry = true;
            resetTurnstileWidget(widget);
            status(TURNSTILE_RETRY_MESSAGE);
          }
        }, TURNSTILE_POLL_MS);
        return;
      }
      choice = keepChoice(form, submitter);
      lock();
    });
  };
  // Turnstile's \`flexible\` widget needs 300px; a narrower card gets the \`compact\` one. The page
  // loads Cloudflare's API with \`?render=explicit&onload=utsTurnstileReady\`, so this script
  // renders the widgets itself: it runs before the API, it sets the size of the card it is in, and
  // it follows the card's width. A window or phone crossing 300px removes the widget and renders
  // it again at the new size, so it never overflows the card; a submit that waits for a token
  // polls the form, so a replaced widget cannot strand it.
  const TURNSTILE_MIN_FLEXIBLE = 300;
  // Cloudflare pins the widget's own box to its rendered width, so the width that decides is the
  // one of the box's container (the form), which follows the card and never the widget.
  const turnstileWidth = box => (box.parentElement ?? box).getBoundingClientRect().width;
  const turnstileSize = box =>
    turnstileWidth(box) < TURNSTILE_MIN_FLEXIBLE ? 'compact' : 'flexible';
  const renderTurnstile = box => {
    const size = turnstileSize(box);
    box.setAttribute('data-size', size);
    clearTurnstileToken(turnstileForms.get(box));
    const id = window.turnstile.render('#' + box.id, {
      sitekey: box.dataset.sitekey,
      action: box.dataset.action,
      'response-field-name': box.dataset.responseFieldName,
      theme: box.dataset.theme,
      size,
      ...(box.dataset.appearance === undefined ? {} : { appearance: box.dataset.appearance }),
      callback: token => {
        const form = turnstileForms.get(box);
        if (!form || typeof token !== 'string' || token === '') return;
        const fields = form.querySelectorAll(TURNSTILE_FIELD_SELECTOR);
        let field = fields[0] ?? null;
        for (let index = 1; index < fields.length; index += 1) fields[index].value = '';
        if (!field) {
          field = document.createElement('input');
          field.type = 'hidden';
          field.name = TURNSTILE_FIELD;
          form.appendChild(field);
        }
        field.value = token;
      },
      'error-callback': () => interruptTurnstile(box),
      'expired-callback': () => resetTurnstileWidget(box),
      'timeout-callback': () => interruptTurnstile(box),
    });
    turnstileWidgets.set(box, { id, size });
  };
  const followTurnstile = box => {
    const check = () => {
      const held = turnstileWidgets.get(box);
      if (held === undefined || turnstileSize(box) === held.size) return;
      window.turnstile.remove(held.id);
      renderTurnstile(box);
    };
    if (typeof ResizeObserver === 'function') new ResizeObserver(check).observe(box.parentElement ?? box);
    else window.addEventListener('resize', check);
  };
  window.utsTurnstileReady = () => {
    let index = 0;
    for (const box of document.querySelectorAll('.cf-turnstile')) {
      index += 1;
      if (!box.id) box.id = 'uts-turnstile-' + index;
      renderTurnstile(box);
      followTurnstile(box);
    }
  };
  const consentForm = document.getElementById('consent-form');
  for (const form of document.querySelectorAll('form')) {
    // The consent and device forms own their guard (below and above), so the generic lock,
    // which only knows a form's own buttons, never runs beside them.
    if (
      form === consentForm ||
      form === passkeyRegisterForm ||
      form === signOutForm ||
      form === deviceNoPasskeySsoForm ||
      form === deviceNoPasskeySignInForm ||
      form === deviceOrganizationSsoForm ||
      !form.querySelector('button')
    ) {
      continue;
    }
    lockForm(form);
  }
  // Only a page the browser restored from its history cache releases anything; an ordinary
  // \`pageshow\` runs on the first load, beside a submit it must not unlock.
  window.addEventListener('pageshow', event => {
    if (event && event.persisted === true) for (const reset of restorations) reset();
  });
  // A restored page releases every button of a form above, and Continue on the device page is
  // enabled only by a complete code: put the boxes' state back after that release.
  if (deviceCodeInput !== null) {
    window.addEventListener('pageshow', event => {
      if (event && event.persisted === true) deviceCodeInput.sync();
    });
  }

  // The consent form's controls: allowing writes the consent and leaves for the app, denying
  // answers with \`access_denied\`, so both are one decision. When the session needs the tier B
  // passkey check first, Allow runs the step-up and then submits the form, which the page
  // checked already. The choice is added to the form only at the final submission, so a
  // cancelled step-up leaves nothing behind to duplicate it.
  if (consentForm) {
    const controls = ['consent-allow', 'consent-deny']
      .map(id => document.getElementById(id))
      .filter(element => element !== null);
    const enable = disabled => {
      for (const element of controls) element.disabled = disabled;
    };
    const orgSelect = document.getElementById('consent-organization');
    const saFieldset = document.getElementById('consent-service-account-fieldset');
    const saSelect = document.getElementById('consent-service-account');
    const saCreateRow = document.getElementById('consent-new-service-account-row');
    const saCreateInput = document.getElementById('consent-new-service-account-name');
    const allowButton = document.getElementById('consent-allow');
    const signInAgain = document.getElementById('consent-sign-in-again');
    const stepUpNotice = document.getElementById('consent-step-up-notice');
    let allowing = false;
    const blockedAtRender = signInAgain !== null && signInAgain.dataset.stepUpBlocked !== 'false';
    let noPasskey = blockedAtRender;
    let choice = null;
    const initialNeedsStepUp =
      allowButton?.hasAttribute('data-step-up') || (signInAgain !== null && !signInAgain.hidden);
    const unavailable = document.getElementById('passkey-unavailable');
    const syncCreateRow = () => {
      if (saCreateRow === null || saCreateInput === null || saSelect === null) return;
      const creating = !saFieldset?.hidden && saSelect.value === SERVICE_ACCOUNT_CREATE_VALUE;
      saCreateRow.hidden = !creating;
      saCreateInput.required = creating;
      if (!creating) saCreateInput.value = '';
    };
    const syncServiceAccounts = () => {
      if (saFieldset === null || saSelect === null) return;
      const selectedOrg = orgSelect !== null ? orgSelect.value : '';
      const selectedOrgOption = orgSelect?.selectedOptions?.[0] ?? null;
      const canManage = selectedOrgOption?.hasAttribute('data-can-manage-sa') === true;
      if (selectedOrg === '' || selectedOrg === PERSONAL_ORG_VALUE) {
        saFieldset.hidden = true;
        saSelect.value = '';
        syncCreateRow();
        return;
      }
      let hasMatchingGroup = false;
      for (const group of saSelect.querySelectorAll('optgroup[data-org-id]')) {
        const matches = group.getAttribute('data-org-id') === selectedOrg;
        group.hidden = !matches;
        group.disabled = !matches;
        if (matches) hasMatchingGroup = true;
      }
      const createOpt = saSelect.querySelector(
        'option[value="' + SERVICE_ACCOUNT_CREATE_VALUE + '"]'
      );
      if (createOpt !== null) {
        createOpt.hidden = !canManage;
        createOpt.disabled = !canManage;
      }
      saFieldset.hidden = !hasMatchingGroup && !canManage;
      const chosenOption = saSelect.selectedOptions?.[0] ?? null;
      const chosenGroup = chosenOption?.parentElement;
      if (
        (!hasMatchingGroup && !canManage) ||
        (saSelect.value === SERVICE_ACCOUNT_CREATE_VALUE && !canManage) ||
        (chosenGroup?.tagName === 'OPTGROUP' &&
          chosenGroup.getAttribute('data-org-id') !== selectedOrg)
      ) {
        saSelect.value = '';
      }
      syncCreateRow();
    };
    const syncStepUp = () => {
      if (allowButton === null) return;
      const serviceAccountSelected = saSelect !== null && saSelect.value !== '';
      const needed = orgSelect === null
        ? initialNeedsStepUp
        : orgSelect.selectedOptions?.[0]?.hasAttribute('data-step-up') === true ||
          (serviceAccountSelected && saSelect.hasAttribute('data-session-stale'));
      const available = !noPasskey && !passkeysUnavailable;
      const armed = needed && available;
      if (armed) {
        allowButton.setAttribute('data-step-up', '');
        allowButton.setAttribute('data-passkey', '');
      } else {
        allowButton.removeAttribute('data-step-up');
        allowButton.removeAttribute('data-passkey');
      }
      allowButton.textContent = armed ? 'Allow with passkey' : 'Allow';
      allowButton.hidden = needed && (passkeysUnavailable || (noPasskey && signInAgain !== null));
      if (!allowing) allowButton.disabled = noPasskey && needed;
      if (signInAgain !== null) signInAgain.hidden = !needed || available;
      if (stepUpNotice) stepUpNotice.hidden = !needed || (!armed && !blockedAtRender);
      if (unavailable) unavailable.hidden = !needed || !passkeysUnavailable || noPasskey;
    };
    syncConsentStepUp = syncStepUp;
    if (orgSelect !== null) orgSelect.addEventListener('change', () => {
      syncServiceAccounts();
      syncStepUp();
      if (noPasskey) status('');
    });
    if (saSelect !== null) saSelect.addEventListener('change', () => {
      syncCreateRow();
      syncStepUp();
      if (noPasskey) status('');
    });
    syncServiceAccounts();
    syncStepUp();
    const release = (sync = true) => {
      allowing = false;
      dropChoice(choice);
      choice = null;
      consentForm.removeAttribute('aria-busy');
      enable(false);
      if (orgSelect !== null) orgSelect.disabled = false;
      if (saSelect !== null) saSelect.disabled = false;
      if (saCreateInput !== null) saCreateInput.disabled = false;
      if (sync) syncStepUp();
    };
    onRestore(() => release());
    const submitChoice = submitter => {
      choice = keepChoice(consentForm, submitter);
      consentForm.submit();
    };
    consentForm.addEventListener('submit', async event => {
      const submitter = event.submitter;
      if (allowing) {
        event.preventDefault();
        return;
      }
      const stepUp = submitter !== null && submitter.hasAttribute('data-step-up');
      event.preventDefault();
      allowing = true;
      enable(true);
      consentForm.setAttribute('aria-busy', 'true');
      if (!stepUp) {
        submitChoice(submitter);
        return;
      }
      // A box unticked between the two presses stops the second submit at validation, which
      // fires \`invalid\` and no submit event; the page must not stay locked then.
      const invalid = () => release();
      consentForm.addEventListener('invalid', invalid, true);
      const selectedOrg = orgSelect !== null ? orgSelect.value : null;
      if (orgSelect !== null) orgSelect.disabled = true;
      if (saSelect !== null) saSelect.disabled = true;
      if (saCreateInput !== null) saCreateInput.disabled = true;
      try {
        status('Confirm with your passkey.');
        // The step-up belongs to the session this page showed: another tab's cookie never
        // completes it for the account named here.
        const expectedSessionId = consentForm.dataset.sessionId;
        await assertion('step_up', {
          ...(typeof expectedSessionId === 'string' ? { expectedSessionId } : {}),
        });
        if (orgSelect !== null && orgSelect.value !== selectedOrg) {
          release();
          return;
        }
        submitter.removeAttribute('data-step-up');
        release(false);
        consentForm.requestSubmit(submitter);
      } catch (error) {
        if (error instanceof Error && error.message === 'no_passkey') {
          noPasskey = true;
          release();
          status(
            'This account has no passkey. Sign in again to allow this app.'
          );
          const recovery = signInAgain ?? document.getElementById('consent-deny');
          if (recovery && typeof recovery.focus === 'function') recovery.focus();
          return;
        }
        release();
        if (error instanceof Error && error.message === UNAVAILABLE) {
          showUnavailable();
          return;
        }
        // A cancelled passkey prompt changed nothing: release quietly, with no error line.
        if (passkeyCancelled(error)) {
          status('');
          return;
        }
        status('That did not work: ' + passkeyMessage(error), 'error');
        if (typeof submitter?.focus === 'function') submitter.focus();
      } finally {
        consentForm.removeEventListener('invalid', invalid, true);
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
