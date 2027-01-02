import { describe, expect, test } from '@jest/globals';
import { organizationRestAccessContext } from '@kilocode/web-shared/routers/organizations/utils';
import { codeIndexingSsoContext } from './uts';

type RestAuthInput = Parameters<typeof organizationRestAccessContext>[0];

function restAuth(extra: Record<string, unknown>): RestAuthInput {
  return {
    user: { id: 'user-1', is_bot: false },
    authFailedResponse: null,
    ...extra,
  } as unknown as RestAuthInput;
}

const request = { headers: new Headers(), method: 'GET' };

describe('codeIndexingSsoContext', () => {
  test('keeps a verified runtime-proxied credential exempt when built from REST auth', () => {
    const ctx = codeIndexingSsoContext(
      organizationRestAccessContext(
        restAuth({ credential: 'delegated_workload', cloudAgentRuntimeProxied: true }),
        request
      )
    );

    expect(ctx.cloudAgentRuntimeProxied).toBe(true);
    expect(ctx.browserSso).toBeUndefined();
  });

  test('fails closed for a bare delegated workload credential', () => {
    const ctx = codeIndexingSsoContext(
      organizationRestAccessContext(restAuth({ credential: 'delegated_workload' }), request)
    );

    expect(ctx.cloudAgentRuntimeProxied).toBeUndefined();
    expect(ctx.browserSso).toEqual({});
  });
});
