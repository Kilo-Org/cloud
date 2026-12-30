import { readFileSync } from 'node:fs';

import { describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import {
  UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
  UNCONFIRMED_MESSAGE_SEND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  AccountBlockedError,
  RetryAfterError,
  TrpcErrorDataSchema,
  trpcErrorFormatter,
} from './transport';

function format(cause: unknown) {
  const error = new TRPCError({
    code: 'FORBIDDEN',
    message: 'Explicit support access is required for this organization',
    cause,
  });
  return trpcErrorFormatter({
    shape: {
      message: error.message,
      code: -32003,
      data: {
        code: 'FORBIDDEN',
        httpStatus: 403,
        path: 'organizations.usageStats',
        stack: undefined,
      },
    },
    error,
  } as never);
}

function shapeFor(error: TRPCError) {
  return {
    message: error.message,
    code: -32603,
    data: {
      code: error.code,
      httpStatus: 403,
      path: 'admin.test',
      stack: '',
    },
  };
}

describe('tRPC catalog family contract', () => {
  const workspaceYaml = readFileSync(
    new URL('../../../../../pnpm-workspace.yaml', import.meta.url),
    'utf8'
  );

  function catalogVersion(name: string): string {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`^  '${escaped}': (.+)$`, 'm').exec(workspaceYaml);
    if (match === null) throw new Error(`missing catalog entry for ${name}`);
    return match[1].trim();
  }

  test('keeps the @trpc v11 family on one exact version', () => {
    const versions = [
      catalogVersion('@trpc/client'),
      catalogVersion('@trpc/server'),
      catalogVersion('@trpc/tanstack-react-query'),
    ];
    expect(versions).toEqual(['11.36.15', '11.36.15', '11.36.15']);
  });
});

describe('TrpcErrorDataSchema clientError contract', () => {
  const baseData = {
    code: 'FORBIDDEN',
    httpStatus: 403,
    zodError: null,
  };

  test('accepts a canonical uppercase clientError code', () => {
    expect(
      TrpcErrorDataSchema.parse({
        ...baseData,
        clientError: { code: 'PENDING_QUEUE_FULL', message: 'Queue is full', retryable: true },
      }).clientError
    ).toEqual({ code: 'PENDING_QUEUE_FULL', message: 'Queue is full', retryable: true });
  });

  test.each(['lowercase', '9INVALID', '_PRIVATE', 'HAS-DASH'])(
    'rejects malformed clientError code %j',
    code => {
      expect(
        TrpcErrorDataSchema.safeParse({
          ...baseData,
          clientError: { code, message: 'nope', retryable: false },
        }).success
      ).toBe(false);
    }
  );
});

describe('trpcErrorFormatter support access reason', () => {
  test('surfaces the support access denial reason to the client', () => {
    expect(format({ supportAccessReason: 'support_grant_expired' }).data).toMatchObject({
      supportAccessReason: 'support_grant_expired',
    });
  });

  test.each(['support_grant_required', 'support_grant_revoked'])('passes through %s', reason => {
    expect(format({ supportAccessReason: reason }).data.supportAccessReason).toBe(reason);
  });

  test('omits the field when the cause has no reason', () => {
    expect(format({ unrelated: true }).data).not.toHaveProperty('supportAccessReason');
  });
});

describe('trpcErrorFormatter accountBlocked data', () => {
  test.each(['account_blocked', 'email_domain_blocked'] as const)(
    'surfaces a %s refusal without asking the client to sign out',
    reason => {
      const error = new TRPCError({
        code: 'FORBIDDEN',
        message: 'Account access is blocked',
        cause: new AccountBlockedError(reason),
      });

      const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

      expect(result.data.accountBlocked).toBe(true);
      expect(result.data.accountBlockedReason).toBe(reason);
      expect(result.data.authRequired).toBeUndefined();
    }
  );

  test('omits accountBlocked for an ordinary error', () => {
    const error = new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data.accountBlocked).toBeUndefined();
    expect(result.data.accountBlockedReason).toBeUndefined();
  });
});

describe('trpcErrorFormatter step-up data', () => {
  test('exposes only the stable step-up contract', () => {
    const error = new TRPCError({
      code: 'FORBIDDEN',
      message: 'MFA is required for this action',
      cause: new StepUpRequiredError({
        code: 'MFA_EXPIRED',
        actionClass: 'platform_read',
        purpose: 'session',
        maxAgeSeconds: 900,
      }),
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data.stepUp).toEqual({
      code: 'MFA_EXPIRED',
      actionClass: 'platform_read',
      purpose: 'session',
      maxAgeSeconds: 900,
      binding: null,
    });
  });

  test('exposes the operation binding of an operation-class refusal', () => {
    const error = new TRPCError({
      code: 'FORBIDDEN',
      message: 'MFA is required for this action',
      cause: new StepUpRequiredError({
        code: 'MFA_REQUIRED',
        actionClass: 'sensitive_write',
        purpose: 'operation',
        maxAgeSeconds: 300,
        binding: {
          actionClass: 'sensitive_write',
          surface: 'trpc',
          route: 'admin.users.update',
          method: 'mutation',
          targetKind: 'user',
          targetId: 'target-user',
        },
      }),
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data.stepUp).toEqual({
      code: 'MFA_REQUIRED',
      actionClass: 'sensitive_write',
      purpose: 'operation',
      maxAgeSeconds: 300,
      binding: {
        actionClass: 'sensitive_write',
        surface: 'trpc',
        route: 'admin.users.update',
        method: 'mutation',
        targetKind: 'user',
        targetId: 'target-user',
      },
    });
  });

  test('omits step-up data for an ordinary error', () => {
    const error = new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data.stepUp).toBeUndefined();
  });
});

describe('trpcErrorFormatter retry-after data', () => {
  test('surfaces a worker Retry-After in the typed error data', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Benchmark service is temporarily overloaded.',
      cause: new RetryAfterError(5),
    });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).toMatchObject({
      retryAfterSeconds: 5,
    });
  });

  test('omits the field when the cause carries no wait', () => {
    const error = new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'busy' });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).not.toHaveProperty(
      'retryAfterSeconds'
    );
  });

  test('surfaces a Worker retryAt alongside the wait', () => {
    const retryAt = '2026-10-17T00:00:00.000Z';
    const error = new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'quota reached',
      cause: new RetryAfterError(5, retryAt),
    });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).toMatchObject({
      retryAfterSeconds: 5,
      retryAt,
    });
  });

  test('keeps retryAt when no positive wait was known', () => {
    const retryAt = '2026-10-17T00:00:00.000Z';
    const error = new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'quota reached',
      cause: new RetryAfterError(undefined, retryAt),
    });

    const data = trpcErrorFormatter({ shape: shapeFor(error), error } as never).data;
    expect(data).toMatchObject({ retryAt });
    expect(data).not.toHaveProperty('retryAfterSeconds');
  });
});

describe('trpcErrorFormatter explicit structured cause data', () => {
  test('projects validated error and retryable cause fields', () => {
    const error = new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Terminal unavailable until the workspace is prepared',
      cause: {
        error: 'TERMINAL_WORKSPACE_NOT_READY',
        retryable: true,
        secret: 'must not leak',
      },
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).toMatchObject({
      error: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: true,
      clientError: {
        code: 'TERMINAL_WORKSPACE_NOT_READY',
        message: 'Terminal unavailable until the workspace is prepared',
        retryable: true,
      },
    });
    expect(result.data).not.toHaveProperty('secret');
  });

  test.each([
    null,
    'failure',
    { error: 'lowercase_code', retryable: true },
    { error: 'VALID_CODE' },
    { error: 'VALID_CODE', retryable: 'yes' },
    { arbitrary: 'exception detail' },
  ])('ignores malformed cause %j without leaking it', cause => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Terminal unavailable',
      cause,
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).not.toHaveProperty('error');
    expect(result.data).not.toHaveProperty('clientError');
    expect(result.data).not.toHaveProperty('arbitrary');
  });

  test('preserves retryable: false from an explicit structured cause', () => {
    const error = new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Terminal permanently unavailable',
      cause: { error: 'TERMINAL_WORKSPACE_NOT_READY', retryable: false },
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).toMatchObject({
      error: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: false,
      clientError: {
        code: 'TERMINAL_WORKSPACE_NOT_READY',
        message: 'Terminal permanently unavailable',
        retryable: false,
      },
    });
  });

  test.each([
    { error: 'VALID_CODE', retryable: true, message: 'cause message must not override' },
    { error: 'VALID_CODE', retryable: true, message: undefined },
  ])('projects the TRPCError message and never leaks cause.message %j', cause => {
    const error = new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'TRPC error message',
      cause,
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).toMatchObject({
      error: 'VALID_CODE',
      retryable: true,
      clientError: {
        code: 'VALID_CODE',
        message: 'TRPC error message',
        retryable: true,
      },
    });
    expect(result.data).not.toHaveProperty('message');
  });

  test.each([
    { error: 'VALID_CODE', retryable: true, message: 42 },
    { error: 'VALID_CODE', retryable: true, message: null },
    { error: 'VALID_CODE', retryable: true, message: { text: 'nested' } },
    { error: 42, retryable: true },
    { error: null, retryable: true },
    { error: { code: 'VALID_CODE' }, retryable: true },
  ])('ignores non-string explicit cause fields %j', cause => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Terminal unavailable',
      cause,
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).not.toHaveProperty('error');
    expect(result.data).not.toHaveProperty('retryable');
    expect(result.data).not.toHaveProperty('clientError');
  });

  test('omits a non-string supportAccessReason', () => {
    const error = new TRPCError({
      code: 'FORBIDDEN',
      message: 'Explicit support access is required',
      cause: { supportAccessReason: 123 },
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).not.toHaveProperty('supportAccessReason');
  });
});

describe('trpcErrorFormatter unconfirmed initial admission data', () => {
  test('keeps the refusal distinct without calling it retryable', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
    });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).toMatchObject({
      retryable: false,
      clientError: {
        code: 'SERVICE_UNAVAILABLE',
        message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
        retryable: false,
      },
    });
  });

  test('takes precedence over a retryable explicit structured cause', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
      cause: { error: 'TERMINAL_UNAVAILABLE', retryable: true },
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).toMatchObject({
      retryable: false,
      clientError: {
        code: 'SERVICE_UNAVAILABLE',
        message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
        retryable: false,
      },
    });
    expect(result.data).not.toHaveProperty('error');
  });

  test('does not trigger when the tRPC code is not SERVICE_UNAVAILABLE', () => {
    const error = new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).not.toHaveProperty('retryable');
    expect(result.data).not.toHaveProperty('clientError');
  });
});

describe('trpcErrorFormatter unconfirmed message send data', () => {
  test('keeps the refusal distinct without calling it retryable', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
    });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).toMatchObject({
      retryable: false,
      clientError: {
        code: 'SERVICE_UNAVAILABLE',
        message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
        retryable: false,
      },
    });
  });

  test('keeps an unconfirmed refusal consistent with an explicit error cause', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
      cause: { error: 'TERMINAL_UNAVAILABLE', retryable: true },
    });

    const result = trpcErrorFormatter({ shape: shapeFor(error), error } as never);

    expect(result.data).toMatchObject({
      retryable: false,
      clientError: {
        code: 'SERVICE_UNAVAILABLE',
        message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
        retryable: false,
      },
    });
    expect(result.data).not.toHaveProperty('error');
  });

  test('leaves an ordinary 503 without the retryable projection', () => {
    const error = new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'busy' });

    expect(trpcErrorFormatter({ shape: shapeFor(error), error } as never).data).not.toHaveProperty(
      'clientError'
    );
  });
});
