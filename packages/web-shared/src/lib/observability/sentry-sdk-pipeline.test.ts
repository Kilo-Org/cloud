import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import type * as SentryNextjs from '@sentry/nextjs';
import type { Event, NodeOptions } from '@sentry/nextjs';
import {
  addBreadcrumb,
  captureEvent,
  captureException,
  captureMessage,
  captureRequestError,
  close,
  flush,
  trpcMiddleware,
  withIsolationScope,
  withScope,
} from '@sentry/nextjs';
import { initTRPC, TRPCError } from '@trpc/server';
import type * as TRPCServer from '@trpc/server';
import { DrizzleQueryError } from 'drizzle-orm';
import { z } from 'zod';
import { initServerSentry } from '@kilocode/web-shared/lib/observability/sentry-server';
import {
  CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
  WRAPPER_SOCKET_LOSS_ERROR_CODE,
} from '@kilocode/app-shared/cloud-agent-error';
import {
  CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
  cloudAgentSelfTargetMiddleware,
} from '@kilocode/web-shared/lib/trpc/cloud-agent-self-target';
import { ServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import type * as ServiceFetchTimeout from '@kilocode/web-shared/lib/service-fetch-timeout';
import {
  captureUtsOrgMembershipDenial,
  getUtsOrgMembershipDenialTags,
  UTS_ORG_AUTH_DENIAL_MESSAGE,
} from '@kilocode/web-shared/lib/observability/uts-org-auth-denial';

type Transport = ReturnType<NonNullable<NodeOptions['transport']>>;
type Envelope = Parameters<Transport['send']>[0];
type DenialEnvelopeHeader = {
  event_id?: string;
  sent_at?: string;
  sdk?: { name?: string; version?: string };
};
type SentEnvelopeItem = [{ type: string }, unknown];
type DenialReporterModule = {
  captureUtsOrgMembershipDenial: typeof captureUtsOrgMembershipDenial;
  getUtsOrgMembershipDenialTags: typeof getUtsOrgMembershipDenialTags;
};

const sentEnvelopes: Envelope[] = [];

function memoryTransport(): Transport {
  return {
    send: async envelope => {
      sentEnvelopes.push(envelope);
      return {};
    },
    flush: async () => true,
  };
}

// The real SDK runs with the options initServerSentry registers; only the
// network transport is replaced so the test reads the envelopes it would send.
jest.mock('@sentry/nextjs', () => {
  const actual = jest.requireActual<typeof SentryNextjs>('@sentry/nextjs');
  return {
    ...actual,
    init: (options: NodeOptions) => actual.init({ ...options, transport: memoryTransport }),
  };
});

const FAKE_SECRET = 'fake-secret-value-0000';
// Kept away from the capture calls, because the SDK sends nearby source lines
// as stack frame context.
const FAKE_JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.ZmFrZS1zaWduYXR1cmU';
const FAKE_DB_INPUT = 'fake-database-input-0000';

type SentItem = { type: string; payload: unknown };

async function sentItems(): Promise<SentItem[]> {
  await flush(2000);
  return sentEnvelopes.flatMap(([, items]) =>
    items.map(([header, payload]) => ({ type: String(header.type), payload }))
  );
}

async function sentEvents(): Promise<Event[]> {
  return (await sentItems())
    .filter(item => item.type === 'event')
    .map(item => item.payload as Event);
}

async function sentEventFor(errorMessage: string): Promise<Event | undefined> {
  return (await sentEvents()).find(event =>
    event.exception?.values?.some(exception => exception.value === errorMessage)
  );
}

/**
 * The envelope `@trpc/client` puts on a `TRPCClientError` for a `503` from the
 * Cloud Agent worker. `name` and `data` are the fields the server reads.
 */
function workerReadFailure(clientCode: string, message: string): Error {
  return Object.assign(new Error(message), {
    name: 'TRPCClientError',
    data: {
      code: 'SERVICE_UNAVAILABLE',
      httpStatus: 503,
      clientError: { code: clientCode, message, retryable: true },
    },
  });
}

let silencedConsole: jest.SpiedFunction<typeof console.warn>[];

beforeAll(() => {
  // Silence the console before init, so the SDK console instrumentation wraps
  // the silent stubs and still sees every call.
  silencedConsole = (['log', 'warn', 'error'] as const).map(level =>
    jest.spyOn(console, level).mockImplementation(() => undefined)
  );
  process.env.NEXT_PUBLIC_SENTRY_DSN = 'https://fakepublickey@o0.ingest.example.invalid/0';
  initServerSentry();
});

afterAll(async () => {
  await close(2000);
  for (const spy of silencedConsole) spy.mockRestore();
});

beforeEach(() => {
  sentEnvelopes.length = 0;
});

describe('initServerSentry through the real SDK pipeline', () => {
  test('sends no console output to Sentry', async () => {
    console.warn('metadata', { password: FAKE_SECRET });
    console.error(`request failed for ${FAKE_SECRET}`);

    const items = await sentItems();

    expect(items.map(item => item.type)).not.toContain('log');
    expect(JSON.stringify(items)).not.toContain(FAKE_SECRET);
  });

  test('sends no console breadcrumbs with an event', async () => {
    withIsolationScope(() => {
      console.warn('x', { password: 'fake' });
      console.error(`retry with ${FAKE_SECRET}`);
      captureException(new Error('request failed'));
    });

    const [event] = await sentEvents();

    expect(event?.breadcrumbs?.filter(crumb => crumb.category === 'console') ?? []).toEqual([]);
    expect(JSON.stringify(event?.breadcrumbs ?? [])).not.toContain(FAKE_SECRET);
  });

  test('keeps other breadcrumbs and scrubs them', async () => {
    withIsolationScope(() => {
      addBreadcrumb({
        category: 'fetch',
        message: `GET /api/models Bearer ${FAKE_JWT}`,
        data: { method: 'GET', status_code: 401, authorization: 'fake' },
      });
      captureException(new Error('request failed'));
    });

    const [event] = await sentEvents();

    expect(
      event?.breadcrumbs?.map(({ category, message, data }) => ({ category, message, data }))
    ).toEqual([
      {
        category: 'fetch',
        message: 'GET /api/models Bearer [Filtered]',
        data: { method: 'GET', status_code: 401, authorization: '[Filtered]' },
      },
    ]);
  });

  test('filters unlisted request header values during SDK collection', async () => {
    let collectedHeaders: NonNullable<Event['request']>['headers'];

    withIsolationScope(scope => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          headers: { host: 'example.com', 'x-example': 'unlisted-value' },
        },
      });
      scope.addEventProcessor(event => {
        collectedHeaders = { ...event.request?.headers };
        return event;
      });
      captureException(new Error('request failed'));
    });

    await flush(2000);

    expect(collectedHeaders).toEqual({
      host: 'example.com',
      'x-example': '[Filtered]',
    });
  });

  test('drops a token nested in a callbackPath query value', async () => {
    const callbackPath = `/pages-auth?audience=pages&state=${FAKE_SECRET}`;
    const query = new URLSearchParams({ callbackPath, plan: 'pro' }).toString();

    withIsolationScope(scope => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          url: `https://app.kilo.sh/users/sign_in?${query}`,
          query_string: query,
          headers: { host: 'app.kilo.sh', 'x-search': `?${query}` },
        },
      });
      captureException(new Error('sign-in failed'));
    });

    const [event] = await sentEvents();

    expect(event?.request).toEqual({
      url: 'https://app.kilo.sh/users/sign_in?callbackPath=[Filtered]&plan=[Filtered]',
      query_string: 'callbackPath=[Filtered]&plan=[Filtered]',
      headers: { host: 'app.kilo.sh', 'x-search': '[Filtered]' },
    });
  });

  test('filters the query values of a request URL', async () => {
    const input = encodeURIComponent(JSON.stringify({ json: { share_token: FAKE_JWT } }));
    const query = `input=${input}`;

    withIsolationScope(scope => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          url: `https://app.kilo.sh/api/trpc/cliSessionsV2.getSharedSession?${query}`,
          query_string: query,
        },
      });
      captureException(new Error('share lookup failed'));
    });

    const [event] = await sentEvents();

    expect(event?.request).toEqual({
      url: 'https://app.kilo.sh/api/trpc/cliSessionsV2.getSharedSession?input=[Filtered]',
      query_string: 'input=[Filtered]',
      headers: {},
    });
  });

  test.each([
    [
      'a nested callbackPath query',
      `/users/sign_in?${new URLSearchParams({
        callbackPath: `/pages-auth?audience=pages&state=${FAKE_SECRET}`,
      }).toString()}`,
      '/users/sign_in?callbackPath=[Filtered]',
    ],
    ['a share token path', `/s/${FAKE_JWT}`, '/s/:share_token'],
  ])(
    'applies the URL policy to the request path of %s in captureRequestError',
    async (name, path, expected) => {
      captureRequestError(
        new Error(`render failed: ${name}`),
        { path, method: 'GET', headers: { host: 'app.kilo.sh' } },
        { routerKind: 'App Router', routePath: '/users/sign_in', routeType: 'render' }
      );

      const event = await sentEventFor(`render failed: ${name}`);

      expect(event?.contexts?.nextjs).toEqual({
        request_path: expected,
        router_kind: 'App Router',
        router_path: '/users/sign_in',
        route_type: 'render',
      });
    }
  );

  test('sends only the user id', async () => {
    withScope(scope => {
      scope.setUser({
        id: 'user-fake-0123',
        email: 'person@example.com',
        ip_address: '192.0.2.44',
        username: FAKE_SECRET,
      });
      captureException(new Error('lookup failed'));
    });

    const [event] = await sentEvents();

    expect(event?.user).toEqual({ id: 'user-fake-0123' });
  });

  test('sends a Drizzle query error without bound values or database input', async () => {
    const query = 'update "dolthub_installations" set "access_token" = $1 where "id" = $2';
    captureException(
      new DrizzleQueryError(
        query,
        [FAKE_SECRET, 'installation-1'],
        Object.assign(new Error(`invalid input syntax for type uuid: "${FAKE_DB_INPUT}"`), {
          code: '22P02',
        })
      )
    );

    const event = await sentEventFor('invalid input syntax for type uuid: "[Filtered]"');

    expect(event?.fingerprint).toEqual(['drizzle-query-error', '22P02', 'PostgresError']);
    expect(event?.exception?.values?.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: 'PostgresError', value: 'invalid input syntax for type uuid: "[Filtered]"' },
    ]);
    expect(event?.contexts?.drizzle_query).toEqual({ query });
    expect(JSON.stringify(event)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(event)).not.toContain(FAKE_DB_INPUT);
  });

  test('sends a Drizzle query error without a cause and without bound values', async () => {
    const query = 'insert into "kilocode_users" ("email") values ($1)';
    captureException(new DrizzleQueryError(query, [FAKE_SECRET]));

    const event = await sentEventFor(`Failed query: ${query}`);

    expect(event?.fingerprint).toEqual(['drizzle-query-error', 'generic', 'DrizzleQueryError']);
    expect(event?.contexts?.drizzle_query).toEqual({ query });
    expect(JSON.stringify(event)).not.toContain(FAKE_SECRET);
  });

  test('sends a tRPC procedure error with safe database diagnostics', async () => {
    const query = 'select * from items where id = $1';
    const cause = Object.assign(
      new Error(`invalid input syntax for type uuid: "${FAKE_DB_INPUT}"`),
      {
        code: '22P02',
      }
    );
    const t = initTRPC.create();
    const caller = t
      .router({
        lookup: t.procedure.use(trpcMiddleware({ attachRpcInput: false })).query(() => {
          throw new DrizzleQueryError(query, [FAKE_SECRET], cause);
        }),
      })
      .createCaller({});

    await expect(caller.lookup()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    const [event] = await sentEvents();
    expect(event).toBeDefined();
    expect(JSON.stringify(event)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(event)).not.toContain(FAKE_DB_INPUT);
    expect(event?.fingerprint).toEqual(['drizzle-query-error', '22P02', 'PostgresError']);
    expect(event?.tags).toMatchObject({ 'db.error_code': '22P02' });
    expect(event?.contexts?.drizzle_query).toEqual({ query });
    expect(event?.contexts?.trpc).toEqual({ procedure_path: 'lookup', procedure_type: 'query' });
    expect(event?.exception?.values).toHaveLength(1);
    expect(event?.exception?.values?.[0]).toMatchObject({
      type: 'PostgresError',
      value: 'invalid input syntax for type uuid: "[Filtered]"',
      stacktrace: { frames: expect.any(Array) },
      mechanism: { handled: false, type: 'auto.rpc.trpc.middleware' },
    });
  });

  test('sends no error event for a forbidden tRPC procedure', async () => {
    const t = initTRPC.create();
    const caller = t
      .router({
        lookup: t.procedure.use(trpcMiddleware({ attachRpcInput: false })).query(() => {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' });
        }),
      })
      .createCaller({});

    await expect(caller.lookup()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await sentEvents()).toHaveLength(0);
  });

  test('classifies the deliberate self-target refusal and keeps a cross-session refusal reportable', async () => {
    const workerRefusal = (clientErrorCode?: string) =>
      Object.assign(new Error('Cloud Agent target cannot be the parent session'), {
        name: 'TRPCClientError',
        data: {
          code: 'FORBIDDEN',
          httpStatus: 403,
          ...(clientErrorCode === undefined
            ? {}
            : {
                clientError: {
                  code: clientErrorCode,
                  message: 'Cloud Agent target cannot be the parent session',
                  retryable: false,
                },
              }),
        },
      });

    const t = initTRPC.create();
    const caller = t
      .router({
        selfTarget: t.procedure
          .use(trpcMiddleware({ attachRpcInput: false }))
          .use(cloudAgentSelfTargetMiddleware)
          .query(() => {
            throw workerRefusal(CLOUD_AGENT_SELF_TARGET_ERROR_CODE);
          }),
        crossSession: t.procedure
          .use(trpcMiddleware({ attachRpcInput: false }))
          .use(cloudAgentSelfTargetMiddleware)
          .query(() => {
            throw Object.assign(
              new Error('Cloud Agent target is not a direct child of this parent'),
              {
                name: 'TRPCClientError',
                data: { code: 'FORBIDDEN', httpStatus: 403 },
              }
            );
          }),
      })
      .createCaller({});

    await expect(caller.selfTarget()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
    });
    expect(await sentEvents()).toHaveLength(0);

    await expect(caller.crossSession()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    const [event] = await sentEvents();
    expect(event?.exception?.values?.[0]?.value).toContain(
      'Cloud Agent target is not a direct child of this parent'
    );
  });

  test.each([
    ['BAD_REQUEST', 400],
    ['FORBIDDEN', 403],
    ['NOT_FOUND', 404],
    ['PRECONDITION_FAILED', 412],
    ['PAYMENT_REQUIRED', 402],
  ])('sends no error event for a captured worker %s refusal', async (code, httpStatus) => {
    // The Cloud Agent client captures the worker answer before the web router
    // turns it into a TRPCError. A TRPCClientError carries its tRPC code in
    // `data`, not in `.code`, so the 4xx filter must read both shapes.
    const refusal = Object.assign(new Error('worker refused the request'), {
      name: 'TRPCClientError',
      data: { code, httpStatus },
    });

    captureException(refusal);

    expect(await sentEvents()).toHaveLength(0);
  });

  test('keeps a captured worker server failure', async () => {
    captureException(
      Object.assign(new Error('worker failed'), {
        name: 'TRPCClientError',
        data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
      })
    );

    expect(await sentEvents()).toHaveLength(1);
  });

  test('groups Cloud Agent worker errors by allowlisted procedure and code, not stack or message', async () => {
    const t = initTRPC.create();
    const read = t.procedure
      .use(trpcMiddleware({ attachRpcInput: false }))
      .input(z.object({ code: z.string(), message: z.string() }))
      .query(({ input }) => {
        const cause = Object.assign(new Error(input.message), {
          name: 'TRPCClientError',
          data: { code: input.code },
        });
        const error = new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause });
        error.stack = 'TRPCError\n    at sharedFrame (/app/rpc.js:12:34)';
        cause.stack = 'TRPCClientError\n    at sharedFrame (/app/rpc.js:12:34)';
        throw error;
      });
    const cloudAgentNext = t.router({ getAgentBoard: read, getBackgroundActivity: read });
    const caller = t
      .router({ cloudAgentNext, organizations: t.router({ cloudAgentNext }), lookup: read })
      .createCaller({});

    const precondition = 'PRECONDITION_FAILED';
    const boardKey = ['cloud-agent-trpc', 'cloudAgentNext.getAgentBoard', precondition];
    const cases = [
      [caller.cloudAgentNext.getAgentBoard, precondition, boardKey],
      [
        caller.cloudAgentNext.getBackgroundActivity,
        precondition,
        ['cloud-agent-trpc', 'cloudAgentNext.getBackgroundActivity', precondition],
      ],
      [caller.cloudAgentNext.getAgentBoard, precondition, boardKey],
      [
        caller.cloudAgentNext.getAgentBoard,
        'SERVICE_UNAVAILABLE',
        ['cloud-agent-trpc', 'cloudAgentNext.getAgentBoard', 'SERVICE_UNAVAILABLE'],
      ],
      [
        caller.organizations.cloudAgentNext.getAgentBoard,
        precondition,
        ['cloud-agent-trpc', 'organizations.cloudAgentNext.getAgentBoard', precondition],
      ],
      [
        caller.organizations.cloudAgentNext.getBackgroundActivity,
        precondition,
        ['cloud-agent-trpc', 'organizations.cloudAgentNext.getBackgroundActivity', precondition],
      ],
      [caller.lookup, precondition, undefined],
      [caller.cloudAgentNext.getAgentBoard, 'toString', undefined],
    ] as const;

    let sharedStack: unknown;
    for (const [index, [call, code, fingerprint]] of cases.entries()) {
      const message = `Example failure ${index}`;
      await expect(call({ code, message })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });
      const event = await sentEventFor(message);
      expect(event).toBeDefined();
      const stack = event?.exception?.values?.map(({ stacktrace }) => stacktrace);
      expect(stack?.[0]?.frames).toEqual(
        expect.arrayContaining([expect.objectContaining({ function: 'sharedFrame' })])
      );
      sharedStack ??= stack;
      expect(stack).toEqual(sharedStack);
      expect(event?.fingerprint).toEqual(fingerprint);
    }

    const message = 'Example with an existing fingerprint';
    await withScope(async scope => {
      scope.setFingerprint(['existing-group']);
      await expect(
        caller.cloudAgentNext.getAgentBoard({ code: precondition, message })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });
    });
    expect((await sentEventFor(message))?.fingerprint).toEqual(['existing-group']);
  });

  test('drops the expected wrapper socket loss of the passive Cloud Agent reads', async () => {
    const t = initTRPC.create();
    const read = t.procedure.use(trpcMiddleware({ attachRpcInput: false })).query(() => {
      throw workerReadFailure(
        WRAPPER_SOCKET_LOSS_ERROR_CODE,
        'Agent board is temporarily unavailable'
      );
    });
    const cloudAgentNext = t.router({
      getAgentBoard: read,
      getBackgroundActivity: read,
    });
    const caller = t
      .router({ cloudAgentNext, organizations: t.router({ cloudAgentNext }) })
      .createCaller({});

    const reads = [
      caller.cloudAgentNext.getAgentBoard,
      caller.cloudAgentNext.getBackgroundActivity,
      caller.organizations.cloudAgentNext.getAgentBoard,
      caller.organizations.cloudAgentNext.getBackgroundActivity,
    ];
    for (const read of reads) {
      await expect(read()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    }

    expect(await sentEvents()).toHaveLength(0);
  });

  test('still reports a genuine Cloud Agent read failure with the same message', async () => {
    const t = initTRPC.create();
    const message = 'Agent board is temporarily unavailable';
    const read = t.procedure.use(trpcMiddleware({ attachRpcInput: false })).query(() => {
      throw workerReadFailure('SERVICE_UNAVAILABLE', message);
    });
    const caller = t.router({ cloudAgentNext: t.router({ getAgentBoard: read }) }).createCaller({});

    await expect(caller.cloudAgentNext.getAgentBoard()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });

    const event = await sentEventFor(message);
    expect(event?.fingerprint).toEqual([
      'cloud-agent-trpc',
      'cloudAgentNext.getAgentBoard',
      'SERVICE_UNAVAILABLE',
    ]);
  });

  test('does not drop the wrapper socket-loss marker from an unrelated procedure', async () => {
    const t = initTRPC.create();
    const message = 'Socket loss on a write';
    const caller = t
      .router({
        lookup: t.procedure.use(trpcMiddleware({ attachRpcInput: false })).query(() => {
          throw workerReadFailure(WRAPPER_SOCKET_LOSS_ERROR_CODE, message);
        }),
      })
      .createCaller({});

    await expect(caller.lookup()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(await sentEventFor(message)).toBeDefined();
  });

  test('filters only the typed session messages page timeout across server bundles', async () => {
    const t = initTRPC.create();
    const procedure = t.procedure.use(trpcMiddleware({ attachRpcInput: false }));
    const routeErrors: Error[] = [];
    jest.isolateModules(() => {
      const { TRPCError: RouteTRPCError } = jest.requireActual<typeof TRPCServer>('@trpc/server');
      const { ServiceFetchTimeoutError: RouteTimeout } = jest.requireActual<
        typeof ServiceFetchTimeout
      >('@kilocode/web-shared/lib/service-fetch-timeout');
      const unavailable = (cause: Error) =>
        new RouteTRPCError({ code: 'SERVICE_UNAVAILABLE', cause });
      const timeout = () => new RouteTimeout(8_000, 8_000, 'response_body');
      routeErrors.push(
        unavailable(timeout()),
        unavailable(
          Object.assign(new Error('Unexpected transcript failure'), {
            name: 'ServiceFetchTimeoutError',
          })
        ),
        unavailable(timeout())
      );
    });
    const [pageTimeout, pageUnavailable, otherTimeout] = routeErrors;
    expect(pageTimeout).toBeInstanceOf(Error);
    expect(pageTimeout).not.toBeInstanceOf(TRPCError);
    expect(pageTimeout.cause).toMatchObject({ name: 'ServiceFetchTimeoutError' });
    expect(pageTimeout.cause).not.toBeInstanceOf(ServiceFetchTimeoutError);
    let pageError = pageTimeout;
    const caller = t
      .router({
        cliSessionsV2: t.router({
          getSessionMessagesPage: procedure.query(() => {
            throw pageError;
          }),
          getSessionMessages: procedure.query(() => {
            throw otherTimeout;
          }),
        }),
      })
      .createCaller({});

    await expect(caller.cliSessionsV2.getSessionMessagesPage()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(await sentEvents()).toHaveLength(0);

    pageError = pageUnavailable;
    await expect(caller.cliSessionsV2.getSessionMessagesPage()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await expect(caller.cliSessionsV2.getSessionMessages()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect((await sentEvents()).map(event => event.contexts?.trpc?.procedure_path).sort()).toEqual([
      'cliSessionsV2.getSessionMessages',
      'cliSessionsV2.getSessionMessagesPage',
    ]);
  });

  test('filters a retryable Session Ingest 503 on the session messages page only', async () => {
    const t = initTRPC.create();
    const procedure = t.procedure.use(trpcMiddleware({ attachRpcInput: false }));
    const routeErrors: Error[] = [];
    jest.isolateModules(() => {
      const { TRPCError: RouteTRPCError } = jest.requireActual<typeof TRPCServer>('@trpc/server');
      // Another bundle's copy of the client class: the filter matches it by
      // name, so it must not be an instance of anything this test imports.
      const unavailable = () =>
        Object.assign(new Error('Session Ingest is temporarily unavailable'), {
          name: 'SessionIngestUnavailableError',
        });
      routeErrors.push(
        new RouteTRPCError({ code: 'SERVICE_UNAVAILABLE', cause: unavailable() }),
        new RouteTRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          cause: new Error('Unexpected transcript failure'),
        }),
        new RouteTRPCError({ code: 'SERVICE_UNAVAILABLE', cause: unavailable() })
      );
    });
    const [pageUnavailable, pageUnexpected, otherProcedureUnavailable] = routeErrors;
    let pageError = pageUnavailable;
    const caller = t
      .router({
        cliSessionsV2: t.router({
          getSessionMessagesPage: procedure.query(() => {
            throw pageError;
          }),
          getSessionMessages: procedure.query(() => {
            throw otherProcedureUnavailable;
          }),
        }),
      })
      .createCaller({});

    await expect(caller.cliSessionsV2.getSessionMessagesPage()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(await sentEvents()).toHaveLength(0);

    await expect(caller.cliSessionsV2.getSessionMessages()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect((await sentEvents()).map(event => event.contexts?.trpc?.procedure_path)).toEqual([
      'cliSessionsV2.getSessionMessages',
    ]);

    pageError = pageUnexpected;
    await expect(caller.cliSessionsV2.getSessionMessagesPage()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect((await sentEvents()).map(event => event.contexts?.trpc?.procedure_path)).toEqual([
      'cliSessionsV2.getSessionMessages',
      'cliSessionsV2.getSessionMessagesPage',
    ]);
  });

  test('removes bound values from formatted query errors in event text', async () => {
    const query = 'select *\nfrom items where id = $1';
    const error = new DrizzleQueryError(query, [`${FAKE_SECRET}\n${FAKE_DB_INPUT}`]);
    const expected = `Failed query: ${query}`;
    withIsolationScope(scope => {
      scope.setExtra('args', [{ message: error.message }]);
      addBreadcrumb({ category: 'app', message: `lookup failed: ${error.message}` });
      captureMessage(`lookup failed: ${error.message}`);
    });

    const [event] = await sentEvents();
    expect(event?.message).toBe(`lookup failed: ${expected}`);
    expect(event?.extra?.args).toEqual([{ message: expected }]);
    expect(event?.breadcrumbs?.[0]?.message).toBe(`lookup failed: ${expected}`);
    expect(JSON.stringify(event)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(event)).not.toContain(FAKE_DB_INPUT);
  });

  test('omits bound values from query error extras and keeps unrelated params', async () => {
    const query = 'select * from items where id = $1';
    const cause = Object.assign(new Error(`Invalid input: ${FAKE_DB_INPUT}`), {
      code: '22P02',
    });
    captureMessage('lookup failed', {
      extra: {
        error: new DrizzleQueryError(query, [FAKE_SECRET], cause),
        diagnostics: { query, params: ['test-mode'] },
      },
    });

    const [event] = await sentEvents();
    expect(event?.extra).toMatchObject({
      error: { query, message: `Failed query: ${query}` },
      diagnostics: { query, params: ['test-mode'] },
    });
    const serializedEvent = JSON.stringify(event);
    expect(serializedEvent.includes(FAKE_SECRET)).toBe(false);
    expect(serializedEvent.includes(FAKE_DB_INPUT)).toBe(false);
  });
});

const DENIAL_REPORTER_MODULE = '@kilocode/web-shared/lib/observability/uts-org-auth-denial';
const UTS_DENIAL_ROUTE_TEMPLATE = '/api/organizations/[id]/browser-policy';

// Public fields any caller can reproduce; only the private hint marks a denial.
const DENIAL_PUBLIC_TAGS = {
  source: 'org_auth',
  uts_org_auth_denial: 'true',
  route_template: UTS_DENIAL_ROUTE_TEMPLATE,
} as const;

// One distinct sentinel per inherited location, so a leak identifies its source.
const DENIAL_SENTINELS = {
  userId: 'synthetic-denial-user-4f1c8a72',
  urlPath: 'synthetic-denial-url-path-7d2e9b04',
  queryKey: 'synthetic-denial-query-key-9b3e5d61',
  queryValue: 'synthetic-denial-query-value-3a8c6f25',
  referer: 'synthetic-denial-referer-2a7c4e90',
  pathname: 'synthetic-denial-x-pathname-6c1d8e40',
  cookie: 'synthetic-denial-cookie-0b7a3f52',
  body: 'synthetic-denial-body-8d4e2a16',
  sampling: 'synthetic-denial-sampling-5f9c1b73',
  breadcrumb: 'synthetic-denial-breadcrumb-6d8f1b35',
  context: 'synthetic-denial-context-0e9a7c48',
  extra: 'synthetic-denial-extra-5b2d8f16',
  tag: 'synthetic-denial-tag-3c6e9a04',
  fingerprint: 'synthetic-denial-fingerprint-8e5c0b27',
  attachment: 'synthetic-denial-attachment-1d4f7a26',
} as const;

describe('UTS organization-membership denial marker', () => {
  test('sends only the fixed marked warning with the safe route template', async () => {
    const sentinel = DENIAL_SENTINELS;
    let routeReporter: DenialReporterModule | undefined;

    withIsolationScope(scope => {
      scope.setUser({
        id: sentinel.userId,
        email: `${sentinel.userId}@example.test`,
        username: sentinel.userId,
      });
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          url: `https://app.kilo.sh/api/organizations/${sentinel.urlPath}?${sentinel.queryKey}=${sentinel.queryValue}&view=summary`,
          method: 'GET',
          query_string: `${sentinel.queryKey}=${sentinel.queryValue}&view=summary`,
          data: { request_body: sentinel.body },
          cookies: { session: sentinel.cookie },
          headers: {
            host: 'app.kilo.sh',
            cookie: `session=${sentinel.cookie}`,
            referer: `https://app.kilo.sh/organizations/${sentinel.referer}/settings?tab=members`,
            'x-pathname': `/api/organizations/${sentinel.pathname}`,
            'x-request-id': 'req_synthetic_denial',
          },
        },
        // Scope sampling metadata would otherwise reach the envelope trace header.
        dynamicSamplingContext: {
          trace_id: sentinel.sampling,
          public_key: 'fakepublickey',
          sampled: 'true',
        },
      });
      scope.setContext('denial_context', {
        organization_id: sentinel.context,
        subject: sentinel.context,
      });
      scope.setExtra('denial_extra', { subject: sentinel.extra });
      scope.setTag('denial_tag', sentinel.tag);
      scope.setFingerprint([sentinel.fingerprint]);
      scope.addAttachment({
        filename: 'synthetic-denial-attachment.txt',
        data: sentinel.attachment,
      });
      addBreadcrumb({
        category: 'fetch',
        message: `GET /organizations/${sentinel.breadcrumb}`,
        data: { organization_id: sentinel.breadcrumb },
      });

      // A separate route bundle evaluates the reporter a second time. The real
      // Sentry SDK stays shared through its global carrier, so the main graph's
      // beforeSend and memory transport still see this capture.
      jest.isolateModules(() => {
        const routeModule = jest.requireActual<DenialReporterModule>(DENIAL_REPORTER_MODULE);
        routeReporter = routeModule;
        routeModule.captureUtsOrgMembershipDenial(UTS_DENIAL_ROUTE_TEMPLATE);
      });
    });

    const loadedRouteReporter = routeReporter;
    if (!loadedRouteReporter) {
      throw new Error('the route-side denial reporter was not loaded');
    }
    // A module-local marker (such as a module-scoped Symbol) differs between
    // these two evaluations, so the main graph's hook would not recognize the
    // hint; the event would keep the user, request, breadcrumbs and extras
    // asserted absent below. The unchanged identical-public-field control is
    // the shape of that failure.
    expect(loadedRouteReporter.captureUtsOrgMembershipDenial).not.toBe(
      captureUtsOrgMembershipDenial
    );
    expect(loadedRouteReporter.getUtsOrgMembershipDenialTags).not.toBe(
      getUtsOrgMembershipDenialTags
    );
    expect(jest.isMockFunction(captureEvent)).toBe(false);
    expect(jest.isMockFunction(loadedRouteReporter.captureUtsOrgMembershipDenial)).toBe(false);

    const items = await sentItems();
    const eventEnvelopes = sentEnvelopes.filter(envelope =>
      (envelope[1] as SentEnvelopeItem[]).some(([header]) => header.type === 'event')
    );
    expect(eventEnvelopes).toHaveLength(1);
    const denialEnvelope = eventEnvelopes[0];
    if (!denialEnvelope) {
      throw new Error('the marked UTS denial envelope was not sent');
    }

    const event = items
      .filter(item => item.type === 'event')
      .map(item => item.payload as Event)
      .find(candidate => candidate.message === UTS_ORG_AUTH_DENIAL_MESSAGE);
    if (!event) {
      throw new Error('the marked UTS denial event was not sent');
    }

    // Whole envelope: only the fixed event item, no attachment item, no trace header.
    const envelopeHeader = denialEnvelope[0] as DenialEnvelopeHeader;
    const envelopeItems = denialEnvelope[1] as SentEnvelopeItem[];
    expect(
      Object.entries(envelopeHeader)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key)
        .sort()
    ).toEqual(['event_id', 'sdk', 'sent_at']);
    expect(envelopeHeader.event_id).toBe(event.event_id);
    expect(envelopeHeader.sdk).toEqual({
      name: expect.stringMatching(/^sentry\.javascript\./),
      version: expect.any(String),
    });
    const sentAt = envelopeHeader.sent_at;
    if (typeof sentAt !== 'string') {
      throw new Error('the denial envelope has no sent_at');
    }
    expect(new Date(sentAt).toISOString()).toBe(sentAt);
    expect(envelopeItems.map(([header]) => header)).toEqual([{ type: 'event' }]);
    expect(envelopeItems[0]?.[1]).toBe(event);

    // Whole event: the fixed diagnostic plus the SDK metadata the envelope adds.
    expect(
      Object.entries(event)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key)
        .sort()
    ).toEqual(['event_id', 'level', 'message', 'sdk', 'tags', 'timestamp']);
    expect(event.timestamp).toEqual(expect.any(Number));
    expect(Number.isFinite(event.timestamp)).toBe(true);
    expect(event.level).toBe('warning');
    expect(event.message).toBe(UTS_ORG_AUTH_DENIAL_MESSAGE);
    expect(event.tags).toEqual(DENIAL_PUBLIC_TAGS);
    expect(event.sdk).toMatchObject({
      name: envelopeHeader.sdk?.name,
      version: envelopeHeader.sdk?.version,
      integrations: [],
    });
    expect(
      Object.entries(event.sdk ?? {})
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key)
        .sort()
    ).toEqual(['integrations', 'name', 'packages', 'version']);
    const sentryPackageNames = event.sdk?.packages?.map(pkg => pkg.name) ?? [];
    expect(sentryPackageNames).toContain('npm:@sentry/nextjs');
    expect(sentryPackageNames.every(name => /^npm:@sentry\/[a-z-]+$/.test(name))).toBe(true);

    expect(JSON.stringify(sentEnvelopes).toLowerCase()).not.toContain('synthetic-denial-');
  });

  test('does not treat an identical public capture as a marked denial', async () => {
    const controlUserId = 'control-user-6b2f1a83';

    withIsolationScope(scope => {
      scope.setUser({
        id: controlUserId,
        email: 'control@example.test',
        username: 'control-user',
      });
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          url: 'https://app.kilo.sh/settings/profile?email=control%40example.test&tab=summary',
          method: 'GET',
          query_string: 'email=control%40example.test&tab=summary',
          headers: {
            host: 'app.kilo.sh',
            referer: 'https://app.kilo.sh/settings/profile?tab=account',
            'x-request-id': 'req_synthetic_control',
          },
        },
      });
      scope.setExtra('control_extra', { surface: 'settings' });
      addBreadcrumb({
        category: 'fetch',
        message: 'GET /settings/profile',
        data: { status_code: 200 },
      });

      // Same public message, level and tags as the marked denial, but the public
      // API cannot carry the private hint, so the ordinary policy stays in force.
      captureMessage(UTS_ORG_AUTH_DENIAL_MESSAGE, {
        level: 'warning',
        tags: { ...DENIAL_PUBLIC_TAGS },
      });
    });

    const [event] = await sentEvents();
    if (!event) {
      throw new Error('the identical public capture was not sent');
    }

    expect(event.message).toBe(UTS_ORG_AUTH_DENIAL_MESSAGE);
    expect(event.level).toBe('warning');
    expect(event.tags).toEqual(DENIAL_PUBLIC_TAGS);
    expect(event.user).toEqual({ id: controlUserId });
    expect(event.request?.url).toBe('https://app.kilo.sh/settings/profile?tab=%5BFiltered%5D');
    expect(event.request?.query_string).toBe('tab=[Filtered]');
    expect(event.request?.headers?.referer).toBe('https://app.kilo.sh/settings/profile');
    expect(event.extra?.control_extra).toEqual({ surface: 'settings' });
    expect(event.breadcrumbs?.map(breadcrumb => breadcrumb.category)).toEqual(['fetch']);
  });
});
