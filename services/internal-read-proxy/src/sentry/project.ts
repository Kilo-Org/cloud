import { SentryTagKeySchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactSensitive } from '../upstream';

// For free text, the primary boundary is Sentry's `sendDefaultPii: false` and server-side data
// scrubbers. This projection drops structured request/user/contexts and source context, and
// scrubs known credentials, IPs, emails, and cookies as defense in depth.
const Email =
  /(?<![\p{L}\p{N}\p{M}._%+-])[\p{L}\p{N}\p{M}._%+-]+(?:@|%40)[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/gu;
const CookieHeader = /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi;
const CredentialHeader = /\b(?:x-api-key|x-auth-token)[ \t]*[:=][^\r\n;]*/gi;
const AuthorizationHeader = /\bauthorization[ \t]*:[^\r\n]+/gi;

function quotedValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first !== '[' && first !== '"' && first !== "'") return start;
  let quote: string | undefined;
  let depth = 0;
  for (let cursor = start; cursor < text.length; cursor++) {
    const char = text[cursor];
    if (quote !== undefined) {
      if (char === '\r' || char === '\n') return cursor;
      if (char === '\\' && text[cursor + 1] !== '\r' && text[cursor + 1] !== '\n') cursor++;
      else if (char === quote) {
        if (depth === 0) return cursor + 1;
        quote = undefined;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '[') {
      depth++;
    } else if (char === ']') {
      if (--depth === 0) return cursor + 1;
    }
  }
  return text.length;
}

function redactQuotedSecrets(text: string): string {
  const key =
    /(\[\s*)?(["'])(?:api_key|access_token|refresh_token|client_secret|password|passwd|private_key|secret|token|cookie|set-cookie|authorization|x-api-key|x-auth-token)\2\s*([:,])\s*/gi;
  let chunks: string[] | undefined;
  let copiedUntil = 0;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    const pair = match[3] === ',';
    const listPrefix = match[1];
    if (pair && listPrefix === undefined) continue;
    const valueStart = key.lastIndex;
    const valueEnd = quotedValueEnd(text, valueStart);
    if (valueEnd === valueStart) continue;
    (chunks ??= []).push(
      text.slice(copiedUntil, match.index),
      pair ? '["[redacted-header]","[secret]"' : `${listPrefix ?? ''}"[redacted-header]":"[secret]"`
    );
    // Resume after the consumed value, including any nested quotes or arrays.
    copiedUntil = valueEnd;
    key.lastIndex = valueEnd;
  }
  if (chunks === undefined) return text;
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

const Text = z.string().transform(value =>
  redactSensitive(
    redactQuotedSecrets(value)
      .replace(CookieHeader, '[secret]')
      .replace(CredentialHeader, '[secret]')
      .replace(AuthorizationHeader, 'Authorization: [secret]')
  ).replace(Email, address => {
    const at = address.indexOf('@');
    const domain = address.slice(at === -1 ? address.lastIndexOf('%40') + 3 : at + 1);
    // Numeric version suffixes such as app@1.2.3 are not email domains.
    return /\p{L}/u.test(domain) ? '[email]' : address;
  })
);
const OptionalText = Text.nullish().catch(undefined);
const OptionalInt = z.number().int().nullish().catch(undefined);

const ProjectRef = z.object({ id: Text, slug: Text, name: OptionalText });

export const Project = ProjectRef.extend({
  platform: OptionalText,
  status: OptionalText,
  dateCreated: OptionalText,
});

export const Issue = z.object({
  id: Text,
  shortId: Text,
  title: OptionalText,
  culprit: OptionalText,
  level: OptionalText,
  status: OptionalText,
  project: ProjectRef.optional().catch(undefined),
  count: OptionalText,
  userCount: OptionalInt,
  firstSeen: OptionalText,
  lastSeen: OptionalText,
  permalink: OptionalText,
  metadata: z
    .object({
      type: OptionalText,
      value: OptionalText,
      filename: OptionalText,
      function: OptionalText,
    })
    .optional()
    .catch(undefined),
});

const Issues = z.array(Issue);

export function projectIssues(project: string | undefined) {
  if (project === undefined) return Issues;
  return z.preprocess(
    value =>
      Array.isArray(value)
        ? value.filter(
            (issue: unknown) =>
              issue !== null &&
              typeof issue === 'object' &&
              'project' in issue &&
              issue.project !== null &&
              typeof issue.project === 'object' &&
              'slug' in issue.project &&
              issue.project.slug === project
          )
        : value,
    Issues
  );
}

const Frame = z.object({
  filename: OptionalText,
  function: OptionalText,
  module: OptionalText,
  lineNo: OptionalInt,
  colNo: OptionalInt,
  inApp: z.boolean().nullish().catch(undefined),
});

const Exception = z.object({
  values: z.array(
    z.object({
      type: OptionalText,
      value: OptionalText,
      module: OptionalText,
      stacktrace: z
        .object({ frames: z.array(Frame) })
        .optional()
        .catch(undefined),
    })
  ),
});

const Breadcrumbs = z.object({
  values: z.array(
    z.object({
      category: OptionalText,
      level: OptionalText,
      message: OptionalText,
      timestamp: OptionalText,
      type: OptionalText,
    })
  ),
});

const Message = z.object({ formatted: OptionalText, message: OptionalText });
const Tag = z.object({ key: Text.pipe(SentryTagKeySchema), value: Text });

export const Event = z
  .object({
    eventID: Text,
    dateCreated: OptionalText,
    title: OptionalText,
    message: OptionalText,
    platform: OptionalText,
    release: z
      .union([Text, z.object({ version: Text }).transform(release => release.version)])
      .nullish()
      .catch(undefined),
    environment: OptionalText,
    tags: z
      .array(Tag.nullable().catch(null))
      .transform(tags => tags.filter(tag => tag !== null))
      .optional()
      .catch(undefined),
    entries: z
      .array(z.object({ type: z.string(), data: z.unknown() }).nullable().catch(null))
      .optional()
      .catch(undefined),
  })
  .transform(({ entries, ...event }) => {
    const entry = (type: string): unknown => entries?.find(item => item?.type === type)?.data;
    const tag = (key: string) => event.tags?.find(item => item.key === key)?.value;
    const message = event.message ? undefined : Message.safeParse(entry('message')).data;
    return {
      ...event,
      message: event.message || message?.formatted || message?.message || event.message,
      release: event.release ?? tag('release'),
      environment: event.environment ?? tag('environment'),
      exception: Exception.safeParse(entry('exception')).data,
      breadcrumbs: Breadcrumbs.safeParse(entry('breadcrumbs')).data?.values,
    };
  });
