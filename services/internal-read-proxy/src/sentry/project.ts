import { SentryTagKeySchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactSensitive } from '../upstream';

// For free text, the primary boundary is Sentry's `sendDefaultPii: false` and server-side data
// scrubbers. This projection drops structured request/user/contexts and source context, and
// scrubs known credentials, IPs, emails, and cookies as defense in depth.
const Email = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CookieHeader = /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi;
const CredentialHeader = /\b(?:x-api-key|x-auth-token)[ \t]*[:=][^\r\n;]*/gi;
const JsonCredentialHeader =
  /"(?:cookie|set-cookie|authorization|x-api-key|x-auth-token)"\s*:\s*(?:\[(?:[^\]"\\]|"(?:[^"\\]|\\[\s\S])*")*\]|"(?:[^"\\]|\\[\s\S])*")/gi;
const JsonHeaderPair =
  /\[\s*"(?:cookie|set-cookie|authorization|x-api-key|x-auth-token)"\s*,\s*(?:\[(?:[^\]"\\]|"(?:[^"\\]|\\[\s\S])*")*\]|"(?:[^"\\]|\\[\s\S])*")\s*\]/gi;
const Text = z
  .string()
  .transform(value =>
    redactSensitive(
      value
        .replace(JsonCredentialHeader, '"[redacted-header]":"[secret]"')
        .replace(JsonHeaderPair, '["[redacted-header]","[secret]"]')
        .replace(CookieHeader, '[secret]')
        .replace(CredentialHeader, '[secret]')
    ).replace(Email, '[email]')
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
