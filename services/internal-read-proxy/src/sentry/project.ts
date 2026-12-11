import { SentryTagKeySchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactSensitive } from '../upstream';

const Text = z.string().transform(redactSensitive);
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

const Frame = z
  .object({
    filename: OptionalText,
    function: OptionalText,
    module: OptionalText,
    lineNo: OptionalInt,
    colNo: OptionalInt,
    inApp: z.boolean().nullish().catch(undefined),
    contextLine: OptionalText,
    context: z
      .array(z.tuple([z.number(), z.string()]))
      .optional()
      .catch(undefined),
  })
  .transform(({ context, contextLine, ...frame }) => {
    // Sentry's REST serializer also puts the source line in numbered `context` pairs.
    const source = context?.find(([line]) => line === frame.lineNo)?.[1];
    return {
      ...frame,
      contextLine: contextLine ?? (source === undefined ? undefined : redactSensitive(source)),
    };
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
