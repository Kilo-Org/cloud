import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createUtsAccountOperator } from './account-operator';
import type { AccountImportRequest, WebMirrorImportRequest } from './subjects';

const snapshot: AccountImportRequest = {
  app_user_id: 'fixture',
  primary_email: 'fixture@example.test',
  source_version: 42,
  status: 'active',
  verified_identities: [],
  passkeys: [],
  sso_authority: null,
};
const issuer = 'http://127.0.0.1:5151/';

function operator(answer: () => Response) {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => answer());
  const mint = vi.fn().mockResolvedValue('synthetic-token');
  return { ...createUtsAccountOperator({ issuer, mint, fetchImpl }), fetchImpl, mint };
}

describe('account import delivery', () => {
  it('authenticates the exact contract and keeps the manual response unchanged', async () => {
    const account = operator(() =>
      Response.json({ outcome: 'already_imported', account_id: 'fixture' })
    );
    expect(await account.importAccount(snapshot)).toEqual({ outcome: 'already_imported' });
    expect(account.mint).toHaveBeenCalledWith({ audience: 'uts', scope: 'uts:accounts.import' });
    const [url, init] = account.fetchImpl.mock.calls[0];
    expect(url).toHaveProperty('href', 'http://127.0.0.1:5151/internal/accounts/import');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer synthetic-token' },
    });
  });

  it('never confirms success for a different account', async () => {
    const account = operator(() => Response.json({ outcome: 'imported', account_id: 'other' }));
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 200,
      retryAfterMs: 0,
    });
  });

  it('preserves throttling instructions even if the error body is not JSON', async () => {
    const account = operator(
      () => new Response('busy', { status: 429, headers: { 'Retry-After': '123' } })
    );
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 429,
      retryAfterMs: 123_000,
    });
  });

  it('accepts an HTTP date and rejects malformed Retry-After values', async () => {
    const later = new Date(Date.now() + 120_000).toUTCString();
    const account = operator(
      () => new Response(null, { status: 503, headers: { 'Retry-After': later } })
    );
    expect((await account.deliverAccountImport(snapshot)).retryAfterMs).toBeGreaterThan(115_000);
    const malformed = operator(
      () => new Response(null, { status: 503, headers: { 'Retry-After': '1.5' } })
    );
    expect((await malformed.deliverAccountImport(snapshot)).retryAfterMs).toBe(0);
  });

  it('caps both Retry-After forms, so one bad header cannot pause the drain for years', async () => {
    for (const header of ['999999999', new Date(Date.now() + 365 * 86_400_000).toUTCString()]) {
      const account = operator(
        () => new Response(null, { status: 503, headers: { 'Retry-After': header } })
      );
      expect((await account.deliverAccountImport(snapshot)).retryAfterMs).toBe(15 * 60_000);
    }
  });

  it('refuses an oversized reply and cancels its stream', async () => {
    let sent = 0;
    const cancelled = vi.fn();
    const account = operator(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 5 * 1024 * 1024) return controller.close();
              sent += 64 * 1024;
              controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
            },
            cancel: cancelled,
          })
        )
    );
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 200,
      retryAfterMs: 0,
    });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(sent).toBeLessThan(5 * 1024 * 1024);
  });

  it('never starts HTTP after the work deadline', async () => {
    const account = operator(() => Response.json({ outcome: 'imported', account_id: 'fixture' }));
    expect(await account.deliverAccountImport(snapshot, AbortSignal.abort())).toEqual({
      result: { outcome: 'budget_exhausted' },
      status: null,
      retryAfterMs: 0,
    });
    expect(account.fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps the receiver status when its body cannot be read', async () => {
    let reads = 0;
    class UnreadableBody extends Response {
      override json(): Promise<unknown> {
        reads++;
        return Promise.reject(new Error('aborted'));
      }
    }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () => new UnreadableBody(null, { status: 503, headers: { 'Retry-After': '7' } })
      );
    const mint = vi.fn().mockResolvedValue('synthetic-token');
    const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 503,
      retryAfterMs: 7000,
    });
    expect(reads).toBe(0);
  });

  it('cancels a held token mint at the caller deadline', async () => {
    const mint = Promise.withResolvers<string>();
    const fetchImpl = vi.fn<typeof fetch>();
    const account = createUtsAccountOperator({ issuer, mint: () => mint.promise, fetchImpl });
    const controller = new AbortController();
    const delivery = account.deliverAccountImport(snapshot, controller.signal);
    controller.abort();
    expect(await delivery).toEqual({
      result: { outcome: 'budget_exhausted' },
      status: null,
      retryAfterMs: 0,
    });
    mint.resolve('synthetic-token');
    await mint.promise;
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([401, 403] as const)(
    'keeps a header-only %i refusal when the body read is cancelled',
    async status => {
      const controller = new AbortController();
      const cancelled = vi.fn();
      let reads = 0;
      class AbortedBody extends Response {
        override json(): Promise<unknown> {
          reads++;
          return Promise.reject(new Error('aborted'));
        }
      }
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
        controller.abort();
        return new AbortedBody(new ReadableStream({ cancel: cancelled }), { status });
      });
      const mint = vi.fn().mockResolvedValue('synthetic-token');
      const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
      expect(await account.deliverAccountImport(snapshot, controller.signal)).toEqual({
        result: { outcome: 'unavailable' },
        status,
        retryAfterMs: 0,
      });
      expect(reads).toBe(0);
      expect(cancelled).toHaveBeenCalledTimes(1);
    }
  );

  it('treats a body read the caller deadline cancelled as budget exhaustion', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        controller.abort();
        stream.error(new Error('aborted'));
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(body, { status: 200 }));
    const mint = vi.fn().mockResolvedValue('synthetic-token');
    const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
    expect(await account.deliverAccountImport(snapshot, controller.signal)).toEqual({
      result: { outcome: 'budget_exhausted' },
      status: null,
      retryAfterMs: 0,
    });
  });

  it('keeps a malformed reply unavailable when the caller did not cancel', async () => {
    const account = operator(() => new Response('not json', { status: 200 }));
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 200,
      retryAfterMs: 0,
    });
  });

  it('releases the unread body of a 429 reply', async () => {
    const cancelled = vi.fn();
    const body = new ReadableStream({ cancel: cancelled });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () => new Response(body, { status: 429, headers: { 'Retry-After': '7' } })
      );
    const mint = vi.fn().mockResolvedValue('synthetic-token');
    const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 429,
      retryAfterMs: 7000,
    });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('reports a genuine network failure as unavailable', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
    const mint = vi.fn().mockResolvedValue('synthetic-token');
    const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
    expect(await account.deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: null,
      retryAfterMs: 0,
    });
  });
});

describe('versioned mirror import delivery', () => {
  const mirror: WebMirrorImportRequest = { ...snapshot, mode: 'web_mirror', rp_id: 'example.test' };
  const receipt = { outcome: 'already_imported', account_id: snapshot.app_user_id };
  const answering = (body: object, status: number) =>
    createUtsAccountOperator({
      issuer,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status })),
      mint: async () => 'synthetic-token',
    });

  it.each([
    [receipt, 200],
    [{ ...receipt, source_version: 41 }, 200],
    [{ ...receipt, source_version: 43 }, 200],
    [{ ...receipt, source_version: 42, account_id: 'oauth/another' }, 200],
    [{ ...receipt, source_version: 42 }, 409],
  ])('does not settle a mismatched success body or status', async (body, status) => {
    await expect(answering(body, status).deliverAccountImport(mirror)).resolves.toMatchObject({
      result: { outcome: 'unavailable' },
    });
  });

  it('accepts a mirror receipt of the exact attempted owner and version', async () => {
    await expect(
      answering({ ...receipt, source_version: 42 }, 200).deliverAccountImport(mirror)
    ).resolves.toMatchObject({ result: { outcome: 'already_imported', source_version: 42 } });
  });
});

it('separates a temporary registration outage from invalid evidence and authenticated readback', async () => {
  const busy = operator(() => new Response(null, { status: 503, headers: { 'Retry-After': '2' } }));
  expect(await busy.readImportContinuity()).toEqual({ status: 'unavailable', retryAfterMs: 2000 });
  const invalid = operator(() => Response.json({ openai: { status: 'not-a-registration' } }));
  expect(await invalid.readImportContinuity()).toEqual({ status: 'invalid' });
  const valid = operator(() => Response.json({ openai: { status: 'mismatch' } }));
  expect(await valid.readImportContinuity()).toEqual({
    status: 'read',
    registrations: { openai: { status: 'mismatch' } },
  });
});

it('keeps an observed continuity error answer even if the deadline aborts', async () => {
  const controller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    controller.abort();
    return new Response(null, { status: 503, headers: { 'Retry-After': '2' } });
  });
  const mint = vi.fn().mockResolvedValue('synthetic-token');
  const account = createUtsAccountOperator({ issuer, mint, fetchImpl });
  expect(await account.readImportContinuity(controller.signal)).toEqual({
    status: 'unavailable',
    retryAfterMs: 2000,
  });
});

it('returns on the scan deadline even while the service token mint is held', async () => {
  const mint = Promise.withResolvers<string>();
  const fetchImpl = vi.fn<typeof fetch>();
  const account = createUtsAccountOperator({ issuer, mint: () => mint.promise, fetchImpl });
  const deadline = new AbortController();
  const reading = account.readImportContinuity(deadline.signal);
  deadline.abort();
  expect(await reading).toEqual({ status: 'budget_exhausted' });
  mint.resolve('synthetic-token');
  await mint.promise;
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('fails the signup lookup closed at two seconds even while minting the service token', async () => {
  const controller = new AbortController();
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  const mint = Promise.withResolvers<string>();
  const fetchImpl = vi.fn<typeof fetch>();
  try {
    const account = createUtsAccountOperator({ issuer, mint: () => mint.promise, fetchImpl });
    const check = account.emailExists('fixture@example.test');
    expect(deadline).toHaveBeenCalledWith(2_000);
    controller.abort();
    expect(await check).toBeNull();
    mint.resolve('synthetic-token');
    await mint.promise;
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    deadline.mockRestore();
  }
});

describe('account retirement', () => {
  const subject = 'uts_abcdefghijklmnopqrstuvwxyz';

  function retiring(answer: (operationId: string) => Response) {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = z
        .object({ operation_id: z.string() })
        .parse(JSON.parse(z.string().parse(init?.body)));
      return answer(body.operation_id);
    });
    const mint = vi.fn().mockResolvedValue('synthetic-token');
    return { ...createUtsAccountOperator({ issuer, mint, fetchImpl }), fetchImpl, mint };
  }

  it('sends the account deletion with the revoke scope and confirms its own operation', async () => {
    const account = retiring(id => Response.json({ outcome: 'applied', operation_id: id }));
    expect(await account.retireAccount(subject, 'admin:operator')).toEqual({ outcome: 'applied' });
    expect(account.mint).toHaveBeenCalledWith({ audience: 'uts', scope: 'uts:subjects.revoke' });
    const [url, init] = account.fetchImpl.mock.calls[0];
    expect(url).toHaveProperty('href', 'http://127.0.0.1:5151/internal/subjects/revoke');
    expect(JSON.parse(z.string().parse(init?.body))).toMatchObject({
      subject,
      reason: 'account_deleted',
      actor: 'admin:operator',
      source_version: 0,
    });
  });

  it('never confirms another operation, and passes a refusal through', async () => {
    const other = retiring(() =>
      Response.json({ outcome: 'applied', operation_id: '00000000-0000-4000-8000-000000000000' })
    );
    expect(await other.retireAccount(subject, 'admin:operator')).toEqual({
      outcome: 'unavailable',
    });
    const refused = retiring(() =>
      Response.json({ outcome: 'refused', error: 'reason_not_allowed' }, { status: 409 })
    );
    expect(await refused.retireAccount(subject, 'admin:operator')).toEqual({
      outcome: 'refused',
      error: 'reason_not_allowed',
    });
    const down = retiring(() => new Response(null, { status: 503 }));
    expect(await down.retireAccount(subject, 'admin:operator')).toEqual({ outcome: 'unavailable' });
  });
});
