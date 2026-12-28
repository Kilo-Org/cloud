import { beforeAll, describe, expect, test } from '@jest/globals';
import type { Breadcrumb, ErrorEvent, EventHint, NodeOptions } from '@sentry/nextjs';
import { captureMessage, init } from '@sentry/nextjs';
import { initServerSentry } from '@kilocode/web-shared/lib/observability/sentry-server';
import { ANSWER_BUDGET_ERROR_NAME } from '@kilocode/web-shared/lib/observability/answer-budget-error';
import { ServiceSenderCredentialError } from '@kilocode/web-shared/lib/service-sender-auth';
import { ControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import { SessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  expectScrubbedServerEvent,
  leakyServerEvent,
} from '@kilocode/web-shared/tests/helpers/sentry-event.helper';

jest.mock('@sentry/nextjs', () => ({
  init: jest.fn(),
  captureMessage: jest.fn(),
  httpIntegration: jest.fn(() => ({ name: 'Http' })),
}));

const FAKE_JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.ZmFrZS1zaWduYXR1cmU';

type BeforeSend = (event: ErrorEvent, hint: EventHint) => ErrorEvent | null;
type BeforeBreadcrumb = (breadcrumb: Breadcrumb) => Breadcrumb | null;
type ServerOptions = {
  beforeSend?: BeforeSend;
  beforeBreadcrumb?: BeforeBreadcrumb;
  tracesSampleRate: number;
  tracesSampler: (context: { name: string }) => number | undefined;
  ignoreSpans: RegExp[];
  debug: boolean;
  normalizeDepth: number;
  attachStacktrace: boolean;
  dataCollection?: NodeOptions['dataCollection'];
};

let beforeSend: BeforeSend;
let serverOptions: ServerOptions;

beforeAll(() => {
  initServerSentry();
  const options = jest.mocked(init).mock.calls[0]?.[0] as Partial<ServerOptions>;
  if (!options.beforeSend) {
    throw new Error('initServerSentry did not register beforeSend');
  }
  beforeSend = options.beforeSend;
  serverOptions = options as ServerOptions;
});

describe('server Sentry base policy', () => {
  test('disables tracing and shares the data-collection and breadcrumb policy', () => {
    expect(serverOptions.tracesSampleRate).toBe(0);
    expect(serverOptions.tracesSampler({ name: 'GET /api/models' })).toBe(0);
    expect(serverOptions.ignoreSpans.some(pattern => pattern.test('GET /api/models'))).toBe(true);
    expect(serverOptions.debug).toBe(false);
    expect(serverOptions.normalizeDepth).toBe(5);
    expect(serverOptions.attachStacktrace).toBe(false);
    expect(serverOptions.dataCollection?.userInfo).toBe(false);
    expect(serverOptions.dataCollection?.cookies).toBe(false);
    expect(serverOptions.beforeBreadcrumb?.({ category: 'console', message: 'x' })).toBeNull();
    expect(
      serverOptions.beforeBreadcrumb?.({
        category: 'fetch',
        data: { url: '/api/models', authorization: 'fake' },
      })
    ).toEqual({
      category: 'fetch',
      data: { url: '/api/models', authorization: '[Filtered]' },
    });
  });
});

function errorEvent(event: Omit<ErrorEvent, 'type'>): ErrorEvent {
  return { type: undefined, ...event };
}

describe('server Sentry beforeSend', () => {
  test('removes every credential from a realistic server event', () => {
    expectScrubbedServerEvent(beforeSend(leakyServerEvent(), {}));
  });

  test.each(['literal', 'encoded'])('templates an org denial with a %s UUID path', spelling => {
    const orgId = '0F8FAD5B-D9CB-469F-A165-70867728950E';
    const segment = spelling === 'literal' ? orgId : orgId.replaceAll('-', '%2D');
    const path = `/api/organizations/${segment}/browser-policy`;
    const template = '/api/organizations/[id]/browser-policy';
    const origin = 'https://app.example.test';
    const query = 'view=summary&state=fixture-state';
    const message = 'UTS bearer refused: no qualifying organization membership';
    const result = beforeSend(
      errorEvent({
        message,
        level: 'warning',
        tags: { source: 'org_auth' },
        request: {
          method: 'GET',
          url: `${origin}${path}?${query}`,
          query_string: query,
          headers: {
            'x-pathname': path,
            referer: `${origin}${path}?${query}`,
            'x-matched-path': template,
            'x-request-id': 'req_fixture',
          },
        },
        contexts: { nextjs: { request_path: `${path}?${query}` } },
      }),
      {}
    );

    expect(result?.message).toBe(message);
    expect(result?.level).toBe('warning');
    expect(result?.tags).toEqual({ source: 'org_auth' });
    expect(result?.request).toEqual({
      method: 'GET',
      url: `${origin}${template}?view=summary`,
      query_string: 'view=summary',
      headers: {
        'x-pathname': template,
        referer: `${origin}${template}`,
        'x-matched-path': template,
        'x-request-id': 'req_fixture',
      },
    });
    expect(result?.contexts?.nextjs?.request_path).toBe(`${template}?view=summary`);
    const serialized = JSON.stringify(result).toLowerCase();
    expect(serialized).not.toContain(orgId.toLowerCase());
    expect(serialized).not.toContain(segment.toLowerCase());
    expect(serialized).not.toContain('fixture-state');
  });

  test('scrubs sentryLogger arguments sent in extra.args', () => {
    jest.mocked(captureMessage).mockClear();

    sentryLogger('fake-source', 'error')(
      'upstream rejected the request',
      { authorization: `Bearer ${FAKE_JWT}`, status: 401 },
      `retry with ${FAKE_JWT}`
    );

    expect(captureMessage).toHaveBeenCalledTimes(1);
    const [message, captureContext] = jest.mocked(captureMessage).mock.calls[0];
    const context = captureContext as {
      level: ErrorEvent['level'];
      tags: ErrorEvent['tags'];
      extra: ErrorEvent['extra'];
    };
    const result = beforeSend(
      errorEvent({ message, level: context.level, tags: context.tags, extra: context.extra }),
      {}
    );

    expect(result?.extra).toEqual({
      args: [{ authorization: '[Filtered]', status: 401 }, 'retry with [Filtered]'],
    });
    expect(result?.tags).toEqual({ source: 'fake-source' });
    expect(JSON.stringify(result)).not.toContain(FAKE_JWT);
  });

  test('removes local variables from stack frames', () => {
    const result = beforeSend(
      errorEvent({
        exception: {
          values: [
            {
              type: 'Error',
              value: 'request failed',
              stacktrace: {
                frames: [
                  { function: 'handler', lineno: 4, vars: { apiKey: 'fake-key', count: 2 } },
                  { function: 'route', lineno: 9 },
                ],
              },
            },
          ],
        },
      }),
      {}
    );

    expect(result?.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { function: 'handler', lineno: 4 },
      { function: 'route', lineno: 9 },
    ]);
  });

  test('removes the request environment', () => {
    const result = beforeSend(
      errorEvent({
        request: { url: 'https://app.kilo.sh/api', env: { REMOTE_ADDR: '192.0.2.44' } },
      }),
      {}
    );

    expect(result?.request).toEqual({ url: 'https://app.kilo.sh/api' });
  });

  test.each([
    [
      'keeps only the user id',
      { id: 'user-fake-0123', email: 'person@example.com', ip_address: '192.0.2.44' },
      { user: { id: 'user-fake-0123' } },
    ],
    ['removes a user without an id', { email: 'person@example.com' }, {}],
  ])('%s', (_name, user, expected) => {
    const result = beforeSend(errorEvent({ user }), {});

    expect(result).toEqual({ type: undefined, ...expected });
  });

  test('still drops tRPC 4xx errors', () => {
    const error = Object.assign(new Error('not allowed'), { code: 'UNAUTHORIZED' });

    expect(beforeSend(leakyServerEvent(), { originalException: error })).toBeNull();
  });

  test('drops a retryable answer-budget expiry and keeps other service errors', () => {
    const budget = new Error('live cloud-agent candidates exceeded the active-sessions budget');
    budget.name = ANSWER_BUDGET_ERROR_NAME;
    const expired = Object.assign(new Error('Active sessions took too long to resolve'), {
      code: 'SERVICE_UNAVAILABLE',
      cause: budget,
    });

    expect(beforeSend(leakyServerEvent(), { originalException: expired })).toBeNull();

    // Same code, no answer-budget cause: this is an outage the caller cannot
    // fix by retrying, so it must stay visible.
    const outage = Object.assign(new Error('Session ingest is unavailable'), {
      code: 'SERVICE_UNAVAILABLE',
    });

    expect(beforeSend(leakyServerEvent(), { originalException: outage })).not.toBeNull();
  });

  test.each([
    'cloudAgentNext.sendMessage',
    'organizations.cloudAgentNext.sendMessage',
    'cloudAgentNext.prepareSession',
    'organizations.cloudAgentNext.prepareSession',
    'cloudAgentNext.initiateFromPreparedSession',
    'organizations.cloudAgentNext.initiateFromPreparedSession',
  ])('drops a retryable credential failure on %s and keeps every other report', procedure => {
    const credential = new ServiceSenderCredentialError({
      kind: 'unavailable',
      reason: 'unavailable',
    });
    const wrapped = new Error('Service credential unavailable: unavailable', {
      cause: new Error('tRPC client error', { cause: credential }),
    });

    expect(
      beforeSend(errorEvent({ contexts: { trpc: { procedure_path: procedure } } }), {
        originalException: wrapped,
      })
    ).toBeNull();

    // A procedure outside the dispatch paths wraps the same failure in a
    // different flow's report and stays visible.
    expect(
      beforeSend(
        errorEvent({ contexts: { trpc: { procedure_path: 'cloudAgentNext.cleanupSession' } } }),
        {
          originalException: wrapped,
        }
      )
    ).not.toBeNull();

    // A refused sender configuration cannot be fixed by a retry, so it stays
    // a defect even on a dispatch path.
    const refused = new ServiceSenderCredentialError({ kind: 'refused', reason: 'invalid_auth' });
    expect(
      beforeSend(errorEvent({ contexts: { trpc: { procedure_path: procedure } } }), {
        originalException: new Error('Service credential refused: invalid_auth', {
          cause: refused,
        }),
      })
    ).not.toBeNull();
  });

  test('drops only the typed read-budget expiry and keeps every other 5xx', () => {
    const expiry = new ControlPlaneReadBudgetExceededError(
      'Session details took too long to load. Try again.'
    );

    expect(beforeSend(leakyServerEvent(), { originalException: expiry })).toBeNull();

    const otherServiceUnavailable = Object.assign(new Error('upstream unavailable'), {
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(
      beforeSend(leakyServerEvent(), { originalException: otherServiceUnavailable })
    ).not.toBeNull();

    // The same retryable copy behind another error type is a defect, not the
    // budget expiry, so the filter must not match on the message.
    const sameMessage = Object.assign(
      new Error('Session details took too long to load. Try again.'),
      { code: 'SERVICE_UNAVAILABLE' }
    );
    expect(beforeSend(leakyServerEvent(), { originalException: sameMessage })).not.toBeNull();
  });

  test('drops only the confirmed rate-limited credential and keeps ambiguous answers', () => {
    const rateLimited = new SessionIngestCredentialUnavailableError('mint', 'rate_limited', 34);

    expect(beforeSend(leakyServerEvent(), { originalException: rateLimited })).toBeNull();

    // The issuer answers 503 both for an outage and for a deployment whose `kilo-web`
    // client is missing or invalid. The client cannot tell them apart, so this answer
    // keeps its retry hint but must report.
    const issuerUnavailable = new SessionIngestCredentialUnavailableError(
      'mint',
      'unavailable',
      60
    );
    expect(beforeSend(leakyServerEvent(), { originalException: issuerUnavailable })).not.toBeNull();

    // A misconfiguration, an unexpected issuer answer or a rejected assertion carries
    // the same code and copy, but the plain error still reports.
    const misconfigured = Object.assign(new Error('Session Ingest authorization is unavailable'), {
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(beforeSend(leakyServerEvent(), { originalException: misconfigured })).not.toBeNull();
  });

  test('drops only the typed retryable session read and keeps the same procedures reporting', () => {
    const event = errorEvent({
      contexts: {
        trpc: { procedure_path: 'cloudAgentNext.getSession', procedure_type: 'query' },
      },
    });

    const retryable = new SessionReadUnavailableError(
      'Session state is temporarily unavailable. Try again.',
      new Error('The operation was aborted due to timeout')
    );
    expect(beforeSend(event, { originalException: retryable })).toBeNull();

    // The same code and copy behind another error type is a defect, not the
    // retryable read answer, so the filter must not match on either.
    const sameCopy = Object.assign(
      new Error('Session state is temporarily unavailable. Try again.'),
      { code: 'SERVICE_UNAVAILABLE' }
    );
    expect(beforeSend(event, { originalException: sameCopy })).not.toBeNull();

    // A genuinely unexpected failure on the same procedure still reports.
    const unexpected = Object.assign(new Error('session state is corrupt'), {
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(beforeSend(event, { originalException: unexpected })).not.toBeNull();

    // A permanent transport failure answers the same copy as a plain TRPCError,
    // so it keeps its report.
    const permanentTransport = Object.assign(
      new Error('Session state is temporarily unavailable. Try again.'),
      { name: 'TRPCError', code: 'SERVICE_UNAVAILABLE' }
    );
    expect(beforeSend(event, { originalException: permanentTransport })).not.toBeNull();

    // Matching is by class name, so a typed read from another server bundle is
    // still dropped.
    const otherBundle = Object.assign(
      new Error('Session messages are temporarily unavailable. Try again.'),
      { name: 'SessionReadUnavailableError', code: 'SERVICE_UNAVAILABLE' }
    );
    expect(beforeSend(event, { originalException: otherBundle })).toBeNull();
  });

  test('still rewrites Drizzle query errors and keeps only the parameterized query', () => {
    const query = 'select * from "byok_api_keys" where "api_key" = $1';
    const error = Object.assign(new Error(`Failed query: ${query}\nparams: ${FAKE_JWT}`), {
      query,
      params: [FAKE_JWT],
      cause: { code: '57014', message: 'canceling statement due to statement timeout' },
    });
    const event = errorEvent({
      exception: {
        values: [{ type: 'Error', value: `Failed query: ${query}\nparams: ${FAKE_JWT}` }],
      },
    });

    const result = beforeSend(event, { originalException: error });

    expect(result?.fingerprint).toEqual(['drizzle-query-error', '57014', 'PostgresError']);
    expect(result?.tags).toEqual({ 'db.error_code': '57014' });
    expect(result?.exception?.values).toEqual([
      { type: 'PostgresError', value: 'canceling statement due to statement timeout' },
    ]);
    expect(result?.contexts?.drizzle_query).toEqual({ query });
  });

  test('removes input values from the database message of a Drizzle query error', () => {
    const query = 'insert into "kilocode_users" ("email") values ($1)';
    const message =
      'duplicate key value violates unique constraint "kilocode_users_email_key" Key (email)=(person@example.com) already exists.';
    const error = Object.assign(new Error(`Failed query: ${query}`), {
      query,
      params: ['person@example.com'],
      cause: { code: '23505', message },
    });
    const event = errorEvent({
      exception: { values: [{ type: 'Error', value: `Failed query: ${query}` }] },
    });

    const result = beforeSend(event, { originalException: error });

    expect(result?.exception?.values?.[0]?.value).toBe(
      'duplicate key value violates unique constraint "[Filtered]" Key (email)=([Filtered]) already exists.'
    );
    expect(JSON.stringify(result)).not.toContain('person@example.com');
  });
});
