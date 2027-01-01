/* eslint-disable max-lines -- One policy module owns grant classes, origin matching, sensitive classification, tokens and masking helpers. */
import { z } from 'zod';
import { KILO_BROWSER_TOOL_PREFIX, SAFE_BROWSER_TOOL_NAMES } from './browser-tool-contract';

/**
 * What an agent caller may do with an origin. The CLI holds the matching
 * `browser` permission patterns (`read:<origin>`, `act:<origin>`,
 * `navigate:<origin>`) and sends the granted pairs on every call; the
 * extension never decides a grant on its own.
 */
export type BrowserGrantClass = 'read' | 'act' | 'navigate';

/** One entry of a `browser_drop`'s `paths`: a local file the page may read, so never an empty string. */
export const dropPathsSchema = z.array(z.string().min(1));

/** A `browser_drop`'s `target`: the ref or selector the files are dropped onto, never an empty string. */
export const dropTargetSchema = z.string().min(1);

/**
 * The arguments `browser_webmcp_call` takes: a tool name and its params. Strict,
 * because a key this tool has no room for — the vendored contract's `frame` — is
 * refused here rather than dropped by a handler that reads the keys it knows.
 */
export const webMcpCallArgumentsSchema = z.strictObject({
  name: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The tool error for arguments `browser_webmcp_call` does not take. A caller
 * that sends a key the tool has no room for is told which key: an argument
 * dropped in silence is a call that does something other than what was asked.
 */
export const webMcpCallArgumentError = (error: z.ZodError): string => {
  const unrecognizedKeys = error.issues.flatMap(issue =>
    issue.code === 'unrecognized_keys' ? issue.keys : []
  );

  if (unrecognizedKeys.length > 0) {
    const keys = unrecognizedKeys.map(key => `"${key}"`).join(', ');

    return `browser_webmcp_call does not take ${keys}; it takes a tool name and its params.`;
  }

  if (error.issues.some(issue => issue.path[0] === 'name')) {
    return 'browser_webmcp_call needs a tool name.';
  }

  return 'browser_webmcp_call arguments were invalid.';
};

/**
 * Whether a call hands local file contents to the page: `browser_file_upload` does, and so
 * does `browser_drop` when its `paths` lists at least one local file. A drop that carries
 * only `data`, or an empty or malformed `paths`, names no file and is not an upload.
 */
export const isUploadCall = (toolName: string, args: Record<string, unknown> = {}): boolean => {
  const upstreamName = toolName.startsWith(KILO_BROWSER_TOOL_PREFIX)
    ? toolName.slice(KILO_BROWSER_TOOL_PREFIX.length)
    : toolName;

  if (upstreamName === 'browser_file_upload') {
    return true;
  }

  const paths = dropPathsSchema.safeParse(args['paths']);

  return upstreamName === 'browser_drop' && paths.success && paths.data.length > 0;
};

export interface BrowserGrant {
  readonly class: BrowserGrantClass;
  readonly origin: string;
}

const grantClassSchema = z.enum(['read', 'act', 'navigate']);

/** Validates the `authorized` array a `tools.call` carries; `z.array` rejects the entire array if any entry is malformed. */
export const authorizedGrantsSchema = z.array(
  z.object({ class: grantClassSchema, origin: z.string().min(1) })
);

const NAVIGATE_TOOL_NAMES: readonly string[] = ['browser_navigate', 'browser_navigate_back'];

/**
 * Read-grant classification derives from the generated contract's read-only
 * tools. Everything else — including the two tools that run model-authored
 * code, `browser_evaluate` and `browser_run_code_unsafe` (D11) — defaults to
 * the `act` grant.
 */
const CLASS_BY_TOOL: ReadonlyMap<string, BrowserGrantClass> = new Map([
  ...SAFE_BROWSER_TOOL_NAMES.map((name): [string, BrowserGrantClass] => [name, 'read']),
  ...NAVIGATE_TOOL_NAMES.map((name): [string, BrowserGrantClass] => [name, 'navigate']),
]);

/** The grant one browser tool needs; an unknown tool is treated as `act`, the strictest class. */
export const toolGrantClass = (toolName: string): BrowserGrantClass =>
  CLASS_BY_TOOL.get(toolName) ?? 'act';

/**
 * Every tool whose page action can start a download: a click, a dropped or
 * dragged item, a key press (Enter on a focused link), a form filled or
 * submitted, the two tools that run model-authored code, an answer to a JS
 * dialog — the click that opened it returns at once, and its handler resumes in
 * the answer — and a load the page did not ask a human for: a navigate to an
 * attachment URL, a back/forward to one, or a tab opened at a URL that answers
 * with a file.
 */
const DOWNLOAD_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  'browser_click',
  'browser_drag',
  'browser_drop',
  'browser_evaluate',
  // The file input's `input`/`change` handler runs on the upload and can answer with an attachment.
  'browser_file_upload',
  // Fills each field through the page's own `input`/`change` handler, and clicks a checkbox or radio into place.
  'browser_fill_form',
  // The dialog's owner resumes in this call: the click that opened it has already answered.
  'browser_handle_dialog',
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
  // Dispatches `change` on the element, and an export-style handler can answer with an attachment.
  'browser_select_option',
  'browser_tabs',
  // `submit` presses Enter on the filled field, and typing alone fires the page's `input` handler.
  'browser_type',
  // Runs page-registered code, which can start a download like any other page action.
  'browser_webmcp_call',
]);

/** `browser_tabs` opens a page only for `new`; list, select and close touch no document. */
export const canStartDownload = (toolName: string, args: Record<string, unknown> = {}): boolean => {
  if (toolName === 'browser_tabs') {
    return args['action'] === 'new';
  }

  return DOWNLOAD_CAPABLE_TOOLS.has(toolName);
};

/**
 * The one guard a call runs, chosen once from the browser and the live optional
 * `downloads` permission — never two at a time, because each one decides the
 * same item and the later one would only overrule the earlier. The one file an
 * approval buys is exempted by the guard's own exempt predicate, so a guard that
 * has none decides every file of the call alike.
 * - `hold`: the `downloads` permission (`hasPermission`) and `onDeterminingFilename` (`hasHold`) are both
 *   available, so the item is held before its file exists.
 * - `intercept`: the permission is absent (`!hasPermission`) and `canIntercept` is true, so the response that would
 *   become a file is failed.
 * - `legacy`: the permission is granted (`hasPermission`), `onDeterminingFilename` is unavailable (`!hasHold`), and
 *   `legacyGuardCanExempt` is true, so the item is cancelled after it starts.
 * - `none`: this call cannot start a download (`!canDownload`), the permission is absent and `canIntercept` is false
 *   (`!hasPermission && !canIntercept`), or the permission is present, `onDeterminingFilename` is unavailable, and
 *   `legacyGuardCanExempt` is false (`hasPermission && !hasHold && !legacyGuardCanExempt`).
 *
 * `hasHold` is whether this browser has the event at all, which is what the hold object exists for; a hold without
 * the permission cannot answer it, so the permission picks `intercept` there and never `hold`.
 */
export type DownloadTier =
  /** `hasPermission` and `hasHold`: `onDeterminingFilename` holds the item before its file exists. */
  | 'hold'
  /** `!hasPermission` and `canIntercept`: the response that would become a file is failed. */
  | 'intercept'
  /** `hasPermission`, `!hasHold`, and `legacyGuardCanExempt`: the item is cancelled after it starts. */
  | 'legacy'
  /** `!canDownload`, `!hasPermission && !canIntercept`, or `hasPermission && !hasHold && !legacyGuardCanExempt`. */
  | 'none';

export const downloadTierOf = ({
  canDownload,
  canIntercept,
  hasHold,
  hasPermission,
  legacyGuardCanExempt,
}: {
  /** Whether this call is an agent call that can start a download at all. */
  readonly canDownload: boolean;
  /** Whether this tab can pause a response at all: a debugger backend, so Chrome and not Firefox. */
  readonly canIntercept: boolean;
  /** Whether the browser raises `onDeterminingFilename`, so a hold can decide an item. */
  readonly hasHold: boolean;
  /** Whether the optional `downloads` permission is granted right now. */
  readonly hasPermission: boolean;
  /**
   * Whether the legacy guard has something to decide: an unapproved call to refuse, a step approval whose retry it still
   * guards, or an approval that names a file to exempt. It is false only for an approval whose refusal named no file.
   */
  readonly legacyGuardCanExempt: boolean;
}): DownloadTier => {
  if (!canDownload) {
    return 'none';
  }

  if (!hasPermission) {
    // Without the permission the hold's event does not exist: the response is the only thing left to fail.
    return canIntercept ? 'intercept' : 'none';
  }

  if (!hasHold) {
    return legacyGuardCanExempt ? 'legacy' : 'none';
  }

  return 'hold';
};

/**
 * The tab an approved download step opened is gone, so there is no tab to
 * repeat that step on. Opening a fresh one would download the file again
 * without the approval the human gave.
 */
export const DOWNLOAD_STEP_TAB_GONE_ERROR =
  'The tab that step opened is gone. Take a fresh snapshot and try again (blocked).';

/**
 * A report for a download the browser started where nothing could hold it: the
 * optional `downloads` permission is missing, so `onDeterminingFilename` does
 * not exist. On Chrome the response interceptor still stops an http(s)
 * attachment, so this text is only reached by a `blob:`, `data:` or
 * `<a download>` file no network response can fail. The step ran and the file
 * may exist, so the text names both and the one action that guards the next.
 */
export const DOWNLOAD_PERMISSION_MISSING_ERROR =
  'A download may have been saved: the optional Downloads permission is not granted, so the download guard could not watch it. Turn "Allow local agents" off and on again to grant it, then retry.';

/**
 * The refusal for a call that can start a download where nothing could stop the
 * file: the optional permission is missing and this browser cannot pause a
 * response either. The call did not run.
 */
export const DOWNLOAD_PERMISSION_REQUIRED_ERROR =
  'This action can start a download, and this browser cannot guard downloads without the optional Downloads permission, so it did not run (blocked). Turn "Allow local agents" off and on again to grant it, then retry.';

/**
 * The refusal for an http(s) download the response interceptor stopped: the file
 * is named, and the approval is named as the thing the Downloads permission
 * makes possible. Without that permission a step token cannot be redeemed, so no
 * approval is offered — the text asks for the grant instead.
 */
export const downloadStoppedWithoutPermissionError = (filename: string): string =>
  `The download of ${filename} was stopped before it was saved. Granting the optional Downloads permission lets this download be approved and repeated.`;

/** The same refusal when one call or one armed interceptor stopped more than one file: every name is reported. */
export const downloadsStoppedWithoutPermissionError = (filenames: readonly string[]): string => {
  const names = [...new Set(filenames)];

  if (names.length <= 1) {
    return downloadStoppedWithoutPermissionError(names[0] ?? 'the downloaded file');
  }

  return `The downloads of ${names.join(', ')} were stopped before they were saved. Granting the optional Downloads permission lets these downloads be approved and repeated.`;
};

/**
 * The line for the files one call started besides the file its approval bought:
 * one click can start several, and the approval names exactly one of them. The
 * call did what the human approved, so these are named as stopped — a refusal
 * would read as "the approved file never landed".
 */
export const alsoStoppedDownloadsText = (filenames: readonly string[]): string => {
  const names = [...new Set(filenames)].join(', ');

  return `${names}: the download was stopped before it was saved — each file needs its own approval, and the permission covers one download at a time.`;
};

/**
 * The refusal for an approval that could not produce its file: Chrome's own
 * multiple-downloads limiter blocks the approved repeat, so the browser creates
 * no item at all. The approval is still unspent — a second human approval must
 * not be needed for a file Chrome silently swallowed — and the text names the
 * browser setting that unblocks it.
 */
export const DOWNLOAD_BLOCKED_BY_BROWSER_ERROR =
  'The browser blocked this download. The user can allow automatic downloads for this site in Chrome, then repeat the step.';

const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' } as const;

const parseUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/**
 * `scheme://host[:port]` for an http(s) or file URL, `undefined` for anything
 * else (browser-internal pages and extension pages never receive a grant).
 * Default ports are dropped so `https://a.com:443/` and `https://a.com/` agree.
 */
export const toBrowserOrigin = (url: string | undefined): string | undefined => {
  if (url === undefined || url === '') {
    return undefined;
  }

  if (url.startsWith('file://')) {
    return 'file://';
  }

  const parsed = parseUrl(url);

  if (parsed === undefined) {
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }

  const port =
    parsed.port === '' || parsed.port === DEFAULT_PORTS[parsed.protocol] ? '' : `:${parsed.port}`;

  return `${parsed.protocol}//${parsed.hostname}${port}`;
};

/**
 * One glob segment (`*`) match, used for both origin wildcards and path
 * prefixes. The CLI writes concrete origins; wildcards exist for the
 * localhost family and for a future `*` grant.
 */
export const originPatternMatches = (pattern: string, value: string): boolean => {
  if (!pattern.includes('*')) {
    return pattern === value;
  }

  const escaped = pattern
    .split('*')
    .map(part => part.replaceAll(/[$()+.?[\\\]^{|}]/gu, String.raw`\$&`))
    .join('.*');

  return new RegExp(`^${escaped}$`, 'u').test(value);
};

/** True when the client sent this exact class/origin pair (or a covering wildcard). */
export const isOriginGranted = (
  authorized: readonly BrowserGrant[],
  grantClass: BrowserGrantClass,
  origin: string
): boolean =>
  authorized.some(
    candidate => candidate.class === grantClass && originPatternMatches(candidate.origin, origin)
  );

export interface BrowserPermissionItem {
  readonly class: 'read' | 'act' | 'navigate' | 'sensitive';
  readonly origin: string;
  /** The request targeted a frame, not the tab's top-level document. */
  readonly frame?: boolean;
  /** Why the step is sensitive: a short, model-safe reason. */
  readonly reason?: string;
}

/** The structured refusal the transport maps to JSON-RPC -32010. */
export interface BrowserNeedsPermission {
  readonly items: readonly BrowserPermissionItem[];
  readonly kind: 'needs_permission';
  /**
   * The step whose repeat needs the approval, when it is not simply this call:
   * a late download is reported by the next call, so the CLI must bind the
   * token to the click that started it, not to the call carrying the news.
   */
  readonly step?: { readonly argumentsHash: string; readonly tool: string };
  /** Present for sensitive steps: the token the CLI retries with once a human approves. */
  readonly stepToken?: string;
}

/** The structured refusal the transport maps to JSON-RPC -32012. */
export interface BrowserOriginChanged {
  readonly from: string;
  readonly kind: 'origin_changed';
  readonly to: string;
}

/** The tool error text a refused call carries when the bridge is not in the loop (E2E, panel). */
export const NEEDS_PERMISSION_ERROR =
  'The browser action needs permission for this origin. Nothing was changed.';

/**
 * The D9 refusal: an agent reached for a tab outside its session's group. The
 * bridge maps it onto `blocked` (-32011); the message names the fix.
 */
export const AGENT_TAB_OUTSIDE_GROUP_ERROR =
  'This tab is not in the agent session\u2019s tab group (blocked). Share it first or pick a tab in the group.';

/**
 * The extension cannot run Playwright code: a snippet would have to be compiled
 * in the extension, and the MV3 script policy of Chrome and Firefox forbids
 * evaluating strings there. The bridge maps it onto `unsupported_in_browser`
 * (-32005) before the gate runs.
 */
export const RUN_CODE_UNSUPPORTED_ERROR =
  'browser_run_code_unsafe is not available: the Kilo extension cannot run Playwright code in Chrome or Firefox. Run a JavaScript function in the page with browser_evaluate instead.';

/**
 * The pinned tools no backend can run here. The vendored contract keeps them —
 * its SHA-256 is of the upstream `tools/list` and the handshake compares that —
 * but a listing must not offer a tool whose every call is refused above.
 */
export const UNSERVED_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'browser_run_code_unsafe',
]);

/**
 * The tools that run code in the page: model-authored code (`browser_evaluate`
 * and `browser_run_code_unsafe`) and page-registered code (`browser_webmcp_call`
 * runs a tool the page registered). They all fall through to the D11 `act`
 * grant class; this predicate decides which calls probe the page for a
 * sensitive field, not which grant class they need.
 */
export const runsPageCode = (toolName: string): boolean =>
  toolName === 'browser_evaluate' ||
  toolName === 'browser_run_code_unsafe' ||
  toolName === 'browser_webmcp_call';
/** A CSS selector that names more than one element: a call that cannot run must not ask for permission. */
export const ambiguousSelectorError = (matches: number): string =>
  `The selector matches ${String(matches)} elements. Use a snapshot ref or a selector that matches one element.`;

// Callers name the snapshot tool differently (the side panel prefixes `kilo_`), so the hint names none.
export const FRESH_SNAPSHOT_HINT =
  'Take a new page snapshot and use a ref from it, or pass a unique CSS selector.';

/** A ref no snapshot registered, or one whose element is gone: every backend answers it with this one error. */
export const STALE_REF_ERROR = `The element reference is stale or unknown. ${FRESH_SNAPSHOT_HINT}`;

const BROWSER_REF_PATTERN = /^(?:ref=)?(?:f\d+)?e\d+$/u;

/** Whether a target names a snapshot ref (`e12`, `ref=e12`, `f1e12`) rather than a CSS selector. */
export const looksLikeBrowserRef = (target: string): boolean =>
  BROWSER_REF_PATTERN.test(target.trim());

export const ORIGIN_CHANGED_ERROR =
  'The page redirected to a different origin than the one this navigation was approved for.';

/** Sensitive reasons, kept short and free of page content so they are safe to show a model. */
export const SENSITIVE_REASON = {
  cardFormSubmit: 'submitting a form with payment fields',
  download: 'downloading a file',
  fileUpload: 'uploading a file',
  frameUnverified: 'acting in a frame whose page could not be inspected',
  oauthConsent: 'acting on an OAuth consent page',
  oneTimeCode: 'typing a one-time code',
  password: 'typing a password',
  paymentField: 'typing into a payment field',
  script: 'a page script can reach a sensitive field',
  scriptUnverified: 'a page script could reach a field that could not be inspected',
  unknownField: 'typing into a field that could not be inspected',
} as const;

/** Matched against the canonical (decoded, lower-cased) path. */
const OAUTH_CONSENT_ROUTES: readonly { readonly host: string; readonly path: RegExp }[] = [
  { host: 'accounts.google.com', path: /^\/(?:o\/oauth2|signin\/oauth)/u },
  { host: 'appleid.apple.com', path: /^\/auth\/authorize/u },
  { host: 'auth.atlassian.com', path: /^\/(?:oauth\/)?authorize(?:\/|$)/u },
  { host: 'bitbucket.org', path: /^\/site\/oauth2\/authorize/u },
  { host: 'discord.com', path: /^\/oauth2\/authorize/u },
  { host: 'github.com', path: /^\/login\/(?:oauth\/authorize|device)/u },
  { host: 'gitlab.com', path: /^\/oauth\/authorize/u },
  { host: 'login.live.com', path: /^\/oauth20_authorize\.srf/u },
  // The tenant id comes first: `/<tenant>/oauth2/v2.0/authorize`.
  { host: 'login.microsoftonline.com', path: /\/oauth2/u },
  { host: 'slack.com', path: /^\/(?:oauth\/(?:v2\/)?|openid\/connect\/)authorize/u },
  { host: 'www.facebook.com', path: /^\/(?:v\d+(?:\.\d+)?\/)?dialog\/oauth/u },
];

const decodeAsciiPercentEscapes = (path: string): string =>
  path.replaceAll(/%([0-9A-Fa-f]{2})/g, (match, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return code <= 127 ? String.fromCodePoint(code) : match;
  });

const canonicalOAuthPath = (pathname: string): string => {
  let decoded = pathname;

  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = decodeAsciiPercentEscapes(pathname);
  }

  const resolved: string[] = [];

  for (const segment of decoded.replaceAll(/\/{2,}/g, '/').split('/')) {
    if (segment === '.') {
      // A current-directory segment adds nothing.
    } else if (segment === '..') {
      if (resolved.length > 1) {
        resolved.pop();
      }
    } else {
      resolved.push(segment);
    }
  }

  return resolved.join('/').toLowerCase();
};

/** True on an OAuth consent screen. */
export const isOAuthConsentUrl = (url: string | undefined): boolean => {
  if (url === undefined) {
    return false;
  }

  const parsed = parseUrl(url);

  if (parsed === undefined) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const path = canonicalOAuthPath(parsed.pathname);

  return OAUTH_CONSENT_ROUTES.some(route => host === route.host && route.path.test(path));
};

export interface BrowserSensitiveField {
  /** The element's role in the page, used only for the reason text. */
  readonly kind: 'one-time-code' | 'password' | 'payment';
}

/**
 * One form-field probe finding: the sensitive inputs (password, one-time
 * code, payment) and whether a submit control sits in a form holding payment
 * fields. The injected expression returns this shape; `kind` drives the
 * refusal reason.
 */
export interface BrowserSensitiveProbe {
  readonly fields: readonly BrowserSensitiveField[];
  readonly paymentFormSubmit: boolean;
}

const AUTOFILL_SENSITIVE_PREFIXES: readonly string[] = ['cc-'];
const ONE_TIME_CODE_AUTOCOMPLETE = 'one-time-code';

const autocompleteKind = (token: string): BrowserSensitiveField['kind'] | undefined => {
  if (token === ONE_TIME_CODE_AUTOCOMPLETE) {
    return 'one-time-code';
  }

  if (token === 'current-password' || token === 'new-password') {
    return 'password';
  }

  return AUTOFILL_SENSITIVE_PREFIXES.some(prefix => token.startsWith(prefix))
    ? 'payment'
    : undefined;
};

/** The input types a person types text into; a `show-password` checkbox or button is not one of them. */
const TEXT_ENTRY_INPUT_TYPES: ReadonlySet<string> = new Set([
  '',
  'email',
  'number',
  'search',
  'tel',
  'text',
  'url',
]);

/** A name or id that spells a password: `password`, `userPassword`, `login_passwd`, `pwd`. */
const PASSWORD_NAME_PATTERN = /passw(?:or)?d|passphrase|(?:^|[-_.])pwd(?:[-_.]|$)/u;

/**
 * Classifies a form control from its `type`/`autocomplete` attribute values.
 * Payment fields are `cc-*` autocomplete tokens or a `cc-*`/`card` name, which
 * is what real checkout forms that omit autocomplete expose. A password field
 * shown as text keeps its `current-password`/`new-password` token or its name.
 */
export const classifyFormField = (input: {
  readonly autocomplete?: string | undefined;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly type?: string | undefined;
}): BrowserSensitiveField['kind'] | undefined => {
  if (input.type?.toLowerCase() === 'password') {
    return 'password';
  }

  const tokens = (input.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/u)
    .filter(token => token !== '');

  for (const token of tokens) {
    const kind = autocompleteKind(token);

    if (kind !== undefined) {
      return kind;
    }
  }

  const name = (input.name ?? '').toLowerCase();

  if (/(?:^|[-_])(?:cc|card)(?:[-_]|$)/u.test(name) || name === 'cardnumber') {
    return 'payment';
  }

  return TEXT_ENTRY_INPUT_TYPES.has((input.type ?? '').toLowerCase()) &&
    [name, (input.id ?? '').toLowerCase()].some(value => PASSWORD_NAME_PATTERN.test(value))
    ? 'password'
    : undefined;
};

export const sensitiveReasonForField = (kind: BrowserSensitiveField['kind']): string => {
  switch (kind) {
    case 'one-time-code': {
      return SENSITIVE_REASON.oneTimeCode;
    }
    case 'password': {
      return SENSITIVE_REASON.password;
    }
    case 'payment': {
      return SENSITIVE_REASON.paymentField;
    }
  }
};

/** How long a step token, and the one file its need names, lives. */
export const STEP_TOKEN_TTL_MS = 60_000;

/** How many step-retry records are kept at once: only a token about to be redeemed can still read one. */
const STEP_TAB_LIMIT = 32;

/** What a step token binds: the tab, the element, the tool, and the exact arguments. */
export interface StepTokenBinding {
  readonly argumentHash: string;
  readonly element?: string | undefined;
  readonly origin: string;
  /** The agent session the approval belongs to: another session's token never applies. */
  readonly session: string;
  readonly tabId: number;
  readonly toolName: string;
}

/**
 * The one download a step's approval buys: the tab it was on and the url of the file it started.
 *
 * `page` covers any download of that page — a repeat that regenerates its link (`?click=2`) is the same file the
 * human approved. `exact` covers one url alone: it is what a refusal arms when the call's own requests named none of
 * the stopped files, so the file the step meant is unknown and only the file the browser named may pass.
 */
export type StepTokenNeed =
  | { readonly kind: 'exact'; readonly tabId: number; readonly url: string }
  | { readonly kind: 'page'; readonly tabId: number; readonly url: string };

export interface StepTokenIssue extends StepTokenBinding {
  /** The download this approval is for, when the step was refused for one: the call keeps that file alone. */
  readonly need?: StepTokenNeed | undefined;
  readonly reason: string;
}

/** What consuming a token answered: whether it named the call, the file its approval buys, and what it approved. */
export interface StepTokenTake {
  readonly need?: StepTokenNeed | undefined;
  readonly ok: boolean;
  /** The reason the token was issued for, so a caller can tell the step an approval buys from a download's file. */
  readonly reason?: string | undefined;
}

/** The call identity a step-retry record is filed under. */
export interface StepTokenStep {
  readonly argumentHash: string;
  readonly session: string;
  readonly toolName: string;
}

/** A `browser_tabs new` step's identity, including the tab it opened. */
export interface StepTokenStepInput extends StepTokenStep {
  readonly tabId: number;
}

/** The binding a download approval was issued under, restored for its retry. */
export interface StepApprovalBinding {
  readonly element?: string | undefined;
  readonly origin: string;
  readonly tabId: number;
}

export interface StepTokenStore {
  /** Burns every token and retry record a session still holds: an ended session's approvals must not outlive it. */
  readonly clearSession: (session: string) => void;
  /** Forgets the retry records of a closed tab: no call is left to redeem them on it. */
  readonly clearTab: (tabId: number) => void;
  /** Forgets one session's retry records for a tab, leaving other sessions' records on it intact. */
  readonly clearSessionTab: (session: string, tabId: number) => void;
  /** Issues a single-use token bound to one call; the clock is the store's, not the caller's. */
  readonly issue: (input: StepTokenIssue) => string;
  /** The tab a refused `browser_tabs new` step opened, while its token lifetime is live. */
  readonly peekStepTab: (step: StepTokenStep) => number | undefined;
  /** Takes the tab a refused `browser_tabs new` step opened, once: the repeat redeeming its token consumes it. */
  readonly takeStepTab: (step: StepTokenStep) => number | undefined;
  /** Remembers the tab a refused `browser_tabs new` step opened, for the one repeat its token buys. */
  readonly rememberStepTab: (step: StepTokenStepInput) => void;
  /** Remembers the binding a download token was issued under, for the one repeat its token buys. */
  readonly rememberApprovedBinding: (step: StepTokenStep, binding: StepApprovalBinding) => void;
  /** The binding a download approval for this step on this tab was issued under, while live. */
  readonly peekApprovedBinding: (
    step: StepTokenStep,
    tabId: number
  ) => StepApprovalBinding | undefined;
  /**
   * Consumes a token and answers what it carried. The need lives exactly as long as the token — a human may take
   * Minutes to approve — so it is never tied to a download record the browser's own pruning removes. The bindings are
   * the finite set of calls this token may legitimately name, so a caller can offer the one it recomputed beside the
   * one the token was issued under.
   */
  readonly take: (token: string, bindings: readonly StepTokenBinding[]) => StepTokenTake;
  readonly size: () => number;
}

/**
 * A stable, dependency-free hash of a tool call's arguments: object keys are
 * sorted, so `{a,b}` and `{b,a}` hash alike. The token binds the model's exact
 * arguments, so a retry with different values needs a fresh approval.
 */
const canonicalArgumentSchema = z.record(z.string(), z.unknown());

/**
 * The plain-object form of a `tools.call`'s arguments, the shape the gate's
 * preflight branches on; anything else (a scalar, an array, absent) is empty.
 */
export const parseToolArguments = (args: unknown): Record<string, unknown> => {
  const parsed = canonicalArgumentSchema.safeParse(args);

  return parsed.success ? parsed.data : {};
};

/**
 * The canonical text of a call's arguments:
 *
 * - An array is `[` + its items in order, each canonical, joined by `,` + `]`.
 * - A plain object is `{` + its keys sorted by UTF-16 code unit (`toSorted()`)
 *   written as `"key":value` joined by `,` + `}` — key order never matters.
 * - Every other value is `JSON.stringify(value) ?? 'null'`, so a string keeps
 *   its JSON quotes, `undefined` becomes `null`, and absent arguments hash as
 *   `null`.
 */
export const canonicalizeBrowserToolArguments = (args: unknown): string => {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) {
      return `[${value.map(item => canonical(item)).join(',')}]`;
    }

    const record = canonicalArgumentSchema.safeParse(value);

    if (!record.success) {
      return JSON.stringify(value) ?? 'null';
    }

    const keys = Object.keys(record.data).toSorted();

    return `{${keys
      .map(key => `${JSON.stringify(key)}:${canonical(record.data[key])}`)
      .join(',')}}`;
  };

  return canonical(args);
};

/**
 * The wire correlation hash of a call's arguments, which the CLI must
 * reproduce to read `step.argumentsHash`:
 *
 * The hash starts at `2_166_136_261` and walks the canonical text once per
 * UTF-16 index (`index < text.length`): at each index it XORs
 * `text.codePointAt(index) ?? 0` and multiplies by `16_777_619`. An astral
 * character therefore contributes its full code point at its first index and
 * its low surrogate at the second, which a plain code-unit fold would not. The
 * result is `hex:length`: the hash in unpadded lowercase hexadecimal, a colon,
 * and the canonical text's length counted in UTF-16 code units.
 */
export const hashBrowserToolArguments = (args: unknown): string => {
  const text = canonicalizeBrowserToolArguments(args);
  // FNV-1a in one 32-bit lane: this is the CLI-compatible wire correlation hash, not the token binding.
  // Decimal 2_166_136_261 and 16_777_619 are the standard 0x811C9DC5 offset basis and 0x01000193 prime.
  let hash = 2_166_136_261;

  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.codePointAt(index) ?? 0;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }

  return `${hash.toString(16)}:${String(text.length)}`;
};

/** SHA-256 round constants (first 32 bits of the fractional parts of the cube roots of the first 64 primes). */
const SHA256_ROUND_CONSTANTS = [
  1_116_352_408, 1_899_447_441, 3_049_323_471, 3_921_009_573, 961_987_163, 1_508_970_993,
  2_453_635_748, 2_870_763_221, 3_624_381_080, 310_598_401, 607_225_278, 1_426_881_987,
  1_925_078_388, 2_162_078_206, 2_614_888_103, 3_248_222_580, 3_835_390_401, 4_022_224_774,
  264_347_078, 604_807_628, 770_255_983, 1_249_150_122, 1_555_081_692, 1_996_064_986, 2_554_220_882,
  2_821_834_349, 2_952_996_808, 3_210_313_671, 3_336_571_891, 3_584_528_711, 113_926_993,
  338_241_895, 666_307_205, 773_529_912, 1_294_757_372, 1_396_182_291, 1_695_183_700, 1_986_661_051,
  2_177_026_350, 2_456_956_037, 2_730_485_921, 2_820_302_411, 3_259_730_800, 3_345_764_771,
  3_516_065_817, 3_600_352_804, 4_094_571_909, 275_423_344, 430_227_734, 506_948_616, 659_060_556,
  883_997_877, 958_139_571, 1_322_822_218, 1_537_002_063, 1_747_873_779, 1_955_562_222,
  2_024_104_815, 2_227_730_452, 2_361_852_424, 2_428_436_474, 2_756_734_187, 3_204_031_479,
  3_329_325_298,
] as const;

/** SHA-256 initial hash values (first 32 bits of the fractional parts of the square roots of the first 8 primes). */
const SHA256_INITIAL_STATE = [
  1_779_033_703, 3_144_134_277, 1_013_904_242, 2_773_480_762, 1_359_893_119, 2_600_822_924,
  528_734_635, 1_541_459_225,
] as const;

const rotateRight32 = (value: number, bits: number): number =>
  ((value >>> bits) | (value << (32 - bits))) >>> 0;

/**
 * SHA-256 over the UTF-8 bytes of a string, as 64 lowercase hexadecimal
 * characters. Computed synchronously so step binding never inserts an async
 * event-loop turn before the call's own guards are armed.
 */
const sha256Hex = (text: string): string => {
  const data = new TextEncoder().encode(text);
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const bitLength = data.length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 4_294_967_296));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const words = new Uint32Array(64);
  const state = new Uint32Array(SHA256_INITIAL_STATE);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15] ?? 0;
      const w2 = words[index - 2] ?? 0;
      const s0 = rotateRight32(w15, 7) ^ rotateRight32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotateRight32(w2, 17) ^ rotateRight32(w2, 19) ^ (w2 >>> 10);
      words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
    }

    let workA = state[0] ?? 0;
    let workB = state[1] ?? 0;
    let workC = state[2] ?? 0;
    let workD = state[3] ?? 0;
    let workE = state[4] ?? 0;
    let workF = state[5] ?? 0;
    let workG = state[6] ?? 0;
    let workH = state[7] ?? 0;

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight32(workE, 6) ^ rotateRight32(workE, 11) ^ rotateRight32(workE, 25);
      const ch = (workE & workF) ^ (~workE & workG);
      const temp1 =
        (workH + s1 + ch + (SHA256_ROUND_CONSTANTS[index] ?? 0) + (words[index] ?? 0)) >>> 0;
      const s0 = rotateRight32(workA, 2) ^ rotateRight32(workA, 13) ^ rotateRight32(workA, 22);
      const maj = (workA & workB) ^ (workA & workC) ^ (workB & workC);
      const temp2 = (s0 + maj) >>> 0;
      workH = workG;
      workG = workF;
      workF = workE;
      workE = (workD + temp1) >>> 0;
      workD = workC;
      workC = workB;
      workB = workA;
      workA = (temp1 + temp2) >>> 0;
    }

    state[0] = ((state[0] ?? 0) + workA) >>> 0;
    state[1] = ((state[1] ?? 0) + workB) >>> 0;
    state[2] = ((state[2] ?? 0) + workC) >>> 0;
    state[3] = ((state[3] ?? 0) + workD) >>> 0;
    state[4] = ((state[4] ?? 0) + workE) >>> 0;
    state[5] = ((state[5] ?? 0) + workF) >>> 0;
    state[6] = ((state[6] ?? 0) + workG) >>> 0;
    state[7] = ((state[7] ?? 0) + workH) >>> 0;
  }

  return Array.from(state, word => word.toString(16).padStart(8, '0')).join('');
};

/**
 * The argument digest a step token binds: SHA-256 over the UTF-8 canonical
 * text, as a 64-character lowercase hexadecimal digest. Distinct argument sets
 * with the same legacy correlation hash still need their own approval.
 */
export const hashStepTokenArguments = (args: unknown): string =>
  sha256Hex(canonicalizeBrowserToolArguments(args));

export const stepTokenBindingMatches = (
  stored: StepTokenBinding & { readonly expiresAt: number; readonly reason: string },
  binding: StepTokenBinding
): boolean =>
  stored.session === binding.session &&
  stored.tabId === binding.tabId &&
  stored.toolName === binding.toolName &&
  stored.argumentHash === binding.argumentHash &&
  (stored.element ?? '') === (binding.element ?? '') &&
  stored.origin === binding.origin;

/**
 * The session's sensitive approvals. A token is single use and lives 60 s;
 * an expired token is dropped on read so the store cannot grow without bound
 * after a session stops retrying.
 */
export const createStepTokenStore = ({
  now = Date.now,
  random = () => crypto.randomUUID(),
}: {
  readonly now?: () => number;
  readonly random?: () => string;
} = {}): StepTokenStore => {
  const tokens = new Map<
    string,
    StepTokenBinding & {
      readonly expiresAt: number;
      readonly need?: StepTokenNeed | undefined;
      readonly reason: string;
    }
  >();
  /** Retry metadata lives on the step-token clock and dies with its token lifetime, so the two never drift. */
  const stepTabs = new Map<
    string,
    { readonly expiresAt: number; readonly session: string; readonly tabId: number }
  >();
  const approvedBindings = new Map<
    string,
    { readonly binding: StepApprovalBinding; readonly expiresAt: number; readonly session: string }
  >();
  const stepKey = (step: StepTokenStep): string =>
    [step.session, step.toolName, step.argumentHash].join('|');
  const bindingKey = (step: StepTokenStep, tabId: number): string =>
    [step.session, step.toolName, step.argumentHash, String(tabId)].join('|');

  const prune = (): void => {
    const time = now();

    for (const [token, stored] of tokens) {
      if (stored.expiresAt <= time) {
        tokens.delete(token);
      }
    }

    for (const [key, entry] of stepTabs) {
      if (entry.expiresAt <= time) {
        stepTabs.delete(key);
      }
    }

    for (const [key, entry] of approvedBindings) {
      if (entry.expiresAt <= time) {
        approvedBindings.delete(key);
      }
    }
  };

  const bound = <Value>(map: Map<string, Value>): void => {
    while (map.size > STEP_TAB_LIMIT) {
      const oldest = map.keys().next().value;

      if (oldest === undefined) {
        break;
      }

      map.delete(oldest);
    }
  };

  const take: StepTokenStore['take'] = (token, bindings) => {
    prune();

    const stored = tokens.get(token);

    if (stored === undefined) {
      return { ok: false };
    }

    // A token is single use: unless one of the named bindings matches, it is burnt and gone. A replay presenting it
    // Again can therefore never probe for a valid binding.
    tokens.delete(token);

    if (!bindings.some(binding => stepTokenBindingMatches(stored, binding))) {
      return { ok: false };
    }

    return {
      ok: true,
      reason: stored.reason,
      ...(stored.need === undefined ? {} : { need: stored.need }),
    };
  };

  return {
    clearSession: session => {
      for (const [token, stored] of tokens) {
        if (stored.session === session) {
          tokens.delete(token);
        }
      }

      for (const [key, entry] of stepTabs) {
        if (entry.session === session) {
          stepTabs.delete(key);
        }
      }

      for (const [key, entry] of approvedBindings) {
        if (entry.session === session) {
          approvedBindings.delete(key);
        }
      }
    },
    clearSessionTab: (session, tabId) => {
      for (const [key, entry] of stepTabs) {
        if (entry.session === session && entry.tabId === tabId) {
          stepTabs.delete(key);
        }
      }

      for (const [key, entry] of approvedBindings) {
        if (entry.session === session && entry.binding.tabId === tabId) {
          approvedBindings.delete(key);
        }
      }
    },
    clearTab: tabId => {
      prune();

      for (const [key, entry] of stepTabs) {
        if (entry.tabId === tabId) {
          stepTabs.delete(key);
        }
      }

      for (const [key, entry] of approvedBindings) {
        if (entry.binding.tabId === tabId) {
          approvedBindings.delete(key);
        }
      }
    },
    issue: input => {
      prune();

      const token = random();

      tokens.set(token, {
        argumentHash: input.argumentHash,
        element: input.element,
        expiresAt: now() + STEP_TOKEN_TTL_MS,
        origin: input.origin,
        reason: input.reason,
        session: input.session,
        tabId: input.tabId,
        toolName: input.toolName,
        ...(input.need === undefined ? {} : { need: input.need }),
      });

      return token;
    },
    peekApprovedBinding: (step, tabId) => {
      prune();

      return approvedBindings.get(bindingKey(step, tabId))?.binding;
    },
    peekStepTab: step => {
      prune();

      return stepTabs.get(stepKey(step))?.tabId;
    },
    rememberApprovedBinding: (step, binding) => {
      prune();
      approvedBindings.set(bindingKey(step, binding.tabId), {
        binding,
        expiresAt: now() + STEP_TOKEN_TTL_MS,
        session: step.session,
      });
      bound(approvedBindings);
    },
    rememberStepTab: step => {
      if (step.toolName !== 'browser_tabs') {
        return;
      }

      prune();
      stepTabs.set(stepKey(step), {
        expiresAt: now() + STEP_TOKEN_TTL_MS,
        session: step.session,
        tabId: step.tabId,
      });
      bound(stepTabs);
    },
    size: () => {
      prune();

      return tokens.size;
    },
    take,
    takeStepTab: step => {
      prune();

      const key = stepKey(step);
      const tabId = stepTabs.get(key)?.tabId;

      stepTabs.delete(key);

      return tabId;
    },
  };
};

/** Replaces a sensitive field's value wherever it leaked into tool text. */
export const MASKED_VALUE = '[masked]';

const escapeRegExp = (value: string): string =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/**
 * Builds one reusable masker for a set of values: the sorted, alternated
 * pattern is compiled once and can be applied to every field of a snapshot.
 */
export const createSensitiveValueMasker = (
  values: readonly string[]
): ((text: string) => string) => {
  const sortedValues = values
    .filter(value => value !== '')
    .toSorted((left, right) => right.length - left.length);

  if (sortedValues.length === 0) {
    return text => text;
  }

  const pattern = new RegExp(sortedValues.map(value => escapeRegExp(value)).join('|'), 'g');

  return text => {
    if (text === '') {
      return text;
    }

    return text
      .split(MASKED_VALUE)
      .map(segment => segment.replace(pattern, MASKED_VALUE))
      .join(MASKED_VALUE);
  };
};

/**
 * Masks one snapshot line's name. The rendered name drops its double quotes, so the raw name is masked first and then
 * the quote-stripped form: either spelling can carry a sensitive value.
 */
export const maskSnapshotLineName = (
  line: Pick<AgentSnapshotLine, 'name' | 'textLeaf'>,
  mask: (text: string) => string
): string => {
  const masked = mask(line.name);

  return line.textLeaf === true ? masked : mask(masked.replaceAll('"', ''));
};

export const maskSensitiveValues = (text: string, values: readonly string[]): string => {
  if (text === '') {
    return text;
  }

  return createSensitiveValueMasker(values)(text);
};

/** The snapshot line shape the masking and hidden-text filters touch. */
export interface AgentSnapshotLine {
  /** Rendered verbatim after the ref, e.g. `[origin withheld: https://example.com]`. */
  readonly attributes?: string;
  readonly depth: number;
  readonly name: string;
  readonly ref?: string;
  readonly role: string;
  readonly textLeaf?: boolean;
}

/**
 * Turns one snapshot line into the agent's view of it: a password/payment
 * field's accessible name becomes `[masked]`, and a text leaf whose exact text
 * the page hid is dropped. Returns `undefined` when the line must disappear.
 */
export const applyAgentSnapshotLine = (
  line: AgentSnapshotLine,
  options: {
    readonly hiddenText: ReadonlySet<string>;
    readonly sensitiveValues: ReadonlySet<string>;
  }
): AgentSnapshotLine | undefined => {
  if (line.textLeaf === true) {
    if (options.hiddenText.has(line.name.trim())) {
      return undefined;
    }

    return options.sensitiveValues.has(line.name.trim()) ? { ...line, name: MASKED_VALUE } : line;
  }

  // A hidden element's own accessible name is hidden text too.
  if (line.name !== '' && options.hiddenText.has(line.name.trim())) {
    return undefined;
  }

  if (options.sensitiveValues.has(line.name.trim())) {
    return { ...line, name: MASKED_VALUE };
  }

  return line;
};
