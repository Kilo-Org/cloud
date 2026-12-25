import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildSentryProjectionSchemas,
  InternalReadProxySentryResultSchema,
  isAllowedSentryQuery,
  SentryEventProjectionSchema,
  SentryEventsGetRequestSchema,
  SentryIssueProjectionSchema,
  SentryIssuesEventsRequestSchema,
  SentryIssuesGetRequestSchema,
  SentryIssuesListRequestSchema,
  SentryProjectProjectionSchema,
  SentryProjectsListRequestSchema,
  SentryReleaseProjectionSchema,
  SentryReleasesGetRequestSchema,
} from './internal-read-proxy-sentry';

const eventId = 'a0'.repeat(16);

describe('Sentry request contracts', () => {
  it('accepts cursor pagination, scoped filters, and both forms of issue ID without coercion', () => {
    expect(SentryProjectsListRequestSchema.parse({ cursor: '0:100:0' })).toEqual({
      cursor: '0:100:0',
    });
    const issues = {
      project: 'kilo-app',
      query: '',
      sort: 'freq',
      statsPeriod: '90d',
      limit: 100,
    };
    expect(SentryIssuesListRequestSchema.parse(issues)).toEqual(issues);
    expect(SentryIssuesGetRequestSchema.parse({ issueId: '00000000000000000042' })).toEqual({
      issueId: '00000000000000000042',
    });
    expect(SentryIssuesGetRequestSchema.parse({ shortId: 'MY-APP-A1' })).toEqual({
      shortId: 'MY-APP-A1',
    });
    for (const shortId of ['WEB_APP-1', `${'A'.repeat(100)}-${'Z'.repeat(24)}`]) {
      expect(SentryIssuesGetRequestSchema.parse({ shortId })).toEqual({ shortId });
    }
    expect(SentryIssuesEventsRequestSchema.parse({ issueId: '42', limit: 1 })).toEqual({
      issueId: '42',
      limit: 1,
    });
    expect(SentryEventsGetRequestSchema.parse({ project: 'kilocode-web', eventId })).toEqual({
      project: 'kilocode-web',
      eventId,
    });
    // Only server-allowlisted slugs parse; any other caller-chosen slug is refused.
    for (const project of ['_web', '-web', 'web', 'web_app', 'a'.repeat(100), 'my-app', 'other']) {
      expect(SentryEventsGetRequestSchema.safeParse({ project, eventId }).success).toBe(false);
    }
  });

  it.each([0x1c, 0x1d, 0x1e, 0x1f, 0x85, 0xa0, 0x2028])(
    'refuses the separator U+%s that can hide a second key',
    codePoint => {
      const separator = String.fromCodePoint(codePoint);
      expect(isAllowedSentryQuery(`level:error${separator}user.email:a`)).toBe(false);
      expect(isAllowedSentryQuery(`level:"error${separator}"`)).toBe(false);
    }
  );

  it('preserves quoted-term opening, closing adjacency, and unclosed-quote rules', () => {
    for (const query of [
      '',
      'level:"error level"',
      '(level:"error")',
      'level:"error" is:unhandled',
      'level:[error,warning]',
      '(level:[error])',
      'is:unresolved AND level:error',
      'is:unresolved OR level:error',
      '!is:resolved +release:"1.0" -has:browser',
    ]) {
      expect(isAllowedSentryQuery(query)).toBe(true);
    }
    for (const query of [
      '"hello world"',
      'second term',
      'second',
      'release:"ok" AND',
      'OR release:"ok"',
      'release:"ok" AND OR level:error',
      'level:',
      'level:"error',
      '"hello world',
      'level:"error"extra',
      '"hello"extra',
      'level:er"ror"',
      'level:"er\\ror"',
      'level:[error]user.email:foo',
      'level:[error,user.email:foo]',
      'level:[error]extra',
      'level:]error[',
    ]) {
      expect(isAllowedSentryQuery(query)).toBe(false);
    }
  });

  it.each([
    [SentryProjectsListRequestSchema, { cursor: '0:10:2' }],
    [SentryProjectsListRequestSchema, { cursor: `${'1'.repeat(21)}:10:0` }],
    [SentryProjectsListRequestSchema, { cursor: `0:${'1'.repeat(21)}:0` }],
    [SentryProjectsListRequestSchema, { cursor: 'https://example.test/next' }],
    [SentryProjectsListRequestSchema, { org: 'other' }],
    [SentryIssuesListRequestSchema, { project: '../web' }],
    [SentryIssuesListRequestSchema, { project: 'WEB' }],
    [SentryIssuesListRequestSchema, { project: 'a'.repeat(101) }],
    [SentryIssuesListRequestSchema, { project: 'web.app' }],
    [SentryIssuesListRequestSchema, { project: 'web app' }],
    [SentryIssuesListRequestSchema, { project: '12345' }],
    [SentryIssuesListRequestSchema, { project: '-1' }],
    [SentryIssuesListRequestSchema, { project: '+1' }],
    [SentryIssuesListRequestSchema, { project: '-2' }],
    [SentryIssuesListRequestSchema, { project: '-0' }],
    [SentryIssuesListRequestSchema, { query: 'x'.repeat(513) }],
    [SentryIssuesListRequestSchema, { sort: 'invalid' }],
    [SentryIssuesListRequestSchema, { statsPeriod: '91d' }],
    [SentryIssuesListRequestSchema, { limit: '100' }],
    [SentryIssuesListRequestSchema, { limit: 101 }],
    [SentryIssuesGetRequestSchema, { issueId: '42', shortId: 'WEB-1' }],
    [SentryIssuesGetRequestSchema, { issueId: 42 }],
    [SentryIssuesGetRequestSchema, { issueId: '1'.repeat(21) }],
    [SentryIssuesGetRequestSchema, { shortId: 'WEB-1/..' }],
    [SentryIssuesGetRequestSchema, { shortId: 'web-1' }],
    [SentryIssuesGetRequestSchema, { shortId: `${'A'.repeat(101)}-1` }],
    [SentryIssuesGetRequestSchema, { shortId: `WEB-${'X'.repeat(500)}` }],
    [SentryIssuesEventsRequestSchema, { issueId: 'WEB-1' }],
    [SentryIssuesEventsRequestSchema, { issueId: '42', limit: 0 }],
    [SentryEventsGetRequestSchema, { project: 'kilocode-web', eventId: eventId.toUpperCase() }],
    [SentryEventsGetRequestSchema, { project: 'kilocode-web', eventId: eventId.slice(1) }],
  ] as const)('rejects inputs outside the operation allowlist: %j %j', (schema, input) => {
    expect(schema.safeParse(input).success).toBe(false);
  });

  it('validates the environment/start/end window on issues.list and issue.events', () => {
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2026-04-01T00:00:00.000Z';
    expect(
      SentryIssuesListRequestSchema.safeParse({ environment: 'production', start, end }).success
    ).toBe(true);
    expect(
      SentryIssuesEventsRequestSchema.safeParse({
        issueId: '42',
        environment: 'production',
        start,
        end,
        full: true,
      }).success
    ).toBe(true);
    for (const bad of [
      { environment: 'production', start },
      { environment: 'production', end },
      { start: end, end: start },
      { start, end: start },
      { start: '2026-01-01T00:00:00.000Z', end: '2026-05-01T00:00:00.000Z' },
      { statsPeriod: '24h', start, end },
      { environment: 'prod eu', start, end },
    ]) {
      expect(SentryIssuesListRequestSchema.safeParse(bad).success).toBe(false);
    }
    expect(SentryIssuesEventsRequestSchema.safeParse({ issueId: '42', start }).success).toBe(false);
    expect(
      SentryIssuesEventsRequestSchema.safeParse({ issueId: '42', start, end: start }).success
    ).toBe(false);
    expect(
      SentryIssuesEventsRequestSchema.safeParse({
        issueId: '42',
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-05-01T00:00:00.000Z',
      }).success
    ).toBe(false);
    expect(
      SentryIssuesEventsRequestSchema.safeParse({ issueId: '42', environment: 'prod eu' }).success
    ).toBe(false);
  });

  it('accepts a slash-free release version and rejects one containing a slash', () => {
    expect(SentryReleasesGetRequestSchema.parse({ version: 'app@1.2.3+build-4' })).toEqual({
      version: 'app@1.2.3+build-4',
    });
    expect(SentryReleasesGetRequestSchema.safeParse({ version: 'v1/2' }).success).toBe(false);
    expect(SentryReleasesGetRequestSchema.safeParse({ version: '/v1' }).success).toBe(false);
  });
});

describe('Sentry response contracts', () => {
  it('accepts empty pages and typed refusals', () => {
    expect(
      InternalReadProxySentryResultSchema.safeParse({
        status: 'ok',
        durationMs: 1,
        rowCount: 0,
        events: [],
        nextCursor: null,
      }).success
    ).toBe(true);
    expect(InternalReadProxySentryResultSchema.parse({ status: 'not_found' })).toEqual({
      status: 'not_found',
    });
  });

  it('accepts groupID/projectID, standalone stacktrace, threads, and a release result', () => {
    const frame = { filename: 'a.ts', function: 'run', lineNo: 3, inApp: true };
    expect(
      InternalReadProxySentryResultSchema.safeParse({
        status: 'ok',
        durationMs: 1,
        event: {
          eventID: eventId,
          groupID: '42',
          projectID: '7',
          stacktrace: { frames: [frame] },
          threads: [{ crashed: true, current: false, stacktrace: { frames: [frame] } }],
        },
      }).success
    ).toBe(true);
    expect(
      InternalReadProxySentryResultSchema.safeParse({
        status: 'ok',
        durationMs: 1,
        release: {
          version: 'v1',
          dateCreated: '2026-01-01T00:00:00.000Z',
          lastCommit: { id: 'abc' },
        },
      }).success
    ).toBe(true);
    expect(
      InternalReadProxySentryResultSchema.safeParse({
        status: 'ok',
        durationMs: 1,
        release: { version: 'v1', lastCommit: null },
      }).success
    ).toBe(true);
    for (const bad of [
      {
        event: {
          eventID: eventId,
          threads: [{ crashed: true, stacktrace: { frames: [{ filename: 'a.ts', vars: {} }] } }],
        },
      },
      {
        event: { eventID: eventId, stacktrace: { frames: [{ absPath: '/home/private/a.ts' }] } },
      },
      { release: { version: 'v1', lastCommit: { id: 'abc', author: { email: 'a@b.c' } } } },
      { release: { version: 'v1', lastCommit: { id: 'abc', message: 'private' } } },
    ]) {
      expect(
        InternalReadProxySentryResultSchema.safeParse({ status: 'ok', durationMs: 1, ...bad })
          .success
      ).toBe(false);
    }
  });

  it.each([
    { projects: [{ id: '1', slug: 'web', team: {} }], rowCount: 1, nextCursor: null },
    { issue: { id: '123', shortId: 'WEB-1', project: { id: '1', slug: 'web', org: {} } } },
    { issue: { id: '123', shortId: 'WEB-1', metadata: { type: 'Error', user: {} } } },
    { event: { eventID: eventId, user: { email: 'private' } } },
    { event: { eventID: eventId, release: { version: 'v1' } } },
    { event: { eventID: eventId, tags: [{ key: 'user.email', value: 'private' }] } },
    { event: { eventID: eventId, breadcrumbs: [{ category: 'test', data: {} }] } },
    {
      event: {
        eventID: eventId,
        exception: { values: [{ stacktrace: { frames: [{ vars: {} }] } }] },
      },
    },
    {
      event: {
        eventID: eventId,
        exception: { values: [{ stacktrace: { frames: [{ contextLine: 'private' }] } }] },
      },
    },
    { events: [], rowCount: 0, nextCursor: 'https://example.test/page' },
  ])('rejects out-of-contract data: %j', payload => {
    expect(
      InternalReadProxySentryResultSchema.safeParse({ status: 'ok', durationMs: 1, ...payload })
        .success
    ).toBe(false);
  });

  it('rejects unknown keys at every shared projection nesting level', () => {
    expect(
      SentryProjectProjectionSchema.safeParse({
        id: '1',
        slug: 'web',
        name: 'Web',
        platform: 'javascript',
        status: 'active',
        dateCreated: '2026-01-01T00:00:00.000Z',
      }).success
    ).toBe(true);
    expect(
      SentryProjectProjectionSchema.safeParse({ id: '1', slug: 'web', extra: true }).success
    ).toBe(false);

    const project = { id: '1', slug: 'web', name: 'Web' };
    const issue = {
      id: '123',
      shortId: 'WEB-1',
      project,
      metadata: { type: 'Error' },
    };
    expect(SentryIssueProjectionSchema.safeParse(issue).success).toBe(true);
    expect(
      SentryIssueProjectionSchema.safeParse({ ...issue, project: { ...project, extra: true } })
        .success
    ).toBe(false);
    expect(
      SentryIssueProjectionSchema.safeParse({
        ...issue,
        metadata: { ...issue.metadata, extra: true },
      }).success
    ).toBe(false);

    const frame = {
      filename: 'a.ts',
      function: 'run',
      module: 'm',
      lineNo: 1,
      colNo: 2,
      inApp: true,
    };
    const event = {
      eventID: eventId,
      dateCreated: null,
      title: null,
      message: null,
      platform: null,
      release: null,
      environment: null,
      groupID: null,
      projectID: null,
      tags: [{ key: 'environment', value: 'production' }],
      exception: {
        values: [{ type: 'Error', value: 'x', module: 'm', stacktrace: { frames: [frame] } }],
      },
      breadcrumbs: [
        { category: 'c', level: 'error', message: 'm', timestamp: 't', type: 'default' },
      ],
      stacktrace: { frames: [frame] },
      threads: [{ crashed: true, current: false, stacktrace: { frames: [frame] } }],
    };
    expect(SentryEventProjectionSchema.safeParse(event).success).toBe(true);
    expect(
      SentryEventProjectionSchema.safeParse({
        ...event,
        stacktrace: { frames: [{ ...frame, extra: true }] },
      }).success
    ).toBe(false);
    expect(
      SentryEventProjectionSchema.safeParse({
        ...event,
        exception: {
          values: [
            {
              ...event.exception.values[0],
              stacktrace: { frames: [{ ...frame, extra: true }] },
            },
          ],
        },
      }).success
    ).toBe(false);
    expect(
      SentryEventProjectionSchema.safeParse({
        ...event,
        breadcrumbs: [{ ...event.breadcrumbs[0], extra: true }],
      }).success
    ).toBe(false);
    expect(
      SentryEventProjectionSchema.safeParse({
        ...event,
        threads: [{ ...event.threads[0], extra: true }],
      }).success
    ).toBe(false);
    expect(
      SentryEventProjectionSchema.safeParse({
        ...event,
        tags: [{ key: 'environment', value: 'production', extra: true }],
      }).success
    ).toBe(false);

    expect(
      SentryReleaseProjectionSchema.safeParse({
        version: 'v1',
        dateCreated: null,
        lastCommit: { id: 'abc' },
      }).success
    ).toBe(true);
    expect(
      SentryReleaseProjectionSchema.safeParse({
        version: 'v1',
        lastCommit: { id: 'abc', extra: true },
      }).success
    ).toBe(false);
  });

  it('builds strict and lenient projection families from one canonical shape config', () => {
    const transformText = z.string().transform(value => `projected:${value}`);
    const lenient = buildSentryProjectionSchemas({
      mode: 'lenient',
      text: transformText,
      releaseText: z.string().transform(value => `release:${value}`),
      optionalText: transformText.nullish().catch(undefined),
      optionalInt: z.number().int().nullish().catch(undefined),
      optionalBoolean: z.boolean().nullish().catch(undefined),
    });
    expect(
      lenient.Project.parse({
        id: 'a',
        slug: 'b',
        name: 'c',
        platform: 'javascript',
        extra: 'drop',
      })
    ).toEqual({
      id: 'projected:a',
      slug: 'projected:b',
      name: 'projected:c',
      platform: 'projected:javascript',
    });
    expect(
      lenient.Release.parse({
        version: 'v1',
        lastCommit: { id: 'c', extra: 'drop' },
        extra: 'drop',
      })
    ).toEqual({ version: 'release:v1', lastCommit: { id: 'projected:c' } });

    const strict = buildSentryProjectionSchemas({
      mode: 'strict',
      text: z.string(),
      optionalText: z.string().nullable().optional(),
      optionalInt: z.number().int().nullable().optional(),
      optionalBoolean: z.boolean().nullable().optional(),
    });
    expect(strict.Project.safeParse({ id: 'a', slug: 'b', extra: true }).success).toBe(false);
    expect(strict.Project.safeParse({ id: 'a', slug: 'b', name: null }).success).toBe(true);
  });
});
