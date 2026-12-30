import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  appsPage,
  confirmAppPage,
  consentPage,
  continuePage,
  deviceApprovalPage,
  deviceCodeEntryPage,
  emailCheckPage,
  emailLinkLandingPage,
  emailRecoveryPage,
  messagePage,
  passkeyStepUpPage,
  passkeysPage,
  secretCrudConfirmPage,
  signInPage,
  signUpCardPage,
  unavailablePage,
} from '../../src/signin/pages';
import { codeEntryPage, linkConfirmPage } from '../../src/signin/email/routes';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { TURNSTILE_RESPONSE_FIELD } from '../../src/signin/email/turnstile';
import { PERSONAL_ORG_VALUE, SERVICE_ACCOUNT_CREATE_VALUE } from '../../src/signin/consent-form';
import { SIGNIN_SCRIPT_URL, signInScript } from '../../src/signin/script';
import {
  USER_CODE_ALPHABET,
  USER_CODE_GROUP_SIZE,
  USER_CODE_LENGTH,
} from '../../src/signin/device/user-code';
import type { PendingDevice, UserCodeSource } from '../../src/signin/store';

/**
 * Runs the sign-in pages' script against the markup the pages render, in a fresh JavaScript
 * context with a small stand-in for the DOM, `fetch`, `sessionStorage` and the WebAuthn API. It
 * checks the related-origin fallback (design 5.14) on the issuer host, where the relying-party id
 * is the app host, the email link's landing page, which takes the token from the URL fragment,
 * and the device code each tab keeps from a link.
 */

const RP_ID = 'app.kilo.ai';
const ISSUER_HOST = 'uts.kiloapps.io';
const TURNSTILE_FIELD_SELECTOR = `input[name="${TURNSTILE_RESPONSE_FIELD}"]`;

type Listener = (event?: unknown) => Promise<void> | void;

type FakeEvent = {
  submitter: FakeElement | null;
  defaultPrevented: boolean;
  preventDefault: () => void;
};

type FakeElement = {
  tag: string;
  id: string | null;
  hidden: boolean;
  inert: boolean;
  disabled: boolean;
  /** A checkbox's state, as the script reads it when it builds a decision. */
  checked: boolean;
  textContent: string;
  name: string;
  value: string;
  dataset: Record<string, string>;
  attributes: Map<string, string>;
  listeners: Listener[];
  submitListeners: Listener[];
  invalidListeners: Listener[];
  buttons: FakeElement[];
  /** A select's options, in page order. */
  options: FakeElement[];
  /** A select's selected option, as a browser reports it. */
  selectedOptions: FakeElement[];
  /** Every element of the page, so a selector can answer one inside a container. */
  pageElements: FakeElement[];
  /** Listeners of every other event type (`input`, `focus`), by type. */
  otherListeners: Map<string, Listener[]>;
  /** What `getBoundingClientRect()` gives as the width. */
  width: number;
  getBoundingClientRect: () => { width: number };
  /** A form's elements, in page order. */
  children: FakeElement[];
  /** The form this element belongs to, for the width a widget's container has. */
  parentElement: FakeElement | null;
  submits: number;
  /** The form's `requestSubmit` calls. */
  requestedSubmits: number;
  rejectSubmit: boolean;
  focus: () => void;
  addEventListener: (type: string, listener: Listener) => void;
  removeEventListener: (type: string, listener: Listener) => void;
  submit: () => void;
  requestSubmit: (submitter: FakeElement | null) => void;
  appendChild: (child: Created) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  querySelectorAll: (selector: string) => FakeElement[];
  querySelector: (selector: string) => FakeElement | null;
};

/** An element the script creates: a form or one of its inputs. */
type Created = {
  tag: string;
  method: string;
  action: string;
  type: string;
  name: string;
  value: string;
  children: Created[];
  submits: number;
  removed: boolean;
  appendChild: (child: Created) => void;
  submit: () => void;
  remove: () => void;
};

function created(tag: string): Created {
  const element: Created = {
    tag,
    method: '',
    action: '',
    type: '',
    name: '',
    value: '',
    children: [],
    submits: 0,
    removed: false,
    appendChild: child => {
      element.children.push(child);
    },
    submit: () => {
      element.submits += 1;
    },
    remove: () => {
      element.removed = true;
    },
  };
  return element;
}

function submitEvent(submitter: FakeElement | null): FakeEvent {
  return {
    submitter,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

/** Every tag of the page, with the attributes and listeners the script reads; the body appends to `appended`. */
function parse(
  html: string,
  appended: Created[]
): { body: FakeElement; elements: FakeElement[]; forms: FakeElement[] } {
  const elements: FakeElement[] = [];
  const forms: FakeElement[] = [];
  let body: FakeElement | null = null;
  let currentForm: FakeElement | null = null;
  let currentSelect: FakeElement | null = null;
  let currentProviderView: FakeElement | null = null;
  for (const tag of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    if (tag[1] === '/') {
      if (tag[2] === 'form') currentForm = null;
      if (tag[2] === 'select') currentSelect = null;
      if (tag[2] === 'div' && currentProviderView !== null) currentProviderView = null;
      continue;
    }
    const attributes = new Map<string, string>();
    for (const attribute of tag[3].matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) {
      attributes.set(attribute[1], attribute[2] ?? '');
    }
    const dataset: Record<string, string> = {};
    for (const [name, value] of attributes) {
      if (name.startsWith('data-')) {
        dataset[name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] =
          value;
      }
    }
    const element: FakeElement = {
      tag: tag[2],
      id: attributes.get('id') ?? null,
      hidden: attributes.has('hidden'),
      inert: attributes.has('inert'),
      disabled: false,
      checked: attributes.has('checked'),
      textContent: '',
      name: attributes.get('name') ?? '',
      value: attributes.get('value') ?? '',
      dataset,
      attributes,
      listeners: [],
      submitListeners: [],
      invalidListeners: [],
      buttons: [],
      options: [],
      selectedOptions: [],
      pageElements: elements,
      otherListeners: new Map(),
      width: 400,
      getBoundingClientRect: () => ({ width: element.width }),
      children: [],
      parentElement: null,
      submits: 0,
      requestedSubmits: 0,
      rejectSubmit: false,
      focus: () => {
        // A disabled control takes no focus, as in a browser.
        if (element.disabled) return;
        if (body !== null && element.id !== null) body.dataset.focus = element.id;
      },
      addEventListener: (type, listener) => {
        if (type === 'click') element.listeners.push(listener);
        else if (type === 'submit') element.submitListeners.push(listener);
        else if (type === 'invalid') element.invalidListeners.push(listener);
        else
          element.otherListeners.set(type, [...(element.otherListeners.get(type) ?? []), listener]);
      },
      removeEventListener: (type, listener) => {
        const list =
          type === 'click'
            ? element.listeners
            : type === 'submit'
              ? element.submitListeners
              : type === 'invalid'
                ? element.invalidListeners
                : null;
        const index = list === null ? -1 : list.indexOf(listener);
        if (index !== -1 && list !== null) list.splice(index, 1);
      },
      submit: () => {
        element.submits += 1;
      },
      requestSubmit: submitter => {
        element.requestedSubmits += 1;
        if (element.rejectSubmit) {
          for (const listener of element.invalidListeners) void listener(submitEvent(null));
          return;
        }
        for (const listener of element.submitListeners) void listener(submitEvent(submitter));
      },
      appendChild: child => {
        appended.push(child);
        element.children.push(child as unknown as FakeElement);
      },
      getAttribute: name => attributes.get(name) ?? null,
      hasAttribute: name => attributes.has(name),
      setAttribute: (name, value) => {
        attributes.set(name, value);
      },
      removeAttribute: name => {
        attributes.delete(name);
      },
      querySelectorAll: selector =>
        selector === 'button'
          ? element.buttons
          : selector === 'input[name="consent"]'
            ? element.pageElements.filter(item => item.name === 'consent')
            : selector === TURNSTILE_FIELD_SELECTOR
              ? element.children.filter(item => item.name === TURNSTILE_RESPONSE_FIELD)
              : [],
      // The selectors the script asks a form: its buttons, and Turnstile's widget and token field.
      querySelector: selector => {
        if (selector === 'button') return element.buttons[0] ?? null;
        if (selector === '.cf-turnstile') {
          return (
            element.children.find(child =>
              (child.attributes.get('class') ?? '').split(' ').includes('cf-turnstile')
            ) ?? null
          );
        }
        if (selector === TURNSTILE_FIELD_SELECTOR) {
          return element.children.find(child => child.name === TURNSTILE_RESPONSE_FIELD) ?? null;
        }
        if (selector === 'option[data-step-up]') {
          return element.options.find(option => option.attributes.has('data-step-up')) ?? null;
        }
        if (selector === 'a') {
          return element.children.find(child => child.tag === 'a') ?? null;
        }
        return null;
      },
    };
    if (tag[2] === 'option' && currentSelect !== null) currentSelect.options.push(element);
    if (tag[2] === 'select') {
      currentSelect = element;
      // A browser reports the option with the `selected` attribute, or the first one; a test
      // that picks another sets the select's `value`, which a browser then reports too.
      Object.defineProperty(element, 'selectedOptions', {
        get: () => {
          const byValue = element.options.find(option => option.value === element.value);
          if (byValue !== undefined) return [byValue];
          const chosen = element.options.find(option => option.attributes.has('selected'));
          return chosen === undefined ? element.options.slice(0, 1) : [chosen];
        },
      });
    }
    if (currentForm !== null) {
      currentForm.children.push(element);
      element.parentElement = currentForm;
    }
    if (currentProviderView !== null) {
      currentProviderView.children.push(element);
    }
    if (
      tag[2] === 'div' &&
      (element.id === 'provider-view-main' || element.id === 'provider-view-other')
    ) {
      currentProviderView = element;
    }
    if (tag[2] === 'form') {
      currentForm = element;
      forms.push(element);
    }
    if (tag[2] === 'button' && currentForm !== null) currentForm.buttons.push(element);
    elements.push(element);
    if (tag[2] === 'body') body = element;
  }
  if (body === null) throw new Error('the page has no body');
  return { body, elements, forms };
}

type Capabilities = Record<string, boolean> | 'no method' | 'no webauthn';
type Reply = { status: number; data: unknown };

type TurnstileParams = {
  sitekey: string;
  action: string;
  'response-field-name': string;
  theme: string;
  size: string;
  appearance?: string;
  callback: (token: string) => void;
  'error-callback': () => void;
  'expired-callback': () => void;
  'timeout-callback': () => void;
};

type Browser = {
  host?: string;
  pathname?: string;
  /** The URL query, `?` included, or '' for none. */
  search?: string;
  /** The URL fragment, `#` included, or '' for none. */
  hash?: string;
  /** The tab's `sessionStorage`: pages loaded with the same map share a tab; `refused` throws. */
  storage?: Map<string, string> | 'refused';
  /** Values the page holds before the script runs, by element id. */
  values?: Record<string, string>;
  /** The element the page has focused before the script runs. */
  focus?: string;
  capabilities: Capabilities;
  /** What `PublicKeyCredential.isConditionalMediationAvailable()` answers; absent: no method. */
  conditional?: boolean | Promise<boolean>;
  get?: (options: { mediation?: string; signal?: AbortSignal }) => Promise<unknown>;
  /** The width every element's `getBoundingClientRect()` gives; 400 when absent. */
  width?: number;
  /** Whether `CSS.supports('selector(:has(*))')` answers true; defaults to true. */
  cssHas?: boolean;
  create?: () => Promise<unknown>;
  /**
   * The WebAuthn Level 3 signal methods: absent, recorded, or recorded and then refused by the
   * provider (`rejects`) or thrown synchronously (`throws`).
   */
  signals?: 'record' | 'rejects' | 'throws';
  replies?: Record<string, (Reply | Promise<Reply>)[]>;
  /** What Turnstile's API does: records each render and answers a widget id. */
  turnstile?: {
    render: (selector: string, params: TurnstileParams) => string;
    remove: (id: string) => void;
    reset?: (id: string) => void;
  };
};

const bytes = () => new Uint8Array([1, 2, 3]).buffer;

const assertionCredential = async () => ({
  id: 'credential',
  rawId: bytes(),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: {
    clientDataJSON: bytes(),
    authenticatorData: bytes(),
    signature: bytes(),
    userHandle: null,
  },
});

const attestationCredential = async () => ({
  id: 'credential',
  rawId: bytes(),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: {
    clientDataJSON: bytes(),
    attestationObject: bytes(),
    getTransports: () => ['internal'],
  },
});

const securityError = async () => {
  throw new DOMException(
    'The relying party ID is not a registrable domain suffix',
    'SecurityError'
  );
};

const OPTIONS_REPLY: Reply = {
  status: 200,
  data: { options: { challenge: 'AQID', allowCredentials: [], user: { id: 'AQID', name: 'a' } } },
};

/** The page `load` hands back, for a test that holds it before it exists. */
type LoadedPage = {
  element: (id: string) => FakeElement;
  click: (id: string) => Promise<void>;
};

/** Loads `response`'s page in a stand-in browser and runs the script. */
async function load(response: Response, browser: Browser) {
  const appended: Created[] = [];
  const { body, elements, forms: pageForms } = parse(await response.text(), appended);
  for (const item of elements) item.width = browser.width ?? 400;
  // The script's clock: it starts at the test's time, and moves only when a test calls `advance`.
  let clock = Date.now();
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }
  let visibility = 'visible';
  const byId = new Map<string, FakeElement>();
  for (const element of elements) if (element.id !== null) byId.set(element.id, element);
  // What the user did while the script was still downloading: a value and the focus in it.
  let activeElement: FakeElement | null = null;
  for (const [id, value] of Object.entries(browser.values ?? {})) {
    const item = byId.get(id);
    if (item !== undefined) item.value = value;
  }
  if (browser.focus !== undefined) activeElement = byId.get(browser.focus) ?? null;
  for (const item of elements) {
    const focus = item.focus;
    item.focus = () => {
      focus();
      activeElement = item;
    };
  }
  const requests: { path: string; body: unknown }[] = [];
  const requestHeaders: Record<string, string>[] = [];
  const signals: { method: string; options: unknown }[] = [];
  const gets: { mediation?: string; signal?: AbortSignal }[] = [];
  const get: NonNullable<Browser['get']> = browser.get ?? assertionCredential;
  // The script's intervals run only when a test calls `tick`, so no test waits on the clock.
  const intervals = new Map<number, () => void>();
  let nextInterval = 1;
  const queues = new Map(Object.entries(browser.replies ?? {}));
  let reloads = 0;
  const replacements: string[] = [];
  const assigned: string[] = [];
  const hashListeners: Listener[] = [];
  const pageshowListeners: Listener[] = [];
  const windowListeners = new Map<string, Listener[]>();
  const location = {
    hostname: browser.host ?? ISSUER_HOST,
    pathname: browser.pathname ?? '/authorize',
    search: browser.search ?? '',
    hash: browser.hash ?? '',
    reload: () => {
      reloads += 1;
    },
    assign: (url: string) => {
      assigned.push(url);
    },
  };
  const tab = browser.storage ?? new Map<string, string>();
  const window: Record<string, unknown> = {
    location,
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        replacements.push(url);
        const next = new URL(url, `https://${location.hostname}`);
        location.pathname = next.pathname;
        location.search = next.search;
        location.hash = next.hash;
      },
    },
    addEventListener: (type: string, listener: Listener) => {
      if (type === 'hashchange') hashListeners.push(listener);
      else if (type === 'pageshow') pageshowListeners.push(listener);
      else windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
    },
  };
  Object.defineProperty(window, 'sessionStorage', {
    get: () => {
      if (tab === 'refused') throw new DOMException('The operation is insecure.', 'SecurityError');
      return {
        getItem: (key: string) => tab.get(key) ?? null,
        setItem: (key: string, value: string) => tab.set(key, value),
        removeItem: (key: string) => tab.delete(key),
      };
    },
  });
  if (browser.turnstile !== undefined) window.turnstile = browser.turnstile;
  const resizeCallbacks: (() => void)[] = [];
  const context: Record<string, unknown> = {
    document: {
      body,
      get activeElement() {
        return activeElement;
      },
      get visibilityState() {
        return visibility;
      },
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: (selector: string) => {
        if (selector === '.cf-turnstile') {
          return elements.filter(element =>
            (element.attributes.get('class') ?? '').split(' ').includes('cf-turnstile')
          );
        }
        if (selector === '[data-passkey]')
          return elements.filter(element => element.attributes.has('data-passkey'));
        if (selector === 'form') return pageForms;
        if (selector === 'button') return elements.filter(element => element.tag === 'button');
        if (selector === '[aria-busy]')
          return elements.filter(element => element.attributes.has('aria-busy'));
        return [];
      },
      createElement: created,
    },
    window,
    navigator:
      browser.capabilities === 'no webauthn'
        ? {}
        : {
            credentials: {
              get: (options: { mediation?: string; signal?: AbortSignal }) => {
                gets.push(options);
                return get(options);
              },
              create: browser.create ?? securityError,
            },
          },
    fetch: async (path: string, init: { body: string; headers?: Record<string, string> }) => {
      requests.push({ path, body: JSON.parse(init.body) });
      requestHeaders.push(init.headers ?? {});
      const reply = await (queues.get(path)?.shift() ?? { status: 200, data: {} });
      return { ok: reply.status < 400, json: async () => reply.data };
    },
    CSS: {
      supports: (condition: string) =>
        condition === 'selector(:has(*))' ? (browser.cssHas ?? true) : false,
    },
    atob,
    btoa,
    URLSearchParams,
    AbortController,
    ResizeObserver: class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe() {}
    },
    Date: FakeDate,
    setInterval: (callback: () => void) => {
      const id = nextInterval;
      nextInterval += 1;
      intervals.set(id, callback);
      return id;
    },
    clearInterval: (id: number | null) => {
      if (id !== null) intervals.delete(id);
    },
  };
  const { capabilities } = browser;
  if (capabilities !== 'no webauthn') {
    const conditional =
      browser.conditional === undefined
        ? {}
        : { isConditionalMediationAvailable: async () => browser.conditional };
    const mode = browser.signals;
    const signalMethods =
      mode === undefined
        ? {}
        : Object.fromEntries(
            [
              'signalUnknownCredential',
              'signalAllAcceptedCredentials',
              'signalCurrentUserDetails',
            ].map(method => [
              method,
              (options: unknown) => {
                // Copied out of the script's context, so an assertion compares plain values.
                signals.push({ method, options: JSON.parse(JSON.stringify(options)) });
                if (mode === 'throws') throw new TypeError('The provider failed.');
                return mode === 'rejects'
                  ? Promise.reject(new DOMException('The provider refused.', 'NotAllowedError'))
                  : Promise.resolve();
              },
            ])
          );
    context.PublicKeyCredential =
      capabilities === 'no method'
        ? { ...conditional, ...signalMethods }
        : { getClientCapabilities: async () => capabilities, ...conditional, ...signalMethods };
  }
  const script = signInScript(new Request(`https://${ISSUER_HOST}${SIGNIN_SCRIPT_URL}`));
  runInNewContext(await script.text(), context);
  await settle();
  const element = (id: string) => {
    const found = byId.get(id);
    if (found === undefined) throw new Error(`no element ${id}`);
    return found;
  };
  const click = async (id: string, event?: unknown) => {
    const target = element(id);
    for (const listener of target.listeners) await listener(event);
    // Match native browser behavior: clicking a checkbox toggles it and fires `change`.
    if (target.tag === 'input' && target.getAttribute('type') === 'checkbox') {
      target.checked = !target.checked;
      for (const listener of target.otherListeners.get('change') ?? []) await listener();
    }
    await settle();
  };
  /** A navigation that changes only the fragment: the page stays, `hashchange` fires. */
  const changeHash = async (hash: string) => {
    location.hash = hash;
    for (const listener of hashListeners) await listener();
    await settle();
  };
  /** A form submission from `id`'s form, with the button that submitted it when named. */
  const submitForm = async (id: string, submitterId?: string) => {
    const form = element(id);
    const event = submitEvent(submitterId === undefined ? null : element(submitterId));
    for (const listener of form.submitListeners) await listener(event);
    await settle();
    return event;
  };
  /** `pageshow`: by default the page came back from the history cache, so `persisted` is true. */
  const pageShow = async (persisted = true) => {
    for (const listener of pageshowListeners) await listener({ persisted });
    await settle();
  };
  /** A `pointerdown` or `keydown` on the window, as user interaction delivers it. */
  const fireWindow = async (type: string, event?: unknown) => {
    for (const listener of windowListeners.get(type) ?? []) await listener(event);
    await settle();
  };
  /** What Turnstile's widget does once its check passes: a token field in `id`'s form. */
  const passTurnstile = (id: string, token = 'turnstile-token') => {
    const [field] = parse(
      `<body><input type="hidden" name="${TURNSTILE_RESPONSE_FIELD}" value="${token}"></body>`,
      []
    ).elements.filter(item => item.tag === 'input');
    element(id).children.push(field);
  };
  /** One round of every running interval of the script. */
  const tick = async () => {
    for (const callback of [...intervals.values()]) callback();
    await settle();
  };
  /** An `input`, `keydown`, `paste`, `focus` or other event at `id`. */
  const fire = async (id: string, type: string, event?: unknown) => {
    for (const listener of element(id).otherListeners.get(type) ?? []) await listener(event);
    await settle();
  };
  /** Moves the script's clock on by `ms`. */
  const advance = (ms: number) => {
    clock += ms;
  };
  /** The forms the script built and appended to the body, with their fields. */
  const forms = () =>
    appended.map(form => ({
      method: form.method,
      action: form.action,
      fields: Object.fromEntries(form.children.map(input => [input.name, input.value])),
      hiddenFields: form.children.every(input => input.type === 'hidden'),
      submits: form.submits,
    }));
  return {
    element,
    /** Every element of the page with `name`, in page order. */
    byName: (name: string) => elements.filter(item => item.name === name),
    click,
    changeHash,
    submitForm,
    pageShow,
    fireWindow,
    hiddenInputs: () => appended.filter(item => item.tag === 'input' && !item.removed),
    focused: () => body.dataset.focus ?? null,
    active: () => activeElement,
    forms,
    requests,
    requestHeaders,
    /** Every WebAuthn Level 3 signal the script sent, in order. */
    signals,
    gets,
    passTurnstile,
    tick,
    fire,
    advance,
    /** Runs the callback Cloudflare's API calls once it is ready, as its `onload` does. */
    turnstileReady: () => {
      const ready = window.utsTurnstileReady;
      if (typeof ready !== 'function') throw new Error('the script defined no Turnstile callback');
      ready();
    },
    /** The card's width changed: every ResizeObserver callback the script registered runs. */
    resize: async () => {
      for (const callback of resizeCallbacks) callback();
      await settle();
    },
    hide: (hidden: boolean) => {
      visibility = hidden ? 'hidden' : 'visible';
    },
    intervals: () => intervals.size,
    passkeyElements: elements.filter(item => item.attributes.has('data-passkey')),
    reloads: () => reloads,
    replacements,
    assigned,
  };
}

async function settle() {
  for (let round = 0; round < 5; round += 1) await setImmediate();
}

const signIn = () =>
  signInPage({
    returnTo: '/signin/done',
    clientOrigin: null,
    rpId: RP_ID,
    providers: [],
    otherProviders: [],
    email: { turnstileSiteKey: null },
    sso: false,
    device: null,
    lastUsed: null,
  });

const DEVICE_CODE_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000001';
const DEVICE_SESSION_ID = '9f0a1f5e-6f5e-4f5e-8f5e-000000000001';
const device: PendingDevice = {
  deviceCodeId: DEVICE_CODE_ID,
  accountId: 'oauth/script-user',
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
  sessionId: DEVICE_SESSION_ID,
};
const APPROVAL_SESSION = 'a'.repeat(43);
const APPROVAL_BINDING = 'b'.repeat(43);
const approval = (
  source: UserCodeSource,
  overrides: Partial<PendingDevice> = {},
  ssoAvailable = false
) =>
  deviceApprovalPage(
    'ABCD-EFGH',
    source,
    'Kilo',
    { ...device, ...overrides },
    RP_ID,
    APPROVAL_SESSION,
    ssoAvailable,
    undefined,
    APPROVAL_BINDING
  );

/** A third-party request that allows a personal account, so it can be approved for one. */
const THIRD_PARTY = {
  deviceCodeId: DEVICE_CODE_ID,
  page: 'p'.repeat(43),
  deny: 'd'.repeat(43),
  personal: 'e'.repeat(43),
  organizations: new Map<string, string>(),
  lines: [{ scope: 'kilo-mcp:catalog.read', text: 'Read the catalog' }],
  picker: { organizations: [], selected: null, allowPersonal: true },
};
const thirdPartyApproval = (overrides: Partial<PendingDevice> = {}) =>
  deviceApprovalPage(
    'ABCD-EFGH',
    'typed',
    'Example',
    { ...device, ...overrides },
    RP_ID,
    APPROVAL_SESSION,
    false,
    THIRD_PARTY,
    APPROVAL_BINDING
  );

it('warns about the new-account email limit without stopping an existing sign-in', async () => {
  const page = await load(signIn(), { capabilities: 'no webauthn' });
  const field = page.element('email-address');
  const address = `${'a'.repeat(60)}@${'b'.repeat(61)}.${'c'.repeat(63)}.${'d'.repeat(63)}.test`;
  field.value = address;
  await page.fire('email-address', 'input');
  expect(page.element('email-length-note').hidden).toBe(false);
  expect(field.disabled).toBe(false);
  field.value = address.slice(1);
  await page.fire('email-address', 'input');
  expect(page.element('email-length-note').hidden).toBe(true);
});

describe('passkey sign-in on the issuer host', () => {
  it('hides the passkey and shows the notice when the browser reports no related origins', async () => {
    const page = await load(signIn(), { capabilities: { relatedOrigins: false } });
    expect(page.passkeyElements.map(item => item.hidden)).toEqual([true]);
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.element('email-address').hidden).toBe(false);
    await page.click('passkey-sign-in');
    expect(page.requests).toEqual([]);
  });

  it('hides the passkey in a browser without WebAuthn', async () => {
    const page = await load(signIn(), { capabilities: 'no webauthn' });
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.passkeyElements.every(item => item.hidden)).toBe(true);
  });

  it('signs in where the browser reports related-origin support', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    await page.click('passkey-sign-in');
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The completed sign-in navigates to the page's return path, which is the request without the
    // picker's hint: a reload would show the picker again.
    expect(page.assigned).toEqual(['/signin/done']);
    expect(page.reloads()).toBe(0);
  });

  it('navigates a completed sign-in to an authorization return path', async () => {
    const page = await load(
      signInPage({
        returnTo: '/authorize?client_id=kilo-web',
        clientOrigin: null,
        rpId: RP_ID,
        providers: [],
        otherProviders: [],
        email: { turnstileSiteKey: null },
        sso: false,
        device: null,
        lastUsed: null,
      }),
      {
        capabilities: { relatedOrigins: true },
        replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
      }
    );
    await page.click('passkey-sign-in');
    expect(page.assigned).toEqual(['/authorize?client_id=kilo-web']);
    expect(page.reloads()).toBe(0);
  });

  it('reloads instead of navigating to a return path that is not same-origin and relative', async () => {
    for (const returnTo of [
      'https://evil.example/authorize',
      '//evil.example/authorize',
      '/\\evil.example/authorize',
      '/\t/evil.example/authorize',
    ]) {
      const page = await load(
        signInPage({
          returnTo,
          clientOrigin: null,
          rpId: RP_ID,
          providers: [],
          otherProviders: [],
          email: { turnstileSiteKey: null },
          sso: false,
          device: null,
          lastUsed: null,
        }),
        {
          capabilities: { relatedOrigins: true },
          replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
        }
      );
      await page.click('passkey-sign-in');
      expect(page.assigned).toEqual([]);
      expect(page.reloads()).toBe(1);
    }
  });

  it('shows the notice when a browser that cannot say throws SecurityError at the ceremony', async () => {
    const page = await load(signIn(), {
      capabilities: 'no method',
      get: securityError,
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    await page.click('passkey-sign-in');
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.passkeyElements.every(item => item.hidden)).toBe(true);
    expect(page.element('status').textContent).toBe('');
    expect(page.requests.map(request => request.path)).toEqual(['/signin/passkey/options']);
  });

  it('treats a missing relatedOrigins key as unknown', async () => {
    const page = await load(signIn(), {
      capabilities: { conditionalGet: true },
      get: securityError,
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    await page.click('passkey-sign-in');
    expect(page.element('passkey-unavailable').hidden).toBe(false);
  });

  it('stays quiet after NotAllowedError, which also means a cancelled ceremony', async () => {
    const page = await load(signIn(), {
      capabilities: {},
      get: async () => {
        throw new DOMException('The user cancelled the ceremony.', 'NotAllowedError');
      },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.click('passkey-sign-in');
    // A cancellation changed nothing: no error line, no unavailable notice, tile reusable.
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    expect(page.element('status').textContent).toBe('');
    expect(page.element('passkey-sign-in').disabled).toBe(false);
  });

  it('shows friendly copy for a refused passkey instead of the raw reason', async () => {
    const page = await load(signIn(), {
      capabilities: {},
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 400, data: { error: 'unknown_passkey' } }],
      },
    });
    await page.click('passkey-sign-in');
    expect(page.element('status').textContent).toContain(
      'That did not work: That passkey is not recognized for this account.'
    );
    expect(page.element('status').textContent).not.toContain('unknown_passkey');
    expect(page.element('passkey-sign-in').disabled).toBe(false);
  });

  it('never consults related origins where the relying-party id is the page host', async () => {
    const page = await load(
      signInPage({
        returnTo: '/signin/done',
        clientOrigin: null,
        rpId: 'localhost',
        providers: [],
        otherProviders: [],
        email: { turnstileSiteKey: null },
        sso: false,
        device: null,
        lastUsed: null,
      }),
      { host: 'localhost', capabilities: { relatedOrigins: false }, get: securityError }
    );
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    await page.click('passkey-sign-in');
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    expect(page.element('status').textContent).toMatch(/^That did not work: /);
  });
});

describe('passkey registration on the issuer host', () => {
  it('refuses before asking for a challenge when the browser reports no related origins', async () => {
    const page = await load(passkeysPage(RP_ID), { capabilities: { relatedOrigins: false } });
    expect(page.element('passkey-register').hidden).toBe(false);
    expect(page.passkeyElements.every(item => item.hidden)).toBe(true);
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    await page.submitForm('passkey-register-form', 'passkey-register');
    expect(page.requests).toEqual([]);
  });

  it.each([
    // An empty name goes as the generic default the server replaces with the authenticator's name;
    // every Worker version's strict schema still takes it.
    { typed: undefined, sent: 'Passkey' },
    { typed: '   ', sent: 'Passkey' },
    { typed: '  Work laptop ', sent: 'Work laptop' },
  ])('registers with the name $sent when the field holds $typed', async ({ typed, sent }) => {
    const page = await load(passkeysPage(RP_ID), {
      capabilities: {},
      create: attestationCredential,
      ...(typed === undefined ? {} : { values: { 'passkey-name': typed } }),
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [
          { status: 201, data: { outcome: 'registered', passkey_id: 'p', accepted: [] } },
        ],
      },
    });
    await page.submitForm('passkey-register-form', 'passkey-register');
    expect(page.element('status').textContent).toBe('Passkey added.');
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    expect(page.requests[1].body).toMatchObject({ ceremony: 'registration', name: sent });
  });

  it('derives the accepted transports from the shared contract constant', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      PASSKEY_TRANSPORTS: ['x-drift-check-transport'] as never,
    }));
    try {
      const script = await import('../../src/signin/script');
      const response = script.signInScript(
        new Request(`https://${ISSUER_HOST}${script.SIGNIN_SCRIPT_URL}`)
      );
      const text = await response.text();
      expect(text).toContain(JSON.stringify(['x-drift-check-transport']));
      expect(text).not.toContain('smart-card');
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('derives the default passkey name from the shared contract constant', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      DEFAULT_PASSKEY_NAME: 'x-drift-check-passkey',
    }));
    try {
      const script = await import('../../src/signin/script');
      const response = script.signInScript(
        new Request(`https://${ISSUER_HOST}${script.SIGNIN_SCRIPT_URL}`)
      );
      const text = await response.text();
      expect(text).toContain(JSON.stringify('x-drift-check-passkey'));
      expect(text).not.toContain("typed === '' ? 'Passkey'");
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('refuses with the notice when create() throws SecurityError, and verifies nothing', async () => {
    const page = await load(passkeysPage(RP_ID), {
      capabilities: 'no method',
      create: securityError,
      values: { 'passkey-name': 'Laptop' },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.submitForm('passkey-register-form', 'passkey-register');
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.element('status').textContent).toBe('');
    expect(page.requests.map(request => request.path)).toEqual(['/signin/passkey/options']);
  });
});

describe('passkey signals (WebAuthn Level 3)', () => {
  const EMAIL = 'user@example.test';
  const USER = 'dXNlcg';
  const ownedPage = () =>
    passkeysPage(RP_ID, null, {
      name: EMAIL,
      users: [{ userId: USER, credentialIds: ['Y3JlZDE', 'Y3JlZDI'] }],
      accepted: true,
    });
  const REGISTERED: Reply = {
    status: 201,
    data: {
      outcome: 'registered',
      passkey_id: '0b8c5c1e-6a4e-4d4e-9c1e-000000000001',
      accepted: [{ user_id: USER, credential_ids: ['Y3JlZDE', 'Y3JlZDI', 'AQID'] }],
    },
  };
  const UNKNOWN: Reply = {
    status: 400,
    data: { error: 'passkey_refused', unknown_credential: true },
  };

  it('names the address and the accepted passkeys of an account UTS manages', async () => {
    const page = await load(ownedPage(), { capabilities: {}, signals: 'record' });
    expect(page.signals).toEqual([
      {
        method: 'signalCurrentUserDetails',
        options: { rpId: RP_ID, userId: USER, name: EMAIL, displayName: '' },
      },
      {
        method: 'signalAllAcceptedCredentials',
        options: { rpId: RP_ID, userId: USER, allAcceptedCredentialIds: ['Y3JlZDE', 'Y3JlZDI'] },
      },
    ]);
    expect(page.requests).toEqual([]);
  });

  it('never sends an accepted list for an account Web manages, whose list here may lag', async () => {
    const page = await load(
      passkeysPage(RP_ID, null, {
        name: EMAIL,
        users: [{ userId: USER, credentialIds: ['Y3JlZDE'] }],
        accepted: false,
      }),
      { capabilities: {}, signals: 'record' }
    );
    expect(page.signals.map(signal => signal.method)).toEqual(['signalCurrentUserDetails']);
  });

  it('signals nothing for an account without a passkey', async () => {
    const page = await load(passkeysPage(RP_ID, null, { name: EMAIL, users: [], accepted: true }), {
      capabilities: {},
      signals: 'record',
    });
    expect(page.signals).toEqual([]);
  });

  it('signals the passkeys a registration answers with', async () => {
    const page = await load(ownedPage(), {
      capabilities: {},
      signals: 'record',
      create: attestationCredential,
      values: { 'passkey-name': 'Laptop' },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REGISTERED],
      },
    });
    await page.submitForm('passkey-register-form', 'passkey-register');
    expect(page.element('status').textContent).toBe('Passkey added.');
    expect(page.signals.at(-1)).toEqual({
      method: 'signalAllAcceptedCredentials',
      options: {
        rpId: RP_ID,
        userId: USER,
        allAcceptedCredentialIds: ['Y3JlZDE', 'Y3JlZDI', 'AQID'],
      },
    });
  });

  it('asks the provider to drop a passkey the server does not know, and still says why', async () => {
    const page = await load(signIn(), {
      capabilities: {},
      signals: 'record',
      replies: { '/signin/passkey/options': [OPTIONS_REPLY], '/signin/passkey/verify': [UNKNOWN] },
    });
    await page.click('passkey-sign-in');
    expect(page.signals).toEqual([
      { method: 'signalUnknownCredential', options: { rpId: RP_ID, credentialId: 'AQID' } },
    ]);
    expect(page.element('status').textContent).toBe(
      'That did not work: That passkey was refused. Try again, or use another sign-in method.'
    );
    expect(page.element('passkey-sign-in').disabled).toBe(false);
  });

  it('keeps a passkey the server refused for another reason', async () => {
    const page = await load(signIn(), {
      capabilities: {},
      signals: 'record',
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 400, data: { error: 'passkey_refused' } }],
      },
    });
    await page.click('passkey-sign-in');
    expect(page.signals).toEqual([]);
    expect(page.element('status').textContent).toMatch(/^That did not work: /);
  });

  it.each([
    { provider: 'refuses the signal', signals: 'rejects' },
    { provider: 'throws at the signal', signals: 'throws' },
    { provider: 'has no signal methods', signals: undefined },
  ] as const)(
    'adds a passkey and explains a refused sign-in where the browser $provider',
    async ({ signals }) => {
      const page = await load(ownedPage(), {
        capabilities: {},
        signals,
        create: attestationCredential,
        values: { 'passkey-name': 'Laptop' },
        replies: {
          '/signin/passkey/options': [OPTIONS_REPLY],
          '/signin/passkey/verify': [REGISTERED],
        },
      });
      await page.submitForm('passkey-register-form', 'passkey-register');
      expect(page.element('status').textContent).toBe('Passkey added.');

      const refused = await load(signIn(), {
        capabilities: {},
        signals,
        replies: {
          '/signin/passkey/options': [OPTIONS_REPLY],
          '/signin/passkey/verify': [UNKNOWN],
        },
      });
      await refused.click('passkey-sign-in');
      expect(refused.element('status').textContent).toBe(
        'That did not work: That passkey was refused. Try again, or use another sign-in method.'
      );
    }
  );
});

describe('device approval on the issuer host', () => {
  it('offers only Deny for a code from a link when the browser reports no related origins', async () => {
    const page = await load(approval('link'), {
      capabilities: { relatedOrigins: false },
      replies: { '/device/decision': [{ status: 200, data: { outcome: 'denied' } }] },
    });
    expect(page.element('device-approve').hidden).toBe(true);
    expect(page.element('device-deny').hidden).toBe(false);
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    await page.click('device-deny');
    expect(page.requests).toEqual([
      {
        path: '/device/decision',
        body: {
          user_code: 'ABCD-EFGH',
          source: 'link',
          approval_session: APPROVAL_SESSION,
          approval_binding: APPROVAL_BINDING,
          device_code_id: DEVICE_CODE_ID,
          approve: false,
        },
      },
    ]);
    expect(page.element('status').textContent).toBe('Device sign-in denied.');
  });

  it('shows the notice when a typed code needs a passkey step-up the browser cannot run', async () => {
    const page = await load(approval('typed'), {
      capabilities: 'no method',
      get: securityError,
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [OPTIONS_REPLY],
      },
    });
    expect(page.element('device-approve').hidden).toBe(false);
    await page.click('device-approve');
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.requests.map(request => request.path)).toEqual([
      '/device/decision',
      '/signin/passkey/options',
    ]);
  });

  it('asks for a new code entry if the browser session changed', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: { '/device/decision': [{ status: 409, data: { error: 'session_changed' } }] },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toContain(
      'Your sign-in changed. Go back and enter the code again.'
    );
    // The code is no longer pending, so neither button offers another decision.
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
  });

  it('links the Devices page on the grant cap, in a new tab, until the next attempt', async () => {
    const manage = 'http://localhost:3000/account/sessions';
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [
          { status: 403, data: { error: 'grant_limit', manage_url: manage } },
          { status: 503, data: { error: 'temporarily_unavailable' } },
        ],
      },
    });
    const link = page.element('device-manage-devices');
    expect(link.hidden).toBe(true);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    await page.click('device-approve');
    expect(page.element('status').textContent).toContain(
      'Remove one you no longer use, wait about 20 minutes, then start a new sign-in on your device.'
    );
    expect(link.getAttribute('href')).toBe(manage);
    expect(link.hidden).toBe(false);
    // A later attempt that fails another way never keeps the stale link.
    await page.click('device-approve');
    expect(page.element('status').textContent).toContain('Try again in a moment.');
    expect(link.hidden).toBe(true);
    expect(link.getAttribute('href')).toBeNull();
  });

  it('disables both buttons after an approval', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: { '/device/decision': [{ status: 200, data: { outcome: 'approved' } }] },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe(
      'Device approved. You can return to your device.'
    );
    for (const id of ['device-approve', 'device-deny', 'device-sign-out']) {
      expect(page.element(id).disabled).toBe(true);
    }
    expect(page.element('device-actions').getAttribute('aria-busy')).toBe('false');
  });

  it('disables both buttons after a denial', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: { '/device/decision': [{ status: 200, data: { outcome: 'denied' } }] },
    });
    await page.click('device-deny');
    expect(page.element('status').textContent).toBe('Device sign-in denied.');
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
  });

  it('re-enables both buttons when the failure can be retried', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 503, data: { error: 'temporarily_unavailable' } }],
      },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe(
      'That did not work: The decision did not go through. Try again in a moment.'
    );
    expect(page.element('device-approve').disabled).toBe(false);
    expect(page.element('device-deny').disabled).toBe(false);
  });

  it('keeps both buttons disabled when the code is no longer pending', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: { '/device/decision': [{ status: 404, data: { error: 'unknown_code' } }] },
    });
    await page.click('device-deny');
    expect(page.element('status').textContent).toContain('unknown or has expired');
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
  });

  it('disables Deny while Approve waits for its passkey step-up', async () => {
    const seen: { deny: boolean | null } = { deny: null };
    const box: { page: LoadedPage | null } = { page: null };
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      get: async () => {
        seen.deny = box.page === null ? null : box.page.element('device-deny').disabled;
        throw new DOMException(
          'The operation either timed out or was not allowed',
          'NotAllowedError'
        );
      },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [OPTIONS_REPLY],
      },
    });
    box.page = page;
    await page.click('device-approve');
    expect(seen.deny).toBe(true);
    // The passkey step-up was cancelled, so both buttons offer another attempt, quietly.
    expect(page.element('device-approve').disabled).toBe(false);
    expect(page.element('device-deny').disabled).toBe(false);
    expect(page.element('status').textContent).toBe('');
  });

  it('keeps a decided approval disabled when the page comes back from history', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: { '/device/decision': [{ status: 200, data: { outcome: 'approved' } }] },
    });
    await page.click('device-approve');
    await page.pageShow();
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
  });

  it('disables Approve and Deny while the sign-out post is in flight', async () => {
    const page = await load(approval('typed'), { capabilities: { relatedOrigins: true } });
    expect(
      (await page.submitForm('device-sign-out-form', 'device-sign-out')).defaultPrevented
    ).toBe(false);
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
    expect(page.element('device-actions').getAttribute('aria-busy')).toBe('true');
    await page.click('device-deny');
    expect(page.requests).toEqual([]);
    await page.pageShow();
    expect(page.element('device-approve').disabled).toBe(false);
    expect(page.element('device-deny').disabled).toBe(false);
  });

  it('locks the organization SSO button while signing out, then releases it on restoration', async () => {
    const page = await load(
      deviceApprovalPage(
        'ABCD-EFGH',
        'typed',
        'Kilo',
        device,
        RP_ID,
        APPROVAL_SESSION,
        false,
        undefined,
        APPROVAL_BINDING,
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          name: 'Acme',
          member: true,
          roleDenied: false,
          ssoRequired: true,
          eligible: false,
          ssoAvailable: true,
        }
      ),
      { capabilities: { relatedOrigins: true } }
    );
    const sso = page.element('device-organization-sso');
    expect(
      (await page.submitForm('device-sign-out-form', 'device-sign-out')).defaultPrevented
    ).toBe(false);
    expect(sso.disabled).toBe(true);
    expect(
      (await page.submitForm('device-organization-sso-form', 'device-organization-sso'))
        .defaultPrevented
    ).toBe(true);
    expect(page.element('device-organization-sso-form').getAttribute('aria-busy')).toBeNull();
    await page.pageShow();
    expect(sso.disabled).toBe(false);
    expect(
      (await page.submitForm('device-organization-sso-form', 'device-organization-sso'))
        .defaultPrevented
    ).toBe(false);
    expect(sso.disabled).toBe(true);
    expect(page.element('device-sign-out').disabled).toBe(true);
  });

  it('explains a passkey the step-up could not find, and offers typing the code instead', async () => {
    const page = await load(approval('link'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: true, sso: false } },
        ],
      },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe('');
    expect(page.element('device-no-passkey-notice').hidden).toBe(false);
    expect(page.element('device-no-passkey-body').textContent).toBe(
      'Approving a link for user@example.test requires a passkey. Type the code from your device instead.'
    );
    expect(page.element('device-no-passkey-type-code').hidden).toBe(false);
    expect(page.element('device-no-passkey-sign-in-form').hidden).toBe(true);
    expect(page.element('device-link-notice').hidden).toBe(true);
    expect(page.focused()).toBe('device-no-passkey-type-code');
    // Approve cannot succeed and stays out; Deny and sign-out still work.
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
    expect(page.element('device-sign-out').disabled).toBe(false);
  });

  it('offers SSO to an SSO session the step-up found without a passkey', async () => {
    const page = await load(approval('typed', { sso: true }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: true } },
        ],
      },
    });
    await page.click('device-approve');
    expect(page.element('device-no-passkey-body').textContent).toBe(
      'Approving requires a passkey or a recent sign-in. Continue with SSO for user@example.test, then type the code from your device.'
    );
    expect(page.element('device-no-passkey-sso-form').hidden).toBe(false);
    expect(page.element('device-no-passkey-sign-in-form').hidden).toBe(true);
    expect(page.element('device-no-passkey-type-code').hidden).toBe(true);
    expect(page.focused()).toBe('device-no-passkey-sso');
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
  });

  it('offers a new sign-in when SSO cannot start on this page', async () => {
    // The refusal names SSO, but the page was rendered without it, so only a new sign-in helps.
    const page = await load(approval('typed', { sso: true }), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: true } },
        ],
      },
    });
    await page.click('device-approve');
    expect(page.element('device-no-passkey-body').textContent).toBe(
      'Approving requires a passkey or a recent sign-in. Sign in again as user@example.test, then type the code from your device.'
    );
    expect(page.element('device-no-passkey-sign-in-form').hidden).toBe(false);
    expect(page.focused()).toBe('device-no-passkey-sign-in');
  });

  it('assumes a link page is fresh when the refusal names no state, and says why in the status when the page is older', async () => {
    const html = await approval('link').text();
    // A page of an older deployment has no notice: the script says the same in plain words.
    const older = new Response(
      html.replace(/<div[^>]*id="device-no-passkey-notice"[\s\S]*?<\/div>\n/, '')
    );
    const page = await load(older, {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [{ status: 409, data: { error: 'no_passkey' } }],
      },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe(
      'Approving a link requires a passkey. Type the code from your device instead.'
    );
    // Without the notice the page keeps the recovery link it rendered, usable.
    expect(page.element('device-link-notice').hidden).toBe(false);
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
  });

  it('keeps Approve out and the recovery usable across a restored page', async () => {
    const page = await load(approval('typed', { recent: false }), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: false } },
        ],
      },
    });
    await page.click('device-approve');
    expect(page.element('device-approve').disabled).toBe(true);
    await page.pageShow();
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
    expect(page.element('device-no-passkey-sign-in').disabled).toBe(false);
    // The recovery form leaves the page under the same guard as a decision: its post disables
    // every control once, and a second submit starts nothing.
    expect(
      (await page.submitForm('device-no-passkey-sign-in-form', 'device-no-passkey-sign-in'))
        .defaultPrevented
    ).toBe(false);
    for (const id of ['device-approve', 'device-deny', 'device-sign-out']) {
      expect(page.element(id).disabled).toBe(true);
    }
    expect(page.element('device-no-passkey-sign-in').disabled).toBe(true);
    expect(page.requests).toEqual([
      { path: '/device/decision', body: expect.anything() },
      {
        path: '/signin/passkey/options',
        body: { ceremony: 'step_up', expectedSessionId: DEVICE_SESSION_ID },
      },
    ]);
    // The device marker rides a header, so the body stays the previous Worker's strict shape.
    expect(page.requestHeaders).toEqual([
      { 'Content-Type': 'application/json' },
      { 'Content-Type': 'application/json', 'X-UTS-Step-Up-Context': 'device' },
    ]);
  });

  it('binds the step-up to the session the page showed', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [
          { status: 403, data: { error: 'gate_required' } },
          { status: 200, data: { outcome: 'approved' } },
        ],
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 200, data: { outcome: 'step_up_completed' } }],
      },
    });
    await page.click('device-approve');
    const [decision, options, verify, again] = page.requests;
    expect(decision).toEqual({
      path: '/device/decision',
      body: expect.objectContaining({ approve: true }),
    });
    expect(options).toEqual({
      path: '/signin/passkey/options',
      body: { ceremony: 'step_up', expectedSessionId: DEVICE_SESSION_ID },
    });
    expect(verify).toEqual({
      path: '/signin/passkey/verify',
      body: expect.objectContaining({ ceremony: 'step_up', expectedSessionId: DEVICE_SESSION_ID }),
    });
    // Only the options call is marked, and only by its header; the verify body stays strict too.
    expect(page.requestHeaders[1]).toEqual({
      'Content-Type': 'application/json',
      'X-UTS-Step-Up-Context': 'device',
    });
    expect(page.requestHeaders[2]).toEqual({ 'Content-Type': 'application/json' });
    expect(again).toEqual({
      path: '/device/decision',
      body: expect.objectContaining({ approve: true }),
    });
    expect(page.element('status').textContent).toBe(
      'Device approved. You can return to your device.'
    );
  });

  it('settles the decision when the step-up finds another session', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [{ status: 403, data: { error: 'session_mismatch' } }],
      },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe(
      'Your sign-in changed. Go back and enter the code again.'
    );
    for (const id of ['device-approve', 'device-deny', 'device-sign-out']) {
      expect(page.element(id).disabled).toBe(true);
    }
    // Another session's account gets no no-passkey recovery.
    expect(page.element('device-no-passkey-notice').hidden).toBe(true);
  });

  it('settles the decision when the step-up session is gone', async () => {
    const page = await load(approval('typed'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [{ status: 401, data: { error: 'no_session' } }],
      },
    });
    await page.click('device-approve');
    expect(page.element('status').textContent).toBe('Your sign-in ended. Enter the code again.');
    expect(page.element('device-approve').disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(true);
  });

  it('stops a third-party approval it can no longer make', async () => {
    const page = await load(thirdPartyApproval({ recent: false }), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/device/decision': [{ status: 403, data: { error: 'gate_required' } }],
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: false } },
        ],
      },
    });
    // An approval sends the ticked consent lines, so the boxes start ticked.
    const boxes = page.byName('consent');
    expect(boxes).toHaveLength(1);
    for (const box of boxes) box.checked = true;
    await page.click('device-approve');
    expect(page.element('device-no-passkey-notice').hidden).toBe(false);
    for (const box of page.byName('consent')) expect(box.disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
    // A restored page keeps them uneditable while Deny stays usable.
    await page.pageShow();
    for (const box of page.byName('consent')) expect(box.disabled).toBe(true);
    expect(page.element('device-deny').disabled).toBe(false);
  });
});

describe('passkey restoration', () => {
  it('leaves a completed Add a passkey disabled after a restored page', async () => {
    const page = await load(passkeysPage(RP_ID), {
      capabilities: { relatedOrigins: true },
      create: attestationCredential,
      values: { 'passkey-name': 'Laptop' },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.submitForm('passkey-register-form', 'passkey-register');
    expect(page.element('status').textContent).toBe('Passkey added.');
    expect(page.element('passkey-register').disabled).toBe(true);
    await page.pageShow();
    expect(page.element('passkey-register').disabled).toBe(true);
  });
});

describe('secret change confirmation recovery', () => {
  const confirm = () =>
    secretCrudConfirmPage(
      `<div id="secret-crud-confirm" data-request-id="sample" data-nonce="sample" hidden></div>
<button id="secret-crud-confirm-button" data-passkey>Confirm with passkey</button>
<a id="secret-crud-account-settings" href="/profile" hidden>Open account settings</a>
<a id="secret-crud-sign-in" href="/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction" hidden>Sign in to Kilo</a>
<a id="secret-crud-admin-recovery" href="/admin/secrets?tab=production&amp;reauth_required=1" hidden>Return to the admin secrets page and sign in again</a>
<a id="secret-crud-admin-secrets" href="/admin/secrets?tab=production" hidden>Return to the admin secrets page</a>`,
      RP_ID
    );
  const start = '/confirm/secret-crud/start';
  const finish = '/confirm/secret-crud/finish';
  const button = 'secret-crud-confirm-button';
  const recoveryLinks = [
    'secret-crud-account-settings',
    'secret-crud-sign-in',
    'secret-crud-admin-recovery',
    'secret-crud-admin-secrets',
  ];

  it.each([
    ['no_passkey', 'secret-crud-account-settings', 'start'],
    ['no_passkey', 'secret-crud-account-settings', 'finish'],
    ['hardware_passkey_required', 'secret-crud-account-settings', 'start'],
    ['hardware_passkey_required', 'secret-crud-account-settings', 'finish'],
    ['no_session', 'secret-crud-admin-recovery', 'start'],
    ['no_session', 'secret-crud-admin-recovery', 'finish'],
    ['wrong_account', 'secret-crud-admin-recovery', 'start'],
    ['wrong_account', 'secret-crud-admin-recovery', 'finish'],
    ['unknown_challenge', 'secret-crud-admin-secrets', 'start'],
    ['unknown_challenge', 'secret-crud-admin-secrets', 'finish'],
    ['challenge_used', 'secret-crud-admin-secrets', 'start'],
    ['challenge_used', 'secret-crud-admin-secrets', 'finish'],
  ])('shows recovery for %s with %s on %s', async (error, link, stage) => {
    const reply = { status: error === 'no_session' ? 401 : 400, data: { error } };
    const page = await load(confirm(), {
      capabilities: { relatedOrigins: true },
      get: assertionCredential,
      replies:
        stage === 'finish' ? { [start]: [OPTIONS_REPLY], [finish]: [reply] } : { [start]: [reply] },
    });
    await page.click(button);
    expect(page.element(button).hidden).toBe(true);
    for (const id of recoveryLinks) {
      const visible = id === link || (error === 'no_session' && id === 'secret-crud-sign-in');
      expect(page.element(id).hidden).toBe(!visible);
    }
    expect(page.focused()).toBe(link);
    expect(page.element('status').textContent).not.toBe('');
  });

  it.each(['start', 'finish'])(
    'offers a restart, not a retry, for a server error on %s',
    async stage => {
      const reply = { status: 500, data: { error: 'server_error' } };
      const page = await load(confirm(), {
        capabilities: { relatedOrigins: true },
        get: assertionCredential,
        replies:
          stage === 'finish'
            ? { [start]: [OPTIONS_REPLY], [finish]: [reply] }
            : { [start]: [reply] },
      });

      await page.click(button);

      expect(page.element('status').textContent).toBe(
        'Something went wrong while confirming this change. Return to the admin secrets page and start the approval again.'
      );
      expect(page.element(button).hidden).toBe(true);
      for (const id of recoveryLinks) {
        expect(page.element(id).hidden).toBe(id !== 'secret-crud-admin-secrets');
      }
      expect(page.focused()).toBe('secret-crud-admin-secrets');
    }
  );

  it('explains the rate limit without blocking a retry', async () => {
    const page = await load(confirm(), {
      capabilities: { relatedOrigins: true },
      replies: { [start]: [{ status: 429, data: { error: 'rate_limited' } }] },
    });
    await page.click(button);
    expect(page.element('status').textContent).toBe(
      'That did not work: Too many attempts. Wait a moment and try again.'
    );
    expect(page.element(button).hidden).toBe(false);
    expect(page.element(button).disabled).toBe(false);
    for (const id of recoveryLinks) expect(page.element(id).hidden).toBe(true);
  });

  it('lets the operator retry after cancelling or after a temporary failure', async () => {
    const page = await load(confirm(), {
      capabilities: { relatedOrigins: true },
      get: async () => {
        throw new DOMException('Cancelled', 'NotAllowedError');
      },
      replies: {
        [start]: [OPTIONS_REPLY, { status: 503, data: { error: 'temporarily_unavailable' } }],
      },
    });
    await page.click(button);
    expect(page.element('status').textContent).toBe('');
    expect(page.element(button).disabled).toBe(false);
    await page.click(button);
    expect(page.element('status').textContent).toContain('Try again');
    expect(page.element(button).disabled).toBe(false);
    expect(page.element('secret-crud-admin-recovery').hidden).toBe(true);
  });
});

const app = {
  consentId: 'consent-1',
  clientName: 'Example App',
  clientId: 'https://app.example/client',
  lines: ['Read your profile'],
  orgId: null,
  grantedAt: new Date('2026-11-26T10:00:00Z'),
};

const consent = (state: 'ask' | 'gate', stepUp = false): Response =>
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
  });

describe('one decision per form', () => {
  const addressPage = (email: { turnstileSiteKey: null } | null) =>
    signInPage({
      returnTo: '/signin/done',
      clientOrigin: null,
      rpId: RP_ID,
      providers: [],
      otherProviders: [],
      email,
      sso: true,
      device: null,
      lastUsed: null,
    });
  const bothMethods = () => addressPage({ turnstileSiteKey: null });

  it('locks every button of a page form while it posts, and refuses a second submit', async () => {
    const pages: [string, Response][] = [
      ['email-form', bothMethods()],
      ['sso-form', addressPage(null)],
      [
        'confirm-app-form',
        confirmAppPage({ appName: 'Kilo', redirectUri: 'com.kilocode.kiloapp:/oauth/callback' }),
      ],
      ['email-code-form', codeEntryPage('user@example.test', true, null, null)],
      ['email-link-form', linkConfirmPage('a'.repeat(43), 'user@example.test', null)],
      ['withdraw-0', appsPage([app], null)],
    ];
    for (const [id, response] of pages) {
      const page = await load(response, { capabilities: { relatedOrigins: true } });
      const form = page.element(id);
      expect((await page.submitForm(id)).defaultPrevented).toBe(false);
      expect(form.buttons.every(button => button.disabled)).toBe(true);
      expect(form.getAttribute('aria-busy')).toBe('true');
      expect((await page.submitForm(id)).defaultPrevented).toBe(true);
      // The page coming back from the history cache releases the controls, so the form posts
      // again instead of cancelling its next submit.
      await page.pageShow();
      expect(form.buttons.every(button => !button.disabled)).toBe(true);
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect((await page.submitForm(id)).defaultPrevented).toBe(false);
      expect(form.buttons.every(button => button.disabled)).toBe(true);
    }
  });

  it('leaves an in-flight lock alone on an ordinary pageshow', async () => {
    const page = await load(bothMethods(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-form');
    await page.submitForm('email-form');
    await page.pageShow(false);
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    expect(form.getAttribute('aria-busy')).toBe('true');
    // Only a restored page releases it.
    await page.pageShow();
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
  });

  it('posts one decision again after a restored consent page', async () => {
    const page = await load(consent('ask'), { capabilities: { relatedOrigins: true } });
    await page.submitForm('consent-form', 'consent-deny');
    expect(page.hiddenInputs().filter(input => input.name === 'decision')).toHaveLength(1);
    await page.pageShow();
    // The lock's hidden field does not outlive the restored page.
    expect(page.hiddenInputs().filter(input => input.name === 'decision')).toHaveLength(0);
    await page.submitForm('consent-form', 'consent-deny');
    const choices = page.hiddenInputs().filter(input => input.name === 'decision');
    expect(choices).toHaveLength(1);
    expect(choices[0].value).toBe('deny');
    expect(page.element('consent-form').submits).toBe(2);
  });

  it('lets Deny bypass a pending Turnstile token on confirm-app-form while Continue waits for Turnstile', async () => {
    const response = confirmAppPage({
      appName: 'Kilo',
      redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
      allowDenial: true,
      turnstile: { siteKey: '0x4AAAAAAA-test', action: 'mobile-authorize' },
    });
    const page = await load(response, { capabilities: { relatedOrigins: true } });
    // Continue waits for Turnstile when no token is ready yet.
    const blocked = await page.submitForm('confirm-app-form', 'confirm-app');
    expect(blocked.defaultPrevented).toBe(true);
    expect(page.element('status').textContent).toContain('Checking your browser');

    // Reload a fresh page and verify Deny submits immediately without waiting on Turnstile.
    const denyPage = await load(
      confirmAppPage({
        appName: 'Kilo',
        redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
        allowDenial: true,
        turnstile: { siteKey: '0x4AAAAAAA-test', action: 'mobile-authorize' },
      }),
      { capabilities: { relatedOrigins: true } }
    );
    const denied = await denyPage.submitForm('confirm-app-form', 'confirm-app-deny');
    expect(denied.defaultPrevented).toBe(false);
    expect(denyPage.element('confirm-app-form').buttons.every(button => button.disabled)).toBe(
      true
    );
    expect(denyPage.element('status').textContent).toBe('');
    expect(denyPage.hiddenInputs()).toContainEqual(
      expect.objectContaining({ name: 'decision', value: 'deny' })
    );

    // Older browsers (Safari < 15.4) omit SubmitEvent.submitter; clicking Deny must still bypass Turnstile.
    const legacyDenyPage = await load(
      confirmAppPage({
        appName: 'Kilo',
        redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
        allowDenial: true,
        turnstile: { siteKey: '0x4AAAAAAA-test', action: 'mobile-authorize' },
      }),
      { capabilities: { relatedOrigins: true } }
    );
    await legacyDenyPage.click('confirm-app-deny');
    const legacyDenied = await legacyDenyPage.submitForm('confirm-app-form');
    expect(legacyDenied.defaultPrevented).toBe(false);
    expect(
      legacyDenyPage.element('confirm-app-form').buttons.every(button => button.disabled)
    ).toBe(true);
    expect(legacyDenyPage.hiddenInputs()).toContainEqual(
      expect.objectContaining({ name: 'decision', value: 'deny' })
    );
  });

  it('disables Allow and Deny together once either is chosen, and keeps the choice', async () => {
    const page = await load(consent('ask'), { capabilities: { relatedOrigins: true } });
    await page.submitForm('consent-form', 'consent-deny');
    expect(page.element('consent-allow').disabled).toBe(true);
    expect(page.element('consent-deny').disabled).toBe(true);
    expect(page.element('consent-form').submits).toBe(1);
    expect(page.hiddenInputs()).toContainEqual(
      expect.objectContaining({ name: 'decision', value: 'deny' })
    );
  });

  it('runs the step-up for Allow, then posts once with both buttons disabled', async () => {
    const page = await load(consent('gate'), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The consent page ignores `sso`: its step-up asks for no live SSO answer, and its request
    // carries no device marker in either the header or the body. It does name the session the
    // page rendered for, so another tab's cookie cannot complete the ceremony.
    expect(page.requests[0]).toEqual({
      path: '/signin/passkey/options',
      body: { ceremony: 'step_up', expectedSessionId: '11111111-1111-4111-8111-111111111111' },
    });
    expect(page.requestHeaders[0]).toEqual({ 'Content-Type': 'application/json' });
    expect(page.element('consent-form').submits).toBe(1);
    expect(page.element('consent-allow').disabled).toBe(true);
    expect(page.element('consent-deny').disabled).toBe(true);
    // One decision only: the hidden choice is added at the final submission, not before the
    // passkey prompt.
    expect(page.hiddenInputs().filter(input => input.name === 'decision')).toHaveLength(1);
  });

  it('runs the step-up on the first click of a stale sign-in, then posts once', async () => {
    const page = await load(consent('ask', true), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The first click prompts and submits; the page never asks for a second Allow.
    expect(page.element('consent-form').submits).toBe(1);
    expect(page.element('consent-allow').disabled).toBe(true);
    expect(page.element('consent-deny').disabled).toBe(true);
  });

  it('posts one decision when the step-up is cancelled and Deny follows', async () => {
    const page = await load(consent('gate'), {
      capabilities: { relatedOrigins: true },
      get: async () => {
        throw new DOMException(
          'The operation either timed out or was not allowed',
          'NotAllowedError'
        );
      },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.submitForm('consent-form', 'consent-allow');
    // A cancelled step-up is quiet: no error line, and Allow stays usable for Deny to follow.
    await page.submitForm('consent-form', 'consent-deny');
    const choices = page.hiddenInputs().filter(input => input.name === 'decision');
    expect(choices).toHaveLength(1);
    expect(choices[0].value).toBe('deny');
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('unlocks when an unticked box stops the step-up submission', async () => {
    const page = await load(consent('gate'), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    page.element('consent-form').rejectSubmit = true;
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('consent-allow').disabled).toBe(false);
    expect(page.element('consent-deny').disabled).toBe(false);
    expect(page.element('consent-form').getAttribute('aria-busy')).toBeNull();
    expect(page.element('consent-form').submits).toBe(0);
    expect(page.hiddenInputs().filter(input => input.name === 'decision')).toHaveLength(0);
  });

  it('re-enables both buttons quietly when the step-up is cancelled', async () => {
    const page = await load(consent('gate'), {
      capabilities: { relatedOrigins: true },
      get: async () => {
        throw new DOMException(
          'The operation either timed out or was not allowed',
          'NotAllowedError'
        );
      },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('consent-allow').disabled).toBe(false);
    expect(page.element('consent-deny').disabled).toBe(false);
    expect(page.element('status').textContent).toBe('');
  });

  it('keeps Allow out and Deny usable when allowing finds no passkey', async () => {
    const page = await load(consent('gate'), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: false } },
        ],
      },
    });
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('status').textContent).toBe(
      'This account has no passkey. Sign in again to allow this app.'
    );
    expect(page.element('consent-allow').disabled).toBe(true);
    expect(page.element('consent-deny').disabled).toBe(false);
    expect(page.focused()).toBe('consent-deny');
    // A restored page releases Deny but never Allow.
    await page.pageShow();
    expect(page.element('consent-allow').disabled).toBe(true);
    expect(page.element('consent-deny').disabled).toBe(false);
  });
});

describe('consent step-up per organization', () => {
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const picked = (selected: string | null) =>
    consentPage({
      clientName: 'Example App',
      clientId: 'https://app.example/client',
      lines: [{ scope: 'profile', text: 'Read your profile' }],
      orgId: null,
      picker: {
        organizations: [
          { id: ORG_A, name: 'Org A' },
          { id: ORG_B, name: 'Org B' },
        ],
        selected,
        allowPersonal: true,
      },
      redirectUri: 'https://app.example/callback',
      rpId: RP_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      state: 'ask',
      stepUp: true,
      consentedOrgs: new Set([ORG_A]),
      signInAgainHref: '/authorize?client_id=example&choose_method=1',
    });

  const blocked = (selected: string) =>
    consentPage({
      clientName: 'Example App',
      clientId: 'https://app.example/client',
      lines: [{ scope: 'profile', text: 'Read your profile' }],
      orgId: null,
      picker: {
        organizations: [
          { id: ORG_A, name: 'Org A' },
          { id: ORG_B, name: 'Org B' },
        ],
        selected,
        allowPersonal: true,
      },
      redirectUri: 'https://app.example/callback',
      rpId: RP_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      state: 'ask',
      stepUp: true,
      stepUpBlocked: true,
      signInAgainHref: '/authorize?client_id=example&choose_method=1',
      consentedOrgs: new Set([ORG_A]),
    });

  it('reveals Allow when switching from a blocked organization to a consented one', async () => {
    const page = await load(blocked(ORG_B), { capabilities: { relatedOrigins: true } });
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('consent-sign-in-again').hidden).toBe(false);
    page.element('consent-organization').value = ORG_A;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-allow').hidden).toBe(false);
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    expect(page.element('consent-allow').textContent).toBe('Allow');
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests).toEqual([]);
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('reveals Sign in again when switching from a consented organization to a blocked one', async () => {
    const page = await load(blocked(ORG_A), { capabilities: { relatedOrigins: true } });
    expect(page.element('consent-allow').hidden).toBe(false);
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    page.element('consent-organization').value = ORG_B;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('consent-sign-in-again').hidden).toBe(false);
  });

  it('moves the step-up with the selection, and runs it only for the organization it gates', async () => {
    const page = await load(picked(ORG_A), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    // The preselected organization's consent is reused: the first view needs no passkey.
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
    page.element('consent-organization').value = ORG_B;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(true);
    expect(page.element('consent-allow').textContent).toBe('Allow with passkey');
    expect(page.element('consent-step-up-notice').hidden).toBe(false);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The ceremony names the session this page rendered for, on both of its calls.
    expect(page.requests[0].body).toMatchObject({
      expectedSessionId: '11111111-1111-4111-8111-111111111111',
    });
    expect(page.requests[1].body).toMatchObject({
      expectedSessionId: '11111111-1111-4111-8111-111111111111',
    });
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('drops the step-up again for an organization whose consent the store reuses', async () => {
    const page = await load(picked(ORG_B), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(true);
    page.element('consent-organization').value = ORG_A;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    expect(page.element('consent-allow').textContent).toBe('Allow');
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests).toEqual([]);
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('keeps Allow working for a consented organization in a browser without passkeys', async () => {
    const page = await load(picked(null), { capabilities: { relatedOrigins: false } });
    // The personal account has no reusable consent; the browser cannot run its ceremony.
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    expect(page.element('consent-sign-in-again').hidden).toBe(false);
    page.element('consent-organization').value = ORG_A;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-allow').hidden).toBe(false);
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests).toEqual([]);
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('leaves the unavailable notice hidden when the preselected organization needs no passkey', async () => {
    const page = await load(picked(ORG_A), { capabilities: { relatedOrigins: false } });
    expect(page.passkeyElements).toEqual([]);
    expect(page.element('consent-allow').hidden).toBe(false);
    expect(page.element('passkey-unavailable').hidden).toBe(true);
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.requests).toEqual([]);
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('lets an account without a passkey allow through a consented organization after a refusal', async () => {
    const page = await load(picked(ORG_B), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [
          { status: 409, data: { error: 'no_passkey', recent: false, sso: false } },
        ],
      },
    });
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('consent-sign-in-again').hidden).toBe(false);
    expect(page.element('consent-deny').disabled).toBe(false);
    expect(page.focused()).toBe('consent-sign-in-again');
    page.element('consent-organization').value = ORG_A;
    await page.fire('consent-organization', 'change');
    expect(page.element('consent-sign-in-again').hidden).toBe(true);
    expect(page.element('consent-allow').disabled).toBe(false);
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('keeps the stale-sign-in notice hidden with Allow in a browser without passkeys', async () => {
    const page = await load(picked(null), { capabilities: { relatedOrigins: false } });
    // The armed Allow and its notice are both passkey controls of this page.
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
    expect(page.element('passkey-unavailable').hidden).toBe(false);
    page.element('consent-organization').value = ORG_B;
    await page.fire('consent-organization', 'change');
    // Another organization that needs the ceremony keeps both out.
    expect(page.element('consent-allow').hidden).toBe(true);
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
    page.element('consent-organization').value = ORG_A;
    await page.fire('consent-organization', 'change');
    // The consent the store reuses brings Allow back without re-showing the stale-sign-in notice.
    expect(page.element('consent-allow').hidden).toBe(false);
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
    expect(page.element('passkey-unavailable').hidden).toBe(true);
  });

  it('freezes the organization picker during the passkey check and re-enables it before submitting', async () => {
    let disabledDuringCeremony: boolean | null = null;
    const page = await load(picked(ORG_B), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
      get: async () => {
        disabledDuringCeremony = page.element('consent-organization').disabled;
        return await assertionCredential();
      },
    });
    await page.submitForm('consent-form', 'consent-allow');
    expect(disabledDuringCeremony).toBe(true);
    expect(page.element('consent-organization').disabled).toBe(false);
    expect(page.element('consent-form').submits).toBe(1);
  });

  it('cancels auto-submit and re-enables the picker if the organization changes mid-ceremony', async () => {
    const page = await load(picked(ORG_B), {
      capabilities: { relatedOrigins: true },
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
      get: async () => {
        page.element('consent-organization').value = 'personal';
        return await assertionCredential();
      },
    });
    await page.submitForm('consent-form', 'consent-allow');
    expect(page.element('consent-organization').disabled).toBe(false);
    expect(page.element('consent-form').submits).toBe(0);
  });

  it('reconciles the step-up state on load when the browser restores a different organization', async () => {
    // Server rendered ORG_B as selected (armed), then the browser restored ORG_A (consented)
    // before the deferred script ran.
    const html = (await picked(ORG_B).text())
      .replace(`value="${ORG_B}" selected`, `value="${ORG_B}"`)
      .replace(`value="${ORG_A}"`, `value="${ORG_A}" selected`);
    const page = await load(
      new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      { capabilities: { relatedOrigins: true } }
    );
    expect(page.element('consent-allow').hasAttribute('data-step-up')).toBe(false);
    expect(page.element('consent-allow').hasAttribute('data-passkey')).toBe(false);
    expect(page.element('consent-step-up-notice').hidden).toBe(true);
  });
});

describe('passkey step-up page', () => {
  it.each(['options', 'verify'])(
    'says a device-bound passkey is required on %s, and keeps the button disabled',
    async stage => {
      const refusal = { status: 403, data: { error: 'hardware_passkey_required' } };
      const page = await load(
        passkeyStepUpPage(
          'https://app.kilo.ai/admin/staff',
          RP_ID,
          'https://app.kilo.ai/signin',
          '5f0a1f5e-6f5e-4f5e-8f5e-000000000001'
        ),
        {
          capabilities: { relatedOrigins: true },
          get: assertionCredential,
          replies:
            stage === 'options'
              ? { '/signin/passkey/options': [refusal] }
              : {
                  '/signin/passkey/options': [OPTIONS_REPLY],
                  '/signin/passkey/verify': [refusal],
                },
        }
      );
      await page.click('passkey-step-up-button');
      expect(page.element('status').textContent).toBe(
        'This check needs a passkey that stays on one device, such as a security key. Add one in your Kilo account settings, then try again.'
      );
      expect(page.element('passkey-step-up-button').disabled).toBe(true);
      expect(page.element('passkey-step-up-failed').hidden).toBe(true);
    }
  );

  it('says an account without a passkey cannot verify, and keeps the button disabled', async () => {
    const page = await load(
      passkeyStepUpPage(
        'https://app.kilo.ai/admin/staff',
        RP_ID,
        'https://app.kilo.ai/signin',
        '5f0a1f5e-6f5e-4f5e-8f5e-000000000001'
      ),
      {
        capabilities: { relatedOrigins: true },
        replies: {
          '/signin/passkey/options': [
            { status: 409, data: { error: 'no_passkey', recent: false, sso: false } },
          ],
        },
      }
    );
    await page.click('passkey-step-up-button');
    // The step-up page ignores `sso` too: it binds the session and names itself the staff
    // ceremony in a header, never in the body.
    expect(page.requests[0]).toEqual({
      path: '/signin/passkey/options',
      body: {
        ceremony: 'step_up',
        expectedSessionId: '5f0a1f5e-6f5e-4f5e-8f5e-000000000001',
      },
    });
    expect(page.requestHeaders[0]).toEqual({
      'Content-Type': 'application/json',
    });
    expect(page.element('status').textContent).toBe(
      'This account has no passkey. Add a passkey in your Kilo account settings, then try again.'
    );
    expect(page.element('passkey-step-up-button').disabled).toBe(true);
    expect(page.element('passkey-step-up-failed').hidden).toBe(true);
  });

  it('B3-33: names the exact staff purpose on both ceremony calls and returns to the admin page', async () => {
    const sessionId = '5f0a1f5e-6f5e-4f5e-8f5e-000000000001';
    const page = await load(
      passkeyStepUpPage(
        'https://app.kilo.ai/admin/secrets',
        RP_ID,
        'https://app.kilo.ai/signin',
        sessionId,
        'staff:sts:secret-crud.manage'
      ),
      {
        capabilities: { relatedOrigins: true },
        replies: {
          '/signin/passkey/options': [OPTIONS_REPLY],
          '/signin/passkey/verify': [
            { status: 200, data: { outcome: 'step_up_completed', handle_updated: true } },
          ],
        },
      }
    );
    await page.click('passkey-step-up-button');
    expect(page.requests).toEqual([
      {
        path: '/signin/passkey/options',
        body: { ceremony: 'step_up', expectedSessionId: sessionId },
      },
      {
        path: '/signin/passkey/verify',
        body: expect.objectContaining({ ceremony: 'step_up', expectedSessionId: sessionId }),
      },
    ]);
    // The purpose rides a header on both calls, so the bodies keep the strict shape.
    expect(page.requestHeaders).toEqual([
      {
        'Content-Type': 'application/json',
        'X-UTS-Step-Up-Context': 'staff:sts:secret-crud.manage',
      },
      {
        'Content-Type': 'application/json',
        'X-UTS-Step-Up-Context': 'staff:sts:secret-crud.manage',
      },
    ]);
    expect(page.assigned).toEqual(['https://app.kilo.ai/admin/secrets']);
  });

  it('B3-33: sends no staff context header for a generic admin step-up page', async () => {
    const sessionId = '5f0a1f5e-6f5e-4f5e-8f5e-000000000001';
    const page = await load(
      passkeyStepUpPage(
        'https://app.kilo.ai/admin/staff',
        RP_ID,
        'https://app.kilo.ai/signin',
        sessionId
      ),
      {
        capabilities: { relatedOrigins: true },
        replies: {
          '/signin/passkey/options': [OPTIONS_REPLY],
          '/signin/passkey/verify': [
            { status: 200, data: { outcome: 'step_up_completed', handle_updated: true } },
          ],
        },
      }
    );
    await page.click('passkey-step-up-button');
    expect(page.requestHeaders).toEqual([
      { 'Content-Type': 'application/json' },
      { 'Content-Type': 'application/json' },
    ]);
    expect(page.assigned).toEqual(['https://app.kilo.ai/admin/staff']);
  });
});

describe('pages without a passkey ceremony', () => {
  it('change nothing when the browser reports no related origins', async () => {
    const page = await load(deviceCodeEntryPage(null, null), {
      capabilities: { relatedOrigins: false },
    });
    expect(page.passkeyElements).toEqual([]);
    expect(page.element('user-code').hidden).toBe(true);
    expect(page.element('user-code-slots').hidden).toBe(false);
  });
});

describe('email link landing page', () => {
  const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_6';
  const OTHER_TOKEN = 'ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqpon9876';
  const LINK = '/signin/email/link';
  const at = (response: Response, hash: string) =>
    load(response, { capabilities: { relatedOrigins: true }, pathname: LINK, hash });
  const review = (token: string) => ({
    method: 'post',
    action: LINK,
    fields: { step: 'review', token },
    hiddenFields: true,
    submits: 1,
  });

  it('posts the fragment token in a form, clears the fragment first, and posts once', async () => {
    const page = await at(emailLinkLandingPage(), `#t=${TOKEN}`);
    expect(page.forms()).toEqual([review(TOKEN)]);
    expect(page.replacements).toEqual([LINK]);
    expect(page.element('email-link-missing').hidden).toBe(true);
    expect(page.requests).toEqual([]);
  });

  it('says the link is incomplete when a scanner or rewriter dropped the fragment', async () => {
    const page = await at(emailLinkLandingPage(), '');
    expect(page.element('email-link-missing').hidden).toBe(false);
    expect(page.element('email-link-opening').hidden).toBe(true);
    expect(page.forms()).toEqual([]);
    expect(page.replacements).toEqual([]);
  });

  it('says the same for a cut or foreign fragment, and still clears it', async () => {
    for (const hash of [`#t=${TOKEN.slice(0, 20)}`, `#t=${TOKEN}x`, `#x=${TOKEN}`, '#t=']) {
      const page = await at(emailLinkLandingPage(), hash);
      expect(page.element('email-link-missing').hidden).toBe(false);
      expect(page.forms()).toEqual([]);
      expect(page.replacements).toEqual([LINK]);
    }
  });

  it('opens a link pasted into a tab already on the link path, where only the fragment changes', async () => {
    // The landing page after a dropped fragment, and a refusal page the link's post answered.
    for (const response of [
      emailLinkLandingPage(),
      messagePage('Sign in to Kilo', 'This sign-in link expired or was already used.', 400, null),
    ]) {
      const page = await at(response, '');
      await page.changeHash(`#t=${OTHER_TOKEN}`);
      expect(page.forms()).toEqual([review(OTHER_TOKEN)]);
      expect(page.replacements).toEqual([LINK]);
      // Clearing the fragment, as `replaceState` does not fire the event, posts nothing more.
      await page.changeHash('');
      expect(page.forms()).toHaveLength(1);
    }
    const refusal = await at(messagePage('Sign in to Kilo', 'Expired.', 400, null), '');
    await refusal.changeHash(`#t=${OTHER_TOKEN.slice(0, 10)}`);
    expect(refusal.forms()).toEqual([]);
    expect(refusal.element('status').textContent).toBe(
      'This link is incomplete or expired. Request a new link.'
    );
  });

  it('listens for a pasted link only on the link path', async () => {
    const page = await load(messagePage('Sign in to Kilo', 'Done.', 200, null), {
      capabilities: { relatedOrigins: true },
      pathname: '/signin/done',
    });
    await page.changeHash(`#t=${TOKEN}`);
    expect(page.forms()).toEqual([]);
  });
});

describe('device code format constants', () => {
  it('serves the user-code format from the canonical constants without duplicating the alphabet', async () => {
    const source = await signInScript(
      new Request(`https://${ISSUER_HOST}${SIGNIN_SCRIPT_URL}`)
    ).text();
    expect(source).toContain(`const CODE_ALPHABET = ${JSON.stringify(USER_CODE_ALPHABET)};`);
    expect(source).toContain(`const CODE_LENGTH = ${JSON.stringify(USER_CODE_LENGTH)};`);
    expect(source).toContain(`const CODE_GROUP_SIZE = ${JSON.stringify(USER_CODE_GROUP_SIZE)};`);
    expect(source.match(new RegExp(USER_CODE_ALPHABET, 'g'))).toHaveLength(1);
  });
});

describe('device code kept per tab', () => {
  const DEVICE = '/device';
  const KEY = 'uts.device_code';
  const deviceSignIn = (handoff: string | null = null) =>
    signInPage({
      returnTo: DEVICE,
      clientOrigin: null,
      rpId: RP_ID,
      providers: [],
      otherProviders: [],
      email: { turnstileSiteKey: null },
      sso: false,
      device: { handoff },
      lastUsed: null,
    });
  const inTab = (
    response: Response,
    tab: Map<string, string> | 'refused',
    location: { hash?: string; search?: string } = {}
  ) =>
    load(response, {
      capabilities: { relatedOrigins: true },
      pathname: DEVICE,
      storage: tab,
      ...location,
    });
  const keptCode = (tab: Map<string, string>) => {
    const kept: unknown = JSON.parse(tab.get(KEY) ?? 'null');
    return typeof kept === 'object' && kept !== null && 'code' in kept ? kept.code : null;
  };

  it('fills the entry page from the fragment of verification_uri_complete and drops the fragment', async () => {
    const tab = new Map<string, string>();
    const page = await inTab(deviceCodeEntryPage(null, null), tab, {
      hash: '#user_code=bcdf-ghjk',
    });
    expect(page.element('user-code').value).toBe('BCDF-GHJK');
    expect(page.element('linked-code').value).toBe('BCDF-GHJK');
    expect(page.element('linked-code-note').hidden).toBe(false);
    expect(page.replacements).toEqual([DEVICE]);
    expect(keptCode(tab)).toBe('BCDF-GHJK');
    expect(page.requests).toEqual([]);
  });

  it('discards the fragment and the tab-kept code on a drop page, with no code filled', async () => {
    const tab = new Map<string, string>();
    await inTab(deviceCodeEntryPage(null, null), tab, { hash: '#user_code=BCDF-GHJK' });
    expect(keptCode(tab)).toBe('BCDF-GHJK');
    const page = await inTab(
      deviceCodeEntryPage(
        'Approving a code from a link needs a passkey this account does not have. Type the code shown on your device instead.',
        null,
        true
      ),
      tab,
      { hash: '#user_code=ZXWV-TSRQ' }
    );
    expect(keptCode(tab)).toBe(null);
    expect(page.element('user-code').value).toBe('');
    expect(page.element('linked-code').value).toBe('');
    expect(page.element('device-code-form').dataset.dropLinkCode).toBe('1');
    expect(page.replacements).toEqual([DEVICE]);
  });

  it('keeps the code across a sign-in in the same tab and gives it to the email form', async () => {
    const tab = new Map<string, string>();
    const signIn = await inTab(deviceSignIn(), tab, { hash: '#user_code=BCDF-GHJK' });
    expect(signIn.element('email-device-code').value).toBe('BCDF-GHJK');
    // The sign-in returns to the bare /device in this tab.
    const entry = await inTab(deviceCodeEntryPage(null, null), tab);
    expect(entry.element('user-code').value).toBe('BCDF-GHJK');
    expect(entry.element('linked-code').value).toBe('BCDF-GHJK');
  });

  it('gives the recovery form the tab code too, so its emailed link lands on a filled page', async () => {
    const tab = new Map<string, string>();
    const signIn = await inTab(deviceSignIn(), tab, { hash: '#user_code=BCDF-GHJK' });
    expect(signIn.element('email-device-code').value).toBe('BCDF-GHJK');
    // The callback's `email_in_use` recovery form runs in the same tab, with the same field.
    const recovery = await load(emailRecoveryPage('You already have an account.', '/device'), {
      capabilities: { relatedOrigins: true },
      pathname: '/signin/oauth/google/callback',
      storage: tab,
    });
    expect(recovery.element('email-device-code').value).toBe('BCDF-GHJK');
  });

  it("keeps a continuation's code in the tab and drops its id from the address bar", async () => {
    const tab = new Map<string, string>();
    const signIn = await inTab(deviceSignIn('BCDF-GHJK'), tab, { search: '?flow=0123' });
    expect(signIn.element('email-device-code').value).toBe('BCDF-GHJK');
    expect(signIn.replacements).toEqual([DEVICE]);
    const entry = await inTab(deviceCodeEntryPage(null, 'ZXWV-TSRQ'), tab, {
      search: '?flow=4567',
    });
    expect(entry.element('user-code').value).toBe('ZXWV-TSRQ');
    expect(keptCode(tab)).toBe('ZXWV-TSRQ');
  });

  const FLOW = '0123456789abcdef0123456789abcdef';

  it('keeps the continuation id after a store failure, so a refresh still hands the code over', async () => {
    const tab = new Map<string, string>();
    // GET /device?flow=… answered 503: the server kept the cookie, and the page holds no handoff.
    const failed = await inTab(unavailablePage(true), tab, { search: `?flow=${FLOW}` });
    expect(failed.replacements).toEqual([]);
    expect(tab.has(KEY)).toBe(false);
    // The refresh asks for the same URL, and this time the page hands the code over.
    const refreshed = await inTab(deviceCodeEntryPage(null, 'BCDF-GHJK'), tab, {
      search: `?flow=${FLOW}`,
    });
    expect(refreshed.element('user-code').value).toBe('BCDF-GHJK');
    expect(refreshed.replacements).toEqual([DEVICE]);
  });

  it('drops every other query from a page without a handoff, so a refresh resends no code', async () => {
    // A 503 before the query link's 303 ran (no secrets yet), or any page reached with extra
    // parameters: only one well-formed continuation id may stay.
    for (const [search, replacements] of [
      ['?user_code=BCDF-GHJK', [DEVICE]],
      [`?flow=${FLOW}&user_code=BCDF-GHJK`, [`${DEVICE}?flow=${FLOW}`]],
      [`?user_code=BCDF-GHJK&flow=${FLOW}`, [`${DEVICE}?flow=${FLOW}`]],
      [`?flow=${FLOW}&flow=${FLOW}`, [DEVICE]],
      ['?flow=0123', [DEVICE]],
      [`?flow=${FLOW.slice(1)}`, [DEVICE]],
      [`?flow=${FLOW}f`, [DEVICE]],
      [`?flow=${FLOW.toUpperCase()}`, [DEVICE]],
    ] as const) {
      const tab = new Map<string, string>();
      const page = await inTab(unavailablePage(true), tab, { search });
      expect(page.replacements).toEqual(replacements);
      expect(tab.has(KEY)).toBe(false);
    }
  });

  it('ends the tab code on the page that leaves for the automatic device SSO', async () => {
    const tab = new Map<string, string>();
    await inTab(deviceCodeEntryPage(null, null), tab, { hash: '#user_code=BCDF-GHJK' });
    expect(keptCode(tab)).toBe('BCDF-GHJK');
    await inTab(
      continuePage(
        "Continuing to your organization's sign-in.",
        'https://api.workos.com/sso/authorize',
        true
      ),
      tab
    );
    expect(tab.has(KEY)).toBe(false);
    // A provider's own continuation page keeps it: only the device flow ends the code.
    await inTab(deviceCodeEntryPage(null, null), tab, { hash: '#user_code=ZXWV-TSRQ' });
    await inTab(
      continuePage(
        "Continuing to your organization's sign-in.",
        'https://api.workos.com/sso/authorize'
      ),
      tab
    );
    expect(keptCode(tab)).toBe('ZXWV-TSRQ');
  });

  it('keeps two tabs apart: a lookup in one ends only its own code', async () => {
    const first = new Map<string, string>();
    const second = new Map<string, string>();
    await inTab(deviceCodeEntryPage(null, null), first, { hash: '#user_code=BCDF-GHJK' });
    await inTab(deviceCodeEntryPage(null, null), second, { hash: '#user_code=ZXWV-TSRQ' });
    expect(keptCode(first)).toBe('BCDF-GHJK');
    expect(keptCode(second)).toBe('ZXWV-TSRQ');
    // The first tab's lookup answers the approval page there.
    await inTab(
      deviceApprovalPage('BCDF-GHJK', 'link', 'Kilo', device, RP_ID, APPROVAL_SESSION, false),
      first
    );
    expect(first.has(KEY)).toBe(false);
    const secondEntry = await inTab(deviceCodeEntryPage(null, null), second);
    expect(secondEntry.element('user-code').value).toBe('ZXWV-TSRQ');
    const firstEntry = await inTab(deviceCodeEntryPage(null, null), first);
    expect(firstEntry.element('user-code').value).toBe('');
    expect(firstEntry.element('linked-code').value).toBe('');
    expect(firstEntry.element('linked-code-note').hidden).toBe(true);
  });

  it('ends the code after a lookup that found none, and for a malformed link code', async () => {
    const tab = new Map<string, string>();
    await inTab(deviceCodeEntryPage(null, null), tab, { hash: '#user_code=BCDF-GHJK' });
    const retry = await inTab(
      deviceCodeEntryPage('That code is unknown or has expired.', null),
      tab
    );
    expect(retry.element('user-code').value).toBe('');
    expect(tab.has(KEY)).toBe(false);
    await inTab(deviceCodeEntryPage(null, null), tab, { hash: '#user_code=BCDF-GHJK' });
    const malformed = await inTab(deviceCodeEntryPage(null, null), tab, {
      hash: '#user_code=AAAA-1111',
    });
    expect(malformed.element('user-code').value).toBe('');
    expect(tab.has(KEY)).toBe(false);
  });

  it('fills nothing from a code older than a device code', async () => {
    const tab = new Map([[KEY, JSON.stringify({ code: 'BCDF-GHJK', expires: Date.now() - 1 })]]);
    const page = await inTab(deviceCodeEntryPage(null, null), tab);
    expect(page.element('user-code').value).toBe('');
  });

  it('loads the page again for a device link pasted into a tab on /device', async () => {
    const tab = new Map<string, string>();
    const page = await inTab(deviceCodeEntryPage(null, null), tab, {
      hash: '#user_code=BCDF-GHJK',
    });
    await page.changeHash('#user_code=ZXWV-TSRQ');
    expect(keptCode(tab)).toBe('ZXWV-TSRQ');
    expect(page.assigned).toEqual([DEVICE]);
    expect(page.replacements).toEqual([DEVICE, DEVICE]);
    // Another fragment is not a device link.
    await page.changeHash('#other');
    expect(page.assigned).toEqual([DEVICE]);
  });

  it('fills nothing and fails nothing where the browser refuses storage', async () => {
    const page = await inTab(deviceCodeEntryPage(null, 'BCDF-GHJK'), 'refused', {
      hash: '#user_code=BCDF-GHJK',
    });
    expect(page.element('user-code').value).toBe('');
    expect(page.replacements).toEqual([DEVICE, DEVICE]);
  });
});

describe('device code boxes', () => {
  /** What the harness hands back for the device page, as these helpers use it. */
  type DevicePage = {
    element: (id: string) => FakeElement;
    focused: () => string | null;
    click: (id: string) => Promise<void>;
    fire: (id: string, type: string, event?: unknown) => Promise<void>;
    submitForm: (id: string, submitterId?: string) => Promise<FakeEvent>;
    pageShow: (persisted?: boolean) => Promise<void>;
  };
  const atDevice = (message: string | null = null, browser: Partial<Browser> = {}) =>
    load(deviceCodeEntryPage(message, null), {
      capabilities: { relatedOrigins: true },
      pathname: '/device',
      ...browser,
    });
  const boxes = (page: DevicePage) =>
    Array.from({ length: 8 }, (_, index) => page.element(`user-code-${index + 1}`).value);
  const type = async (page: DevicePage, box: number, text: string) => {
    const slot = page.element(`user-code-${box}`);
    slot.value += text;
    await page.fire(`user-code-${box}`, 'input', { data: text });
  };
  const key = async (
    page: DevicePage,
    box: number,
    value: string,
    modifiers: Record<string, boolean> = {}
  ) => {
    await page.fire(`user-code-${box}`, 'keydown', {
      key: value,
      preventDefault: () => undefined,
      ...modifiers,
    });
  };
  const paste = async (page: DevicePage, box: number, text: string) => {
    await page.fire(`user-code-${box}`, 'paste', {
      clipboardData: { getData: () => text },
      preventDefault: () => undefined,
    });
  };
  const complete = async (page: DevicePage, code = 'BCDFGHJK') => {
    for (let index = 0; index < code.length; index += 1) {
      await type(page, index + 1, code[index]);
    }
  };

  it('hides the plain field and enables Continue only on a complete code', async () => {
    const page = await atDevice();
    const field = page.element('user-code');
    expect(field.hidden).toBe(true);
    expect(field.hasAttribute('required')).toBe(false);
    expect(field.getAttribute('aria-hidden')).toBe('true');
    expect(page.element('user-code-slots').hidden).toBe(false);
    expect(page.element('device-code-form').buttons[0].disabled).toBe(true);
    await complete(page, 'BCDFGHJ');
    expect(field.value).toBe('BCDFGHJ');
    expect(page.element('device-code-form').buttons[0].disabled).toBe(true);
    await type(page, 8, 'K');
    expect(field.value).toBe('BCDF-GHJK');
    expect(page.element('device-code-form').buttons[0].disabled).toBe(false);
  });

  it('uppercases a typed character, advances, and rejects anything outside the alphabet', async () => {
    const page = await atDevice();
    await type(page, 1, 'b');
    expect(boxes(page)[0]).toBe('B');
    expect(page.focused()).toBe('user-code-2');
    // A rejected entry leaves a filled box as it was and an empty box empty.
    for (const invalid of ['a', 'E', 'i', 'o', 'u', 'y', '1', '-', ' ', '@']) {
      await type(page, 1, invalid);
      expect(boxes(page)[0]).toBe('B');
      await type(page, 2, invalid);
      expect(boxes(page)[1]).toBe('');
    }
  });

  it('replaces a box that already holds a character', async () => {
    const page = await atDevice();
    await complete(page);
    await type(page, 3, 'z');
    expect(boxes(page).join('')).toBe('BCZFGHJK');
    expect(page.element('user-code').value).toBe('BCZF-GHJK');
  });

  it('spreads a whole pasted code over the boxes from the first one', async () => {
    for (const text of ['BCDF-GHJK', 'bcdf-ghjk', '  bcdf ghjk ', 'BCDFGHJK']) {
      const page = await atDevice();
      await paste(page, 5, text);
      expect(boxes(page).join('')).toBe('BCDFGHJK');
      expect(page.element('user-code').value).toBe('BCDF-GHJK');
      expect(page.element('device-code-form').buttons[0].disabled).toBe(false);
      expect(page.focused()).toBe('user-code-8');
    }
  });

  it('fills a partial paste from the box it was pasted into', async () => {
    const page = await atDevice();
    await paste(page, 5, 'gh');
    expect(boxes(page).join('')).toBe('GH');
    expect(boxes(page).slice(4)).toEqual(['G', 'H', '', '']);
    expect(page.element('user-code').value).toBe('GH');
  });

  it('spreads a multi-character input event, as autofill and a programmatic fill send', async () => {
    const page = await atDevice();
    page.element('user-code-1').value = 'bcdf-ghjk';
    await page.fire('user-code-1', 'input', { data: 'bcdf-ghjk' });
    expect(boxes(page).join('')).toBe('BCDFGHJK');
    expect(page.element('user-code').value).toBe('BCDF-GHJK');
  });

  it('clears with Backspace and Delete and steps back only from an empty box', async () => {
    const page = await atDevice();
    await complete(page);
    page.element('user-code-4').focus();
    await key(page, 4, 'Backspace');
    expect(boxes(page).join('')).toBe('BCDGHJK');
    expect(page.focused()).toBe('user-code-4');
    await key(page, 4, 'Backspace');
    expect(boxes(page)[2]).toBe('');
    expect(page.focused()).toBe('user-code-3');
    await key(page, 2, 'Delete');
    expect(boxes(page)[1]).toBe('');
    expect(page.element('device-code-form').buttons[0].disabled).toBe(true);
  });

  it('moves focus with the arrows, Home and End', async () => {
    const page = await atDevice();
    await key(page, 3, 'ArrowRight');
    expect(page.focused()).toBe('user-code-4');
    await key(page, 1, 'ArrowLeft');
    expect(page.focused()).toBe('user-code-1');
    page.element('user-code-6').focus();
    await key(page, 6, 'Home');
    expect(page.focused()).toBe('user-code-1');
    await key(page, 2, 'End');
    expect(page.focused()).toBe('user-code-8');
  });

  it('submits on Enter only when complete, and otherwise focuses the first empty box', async () => {
    const page = await atDevice();
    await complete(page, 'BCDF');
    page.element('user-code-8').focus();
    await key(page, 8, 'Enter');
    expect(page.focused()).toBe('user-code-5');
    expect(page.element('device-code-form').requestedSubmits).toBe(0);
    await complete(page);
    await key(page, 8, 'Enter');
    expect(page.element('device-code-form').requestedSubmits).toBe(1);
  });

  it('ignores the Enter a WebKit IME sends to confirm a composition', async () => {
    const page = await atDevice();
    await complete(page);
    await page.fire('user-code-8', 'compositionstart', {});
    await page.fire('user-code-8', 'compositionend', { data: '' });
    await page.fire('user-code-8', 'keydown', {
      key: 'Enter',
      keyCode: 229,
      isComposing: false,
      preventDefault: () => undefined,
    });
    expect(page.element('device-code-form').requestedSubmits).toBe(0);
    expect(page.element('device-code-form').submits).toBe(0);
  });

  it('steps over the dash rather than storing it', async () => {
    const page = await atDevice();
    await complete(page, 'BCDF');
    page.element('user-code-4').focus();
    let prevented = false;
    await page.fire('user-code-4', 'keydown', {
      key: '-',
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(page.focused()).toBe('user-code-5');
    expect(boxes(page).join('')).toBe('BCDF');
  });

  it("keeps a box's character when the entry carries none of the alphabet", async () => {
    const page = await atDevice();
    await type(page, 1, 'b');
    expect(boxes(page)[0]).toBe('B');
    for (const invalid of ['a', '1', '@']) {
      await type(page, 1, invalid);
      expect(boxes(page)[0]).toBe('B');
    }
    for (const text of ['1234', 'AEIOU', 'aeiou-1234']) {
      await paste(page, 1, text);
      expect(boxes(page)[0]).toBe('B');
    }
  });

  it('focuses the box after a partial paste and the last box after a whole one', async () => {
    const page = await atDevice();
    await complete(page);
    await paste(page, 3, 'ZX');
    expect(boxes(page).join('')).toBe('BCZXGHJK');
    expect(page.focused()).toBe('user-code-5');
    await paste(page, 1, 'WXV');
    expect(page.focused()).toBe('user-code-4');
    await paste(page, 6, 'BCDF-GHJK');
    expect(page.focused()).toBe('user-code-8');
  });

  it('leaves modifier shortcuts to the browser', async () => {
    const page = await atDevice();
    await complete(page);
    page.element('user-code-4').focus();
    await key(page, 4, 'ArrowLeft', { metaKey: true });
    expect(page.focused()).toBe('user-code-4');
    await key(page, 4, 'Backspace', { ctrlKey: true });
    expect(boxes(page)[3]).toBe('F');
    await key(page, 4, 'Delete', { altKey: true });
    expect(boxes(page)[3]).toBe('F');
    await key(page, 4, 'ArrowRight', { altKey: true });
    expect(page.focused()).toBe('user-code-4');
  });

  it('points the label at the first box once the plain field is hidden', async () => {
    const page = await atDevice();
    expect(page.element('user-code-label').getAttribute('for')).toBe('user-code-1');
    expect(page.element('user-code').hidden).toBe(true);
    await page.click('user-code-label');
    expect(page.focused()).toBe('user-code-1');
  });

  it('waits for an IME commit and restores a cancelled composition', async () => {
    const page = await atDevice();
    await type(page, 1, 'b');
    page.element('user-code-1').focus();
    await page.fire('user-code-1', 'compositionstart', {});
    page.element('user-code-1').value = 'A';
    await page.fire('user-code-1', 'input', { data: 'A', isComposing: true });
    // The provisional text is the IME's: nothing accepted, nothing moved.
    expect(page.element('user-code').value).toBe('B');
    expect(page.focused()).toBe('user-code-1');
    // The keys of the session belong to the IME, not the boxes.
    await key(page, 1, 'Backspace', { isComposing: true });
    expect(page.focused()).toBe('user-code-1');
    await page.fire('user-code-1', 'compositionend', { data: '' });
    expect(boxes(page)[0]).toBe('B');
    expect(page.focused()).toBe('user-code-1');
    expect(page.element('user-code').value).toBe('B');
  });

  it('accepts a committed composition once and advances', async () => {
    const page = await atDevice();
    await type(page, 1, 'b');
    page.element('user-code-1').focus();
    await page.fire('user-code-1', 'compositionstart', {});
    page.element('user-code-1').value = 'k';
    await page.fire('user-code-1', 'input', { data: 'k', isComposing: true });
    expect(page.element('user-code').value).toBe('B');
    expect(page.focused()).toBe('user-code-1');
    await page.fire('user-code-1', 'compositionend', { data: 'k' });
    expect(boxes(page)[0]).toBe('K');
    expect(page.focused()).toBe('user-code-2');
    // The input event a browser repeats for the committed text changes nothing more.
    await page.fire('user-code-1', 'input', { data: 'k', inputType: 'insertFromComposition' });
    expect(boxes(page).join('')).toBe('K');
    expect(page.focused()).toBe('user-code-2');
  });

  it('refuses a paste with more characters than boxes', async () => {
    const empty = await atDevice();
    await paste(empty, 1, 'BCDFGHJKM');
    expect(boxes(empty).join('')).toBe('');
    expect(empty.element('user-code').value).toBe('');
    expect(empty.element('device-code-form').buttons[0].disabled).toBe(true);
    const filled = await atDevice();
    await complete(filled);
    await paste(filled, 1, 'BCDF-GHJK-M');
    expect(boxes(filled).join('')).toBe('BCDFGHJK');
    expect(filled.element('user-code').value).toBe('BCDF-GHJK');
  });

  it('refuses a partial paste that would run past the last box', async () => {
    const page = await atDevice();
    await complete(page, 'BCDFGH');
    await paste(page, 7, 'JKM');
    expect(boxes(page).join('')).toBe('BCDFGH');
    expect(page.element('user-code').value).toBe('BCDFGH');
    expect(page.element('device-code-form').buttons[0].disabled).toBe(true);
  });

  it('submits on Enter when the form has no requestSubmit', async () => {
    const page = await atDevice();
    await complete(page);
    const form = page.element('device-code-form');
    Reflect.deleteProperty(form, 'requestSubmit');
    await key(page, 8, 'Enter');
    // A second Enter while the post is in flight starts nothing.
    await key(page, 8, 'Enter');
    expect(form.submits).toBe(1);
    expect(form.buttons[0].disabled).toBe(true);
    expect(form.getAttribute('aria-busy')).toBe('true');
    // Editing a box while busy must not re-enable Continue.
    await type(page, 1, 'z');
    expect(form.buttons[0].disabled).toBe(true);
    await page.pageShow();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(form.buttons[0].disabled).toBe(false);
  });

  it('imports a code typed into the plain field before the script ran', async () => {
    const page = await atDevice(null, { values: { 'user-code': 'bcdf' }, focus: 'user-code' });
    expect(page.element('user-code').hidden).toBe(true);
    expect(page.element('user-code-slots').hidden).toBe(false);
    expect(boxes(page).join('')).toBe('BCDF');
    expect(page.element('user-code').value).toBe('BCDF');
    expect(page.focused()).toBe('user-code-5');
    const completePage = await atDevice(null, {
      values: { 'user-code': 'BCDF-GHJK' },
      focus: 'user-code',
    });
    expect(completePage.element('user-code').value).toBe('BCDF-GHJK');
    expect(completePage.element('device-code-form').buttons[0].disabled).toBe(false);
    expect(completePage.focused()).toBe('user-code-8');
  });

  it('keeps the plain field when a pre-script entry is not a code', async () => {
    for (const value of ['A1', 'BCDFGHJKM', 'bcdf ghjk x']) {
      const page = await atDevice(null, { values: { 'user-code': value }, focus: 'user-code' });
      expect(page.element('user-code').hidden).toBe(false);
      expect(page.element('user-code-slots').hidden).toBe(true);
      expect(page.element('user-code').value).toBe(value);
      expect(page.element('user-code').hasAttribute('required')).toBe(true);
      expect(page.focused()).toBeNull();
    }
  });

  it('focuses the first box when the empty plain field had the focus', async () => {
    const page = await atDevice(null, { focus: 'user-code' });
    expect(page.focused()).toBe('user-code-1');
  });

  it('focuses the first empty box when the label is clicked', async () => {
    const page = await atDevice();
    await page.click('user-code-label');
    expect(page.focused()).toBe('user-code-1');
    await complete(page);
    await page.click('user-code-label');
    expect(page.focused()).toBe('user-code-8');
  });

  it('shows the retry error on every box and clears it on the next entry', async () => {
    const page = await atDevice('That code is unknown or has expired.');
    for (let box = 1; box <= 8; box += 1) {
      const slot = page.element(`user-code-${box}`);
      expect(slot.getAttribute('aria-invalid')).toBe('true');
      expect(slot.getAttribute('aria-describedby')).toBe('device-code-error');
    }
    await type(page, 1, 'b');
    for (let box = 1; box <= 8; box += 1) {
      expect(page.element(`user-code-${box}`).getAttribute('aria-invalid')).toBeNull();
      expect(page.element(`user-code-${box}`).getAttribute('aria-describedby')).toBeNull();
    }
  });

  it('fills the boxes from the tab code and keeps the linked code', async () => {
    const page = await atDevice(null, {
      storage: new Map<string, string>(),
      hash: '#user_code=BCDF-GHJK',
    });
    expect(boxes(page).join('')).toBe('BCDFGHJK');
    expect(page.element('user-code').value).toBe('BCDF-GHJK');
    expect(page.element('linked-code').value).toBe('BCDF-GHJK');
    expect(page.element('device-code-form').buttons[0].disabled).toBe(false);
  });

  it('locks the form while it posts and keeps Continue by completeness after a restore', async () => {
    const page = await atDevice();
    const form = page.element('device-code-form');
    await complete(page);
    expect((await page.submitForm('device-code-form')).defaultPrevented).toBe(false);
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect((await page.submitForm('device-code-form')).defaultPrevented).toBe(true);
    await page.pageShow();
    // The restored page releases the form, and an incomplete code disables Continue again.
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(form.buttons[0].disabled).toBe(false);
    await key(page, 8, 'Backspace');
    expect(form.buttons[0].disabled).toBe(true);
    await page.pageShow();
    expect(form.buttons[0].disabled).toBe(true);
  });
});

describe('address form with Turnstile', () => {
  it('derives the token field name from the shared contract constant', async () => {
    vi.resetModules();
    vi.doMock('../../src/signin/email/turnstile', () => ({
      TURNSTILE_RESPONSE_FIELD: 'x-drift-check-turnstile',
    }));
    try {
      const script = await import('../../src/signin/script');
      const response = script.signInScript(
        new Request(`https://${ISSUER_HOST}${script.SIGNIN_SCRIPT_URL}`)
      );
      const text = await response.text();
      expect(text).toContain(JSON.stringify('x-drift-check-turnstile'));
      expect(text).not.toContain(TURNSTILE_RESPONSE_FIELD);
    } finally {
      vi.doUnmock('../../src/signin/email/turnstile');
      vi.resetModules();
    }
  });

  const withTurnstile = () =>
    signInPage({
      returnTo: '/signin/done',
      clientOrigin: null,
      rpId: RP_ID,
      providers: [],
      otherProviders: [],
      email: { turnstileSiteKey: '1x00000000000000000000AA' },
      sso: false,
      device: null,
      lastUsed: null,
    });

  it('holds a submit until the token is there, then posts the form once', async () => {
    const page = await load(withTurnstile(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-form');
    expect((await page.submitForm('email-form')).defaultPrevented).toBe(true);
    expect(page.element('status').textContent).toBe('Checking your browser…');
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    expect(form.getAttribute('aria-busy')).toBe('true');
    // A second press while it checks starts nothing new.
    expect((await page.submitForm('email-form')).defaultPrevented).toBe(true);
    expect(page.intervals()).toBe(1);
    await page.tick();
    expect(form.requestedSubmits).toBe(0);
    page.passTurnstile('email-form');
    await page.tick();
    expect(form.requestedSubmits).toBe(1);
    expect(page.intervals()).toBe(0);
    expect(page.element('status').textContent).toBe('');
    // The requested submit went through the lock: the form is posting.
    expect(form.buttons.every(button => button.disabled)).toBe(true);
  });

  it('posts at once when the token is already there', async () => {
    const page = await load(withTurnstile(), { capabilities: { relatedOrigins: true } });
    page.passTurnstile('email-form');
    expect((await page.submitForm('email-form')).defaultPrevented).toBe(false);
    expect(page.element('status').textContent).toBe('');
    expect(page.intervals()).toBe(0);
  });

  it('stops waiting on a page restored from the history cache', async () => {
    const page = await load(withTurnstile(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-form');
    await page.submitForm('email-form');
    await page.pageShow();
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
    expect(page.intervals()).toBe(0);
    page.passTurnstile('email-form');
    await page.tick();
    expect(form.requestedSubmits).toBe(0);
  });

  it('does not wait on a form without the widget', async () => {
    const page = await load(signIn(), { capabilities: { relatedOrigins: true } });
    expect((await page.submitForm('email-form')).defaultPrevented).toBe(false);
    expect(page.intervals()).toBe(0);
  });

  it('posts without the token after 12 rounds, so the server routes the address', async () => {
    const page = await load(withTurnstile(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-form');
    await page.submitForm('email-form');
    for (let round = 0; round < 11; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
    await page.tick();
    expect(form.requestedSubmits).toBe(1);
    expect(page.intervals()).toBe(0);
    expect(page.element('status').textContent).toBe('');
    // The untokened submit passed the hold once and is posting.
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    // A later submit of the same form waits for the token again.
    await page.pageShow();
    expect((await page.submitForm('email-form')).defaultPrevented).toBe(true);
    expect(page.intervals()).toBe(1);
  });

  it('stops waiting, and says nothing, when the form is edited', async () => {
    const page = await load(withTurnstile(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-form');
    await page.submitForm('email-form');
    await page.fire('email-form', 'input');
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(page.element('status').textContent).toBe('');
    expect(page.intervals()).toBe(0);
    for (let round = 0; round < 12; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
  });

  it('never posts the check step without the token, and says the check did not finish', async () => {
    const check = () =>
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      });
    const page = await load(check(), { capabilities: { relatedOrigins: true } });
    const form = page.element('email-check-form');
    await page.submitForm('email-check-form');
    // The optional address form's 3-second window is not enough for a required check.
    for (let round = 0; round < 12; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
    expect(page.intervals()).toBe(1);
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    expect(page.element('status').textContent).toBe('Checking your browser…');
    for (let round = 0; round < 28; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
    expect(page.intervals()).toBe(0);
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
    expect(page.element('status').textContent).toBe(
      'The check did not finish. Try again, or go back and sign in another way.'
    );
    // Once the widget passed, the next press posts with the token.
    page.passTurnstile('email-check-form');
    expect((await page.submitForm('email-check-form')).defaultPrevented).toBe(false);
  });

  it('waits for the create card token, and never posts without it', async () => {
    const card = (provider: 'google' | 'email') =>
      signUpCardPage({
        id: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
        provider,
        email: 'person@example.test',
        returnTo: '/authorize?client_id=kilo-web',
        siteKey: provider === 'email' ? null : '1x00000000000000000000AA',
        clientOrigin: null,
        notice: null,
      });
    const page = await load(card('google'), { capabilities: { relatedOrigins: true } });
    const form = page.element('signup-form');
    await page.submitForm('signup-form');
    for (let round = 0; round < 40; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
    expect(page.element('status').textContent).toBe(
      'The check did not finish. Try again, or go back and sign in another way.'
    );
    page.passTurnstile('signup-form');
    expect((await page.submitForm('signup-form')).defaultPrevented).toBe(false);

    const email = await load(card('email'), { capabilities: { relatedOrigins: true } });
    expect((await email.submitForm('signup-form')).defaultPrevented).toBe(false);
    expect(email.intervals()).toBe(0);
  });

  it('fails fast on a Turnstile error or timeout, clears the stale token, and resets for a retry', async () => {
    const check = () =>
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      });
    for (const kind of ['error-callback', 'timeout-callback'] as const) {
      const resets: string[] = [];
      let rendered: TurnstileParams | null = null;
      const readRendered = () => rendered;
      const page = await load(check(), {
        capabilities: { relatedOrigins: true },
        turnstile: {
          render: (_selector, params) => {
            rendered = params;
            return 'w1';
          },
          remove: () => undefined,
          reset: id => resets.push(id),
        },
      });
      page.turnstileReady();
      const params = readRendered();
      if (params === null) throw new Error('no widget rendered');
      const form = page.element('email-check-form');
      await page.submitForm('email-check-form');
      expect(page.intervals()).toBe(1);
      page.passTurnstile('email-check-form', 'stale-token');
      params[kind]();
      await setImmediate();
      expect(page.intervals()).toBe(0);
      expect(form.requestedSubmits).toBe(0);
      expect(form.buttons.every(button => !button.disabled)).toBe(true);
      expect(page.element('status').textContent).toBe(
        'The check did not finish. Try again, or go back and sign in another way.'
      );
      // An error or timeout never resets on its own: a persistent failure must not trigger an
      // unbounded reset/callback loop before the visitor retries.
      expect(resets).toEqual([]);
      params[kind]();
      await setImmediate();
      expect(resets).toEqual([]);
      expect(form.querySelector(TURNSTILE_FIELD_SELECTOR)?.value).toBe('');
      // Pressing send again resets the widget once and starts a fresh wait.
      await page.submitForm('email-check-form');
      expect(resets).toEqual(['w1']);
      expect(page.intervals()).toBe(1);
      expect(page.element('status').textContent).toBe('Checking your browser…');
    }
  });

  it('clears and resets an expired token while a required wait continues', async () => {
    const resets: string[] = [];
    let rendered: TurnstileParams | null = null;
    const readRendered = () => rendered;
    const page = await load(
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      }),
      {
        capabilities: { relatedOrigins: true },
        turnstile: {
          render: (_selector, params) => {
            rendered = params;
            return 'w1';
          },
          remove: () => undefined,
          reset: id => resets.push(id),
        },
      }
    );
    page.turnstileReady();
    const params = readRendered();
    if (params === null) throw new Error('no widget rendered');
    const form = page.element('email-check-form');
    await page.submitForm('email-check-form');
    page.passTurnstile('email-check-form', 'expired-token');
    params['expired-callback']();
    await setImmediate();
    expect(resets).toEqual(['w1']);
    expect(form.querySelector(TURNSTILE_FIELD_SELECTOR)?.value).toBe('');
    expect(page.intervals()).toBe(1);
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    await page.tick();
    expect(form.requestedSubmits).toBe(0);
  });

  it('accepts a token delivered through the widget callback and posts with it', async () => {
    let rendered: TurnstileParams | null = null;
    const readRendered = () => rendered;
    const page = await load(
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      }),
      {
        capabilities: { relatedOrigins: true },
        turnstile: {
          render: (_selector, params) => {
            rendered = params;
            return 'w1';
          },
          remove: () => undefined,
        },
      }
    );
    page.turnstileReady();
    const params = readRendered();
    if (params === null) throw new Error('no widget rendered');
    const form = page.element('email-check-form');
    await page.submitForm('email-check-form');
    params.callback('callback-token');
    const field = form.querySelector(TURNSTILE_FIELD_SELECTOR);
    expect(field?.name).toBe(TURNSTILE_RESPONSE_FIELD);
    expect(field?.value).toBe('callback-token');
    await page.tick();
    expect(form.requestedSubmits).toBe(1);
    expect(page.intervals()).toBe(0);
    expect(page.element('status').textContent).toBe('');
  });

  it('never posts a required form from a token field Turnstile cleared or removed', async () => {
    let rendered: TurnstileParams | null = null;
    const readRendered = () => rendered;
    const page = await load(
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      }),
      {
        capabilities: { relatedOrigins: true },
        turnstile: {
          render: (_selector, params) => {
            rendered = params;
            return 'w1';
          },
          remove: () => undefined,
        },
      }
    );
    page.turnstileReady();
    const params = readRendered();
    if (params === null) throw new Error('no widget rendered');
    const form = page.element('email-check-form');
    params.callback('stale-token');
    // Turnstile re-rendered/cleared its own hidden field without going through the script.
    const field = form.querySelector(TURNSTILE_FIELD_SELECTOR);
    if (field !== null) field.value = '';
    await page.submitForm('email-check-form');
    expect(form.requestedSubmits).toBe(0);
    expect(page.intervals()).toBe(1);
    for (let round = 0; round < 40; round++) await page.tick();
    expect(form.requestedSubmits).toBe(0);
    expect(page.element('status').textContent).toBe(
      'The check did not finish. Try again, or go back and sign in another way.'
    );
  });

  it('clears a stale token and resets the widget when restored from the history cache', async () => {
    const resets: string[] = [];
    const page = await load(
      emailCheckPage({
        email: 'a@example.com',
        returnTo: '/signin/done',
        deviceCode: null,
        siteKey: '1x00000000000000000000AA',
        refused: false,
      }),
      {
        capabilities: { relatedOrigins: true },
        turnstile: {
          render: () => 'w1',
          remove: () => undefined,
          reset: id => resets.push(id),
        },
      }
    );
    page.turnstileReady();
    const form = page.element('email-check-form');
    await page.submitForm('email-check-form');
    page.passTurnstile('email-check-form', 'stale-token');
    await page.pageShow();
    expect(resets).toEqual(['w1']);
    expect(form.querySelector(TURNSTILE_FIELD_SELECTOR)?.value).toBe('');
    expect(page.intervals()).toBe(0);
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
  });

  it('renders the widget at the width of its card, compact under 300px', async () => {
    for (const [width, size] of [
      [280, 'compact'],
      [300, 'flexible'],
    ] as const) {
      const sizes: string[] = [];
      const page = await load(withTurnstile(), {
        capabilities: { relatedOrigins: true },
        width,
        turnstile: {
          render: (_selector, params) => {
            sizes.push(params.size);
            return 'w1';
          },
          remove: () => undefined,
        },
      });
      page.turnstileReady();
      const widget = page.element('email-form').querySelector('.cf-turnstile');
      expect(sizes).toEqual([size]);
      expect(widget?.getAttribute('data-size')).toBe(size);
    }
  });

  it('re-renders the widget when a live card crosses 300px, so it never overflows', async () => {
    const sizes: string[] = [];
    const removed: string[] = [];
    const page = await load(withTurnstile(), {
      capabilities: { relatedOrigins: true },
      width: 390,
      turnstile: {
        render: (_selector, params) => {
          sizes.push(params.size);
          return `w${sizes.length}`;
        },
        remove: id => removed.push(id),
      },
    });
    page.turnstileReady();
    const form = page.element('email-form');
    const widget = form.querySelector('.cf-turnstile');
    if (widget === null) throw new Error('no widget');
    expect(widget.id).toBe('uts-turnstile-1');
    expect(sizes).toEqual(['flexible']);
    form.width = 254;
    await page.resize();
    expect(removed).toEqual(['w1']);
    expect(sizes).toEqual(['flexible', 'compact']);
    expect(widget.getAttribute('data-size')).toBe('compact');
    form.width = 340;
    await page.resize();
    expect(removed).toEqual(['w1', 'w2']);
    expect(sizes).toEqual(['flexible', 'compact', 'flexible']);
    expect(widget.getAttribute('data-size')).toBe('flexible');
    // A width that stays on the same side renders nothing more.
    form.width = 320;
    await page.resize();
    expect(sizes).toHaveLength(3);
  });
});

describe('passkey autofill', () => {
  /** A conditional request that stays pending until its signal aborts it. */
  const pendingUntilAborted = (signal: AbortSignal | undefined) => {
    const { promise, reject } = Promise.withResolvers<never>();
    signal?.addEventListener('abort', () =>
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    );
    return promise;
  };

  it('asks for a conditional request at load, and signs in with the passkey picked', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
    });
    expect(page.gets).toHaveLength(1);
    expect(page.gets[0].mediation).toBe('conditional');
    expect(page.gets[0].signal?.aborted).toBe(false);
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The page load's conditional request says so, and counts in the autofill window.
    expect(page.requests[0].body).toEqual({ ceremony: 'sign_in', autofill: true });
    expect(page.assigned).toEqual(['/signin/done']);
    expect(page.reloads()).toBe(0);
  });

  it('asks nothing where the browser has no conditional UI or cannot use the passkeys here', async () => {
    for (const browser of [
      { capabilities: { relatedOrigins: true }, conditional: false },
      { capabilities: { relatedOrigins: true } },
      { capabilities: { relatedOrigins: false }, conditional: true },
    ]) {
      const page = await load(signIn(), browser);
      expect(page.gets).toEqual([]);
      expect(page.requests).toEqual([]);
    }
  });

  it('aborts the pending request when the passkey tile is pressed, and stays quiet about it', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options =>
        options.mediation === 'conditional'
          ? await pendingUntilAborted(options.signal)
          : await assertionCredential(),
      replies: { '/signin/passkey/options': [OPTIONS_REPLY, OPTIONS_REPLY] },
    });
    expect(page.gets.map(get => get.mediation)).toEqual(['conditional']);
    await page.click('passkey-sign-in');
    expect(page.gets[0].signal?.aborted).toBe(true);
    expect(page.gets.map(get => get.mediation)).toEqual(['conditional', undefined]);
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // The tile asks without the autofill flag: it keeps the button's own challenge window.
    expect(page.requests[1].body).toEqual({ ceremony: 'sign_in' });
    expect(page.element('status').textContent).toBe('Signed in.');
    expect(page.assigned).toEqual(['/signin/done']);
    expect(page.reloads()).toBe(0);
  });

  it('says why when the server refuses the passkey picked from the autofill', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 400, data: { error: 'unknown_passkey' } }],
      },
    });
    expect(page.element('status').textContent).toBe(
      'That did not work: That passkey is not recognized for this account. Use another sign-in method.'
    );
    expect(page.reloads()).toBe(0);
  });

  it('says nothing when the browser cannot serve the request or the challenge is refused', async () => {
    for (const browser of [
      {
        capabilities: { relatedOrigins: true },
        conditional: true,
        get: async () => {
          throw new DOMException(
            "Resident credentials or empty 'allowCredentials' lists are not supported at this time.",
            'NotSupportedError'
          );
        },
        replies: { '/signin/passkey/options': [OPTIONS_REPLY] },
      },
      {
        capabilities: { relatedOrigins: true },
        conditional: true,
        replies: { '/signin/passkey/options': [{ status: 429, data: { error: 'rate_limited' } }] },
      },
    ]) {
      const page = await load(signIn(), browser);
      expect(page.element('status').textContent).toBe('');
      expect(page.element('passkey-sign-in').hidden).toBe(false);
      expect(page.reloads()).toBe(0);
    }
  });

  it('claims the request before its first wait: a tile press during it starts no conditional get', async () => {
    const offered = Promise.withResolvers<boolean>();
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: offered.promise,
      replies: { '/signin/passkey/options': [OPTIONS_REPLY, OPTIONS_REPLY] },
    });
    expect(page.gets).toEqual([]);
    await page.click('passkey-sign-in');
    offered.resolve(true);
    await page.tick();
    expect(page.gets.map(get => get.mediation)).toEqual([undefined]);
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
  });

  it('keeps the passkey tile out while a picked autofill passkey verifies', async () => {
    const verifying = Promise.withResolvers<Reply>();
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY, OPTIONS_REPLY],
        '/signin/passkey/verify': [verifying.promise],
      },
    });
    // The autofill picked a passkey and its verification is in flight: the tile is out.
    expect(page.element('passkey-sign-in').disabled).toBe(true);
    await page.click('passkey-sign-in');
    expect(page.gets).toHaveLength(1);
    expect(page.requests.map(request => request.path)).toEqual([
      '/signin/passkey/options',
      '/signin/passkey/verify',
    ]);
    // A failure settles the claim and hands the tile back.
    verifying.resolve({ status: 400, data: { error: 'passkey_refused' } });
    await page.tick();
    expect(page.element('passkey-sign-in').disabled).toBe(false);
    expect(page.element('status').textContent).toBe(
      'That did not work: That passkey was refused. Try again, or use another sign-in method.'
    );
    await page.click('passkey-sign-in');
    expect(page.gets.map(get => get.mediation)).toEqual(['conditional', undefined]);
    expect(page.assigned).toEqual(['/signin/done']);
    expect(page.reloads()).toBe(0);
  });

  const optionsReplies = (count: number) => ({
    '/signin/passkey/options': Array.from({ length: count }, () => OPTIONS_REPLY),
  });

  it('keeps an idle visible tab at the initial challenge with no refresher interval', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    expect(page.gets).toHaveLength(1);
    expect(page.intervals()).toBe(0);
    for (let round = 0; round < 10; round += 1) {
      page.advance(60 * 1000);
      await page.tick();
    }
    expect(page.gets).toHaveLength(1);
    expect(page.requests.map(request => request.path)).toEqual(['/signin/passkey/options']);
    expect(page.intervals()).toBe(0);
  });

  it('refreshes a stale challenge once after interaction, then stops until further interaction', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    page.advance(4 * 60 * 1000);
    await page.fireWindow('pointerdown');
    expect(page.gets).toHaveLength(1);
    expect(page.intervals()).toBe(1);
    await page.tick();
    expect(page.gets).toHaveLength(2);
    expect(page.gets[0].signal?.aborted).toBe(true);
    expect(page.gets[1].signal?.aborted).toBe(false);
    expect(page.intervals()).toBe(0);
    for (let round = 0; round < 10; round += 1) {
      page.advance(60 * 1000);
      await page.tick();
    }
    expect(page.gets).toHaveLength(2);
    // Another interaction arms the check again for the now-stale challenge.
    await page.fireWindow('keydown');
    expect(page.intervals()).toBe(1);
    await page.tick();
    expect(page.gets).toHaveLength(3);
    expect(page.intervals()).toBe(0);
    expect(page.gets.map(get => get.mediation)).toEqual([
      'conditional',
      'conditional',
      'conditional',
    ]);
    expect(page.element('status').textContent).toBe('');
  });

  it('waits while hidden, and forgets an interaction after the five-minute idle window', async () => {
    const hidden = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    hidden.advance(4 * 60 * 1000);
    hidden.hide(true);
    await hidden.fireWindow('keydown');
    await hidden.tick();
    expect(hidden.gets).toHaveLength(1);
    hidden.hide(false);
    hidden.advance(30 * 1000);
    await hidden.tick();
    expect(hidden.gets).toHaveLength(2);
    expect(hidden.intervals()).toBe(0);

    const abandoned = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    abandoned.advance(4 * 60 * 1000);
    abandoned.hide(true);
    await abandoned.fireWindow('pointerdown');
    expect(abandoned.intervals()).toBe(1);
    abandoned.advance(5 * 60 * 1000);
    await abandoned.tick();
    expect(abandoned.intervals()).toBe(0);
    abandoned.hide(false);
    await abandoned.tick();
    expect(abandoned.gets).toHaveLength(1);
  });

  it('refreshes immediately on address-field focus or press, but not on other controls', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    page.advance(4 * 60 * 1000);
    await page.fireWindow('pointerdown', { target: page.element('passkey-sign-in') });
    expect(page.gets).toHaveLength(1);
    expect(page.intervals()).toBe(1);
    await page.fire('email-address', 'focus');
    expect(page.gets).toHaveLength(2);
    expect(page.intervals()).toBe(0);
    page.advance(4 * 60 * 1000);
    await page.fire('email-address', 'pointerdown');
    expect(page.gets).toHaveLength(3);
    expect(page.intervals()).toBe(0);
  });

  it('caps autofill refreshes per page load while the passkey tile stays usable', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options =>
        options.mediation === 'conditional'
          ? await pendingUntilAborted(options.signal)
          : await assertionCredential(),
      replies: optionsReplies(10),
    });
    for (let round = 0; round < 5; round += 1) {
      page.advance(4 * 60 * 1000);
      await page.fireWindow('pointerdown');
      await page.tick();
    }
    expect(page.gets).toHaveLength(6);
    expect(page.intervals()).toBe(0);
    page.advance(4 * 60 * 1000);
    await page.fireWindow('pointerdown');
    await page.tick();
    await page.fire('email-address', 'focus');
    await page.tick();
    expect(page.gets).toHaveLength(6);
    expect(page.intervals()).toBe(0);
    await page.click('passkey-sign-in');
    expect(page.gets).toHaveLength(7);
    expect(page.gets.at(-1)?.mediation).toBeUndefined();
    expect(page.assigned).toEqual(['/signin/done']);
  });

  it('counts bfcache restores toward the refresh cap', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      get: async options => await pendingUntilAborted(options.signal),
      replies: optionsReplies(10),
    });
    for (let round = 0; round < 5; round += 1) await page.pageShow();
    expect(page.gets).toHaveLength(6);
    await page.pageShow();
    expect(page.gets).toHaveLength(6);
    expect(page.intervals()).toBe(0);
  });
});

describe('passkey SSO required', () => {
  const SSO_EMAIL = 'member@corp.example';
  const REFUSED: Reply = { status: 403, data: { error: 'sso_required', email: SSO_EMAIL } };
  const noticePage = (email: { turnstileSiteKey: string | null } | null, sso: boolean) =>
    signInPage({
      returnTo: '/signin/done',
      clientOrigin: null,
      rpId: RP_ID,
      providers: [],
      otherProviders: [],
      email,
      sso,
      device: null,
      lastUsed: null,
    });
  const BODY = `Passkeys cannot sign in to ${SSO_EMAIL}. Continue through your organization instead.`;

  it('explains the refusal on the passkey tile, fills the email form, and submits it', async () => {
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY, OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED, { status: 200, data: { outcome: 'signed_in' } }],
      },
    });
    const notice = page.element('passkey-sso-notice');
    const enterLongAddress = async () => {
      page.element('email-address').value = `${'a'.repeat(250)}@example.com`;
      await page.fire('email-address', 'input');
      expect(page.element('email-length-note').hidden).toBe(false);
    };
    expect(notice.hidden).toBe(true);
    await enterLongAddress();
    await page.click('passkey-sign-in');
    expect(notice.hidden).toBe(false);
    expect(page.element('email-length-note').hidden).toBe(true);
    expect(page.element('passkey-sso-body').textContent).toBe(BODY);
    expect(page.element('email-address').value).toBe(SSO_EMAIL);
    expect(page.focused()).toBe('passkey-sso-continue');
    expect(page.element('status').textContent).toBe('');
    expect(page.element('passkey-sign-in').disabled).toBe(false);
    expect(page.assigned).toEqual([]);

    await enterLongAddress();
    await page.click('passkey-sso-continue');
    expect(page.element('email-form').requestedSubmits).toBe(1);
    expect(page.element('email-address').value).toBe(SSO_EMAIL);
    expect(page.element('email-length-note').hidden).toBe(true);

    // Another passkey attempt hides the explanation and starts a fresh ceremony.
    await page.click('passkey-sign-in');
    expect(notice.hidden).toBe(true);
    expect(page.element('status').textContent).toBe('Signed in.');
    expect(page.assigned).toEqual(['/signin/done']);
  });

  it('fills and submits the SSO form on a page without the email sign-in', async () => {
    const page = await load(noticePage(null, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    await page.click('passkey-sign-in');
    expect(page.element('sso-email').value).toBe(SSO_EMAIL);
    expect(page.element('passkey-sso-body').textContent).toBe(BODY);
    expect(page.focused()).toBe('passkey-sso-continue');
    await page.click('passkey-sso-continue');
    expect(page.element('sso-form').requestedSubmits).toBe(1);
    expect(page.element('sso-email').value).toBe(SSO_EMAIL);
  });

  it('explains a refused autofilled passkey the same way, without a status failure', async () => {
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      conditional: true,
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    expect(page.element('passkey-sso-notice').hidden).toBe(false);
    expect(page.element('passkey-sso-body').textContent).toBe(BODY);
    expect(page.element('email-address').value).toBe(SSO_EMAIL);
    expect(page.focused()).toBe('passkey-sso-continue');
    expect(page.element('status').textContent).toBe('');
    expect(page.element('passkey-sign-in').disabled).toBe(false);
    expect(page.assigned).toEqual([]);
  });

  it('shows the message without a button where the page has no address form', async () => {
    const page = await load(noticePage(null, false), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    expect(() => page.element('passkey-sso-continue')).toThrow();
    await page.click('passkey-sign-in');
    expect(page.element('passkey-sso-notice').hidden).toBe(false);
    expect(page.element('passkey-sso-body').textContent).toBe(BODY);
    expect(page.element('status').textContent).toBe('');
    expect(page.focused()).toBeNull();
  });

  it('names no action when the refusal has no address, and keeps the typed one', async () => {
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 403, data: { error: 'sso_required' } }],
      },
    });
    const field = page.element('email-address');
    field.value = 'personal@example.test';
    await page.click('passkey-sign-in');
    expect(page.element('passkey-sso-notice').hidden).toBe(false);
    expect(page.element('passkey-sso-body').textContent).toBe(
      'Passkeys cannot sign in to this account. Continue through your organization instead.'
    );
    expect(field.value).toBe('personal@example.test');
    const button = page.element('passkey-sso-continue');
    expect(button.hidden).toBe(true);
    // A hidden action cannot submit an address the visitor typed for another account.
    await page.click('passkey-sso-continue');
    expect(page.element('email-form').requestedSubmits).toBe(0);
    expect(page.element('status').textContent).toBe('');
    // No verified address to submit: the user types it, so the field takes the focus.
    expect(page.focused()).toBe('email-address');
  });

  it('leaves a posting address form alone when the refusal arrives during it', async () => {
    const verifying = Promise.withResolvers<Reply>();
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [verifying.promise],
      },
    });
    const field = page.element('email-address');
    field.value = 'personal@example.test';
    const attempt = page.click('passkey-sign-in');
    await settle();
    expect(page.requests.map(request => request.path)).toContain('/signin/passkey/verify');
    // The visitor submits their personal address while the passkey still verifies.
    await page.submitForm('email-form');
    expect(page.element('email-form').getAttribute('aria-busy')).toBe('true');
    verifying.resolve(REFUSED);
    await attempt;
    // The form's own submit keeps the typed address; only the explanation appears.
    expect(page.element('passkey-sso-notice').hidden).toBe(false);
    expect(field.value).toBe('personal@example.test');
    expect(page.element('passkey-sso-continue').disabled).toBe(true);
    expect(page.focused()).toBeNull();
    expect(page.element('email-form').requestedSubmits).toBe(0);
  });

  it('falls back to submit() and locks the form where the browser has no requestSubmit', async () => {
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    await page.click('passkey-sign-in');
    const form = page.element('email-form');
    delete (form as Partial<FakeElement>).requestSubmit;
    await page.click('passkey-sso-continue');
    expect(form.submits).toBe(1);
    expect(form.requestedSubmits).toBe(0);
    expect(page.element('email-address').value).toBe(SSO_EMAIL);
    // submit() runs no submit event, so the same busy state is applied by hand: the form's own
    // button and a second submit are both held out.
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect(form.buttons.every(button => button.disabled)).toBe(true);
    const again = await page.submitForm('email-form');
    expect(again.defaultPrevented).toBe(true);
    // A restored page releases the form lock and the SSO action.
    await page.pageShow();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(form.buttons.every(button => !button.disabled)).toBe(true);
    expect(page.element('passkey-sso-continue').disabled).toBe(false);
  });

  it('posts the address form once while it is busy, and re-enables the button after a restore', async () => {
    const page = await load(noticePage({ turnstileSiteKey: null }, true), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    await page.click('passkey-sign-in');
    const form = page.element('email-form');
    const button = page.element('passkey-sso-continue');
    await page.click('passkey-sso-continue');
    expect(form.requestedSubmits).toBe(1);
    expect(button.disabled).toBe(true);
    // The form holds its own submit (aria-busy), and the button starts nothing new.
    await page.click('passkey-sso-continue');
    expect(form.requestedSubmits).toBe(1);
    await page.fire('email-form', 'input');
    expect(button.disabled).toBe(false);
    await page.pageShow();
    expect(button.disabled).toBe(false);
    // A restored page keeps the explanation, so the user can still continue with SSO.
    expect(page.element('passkey-sso-notice').hidden).toBe(false);
    await page.click('passkey-sso-continue');
    expect(form.requestedSubmits).toBe(2);
  });

  it('says it in plain words on a page rendered without the notice', async () => {
    const html = `<!doctype html>
<html lang="en">
<body data-page="sign-in" data-rp-id="${RP_ID}">
<main class="auth-shell"><section class="card" aria-labelledby="page-title">
<h1 id="page-title">Sign in or create an account</h1>
<div class="stack" data-passkey>
<button type="button" id="passkey-sign-in" data-return-to="/signin/done">Sign in with a passkey</button>
</div>
<p id="status" role="status" aria-live="polite"></p>
</section></main>
</body>
</html>
`;
    const page = await load(new Response(html), {
      capabilities: { relatedOrigins: true },
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [REFUSED],
      },
    });
    await page.click('passkey-sign-in');
    expect(page.element('status').textContent).toBe(
      'Your organization requires single sign-on. Continue through your organization instead.'
    );
    expect(page.element('passkey-sign-in').disabled).toBe(false);
  });
});

describe('provider view switcher', () => {
  const pageWithSwitcher = (lastUsed: 'google' | 'linkedin' | null = null) =>
    signInPage({
      returnTo: '/signin/done',
      clientOrigin: null,
      rpId: RP_ID,
      providers: [
        { provider: 'anaconda', name: 'Anaconda' },
        { provider: 'google', name: 'Google' },
      ],
      otherProviders: [
        { provider: 'apple', name: 'Apple' },
        { provider: 'linkedin', name: 'LinkedIn' },
      ],
      email: { turnstileSiteKey: null },
      sso: false,
      device: null,
      lastUsed,
    });

  it('swaps between main and other provider views with inert, aria-expanded and focus management', async () => {
    const page = await load(pageWithSwitcher(), { capabilities: { relatedOrigins: true } });
    const toggle = page.element('other-providers-state');
    expect(page.element('provider-views').dataset.view).toBe('main');
    expect(toggle.checked).toBe(false);
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(true);
    expect(toggle.getAttribute('role')).toBe('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Pointer click toggles to Other without stealing focus onto a secondary link.
    await page.click('other-providers-state');
    expect(page.element('provider-views').dataset.view).toBe('other');
    expect(toggle.checked).toBe(true);
    expect(page.element('provider-view-main').inert).toBe(true);
    expect(page.element('provider-view-other').inert).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(page.active()).toBeNull();

    // Second pointer click restores the main view.
    await page.click('other-providers-state');
    expect(page.element('provider-views').dataset.view).toBe('main');
    expect(toggle.checked).toBe(false);
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Keyboard Enter toggles to Other and focuses the first secondary provider link.
    let prevented = false;
    await page.fire('other-providers-state', 'keydown', {
      key: 'Enter',
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(page.element('provider-views').dataset.view).toBe('other');
    expect(toggle.checked).toBe(true);
    expect(page.active()?.attributes.get('href')).toBe(
      '/signin/oauth/apple/start?return_to=%2Fsignin%2Fdone'
    );

    // Escape inside the secondary view returns to main and restores focus to the toggle.
    await page.fire('provider-view-other', 'keydown', { key: 'Escape' });
    expect(page.element('provider-views').dataset.view).toBe('main');
    expect(toggle.checked).toBe(false);
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(true);
    expect(page.focused()).toBe('other-providers-state');

    // Native keyboard Space (keydown + change) moves focus to the first secondary link when opening.
    await page.fire('other-providers-state', 'keydown', { key: ' ' });
    toggle.checked = true;
    await page.fire('other-providers-state', 'change');
    expect(page.element('provider-views').dataset.view).toBe('other');
    expect(page.active()?.attributes.get('href')).toBe(
      '/signin/oauth/apple/start?return_to=%2Fsignin%2Fdone'
    );

    // Restoring from bfcache re-syncs inert, data-view and aria-expanded to the checkbox state.
    toggle.checked = false;
    await page.pageShow();
    expect(page.element('provider-views').dataset.view).toBe('main');
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('starts inert on the main view when the last used provider sits in Other', async () => {
    const page = await load(pageWithSwitcher('linkedin'), {
      capabilities: { relatedOrigins: true },
    });
    const toggle = page.element('other-providers-state');
    expect(page.element('provider-views').dataset.view).toBe('other');
    expect(toggle.checked).toBe(true);
    expect(page.element('provider-view-main').inert).toBe(true);
    expect(page.element('provider-view-other').inert).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    await page.click('other-providers-state');
    expect(page.element('provider-views').dataset.view).toBe('main');
    expect(toggle.checked).toBe(false);
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('leaves both views interactive when the browser lacks CSS :has() support', async () => {
    const page = await load(pageWithSwitcher(), {
      capabilities: { relatedOrigins: true },
      cssHas: false,
    });
    expect(page.element('provider-view-main').inert).toBe(false);
    expect(page.element('provider-view-other').inert).toBe(false);
    expect(page.element('other-providers-state').getAttribute('role')).toBeNull();
  });
});

describe('busy spinner and status tones', () => {
  it('clears aria-busy on passkey-step-up terminal no_passkey and sets warning tone', async () => {
    const page = await load(
      passkeyStepUpPage(
        'https://app.kilo.ai/admin/staff',
        RP_ID,
        'https://app.kilo.ai/signin',
        '5f0a1f5e-6f5e-4f5e-8f5e-000000000001'
      ),
      {
        capabilities: { relatedOrigins: true },
        replies: {
          '/signin/passkey/options': [{ status: 409, data: { error: 'no_passkey' } }],
        },
      }
    );
    await page.click('passkey-step-up-button');
    expect(page.element('passkey-step-up-button').disabled).toBe(true);
    expect(page.element('passkey-step-up-button').getAttribute('aria-busy')).toBeNull();
    expect(page.element('status').getAttribute('data-tone')).toBe('warning');
  });

  it('clears #status without duplicating the error banner on passkey-step-up session_mismatch', async () => {
    const page = await load(
      passkeyStepUpPage(
        'https://app.kilo.ai/admin/staff',
        RP_ID,
        'https://app.kilo.ai/signin',
        '5f0a1f5e-6f5e-4f5e-8f5e-000000000001'
      ),
      {
        capabilities: { relatedOrigins: true },
        replies: {
          '/signin/passkey/options': [{ status: 409, data: { error: 'session_mismatch' } }],
        },
      }
    );
    await page.click('passkey-step-up-button');
    expect(page.element('passkey-step-up-failed').hidden).toBe(false);
    expect(page.element('passkey-step-up-button').hidden).toBe(true);
    expect(page.element('passkey-step-up-button').getAttribute('aria-busy')).toBeNull();
    expect(page.element('status').textContent).toBe('');
  });

  it('releases passkey-sign-in aria-busy and restores label on bfcache pageshow', async () => {
    const page = await load(signIn(), {
      capabilities: { relatedOrigins: true },
      get: assertionCredential,
      replies: {
        '/signin/passkey/options': [OPTIONS_REPLY],
        '/signin/passkey/verify': [{ status: 200, data: {} }],
      },
    });
    await page.click('passkey-sign-in');
    expect(page.element('status').getAttribute('data-tone')).toBe('success');
    await page.pageShow();
    expect(page.element('passkey-sign-in').disabled).toBe(false);
    expect(page.element('passkey-sign-in').getAttribute('aria-busy')).toBeNull();
  });
});

describe('consent form sentinel single source of truth', () => {
  it('derives rendered choices and client script from the shared constants', async () => {
    expect(PERSONAL_ORG_VALUE).toBe('personal');
    expect(SERVICE_ACCOUNT_CREATE_VALUE).toBe('__create__');
    const html = await consentPage({
      clientName: 'Example App',
      clientId: 'https://app.example/client',
      lines: [{ scope: 'profile', text: 'Read your profile' }],
      orgId: null,
      picker: {
        organizations: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            name: 'Org A',
            canManageServiceAccounts: true,
          },
        ],
        selected: null,
        allowPersonal: true,
      },
      allowServiceAccount: true,
      serviceAccountId: SERVICE_ACCOUNT_CREATE_VALUE,
      redirectUri: 'https://app.example/callback',
      rpId: RP_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      state: 'ask',
    }).text();
    expect(html).toContain(`<option value="${PERSONAL_ORG_VALUE}"`);
    expect(html).toContain(`<option value="${SERVICE_ACCOUNT_CREATE_VALUE}" selected>`);
    const scriptSource = readFileSync(
      new URL('../../src/signin/script.ts', import.meta.url).pathname,
      'utf8'
    );
    expect(scriptSource).toContain(
      "import { PERSONAL_ORG_VALUE, SERVICE_ACCOUNT_CREATE_VALUE } from './consent-form';"
    );
    expect(scriptSource).not.toContain('__create__');
    expect(scriptSource).not.toContain("'personal'");
  });
});
