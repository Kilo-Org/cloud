import { describe, expect, it, vi } from 'vitest';
import { readBodyWithDeadline } from '../src/credential-issuance-ingress';
import {
  InfisicalAuditFetchError,
  fetchInfisicalAuditPage,
  sanitizeInfisicalAuditLog,
} from '../src/relay/infisical-audit';

it('cancels the reader and releases its lock when the credential body stalls', async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
      },
      cancel,
    });
    const result = expect(readBodyWithDeadline(stream, 128, 100)).rejects.toThrow(
      'credential issuance body read deadline'
    );
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  createdAt: '2026-12-13T00:30:00.000Z',
  orgId: 'org-1',
  projectId: 'project-1',
  event: { type: 'secret.read', class: 'data-access', metadata: {} },
  actor: {
    type: 'user',
    metadata: { userId: 'user@example.com', identityId: 'identity-42' },
  },
};

describe('sanitizeInfisicalAuditLog canonical fields', () => {
  it('omits an email-shaped actor id and keeps the canonical identity id', () => {
    const result = sanitizeInfisicalAuditLog(ROW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.log.actorId).toBe('identity-42');
      expect(result.log.actorType).toBe('user');
    }
  });

  it('normalizes an unsupported actor type and omits a non-canonical org id', () => {
    const result = sanitizeInfisicalAuditLog({
      ...ROW,
      orgId: 'someone@example.com',
      actor: { type: 'surprise-agent-type', metadata: { userId: 'user@example.com' } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.log.actorType).toBe('system');
      expect(result.log.actorId).toBeNull();
      expect(result.log.orgId).toBeNull();
    }
  });
});

describe('fetchInfisicalAuditPage window consistency', () => {
  const from = new Date('2026-12-13T00:00:00.000Z');
  const to = new Date('2026-12-13T01:00:00.000Z');

  it('rejects a page whose timestamps fall outside the requested window', async () => {
    const http = async () =>
      new Response(
        JSON.stringify({ auditLogs: [{ ...ROW, createdAt: '2026-12-13T05:00:00.000Z' }] }),
        { status: 200 }
      );
    await expect(
      fetchInfisicalAuditPage('https://infisical.test', 'token', from, to, 0, http)
    ).rejects.toBeInstanceOf(InfisicalAuditFetchError);
  });

  it('rejects a page mixing organizations', async () => {
    const http = async () =>
      new Response(
        JSON.stringify({
          auditLogs: [ROW, { ...ROW, id: '22222222-2222-4222-8222-222222222222', orgId: 'org-2' }],
        }),
        { status: 200 }
      );
    await expect(
      fetchInfisicalAuditPage('https://infisical.test', 'token', from, to, 0, http)
    ).rejects.toBeInstanceOf(InfisicalAuditFetchError);
  });

  it('accepts an in-window page', async () => {
    const http = async () => new Response(JSON.stringify({ auditLogs: [ROW] }), { status: 200 });
    const page = await fetchInfisicalAuditPage(
      'https://infisical.test',
      'token',
      from,
      to,
      0,
      http
    );
    expect(page.logs).toHaveLength(1);
    expect(page.more).toBe(false);
  });
});
