import {
  characterCut,
  sessionLiveChangesSchema,
  sessionLiveFailureSchema,
  sessionLivePlanSchema,
} from '@kilocode/session-ingest-contracts/session-live-summary';
import { z } from 'zod';
import {
  isCredentialKeyName,
  PROVIDER_TOKEN_PATTERN_SOURCES,
  splitCredentialKeyTokens,
} from './credential-keys';

export const BRIEFING_MAX_SESSIONS = 32;
export const BRIEFING_MAX_SOURCES = 256;
export const BRIEFING_MAX_SOURCES_PER_SESSION = 32;
// The schema's character cap for a title. `z.string().max(...)` counts UTF-16 code
// units, so this bound is a code-unit count rather than a byte one. The byte cut is
// the constant below.
export const BRIEFING_MAX_TITLE_LENGTH = 160;
// The title's UTF-8 byte budget for screening. It derives from the schema's character
// bound: a screened title is later validated against that bound, so the byte cut must
// never be the looser of the two.
export const BRIEFING_MAX_TITLE_BYTES = BRIEFING_MAX_TITLE_LENGTH;
export const BRIEFING_MAX_URL_LENGTH = 2048;
export const BRIEFING_MAX_EXCERPT_BYTES = 1024;
export const BRIEFING_MAX_SNAPSHOT_BYTES = 48 * 1024;
export const BRIEFING_MAX_DURATION_SECONDS = 600;

/**
 * An amount of money in microdollars, one millionth of a US dollar. Every producer of these
 * fields sums a bigint cost column or rounds with `Math.ceil`, so a fraction is not a value
 * this contract can receive.
 */
const microdollarsSchema = z.number().int();
/** A briefing generation duration in whole seconds, from 1 through the shared ceiling. */
export const briefingMaxDurationSecondsSchema = z
  .number()
  .int()
  .min(1)
  .max(BRIEFING_MAX_DURATION_SECONDS);

export const briefingContextSchema = z.object({
  id: z.string(),
  organizationId: z.string().nullable(),
  name: z.string(),
});
/**
 * The structured session facts a captured artifact carries. Each member is absent
 * when capture did not observe it, so a client renders only what exists.
 */
export const briefingSourceMetadataSchema = z.object({
  plan: sessionLivePlanSchema.optional(),
  changes: sessionLiveChangesSchema.optional(),
  failure: sessionLiveFailureSchema.optional(),
});
export const briefingSourceSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  kind: z.enum(['activity', 'pull_request', 'blocker', 'artifact']),
  title: z.string().max(BRIEFING_MAX_TITLE_LENGTH).optional(),
  url: z.string().max(BRIEFING_MAX_URL_LENGTH),
  occurredAt: z.string().datetime(),
  excerpt: z
    .string()
    .refine(
      value => briefingUtf8End(value, BRIEFING_MAX_EXCERPT_BYTES) === value.length,
      'Excerpt exceeds UTF-8 byte limit'
    )
    .optional(),
  metadata: briefingSourceMetadataSchema.optional(),
});
export const briefingSummaryErrorSchema = z.enum([
  'model_pricing_unavailable',
  'invalid_model_pricing',
  'input_too_large',
  'spend_limit_too_low',
  'model_not_allowed',
  'balance_unavailable',
  'permission_unavailable',
  'gateway_declined',
  'invalid_summary',
  'time_limit',
  'not_admitted',
  'generation_failed',
]);
/**
 * The canonical briefing summary status vocabulary. The schema and every
 * in-progress/terminal classification derive from this list so a new status
 * cannot drift between the contract and mobile polling.
 */
export const BRIEFING_SUMMARY_STATUSES = [
  'disabled',
  'pending',
  'running',
  'ready',
  'failed',
  'unavailable',
] as const;
export type BriefingSummaryStatusValue = (typeof BRIEFING_SUMMARY_STATUSES)[number];
export const BRIEFING_SUMMARY_IN_PROGRESS_STATUSES = [
  'pending',
  'running',
] as const satisfies readonly BriefingSummaryStatusValue[];
export const BRIEFING_SUMMARY_TERMINAL_STATUSES: readonly BriefingSummaryStatusValue[] =
  BRIEFING_SUMMARY_STATUSES.filter(
    status => !(BRIEFING_SUMMARY_IN_PROGRESS_STATUSES as readonly string[]).includes(status)
  );
export function isBriefingSummaryInProgress(status: string | null | undefined): boolean {
  return (BRIEFING_SUMMARY_IN_PROGRESS_STATUSES as readonly (string | null | undefined)[]).includes(
    status
  );
}
export function isBriefingSummaryTerminal(status: string | null | undefined): boolean {
  return (BRIEFING_SUMMARY_TERMINAL_STATUSES as readonly (string | null | undefined)[]).includes(
    status
  );
}
export const briefingSummarySchema = z.object({
  status: z.enum(BRIEFING_SUMMARY_STATUSES),
  text: z.string().nullable(),
  model: z.string().nullable(),
  costMicrodollars: microdollarsSchema,
  chargeStatus: z.enum(['pending', 'settled']),
  estimatedCostMicrodollars: microdollarsSchema.nullable(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  error: briefingSummaryErrorSchema.nullable(),
});
/** The narrow summary status projection polled while a briefing summary is generating. */
export const briefingSummaryStatusSchema = briefingSummarySchema.pick({ status: true });
export const briefingScorecardSchema = z.object({
  sessions: z.number(),
  pullRequests: z.number(),
  blockers: z.number(),
});
export const briefingCoverageSchema = z.object({
  activity: z.literal('partial'),
  blockers: z.literal('partial'),
  pullRequests: z.literal('partial'),
});
export const briefingReportSchema = z.object({
  id: z.string(),
  createdAt: z.string().datetime(),
  capturedAt: z.string().datetime(),
  truncated: z.boolean(),
  timezone: z.string(),
  context: briefingContextSchema,
  localDate: z.string(),
  nightStartAt: z.string().datetime(),
  cutoffAt: z.string().datetime(),
  morningEndAt: z.string().datetime(),
  publishedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
  readAt: z.string().datetime().nullable(),
  dismissedAt: z.string().datetime().nullable(),
  scorecard: briefingScorecardSchema,
  coverage: briefingCoverageSchema,
  sessions: z
    .array(
      z.object({
        sessionId: z.string(),
        title: z.string().max(BRIEFING_MAX_TITLE_LENGTH).optional(),
        url: z.string().max(BRIEFING_MAX_URL_LENGTH),
        status: z.string().nullable(),
        sources: z.array(briefingSourceSchema).max(BRIEFING_MAX_SOURCES_PER_SESSION),
      })
    )
    .max(BRIEFING_MAX_SESSIONS),
  sources: z.array(briefingSourceSchema).max(BRIEFING_MAX_SOURCES),
  summary: briefingSummarySchema,
  expiresAt: z.string().datetime(),
});
/**
 * The narrow projection returned by `agentBriefing.list`: enough to render
 * list rows, the home card, and period labels, without the nested session and
 * source evidence fetched by `agentBriefing.get`.
 */
export const briefingListItemSchema = briefingReportSchema.pick({
  id: true,
  createdAt: true,
  capturedAt: true,
  timezone: true,
  context: true,
  localDate: true,
  nightStartAt: true,
  cutoffAt: true,
  morningEndAt: true,
  publishedAt: true,
  dismissedAt: true,
  scorecard: true,
  summary: true,
  expiresAt: true,
});
export const briefingEstimateSchema = z.object({
  model: z.string(),
  estimatedCostMicrodollars: microdollarsSchema,
  maximumCostMicrodollars: microdollarsSchema,
  maxDurationSeconds: briefingMaxDurationSecondsSchema,
  estimateToken: z.string(),
  canGenerate: z.boolean(),
  unavailableReason: briefingSummaryErrorSchema.nullable(),
});
export const briefingContextPreferencesSchema = z.object({
  context: briefingContextSchema,
  enabled: z.boolean(),
  model: z.string(),
  maxDurationSeconds: briefingMaxDurationSecondsSchema,
  maxSpendMicrodollars: microdollarsSchema,
});
export const BRIEFING_WALL_CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Whether the runtime can format an instant in this IANA time zone. Client and
 * server share this check so a schedule the device accepts is one the server
 * accepts too.
 */
export function isBriefingTimezoneValid(timezone: string): boolean {
  if (timezone.length === 0 || timezone.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

export const briefingTimezoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(isBriefingTimezoneValid, 'Invalid timezone');
export const briefingWallClockSchema = z.string().regex(BRIEFING_WALL_CLOCK_RE);

/** The first reason a schedule's three wall-clock times cannot be saved. */
export type BriefingTimeRefusal = 'format' | 'emptyNight' | 'emptyMorning' | 'fullDay';

export type BriefingScheduleTimes = {
  nightStart: string;
  morningStart: string;
  morningEnd: string;
};

/**
 * The night runs from `nightStart` to `morningStart` and the morning from
 * `morningStart` to `morningEnd`, so the two periods must both be non-empty and
 * together cover less than a full day. Each refusal names the one window the
 * person has to change, and the first refusal found is the one reported.
 */
export function briefingTimesRefusal({
  nightStart,
  morningStart,
  morningEnd,
}: BriefingScheduleTimes): BriefingTimeRefusal | null {
  if (![nightStart, morningStart, morningEnd].every(time => BRIEFING_WALL_CLOCK_RE.test(time))) {
    return 'format';
  }
  if (nightStart === morningStart) {
    return 'emptyNight';
  }
  if (morningStart === morningEnd) {
    return 'emptyMorning';
  }
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const night = minutes(nightStart);
  const morning = minutes(morningStart);
  const end = minutes(morningEnd);
  return ((morning - night + 1440) % 1440) + ((end - morning + 1440) % 1440) >= 1440
    ? 'fullDay'
    : null;
}

export const briefingPreferencesSchema = z.object({
  timezone: z.string(),
  nightStart: z.string(),
  morningStart: z.string(),
  morningEnd: z.string(),
  language: z.string(),
  notificationsEnabled: z.boolean(),
  defaultModel: z.string(),
  contexts: z.array(briefingContextPreferencesSchema),
});
export type BriefingContext = z.infer<typeof briefingContextSchema>;
export type BriefingSource = z.infer<typeof briefingSourceSchema>;
export type BriefingSourceMetadata = z.infer<typeof briefingSourceMetadataSchema>;
export type BriefingSummary = z.infer<typeof briefingSummarySchema>;
export type BriefingSummaryStatus = z.infer<typeof briefingSummaryStatusSchema>;
export type BriefingScorecard = z.infer<typeof briefingScorecardSchema>;
export type BriefingCoverage = z.infer<typeof briefingCoverageSchema>;
export type BriefingReport = z.infer<typeof briefingReportSchema>;
export type BriefingListItem = z.infer<typeof briefingListItemSchema>;
export type BriefingEstimate = z.infer<typeof briefingEstimateSchema>;
export type BriefingPreferences = z.infer<typeof briefingPreferencesSchema>;
export type BriefingContextPreferences = z.infer<typeof briefingContextPreferencesSchema>;
export const DEFAULT_BRIEFING_SCHEDULE = {
  nightStart: '22:00',
  morningStart: '08:00',
  morningEnd: '12:00',
} as const;
export const DEFAULT_BRIEFING_MAX_DURATION_SECONDS = BRIEFING_MAX_DURATION_SECONDS;
export const DEFAULT_BRIEFING_MAX_SPEND_MICRODOLLARS = 2_000_000;
export function briefingHasActivity(scorecard: BriefingScorecard): boolean {
  return scorecard.sessions > 0;
}
/**
 * Persisted snapshot facts may carry only the scorecard sessions count. The activity
 * decision derives its session contract from `briefingScorecardSchema` so the dispatch
 * gate and the briefing report contract cannot drift apart.
 */
export const briefingActiveFactsSchema = z.object({
  scorecard: z.object({
    sessions: briefingScorecardSchema.shape.sessions.int().positive(),
  }),
});
export function briefingFactsHaveActivity(facts: unknown): boolean {
  return briefingActiveFactsSchema.safeParse(facts).success;
}
export function isBriefingVisible(
  report: Pick<BriefingListItem, 'publishedAt' | 'dismissedAt' | 'expiresAt' | 'scorecard'>,
  now = Date.now()
): boolean {
  return (
    report.publishedAt !== null &&
    report.dismissedAt === null &&
    Date.parse(report.publishedAt) <= now &&
    Date.parse(report.expiresAt) > now &&
    briefingHasActivity(report.scorecard)
  );
}
// A block whose end marker is missing (a truncated paste) runs to the end of the text.
// The label also covers `PGP PRIVATE KEY BLOCK`.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN[^-\n]{0,64}PRIVATE KEY[^-\n]{0,64}-----[\s\S]*?(?:-----END[^-\n]{0,64}PRIVATE KEY[^-\n]{0,64}-----|$)/g;
// A key marker that is left once whole blocks are replaced, such as the tail of a block.
const PRIVATE_KEY_MARKER = /-----(?:BEGIN|END)[^-\n]{0,64}PRIVATE KEY/;
const BEARER_VALUE = /\bbearer\s+[^\s,;"}]+/gi;
// A key name and its assignment separator. Key names are scanned on their own, apart
// from the value they assign. `(?![=>])` keeps comparison operators and arrows from
// being read as an assignment, and a quote between the name and the separator belongs
// to a quoted key, bare or escaped (`{"password":`, `{\"password\":`). The lookbehind
// starts each match at the start of a name, so a name of any length is read whole and
// the scan stays linear.
const CREDENTIAL_KEY = new RegExp(
  String.raw`(?<![\w$.-])([\w$.-]+)\\?["']?\s*(?::=|[:=])(?![=>])\s*`,
  'g'
);
// The header of a YAML block scalar (`password: |`), whose value is the indented lines
// that follow it. Tags and anchors may precede the indicator.
const YAML_BLOCK_HEADER = /^(?:[!&]\S*[ \t]+)*[|>][-+0-9]{0,2}[ \t]*(?:#[^\n]*)?(?=\r?\n)/;
// The value a scanned key assigns, at the position the key ended. A quoted value may
// escape a quote with a backslash, and it ends on its line. A shell command that
// embeds JSON escapes the quotes themselves (`{\"password\":\"...\"}`), so a value may
// also open and close with an escaped quote, which then has to end at a boundary
// outside the quoted string. An unquoted value never starts on a quote and stops only
// at whitespace, a quote, a list separator, or the `&` that starts a following pair,
// so one pair never swallows the next (`user=bob&password=...`). Every other
// punctuation character stays inside the value, so a value containing one is still
// replaced as a whole.
const QUOTED_VALUE =
  String.raw`"(?:[^"\\\n]|\\.)*"` +
  '|' +
  String.raw`\\"[^"\\\n]*\\"(?=[\s,;:.!?})\]]|$)` +
  '|' +
  String.raw`'(?:[^'\\\n]|\\.)*'` +
  '|' +
  String.raw`\\'[^'\\\n]*\\'(?=[\s,;:.!?})\]]|$)`;
const ASSIGNMENT_VALUE = new RegExp(
  String.raw`^(?:` + QUOTED_VALUE + String.raw`|(?!\\?["'])[^\s,;"'&]+)`
);
// A header value carries an authentication scheme together with its payload, so an
// unquoted value may also span whitespace there. Closing brackets stay outside it to
// keep surrounding structure intact.
const HEADER_VALUE = new RegExp(
  String.raw`^(?:` + QUOTED_VALUE + String.raw`|(?!\\?["'])[^\n,;"'&\]})]+)`
);
// A command-line flag that names a credential carries its value in the following
// whitespace-separated argument, which no assignment separator marks. The capture
// groups are: the leading boundary, the flag, the gap, and the value.
const CREDENTIAL_FLAG_SOURCE =
  String.raw`(^|\s)(--?[A-Za-z][\w-]*)(\s+)(` + QUOTED_VALUE + String.raw`|(?!\\?["'])[^\s,;"'&]+)`;
// Credential value shapes that carry no key name of their own. An opaque run is 48
// characters or more, or 32 or more when it mixes letters with digits, so file paths,
// words, and short identifiers in evidence survive.
const CREDENTIAL_VALUE_SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(PROVIDER_TOKEN_PATTERN_SOURCES.awsAccessKeyId, 'g'), '[redacted credential]'],
  [new RegExp(PROVIDER_TOKEN_PATTERN_SOURCES.googleApiKey, 'g'), '[redacted credential]'],
  ...Object.entries(PROVIDER_TOKEN_PATTERN_SOURCES)
    .filter(([name]) => name !== 'awsAccessKeyId' && name !== 'googleApiKey')
    .map(([, source]): readonly [RegExp, string] => [new RegExp(source, 'g'), '[redacted token]']),
  [/\b(?:sk-|ghp_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]+/g, '[redacted token]'],
  [/\b[A-Za-z0-9_-]{48,}\b/g, '[redacted value]'],
  [/\b(?=[A-Za-z0-9_]*[0-9])(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/g, '[redacted value]'],
];
const EMAIL_ADDRESS = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g;
const URL_QUERY = /(https?:\/\/[^\s?]+)\?[^\s]+/g;
// The userinfo of a URI of any scheme. An earlier pass may already have replaced part of
// it with a placeholder, which contains a space.
const URI_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)(?:\[redacted [a-z]+\]|[^\s/?#"'<>])+@/gi;
// Userinfo whose password holds an unescaped `/`, `?` or `#`, so its end is ambiguous. A
// numeric port is not a password.
const UNRESOLVED_URI_USERINFO = /:\/\/[^\s/?#@:]*:(?!\d+(?:[/?#\s]|$))[^\s"'<>]*@/;
const REDACTION_PLACEHOLDER = /^\s*["']?\[redacted/;
const REDACTED_CREDENTIAL = '[redacted credential]';
// A token that continues a credential past the value screening replaces is treated as
// credential material only when it looks like an encoded secret rather than prose or an
// identifier: 20 characters or more that mix letters with digits, 32 characters or more
// in any mix, or 10 or more that mix letters with digits and carry an encoding character.
// The comparison stops at an assignment, so a following pair is classified on its own
// key name.
const RESIDUAL_OPAQUE_TOKEN = new RegExp(
  String.raw`^(?:` +
    String.raw`(?=[A-Za-z0-9+/=_-]{20,}$)(?=[A-Za-z0-9+/=_-]*[0-9])(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]+` +
    String.raw`|[A-Za-z0-9+/=_-]{32,}` +
    String.raw`|(?=[A-Za-z0-9+/=_-]{10,}$)(?=.*[+/])(?=[A-Za-z0-9+/=_-]*[0-9])(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]+` +
    String.raw`)$`
);

function lineIndent(text: string, lineStart: number): number {
  let end = lineStart;
  while (text[end] === ' ' || text[end] === '\t') end += 1;
  return end - lineStart;
}

/**
 * The end of the last line after `from` that is indented deeper than the line holding
 * `keyStart`, or `from` when the next line is not. Blank lines do not end the run.
 */
function indentedBlockEnd(text: string, keyStart: number, from: number): number {
  const indent = lineIndent(text, text.lastIndexOf('\n', keyStart) + 1);
  let end = from;
  let newline = text.indexOf('\n', from);
  while (newline !== -1) {
    const lineStart = newline + 1;
    newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const depth = lineIndent(text, lineStart);
    if (text.slice(lineStart + depth, lineEnd).trim() === '') continue;
    if (depth <= indent) break;
    end = lineEnd;
  }
  return end;
}

/**
 * The value that screening replaces for a credential key at `from`. A YAML block scalar
 * includes its indented lines. An authorization header carries an authentication scheme
 * and its payload as one value, so it may span whitespace.
 */
function credentialValue(
  name: string,
  text: string,
  keyStart: number,
  from: number
): string | undefined {
  const block = YAML_BLOCK_HEADER.exec(text.slice(from))?.[0];
  if (block !== undefined) {
    return text.slice(from, indentedBlockEnd(text, keyStart, from + block.length));
  }
  const pattern = splitCredentialKeyTokens(name).includes('authorization')
    ? HEADER_VALUE
    : ASSIGNMENT_VALUE;
  return pattern.exec(text.slice(from))?.[0];
}

/**
 * Every credential assignment in the text, in ascending order: the key's start, the
 * position its value begins at, and the value itself, which is absent when nothing
 * resolvable follows the key. Detection and replacement both consume this one walk, so
 * the definition of a credential site exists once.
 */
function credentialAssignmentSites(
  text: string
): Array<{ start: number; valueStart: number; value: string | undefined }> {
  const sites: Array<{ start: number; valueStart: number; value: string | undefined }> = [];
  for (const match of text.matchAll(CREDENTIAL_KEY)) {
    const run = match[1] ?? '';
    // Leading digits, dots and dashes (`--password=`) are not part of the name.
    const name = run.replace(/^[^A-Za-z_$]+/, '');
    if (!name || !isCredentialKeyName(name)) continue;
    const start = match.index + run.length - name.length;
    const valueStart = match.index + match[0].length;
    sites.push({ start, valueStart, value: credentialValue(name, text, start, valueStart) });
  }
  return sites;
}

/**
 * Every credential flag in the text, with the position and text of the value it carries.
 * A flag that does not name a credential is not consumed, so a credential flag that
 * follows it is examined on its own. A site is never a redaction placeholder.
 */
function credentialFlagSites(text: string): Array<{ valueStart: number; value: string }> {
  const pattern = new RegExp(CREDENTIAL_FLAG_SOURCE, 'g');
  const sites: Array<{ valueStart: number; value: string }> = [];
  let searchFrom = 0;
  for (;;) {
    pattern.lastIndex = searchFrom;
    const match = pattern.exec(text);
    if (!match) return sites;
    const flag = match[2] ?? '';
    const value = match[4] ?? '';
    const valueStart = match.index + match[0].length - value.length;
    searchFrom = Math.max(valueStart - 1, match.index + 1);
    if (!isCredentialKeyName(flag.replace(/^-+/, ''))) continue;
    if (REDACTION_PLACEHOLDER.test(value)) continue;
    sites.push({ valueStart, value });
  }
}

/**
 * True when screening leaves credential material in an excerpt: a value it cannot
 * resolve, or an opaque token that continues a credential past the value it replaces.
 */
function briefingExcerptCarriesCredential(text: string): boolean {
  const tailAfter = (from: number): string | undefined => {
    const tail = (text.slice(from).split('\n')[0] ?? '').trim();
    return tail.length === 0 ? undefined : tail;
  };
  const isOpaque = (tail: string): boolean =>
    RESIDUAL_OPAQUE_TOKEN.test((tail.split(/\s+/)[0] ?? '').split('=')[0] ?? '');
  if (PRIVATE_KEY_MARKER.test(text.replace(PRIVATE_KEY_BLOCK, ''))) return true;
  if (UNRESOLVED_URI_USERINFO.test(text.replace(URI_USERINFO, '$1'))) return true;
  for (const { start, valueStart, value } of credentialAssignmentSites(text)) {
    const valueEnd = valueStart + (value?.length ?? 0);
    const tail = tailAfter(valueEnd);
    if (tail !== undefined && (value === undefined || isOpaque(tail))) return true;
    // A plain YAML value may continue on deeper-indented lines.
    const continuation = text.slice(valueEnd, indentedBlockEnd(text, start, valueEnd));
    if (
      continuation
        .split('\n')
        .slice(1)
        .some(line => isOpaque(line.trim()))
    )
      return true;
  }
  for (const { valueStart, value } of credentialFlagSites(text)) {
    const tail = tailAfter(valueStart + value.length);
    if (tail !== undefined && isOpaque(tail)) return true;
  }
  return false;
}

/** Replaces ordered spans, skipping any that start inside an earlier span. */
function replaceSpans(
  text: string,
  spans: ReadonlyArray<{ start: number; length: number }>
): string {
  const pieces: string[] = [];
  let cursor = 0;
  for (const { start, length } of spans) {
    if (start < cursor) continue;
    pieces.push(text.slice(cursor, start), REDACTED_CREDENTIAL);
    cursor = start + length;
  }
  if (pieces.length === 0) return text;
  pieces.push(text.slice(cursor));
  return pieces.join('');
}

/** Replaces the value of every credential flag. */
function redactCredentialFlags(text: string): string {
  const spans: Array<{ start: number; length: number }> = [];
  for (const { valueStart, value } of credentialFlagSites(text)) {
    spans.push({ start: valueStart, length: value.length });
  }
  return replaceSpans(text, spans);
}

/** Replaces the value of every credential assignment. */
function redactCredentialAssignments(text: string): string {
  const spans: Array<{ start: number; length: number }> = [];
  for (const { start, valueStart, value } of credentialAssignmentSites(text)) {
    if (!value || REDACTION_PLACEHOLDER.test(value)) continue;
    spans.push({ start, length: valueStart + value.length - start });
  }
  return replaceSpans(text, spans);
}

export function redactBriefingExcerpt(
  value: string,
  maxBytes = BRIEFING_MAX_EXCERPT_BYTES
): string {
  let redacted = value
    .replace(PRIVATE_KEY_BLOCK, '[redacted key]')
    .replace(BEARER_VALUE, REDACTED_CREDENTIAL);
  redacted = redactCredentialAssignments(redactCredentialFlags(redacted));
  redacted = redacted.replace(URI_USERINFO, '$1[redacted]@');
  for (const [shape, replacement] of CREDENTIAL_VALUE_SHAPES) {
    redacted = redacted.replace(shape, replacement);
  }
  redacted = redacted.replace(EMAIL_ADDRESS, '[redacted email]').replace(URL_QUERY, '$1');
  return truncateBriefingUtf8(redacted, maxBytes);
}

/**
 * Excerpt evidence for a prompt sent beyond Kilo. Returns the screened text, or
 * `undefined` when screening still finds credential material, so the caller
 * withholds the field instead of sending it.
 */
export function redactBriefingExcerptOrDrop(
  value: string,
  maxBytes = BRIEFING_MAX_EXCERPT_BYTES
): string | undefined {
  const redacted = redactBriefingExcerpt(value, maxBytes);
  return briefingExcerptCarriesCredential(value) ? undefined : redacted;
}

/**
 * A title for a session or a source. When screening cannot clear a title, or the
 * UTF-8 cut leaves nothing, the title is absent, and the client shows the row's
 * kind label instead of a server-composed one.
 */
export function redactBriefingTitle(
  value: string,
  maxBytes = BRIEFING_MAX_TITLE_BYTES
): string | undefined {
  const title = redactBriefingExcerptOrDrop(value, maxBytes);
  return title === undefined || title === '' ? undefined : title;
}

export function truncateBriefingUtf8(value: string, maxBytes: number): string {
  const end = briefingUtf8End(value, maxBytes);
  return end === value.length ? value : value.slice(0, end);
}

/**
 * The end of the longest prefix of `value` that fits in `maxBytes` UTF-8 bytes,
 * on a character boundary. The byte walk counts every code point exactly, so the
 * byte-feasible end may fall inside one character: a joiner sequence, a flag, a
 * skin-tone or keycap modifier, or a combining mark. The cut then backs up to the
 * character boundary at or before that end, so a capped excerpt never ends inside
 * a drawn character. A value that fits entirely keeps its own length.
 */
function briefingUtf8End(value: string, maxBytes: number): number {
  let bytes = 0;
  let end = 0;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    const next = value.charCodeAt(end + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const width = pair ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += pair ? 2 : 1;
  }
  return end === value.length ? end : characterCut(value, end);
}
