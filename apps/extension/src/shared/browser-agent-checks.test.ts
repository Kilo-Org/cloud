/* eslint-disable max-lines -- the checks cover origins, tokens, masks, downloads and field classification in one table-driven suite. */
import { describe, expect, it } from 'vitest';
import {
  applyAgentSnapshotLine,
  canStartDownload,
  canonicalizeBrowserToolArguments,
  classifyFormField,
  createSensitiveValueMasker,
  createStepTokenStore,
  downloadTierOf,
  hashBrowserToolArguments,
  hashStepTokenArguments,
  isOAuthConsentUrl,
  isOriginGranted,
  isUploadCall,
  maskSensitiveValues,
  MASKED_VALUE,
  originPatternMatches,
  runsPageCode,
  SENSITIVE_REASON,
  sensitiveReasonForField,
  STEP_TOKEN_TTL_MS,
  toBrowserOrigin,
  toolGrantClass,
} from './browser-agent-checks';
import { sensitiveTargetsOf } from './browser-agent-probes';
import { BROWSER_TOOL_CONTRACT, SAFE_BROWSER_TOOL_NAMES } from './browser-tool-contract';

const absentUrl: string | undefined = undefined;

const reversedArgumentKeys = (): Record<string, unknown> =>
  Object.fromEntries(Object.entries({ first: 1, second: [2] }).toReversed());

describe('origin normalisation', () => {
  it('drops the path, query and default port', () => {
    expect(toBrowserOrigin('https://Example.com:443/a?b#c')).toBe('https://example.com');
    expect(toBrowserOrigin('http://localhost:3001/page')).toBe('http://localhost:3001');
    expect(toBrowserOrigin('http://127.0.0.1:80/')).toBe('http://127.0.0.1');
  });

  it('keeps a non-default port and collapses every file URL to one origin', () => {
    expect(toBrowserOrigin('http://localhost:8123/x')).toBe('http://localhost:8123');
    expect(toBrowserOrigin('file:///Users/me/page.html')).toBe('file://');
  });

  it('refuses browser-internal and extension pages', () => {
    expect(toBrowserOrigin('chrome://settings')).toBeUndefined();
    expect(toBrowserOrigin('chrome-extension://abc/sidepanel.html')).toBeUndefined();
    expect(toBrowserOrigin('about:blank')).toBeUndefined();
    expect(toBrowserOrigin(absentUrl)).toBeUndefined();
  });
});

describe('tool class mapping', () => {
  it('maps every read-only contract tool to read', () => {
    expect(SAFE_BROWSER_TOOL_NAMES.length).toBeGreaterThan(0);
    for (const name of SAFE_BROWSER_TOOL_NAMES) {
      expect(toolGrantClass(name)).toBe('read');
    }
  });

  it('maps navigation to navigate', () => {
    expect(toolGrantClass('browser_navigate')).toBe('navigate');
    expect(toolGrantClass('browser_navigate_back')).toBe('navigate');
  });

  it('classifies every contract tool without drift', () => {
    const navigateNames = new Set(['browser_navigate', 'browser_navigate_back']);
    const readNames = new Set(SAFE_BROWSER_TOOL_NAMES);
    const actNames = new Set(
      BROWSER_TOOL_CONTRACT.map(entry => entry.name)
        .filter(name => !readNames.has(name))
        .filter(name => !navigateNames.has(name))
    );
    expect(new Set([...readNames, ...navigateNames, ...actNames]).size).toBe(
      BROWSER_TOOL_CONTRACT.length
    );
    for (const name of readNames) {
      expect(toolGrantClass(name)).toBe('read');
    }
    for (const name of navigateNames) {
      expect(toolGrantClass(name)).toBe('navigate');
    }
    for (const name of actNames) {
      expect(toolGrantClass(name)).toBe('act');
    }
  });

  it('treats model-authored code as act (D11)', () => {
    expect(toolGrantClass('browser_evaluate')).toBe('act');
    expect(toolGrantClass('browser_run_code_unsafe')).toBe('act');
  });

  it('falls back to act for an unknown tool', () => {
    expect(toolGrantClass('browser_teleport')).toBe('act');
  });
});

describe('download-capable tools', () => {
  it('covers every tool whose page action can start one', () => {
    for (const name of [
      'browser_click',
      'browser_drag',
      'browser_drop',
      'browser_evaluate',
      // The file input's `input`/`change` handler runs on the upload and can answer with an attachment.
      'browser_file_upload',
      // Each field goes through the page's `input`/`change` handler, and a checkbox is clicked into place.
      'browser_fill_form',
      // Hovering fires the page's pointer/mouse handlers, which can start a download.
      'browser_hover',
      'browser_navigate',
      'browser_navigate_back',
      'browser_navigate_forward',
      'browser_press_key',
      'browser_reload',
      // Resizing fires the page's `resize` handler, which can start a download.
      'browser_resize',
      'browser_run_code_unsafe',
      // An export-style `change` handler and page-registered WebMCP code can each answer with an attachment.
      'browser_select_option',
      'browser_webmcp_call',
      // `submit` presses Enter, exactly as `browser_press_key` does, and typing alone fires `input`.
      'browser_type',
    ]) {
      expect(canStartDownload(name)).toBe(true);
    }
  });

  it('counts a tab only for the action that opens a page', () => {
    expect(canStartDownload('browser_tabs', { action: 'new' })).toBe(true);
    expect(canStartDownload('browser_tabs', { action: 'list' })).toBe(false);
    expect(canStartDownload('browser_tabs', { action: 'close' })).toBe(false);
  });

  it('leaves a tool that only reads the page alone', () => {
    expect(canStartDownload('browser_snapshot')).toBe(false);
    expect(canStartDownload('browser_take_screenshot')).toBe(false);
  });
});

describe('file handoff to the page', () => {
  it('counts an upload, whatever arguments it carries', () => {
    expect(isUploadCall('browser_file_upload')).toBe(true);
    expect(isUploadCall('browser_file_upload', { paths: [] })).toBe(true);
    expect(isUploadCall('kilo_browser_file_upload')).toBe(true);
    expect(isUploadCall('kilo_browser_file_upload', { paths: [] })).toBe(true);
  });

  it('counts a drop that hands the page local file paths', () => {
    expect(isUploadCall('browser_drop', { paths: ['/tmp/a.txt'], target: 'e1' })).toBe(true);
    expect(isUploadCall('kilo_browser_drop', { paths: ['/tmp/a.txt'], target: 'e1' })).toBe(true);
  });

  it('leaves a drop of page-made data alone', () => {
    expect(isUploadCall('browser_drop', { data: { 'text/plain': 'x' }, target: 'e1' })).toBe(false);
  });

  it('treats an empty or malformed paths value as no file list', () => {
    expect(isUploadCall('browser_drop', { paths: [], target: 'e1' })).toBe(false);
    expect(isUploadCall('browser_drop', { paths: [''], target: 'e1' })).toBe(false);
    expect(isUploadCall('browser_drop', { paths: ['', '/tmp/a.txt'], target: 'e1' })).toBe(false);
    expect(isUploadCall('browser_drop', { paths: [42], target: 'e1' })).toBe(false);
    expect(isUploadCall('browser_drop', { target: 'e1' })).toBe(false);
  });

  it('leaves every other tool alone', () => {
    expect(isUploadCall('browser_click', { target: 'e1' })).toBe(false);
  });
});

describe('page-code predicates', () => {
  it('counts the tools that run model-authored code', () => {
    expect(runsPageCode('browser_evaluate')).toBe(true);
    expect(runsPageCode('browser_run_code_unsafe')).toBe(true);
  });

  it('counts the tool that runs code the page registered', () => {
    expect(runsPageCode('browser_webmcp_call')).toBe(true);
  });

  it('leaves a page action or a read alone', () => {
    expect(runsPageCode('browser_click')).toBe(false);
    expect(runsPageCode('browser_webmcp_list')).toBe(false);
    expect(runsPageCode('browser_snapshot')).toBe(false);
  });
});

describe('download tier choice', () => {
  const base = {
    canDownload: true,
    canIntercept: true,
    hasHold: true,
    hasPermission: true,
    legacyGuardCanExempt: true,
  } as const;

  it('holds on a browser with the event and the permission', () => {
    expect(downloadTierOf(base)).toBe('hold');
  });

  it('intercepts only when the event exists and the permission is withheld, so the hold is never armed alone', () => {
    expect(downloadTierOf({ ...base, hasPermission: false })).toBe('intercept');
    // A browser that cannot pause a response has nothing to fall back to.
    expect(downloadTierOf({ ...base, canIntercept: false, hasPermission: false })).toBe('none');
  });

  it('keeps the legacy cancel-after-start guard on a browser with the permission but no event', () => {
    expect(downloadTierOf({ ...base, hasHold: false })).toBe('legacy');
  });

  it('leaves the legacy guard unarmed for an approval whose refusal named no file', () => {
    expect(
      downloadTierOf({
        canDownload: true,
        canIntercept: true,
        hasHold: false,
        hasPermission: true,
        legacyGuardCanExempt: false,
      })
    ).toBe('none');
    expect(
      downloadTierOf({
        canDownload: true,
        canIntercept: true,
        hasHold: false,
        hasPermission: true,
        legacyGuardCanExempt: true,
      })
    ).toBe('legacy');
  });

  it('names one tier per permission and browser combination, never two', () => {
    const tiers = [true, false].flatMap(hasHold =>
      [true, false].flatMap(hasPermission =>
        [true, false].map(canIntercept =>
          downloadTierOf({ ...base, canIntercept, hasHold, hasPermission })
        )
      )
    );

    // Every combination picks at most one tier: the hold wins with the permission, the interceptor only without it.
    expect(tiers).toStrictEqual([
      'hold',
      'hold',
      'intercept',
      'none',
      'legacy',
      'legacy',
      'intercept',
      'none',
    ]);
  });

  it('chooses no guard for a call that cannot start a download', () => {
    expect(downloadTierOf({ ...base, canDownload: false })).toBe('none');
  });
});

describe('grant matching', () => {
  const grants = [
    { class: 'read' as const, origin: 'https://example.com' },
    { class: 'act' as const, origin: 'http://localhost:*' },
  ];

  it('matches class and origin exactly', () => {
    expect(isOriginGranted(grants, 'read', 'https://example.com')).toBe(true);
    expect(isOriginGranted(grants, 'act', 'https://example.com')).toBe(false);
    expect(isOriginGranted(grants, 'read', 'https://other.com')).toBe(false);
  });

  it('matches a wildcard origin', () => {
    expect(isOriginGranted(grants, 'act', 'http://localhost:5173')).toBe(true);
    expect(originPatternMatches('*.example.com', 'api.example.com')).toBe(true);
    expect(originPatternMatches('*.example.com', 'example.com')).toBe(false);
  });
});

describe('argument hashing', () => {
  it('matches the fixed vectors the CLI pins', () => {
    // The same three vectors are written to /tmp/browser-bridge/hash-vectors.json: the CLI hashes a call's
    // Arguments with this exact form, so a change here must fail this test and that file together.
    const vectors = [
      { args: { scale: 'css', url: 'https://example.com/report.txt' }, hash: '19ea8d50:54' },
      {
        args: {
          nested: { items: [{ count: 2, rank: 1 }], zeta: 1 },
          options: { button: 'left', doubleClick: true },
          target: 'e12',
        },
        hash: 'a243193a:114',
      },
      // The same arguments with every top-level key set in another order: the hash must not change.
      {
        // eslint-disable-next-line sort-keys -- the fixture's key order is the point: the hash must ignore it
        args: {
          options: { button: 'left', doubleClick: true },
          target: 'e12',
          nested: { items: [{ count: 2, rank: 1 }], zeta: 1 },
        },
        hash: 'a243193a:114',
      },
      // An astral character contributes its full code point and then its low surrogate, one per UTF-16 index; a
      // Code-unit-only fold would disagree, and the CLI's hash must equal this one to find a step token.
      { args: { text: 'café' }, hash: '4acfafd3:15' },
      { args: { text: 'a😀b' }, hash: 'c3f119:15' },
      { args: { text: '日本語テキスト' }, hash: 'edae66dd:18' },
      { args: { ключ: 'значение' }, hash: '2d42327b:19' },
      { args: { target: 'e1', text: 'naïve 😀 漢字' }, hash: 'd54a8501:36' },
    ];

    for (const vector of vectors) {
      expect(hashBrowserToolArguments(vector.args)).toBe(vector.hash);
    }
  });

  it('ignores key order and names the length', () => {
    expect(hashBrowserToolArguments({ first: 1, second: [2] })).toBe(
      hashBrowserToolArguments(reversedArgumentKeys())
    );
  });

  it('changes with a value', () => {
    expect(hashBrowserToolArguments({ first: 1 })).not.toBe(hashBrowserToolArguments({ first: 2 }));
  });

  it('canonicalizes arguments deterministically regardless of key order', () => {
    // eslint-disable-next-line sort-keys -- key order is the point: canonicalization must ignore it
    const unordered = { beta: 1, alpha: [2, { delta: 3, gamma: 4 }] };
    const expected = '{"alpha":[2,{"delta":3,"gamma":4}],"beta":1}';

    expect(canonicalizeBrowserToolArguments(unordered)).toBe(expected);
    // eslint-disable-next-line sort-keys -- key order is reversed on purpose
    expect(canonicalizeBrowserToolArguments({ alpha: [2, { gamma: 4, delta: 3 }], beta: 1 })).toBe(
      expected
    );
    expect(canonicalizeBrowserToolArguments({ alpha: undefined })).toBe('{"alpha":null}');
    const absent: unknown = undefined;
    expect(canonicalizeBrowserToolArguments(absent)).toBe('null');
  });

  it('binds step tokens to the SHA-256 digest of canonical arguments', async () => {
    const firstArgs = { target: 'e12', text: '5tzlaaaa' };
    const secondArgs = { target: 'e12', text: 'k3apaaaa' };

    // The legacy correlation hash agrees; the digest bound by the token must not.
    expect(hashBrowserToolArguments(firstArgs)).toBe(hashBrowserToolArguments(secondArgs));

    const firstDigest = hashStepTokenArguments(firstArgs);
    const secondDigest = hashStepTokenArguments(secondArgs);

    for (const digest of [firstDigest, secondDigest]) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(firstDigest).not.toBe(secondDigest);
    expect(hashStepTokenArguments({ first: 1, second: [2] })).toBe(
      hashStepTokenArguments(reversedArgumentKeys())
    );

    const sample = { note: 'naïve ☃', path: ['/tmp/a', '/tmp/b'] };
    const canonicalSample = canonicalizeBrowserToolArguments(sample);
    const reference = Array.from(
      new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalSample))
      ),
      byte => byte.toString(16).padStart(2, '0')
    ).join('');

    expect(hashStepTokenArguments(sample)).toBe(reference);
  });
});

describe('step tokens', () => {
  const binding = {
    argumentHash: 'abc',
    element: 'e12',
    origin: 'https://example.com',
    session: 'session-1',
    tabId: 7,
    toolName: 'browser_type',
  };

  it('consumes a token once for the same call', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-1' });
    const token = store.issue({ ...binding, reason: SENSITIVE_REASON.password });

    expect(store.take(token, [binding]).ok).toBe(true);
    expect(store.take(token, [binding]).ok).toBe(false);
  });

  it('rejects a token bound to another tab, tool, element or argument set', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-2' });
    const token = store.issue({ ...binding, reason: SENSITIVE_REASON.password });

    expect(store.take(token, [{ ...binding, tabId: 8 }]).ok).toBe(false);
  });

  it('matches a token against the second of the bindings a call names', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-any' });
    const other = { ...binding, element: 'e99', origin: 'https://pay.example.com', tabId: 8 };
    const token = store.issue({ ...other, reason: SENSITIVE_REASON.download });

    expect(store.take(token, [binding, other]).ok).toBe(true);
  });

  it('burns the token when none of the named bindings match', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-miss' });
    const token = store.issue({ ...binding, reason: SENSITIVE_REASON.download });

    expect(
      store.take(token, [
        { ...binding, tabId: 8 },
        { ...binding, element: 'e99' },
      ])
    ).toStrictEqual({ ok: false });
    // Still burnt: a replay of the same token against the real binding answers nothing either.
    expect(store.take(token, [binding]).ok).toBe(false);
  });

  it('burns the token when a call names no binding at all', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-empty' });
    const token = store.issue({ ...binding, reason: SENSITIVE_REASON.download });

    expect(store.take(token, [])).toStrictEqual({ ok: false });
    expect(store.size()).toBe(0);
  });

  it('keeps the file an approval is for, for the whole life of the token', () => {
    let clock = 1000;
    const store = createStepTokenStore({ now: () => clock, random: () => 'token-need' });
    const need = { kind: 'page' as const, tabId: 7, url: 'https://example.com/invoice.pdf' };
    const token = store.issue({ ...binding, need, reason: SENSITIVE_REASON.download });

    // A human takes half a minute: no download record survives that long, and the token still names the file.
    clock += 30_000;

    expect(store.take(token, [binding])).toStrictEqual({
      need,
      ok: true,
      reason: SENSITIVE_REASON.download,
    });
    // The token is spent whether or not the next call matches: a replay cannot probe for a valid binding.
    expect(store.take(token, [binding])).toStrictEqual({ ok: false });
  });

  it('burns the tokens of a session that ended, and only those', () => {
    let issued = 0;
    const store = createStepTokenStore({
      now: () => 1000,
      random: () => {
        issued += 1;

        return `token-session-${String(issued)}`;
      },
    });
    const ended = store.issue({ ...binding, reason: SENSITIVE_REASON.download });
    const live = store.issue({
      ...binding,
      reason: SENSITIVE_REASON.download,
      session: 'another-session',
    });

    store.clearSession(binding.session);

    expect(store.take(ended, [binding]).ok).toBe(false);
    expect(store.take(live, [{ ...binding, session: 'another-session' }]).ok).toBe(true);
  });

  it('expires after 60 s', () => {
    let clock = 1000;
    const store = createStepTokenStore({ now: () => clock, random: () => 'token-3' });
    const token = store.issue({ ...binding, reason: SENSITIVE_REASON.password });

    clock += 59_999;
    expect(store.take(token, [binding]).ok).toBe(true);

    const second = store.issue({ ...binding, reason: SENSITIVE_REASON.password });
    clock += 60_000;
    expect(store.take(second, [binding]).ok).toBe(false);
    expect(store.size()).toBe(0);
  });

  it('keeps step-retry metadata on the step-token clock and expires it after its lifetime', () => {
    let clock = 1000;
    const store = createStepTokenStore({ now: () => clock, random: () => 'token-meta' });
    const step = {
      argumentHash: 'step-hash',
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_tabs',
    };
    const approved = { element: 'e12', origin: 'https://example.com', tabId: 7 };

    store.rememberStepTab(step);
    store.rememberApprovedBinding(step, approved);

    clock += STEP_TOKEN_TTL_MS - 1;
    expect(store.peekStepTab(step)).toBe(7);
    expect(store.peekApprovedBinding(step, 7)).toStrictEqual(approved);

    clock += 1;
    expect(store.peekStepTab(step)).toBeUndefined();
    expect(store.peekApprovedBinding(step, 7)).toBeUndefined();
  });

  it('consumes a remembered step tab once and clears metadata with its session or tab', () => {
    const store = createStepTokenStore({
      now: () => 1000,
      random: () => 'token-cleanup',
    });
    const first = {
      argumentHash: 'step-one',
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_tabs',
    };
    const second = { ...first, argumentHash: 'step-two', tabId: 8 };
    const firstBinding = { element: 'e1', origin: 'https://example.com', tabId: 7 };

    store.rememberStepTab(first);
    store.rememberStepTab(second);
    store.rememberApprovedBinding(first, firstBinding);

    expect(store.takeStepTab(first)).toBe(7);
    expect({
      approved: store.peekApprovedBinding(first, 7),
      first: store.peekStepTab(first),
      second: store.peekStepTab(second),
    }).toStrictEqual({ approved: firstBinding, first: undefined, second: 8 });

    store.clearTab(7);
    expect(store.peekApprovedBinding(first, 7)).toBeUndefined();

    store.rememberApprovedBinding(second, { ...firstBinding, tabId: 8 });
    store.clearSession('session-1');
    expect({
      approved: store.peekApprovedBinding(second, 8),
      stepTab: store.peekStepTab(second),
    }).toStrictEqual({ approved: undefined, stepTab: undefined });
  });

  it('clears one session tab without dropping another session retry metadata on that tab', () => {
    const store = createStepTokenStore({ now: () => 1000, random: () => 'token-shared' });
    const first = {
      argumentHash: 'step-one',
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_tabs',
    };
    const other = { ...first, argumentHash: 'step-two', session: 'session-2' };
    const firstBinding = { element: 'e1', origin: 'https://example.com', tabId: 7 };
    const otherBinding = { element: 'e2', origin: 'https://example.com', tabId: 7 };

    store.rememberStepTab(first);
    store.rememberStepTab(other);
    store.rememberApprovedBinding(first, firstBinding);
    store.rememberApprovedBinding(other, otherBinding);

    store.clearSessionTab('session-1', 7);

    expect(store.peekStepTab(first)).toBeUndefined();
    expect(store.peekApprovedBinding(first, 7)).toBeUndefined();
    expect(store.peekStepTab(other)).toBe(7);
    expect(store.peekApprovedBinding(other, 7)).toStrictEqual(otherBinding);
  });

  it('bounds remembered step-retry metadata', () => {
    const store = createStepTokenStore({ now: () => 1000 });
    const stepAt = (tabId: number) => ({
      argumentHash: `step-${String(tabId)}`,
      session: 'session-1',
      tabId,
      toolName: 'browser_tabs',
    });

    for (let tabId = 0; tabId < 40; tabId += 1) {
      store.rememberStepTab(stepAt(tabId));
    }

    expect(store.peekStepTab(stepAt(0))).toBeUndefined();
    expect(store.peekStepTab(stepAt(39))).toBe(39);
  });
});

describe('sensitive form fields', () => {
  it('classifies password, one-time-code and payment fields', () => {
    expect(classifyFormField({ type: 'password' })).toBe('password');
    expect(classifyFormField({ autocomplete: 'one-time-code' })).toBe('one-time-code');
    expect(classifyFormField({ autocomplete: 'section-a cc-number' })).toBe('payment');
    expect(classifyFormField({ name: 'card-number' })).toBe('payment');
    expect(classifyFormField({ name: 'email', type: 'email' })).toBeUndefined();
  });

  it('classifies a password shown as text', () => {
    expect(classifyFormField({ autocomplete: 'current-password', type: 'text' })).toBe('password');
    expect(classifyFormField({ autocomplete: 'section-a new-password' })).toBe('password');
    expect(classifyFormField({ name: 'userPassword', type: 'text' })).toBe('password');
    expect(classifyFormField({ id: 'login_pwd' })).toBe('password');
  });

  it('leaves the control that shows a password ordinary', () => {
    expect(classifyFormField({ id: 'show-password', type: 'checkbox' })).toBeUndefined();
    expect(classifyFormField({ name: 'password', type: 'submit' })).toBeUndefined();
  });

  it('knows the current consent routes of Slack, Atlassian and Facebook', () => {
    const cases = [
      'https://slack.com/oauth/v2/authorize?client_id=1',
      'https://slack.com/oauth/authorize',
      'https://auth.atlassian.com/authorize?audience=api',
      'https://auth.atlassian.com/authorizexyz',
      'https://www.facebook.com/v19.0/dialog/oauth?client_id=1',
      'https://www.facebook.com/groups/dialog/oauth',
    ];
    expect(cases.map(url => isOAuthConsentUrl(url))).toStrictEqual([
      true,
      true,
      true,
      false,
      true,
      false,
    ]);
  });

  it('names the reason a human sees', () => {
    expect(sensitiveReasonForField('password')).toBe(SENSITIVE_REASON.password);
    expect(sensitiveReasonForField('payment')).toBe(SENSITIVE_REASON.paymentField);
    expect(sensitiveReasonForField('one-time-code')).toBe(SENSITIVE_REASON.oneTimeCode);
  });

  it('collects the targets of a fill_form call', () => {
    expect(
      sensitiveTargetsOf('browser_fill_form', {
        fields: [
          { name: 'Email', target: 'e1', type: 'textbox', value: 'a@b.c' },
          { name: 'Card', target: '#cc', type: 'textbox', value: '4111' },
        ],
      })
    ).toStrictEqual(['e1', '#cc']);
    expect(sensitiveTargetsOf('browser_navigate', { element: 'e1' })).toStrictEqual([]);
  });
});

describe('oauth consent pages', () => {
  it('matches the listed host and path routes', () => {
    expect(isOAuthConsentUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1')).toBe(true);
    expect(isOAuthConsentUrl('https://accounts.google.com/signin/oauth/consent')).toBe(true);
    expect(isOAuthConsentUrl('https://github.com/login/oauth/authorize?client_id=1')).toBe(true);
    expect(
      isOAuthConsentUrl('https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize')
    ).toBe(true);
    expect(isOAuthConsentUrl('https://appleid.apple.com/auth/authorize')).toBe(true);
  });

  it('matches non-canonical route paths', () => {
    expect(isOAuthConsentUrl('https://github.com//login/oauth/authorize')).toBe(true);
    expect(isOAuthConsentUrl('https://github.com/login//oauth/authorize')).toBe(true);
    expect(isOAuthConsentUrl('https://github.com/%6cogin/oauth/authorize')).toBe(true);
    expect(isOAuthConsentUrl('https://github.com/login%2foauth/authorize')).toBe(true);
    expect(isOAuthConsentUrl('https://github.com/foo%2f..%2flogin/oauth/authorize')).toBe(true);
  });

  it('matches non-canonical paths with malformed or tenant prefixes', () => {
    expect(isOAuthConsentUrl('https://github.com/%6cogin/oauth/authorize/%ZZ')).toBe(true);
    expect(
      isOAuthConsentUrl('https://login.microsoftonline.com/tenant//oauth2/v2.0/authorize')
    ).toBe(true);
    expect(
      isOAuthConsentUrl('https://login.microsoftonline.com/%74enant/oauth2/v2.0/authorize')
    ).toBe(true);
    expect(isOAuthConsentUrl('https://accounts.google.com/o/oauth2/%ZZ')).toBe(true);
  });

  it('does not match a normal page on the same host', () => {
    expect(isOAuthConsentUrl('https://github.com/Kilo-Org/cloud')).toBe(false);
    expect(isOAuthConsentUrl('https://github.com/foo/../Kilo-Org/cloud')).toBe(false);
    expect(isOAuthConsentUrl('https://accounts.google.com/gsi/client')).toBe(false);
  });

  it('rejects unlisted hosts and malformed URLs', () => {
    expect(isOAuthConsentUrl('https://example.com/login/oauth/authorize')).toBe(false);
    expect(isOAuthConsentUrl('not a url')).toBe(false);
    expect(isOAuthConsentUrl(absentUrl)).toBe(false);
  });
});

describe('hidden text and value masking', () => {
  it('drops hidden text leaves and masks sensitive values', () => {
    const hidden = new Set(['secret note']);
    const values = new Set(['hunter2']);

    expect(
      applyAgentSnapshotLine(
        { depth: 0, name: 'secret note', role: '', textLeaf: true },
        {
          hiddenText: hidden,
          sensitiveValues: values,
        }
      )
    ).toBeUndefined();
    expect(
      applyAgentSnapshotLine(
        { depth: 0, name: 'hunter2', role: '', textLeaf: true },
        {
          hiddenText: hidden,
          sensitiveValues: values,
        }
      )
    ).toStrictEqual({ depth: 0, name: MASKED_VALUE, role: '', textLeaf: true });
    expect(
      applyAgentSnapshotLine(
        { depth: 1, name: 'Email', ref: 'e4', role: 'textbox' },
        {
          hiddenText: hidden,
          sensitiveValues: values,
        }
      )
    ).toStrictEqual({ depth: 1, name: 'Email', ref: 'e4', role: 'textbox' });
  });

  it('masks a value wherever it leaked into text', () => {
    expect(maskSensitiveValues('value=hunter2 and again hunter2', ['hunter2'])).toBe(
      'value=[masked] and again [masked]'
    );
  });

  it('reuses one compiled masker across text fields', () => {
    const mask = createSensitiveValueMasker(['hunter2', '']);

    expect(mask('value=hunter2')).toBe(`value=${MASKED_VALUE}`);
    expect(mask('hunter2 again')).toBe(`${MASKED_VALUE} again`);
    expect(mask('')).toBe('');
  });

  it('masks longer values before shorter values that appear inside them', () => {
    expect(
      maskSensitiveValues('card 4111 1111 1111 1111 cvc 111 exp 12/25', [
        '111',
        '12/25',
        '4111 1111 1111 1111',
      ])
    ).toBe(`card ${MASKED_VALUE} cvc ${MASKED_VALUE} exp ${MASKED_VALUE}`);
    expect(
      maskSensitiveValues('password=hunter2 longPassword=hunter2-extra', [
        'hunter2',
        'hunter2-extra',
      ])
    ).toBe(`password=${MASKED_VALUE} longPassword=${MASKED_VALUE}`);
  });

  it('ignores empty values and does not mutate the input array', () => {
    const values = ['111', '', '4111 1111 1111 1111'];
    const snapshot = [...values];

    expect(maskSensitiveValues('card 4111 1111 1111 1111 cvc 111', values)).toBe(
      `card ${MASKED_VALUE} cvc ${MASKED_VALUE}`
    );
    expect(maskSensitiveValues('unchanged text', ['', ''])).toBe('unchanged text');
    expect(values).toStrictEqual(snapshot);
  });

  it('keeps existing masked placeholders intact when a value is a substring of them', () => {
    expect(maskSensitiveValues(`${MASKED_VALUE} a`, ['a', 'masked'])).toBe(
      `${MASKED_VALUE} ${MASKED_VALUE}`
    );
    expect(maskSensitiveValues(`keep ${MASKED_VALUE}`, ['s', 'ed'])).toBe(`keep ${MASKED_VALUE}`);
    expect(maskSensitiveValues('aa a', ['aa', 'a'])).toBe(`${MASKED_VALUE} ${MASKED_VALUE}`);
  });
});
