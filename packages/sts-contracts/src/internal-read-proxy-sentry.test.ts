import { describe, expect, it } from 'vitest';
import {
  InternalReadProxySentryResultSchema,
  isAllowedSentryQuery,
  SentryEventsGetRequestSchema,
  SentryIssuesEventsRequestSchema,
  SentryIssuesGetRequestSchema,
  SentryIssuesListRequestSchema,
  SentryProjectsListRequestSchema,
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

  it('preserves quoted-term opening, closing adjacency, and unclosed-quote rules', () => {
    for (const query of [
      '',
      'level:"error level"',
      '(level:"error")',
      'level:"error" AND is:unhandled',
      'level:[error,warning]',
      '(level:[error])',
      '(level:error OR level:fatal)',
      '-level:error',
      '!has:release',
      'level:error OR level:fatal',
      'is:unresolved AND level:error',
      'is:unresolved level:error',
      'level:error level:fatal',
      'level:error (level:fatal)',
      'LEVEL:error',
      'has:"release"',
      'has:RELEASE',
      '((level:error))',
      '(level:error) OR (level:fatal)',
    ]) {
      expect(isAllowedSentryQuery(query)).toBe(true);
    }
    for (const query of [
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
      'level:[error',
      'level:error]',
      'level:x[error]',
      'level:[error[warning]',
      'level:[error]]',
      'level:[]',
      'is:[]',
      'level:[error,]',
      'level:[error,,warning]',
      'level:"error"level:fatal',
      'level:"error"(level:fatal)',
      '(level:"error")level:fatal',
      'level:error(level:fatal)',
      '(level:error)level:fatal',
      '(level:error)(level:fatal)',
      'level:error OR(level:fatal)',
      '(level:error)OR level:fatal',
      'level:(error)',
      'level:error(OR)',
      'level:error(OR',
      'level:error) (level:fatal',
      'level:error) ((level:fatal)',
      'level:error) (level:fatal AND is:unresolved',
    ]) {
      expect(isAllowedSentryQuery(query)).toBe(false);
    }
  });

  it('rejects free-text terms, empty values, malformed prefixes, and misused combinators', () => {
    for (const query of [
      '"hello world"',
      'hello',
      'second term',
      'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0',
      'alice@example.test',
      'user.email:alice@example.test',
      'levelx',
      ':error',
      'has:"user.ip"',
      'has:constructor',
      'constructor:error',
      '__proto__:error',
      'level:',
      'level:""',
      'has:',
      'has:""',
      '+level:error',
      '+has:release',
      '--level:error',
      '-!level:error',
      '-+level:error',
      '!+level:error',
      '!!level:error',
      '()',
      '() level:error',
      '( ) level:error',
      '(level:error',
      'level:error)',
      '((level:error)',
      'OR',
      'AND',
      'OR level:error',
      'level:error OR',
      'level:error AND AND level:fatal',
      'level:error ()',
      '(level:error) ()',
      'level:error (OR level:fatal)',
      'level:error (AND level:fatal)',
    ]) {
      expect(isAllowedSentryQuery(query), query).toBe(false);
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
});
