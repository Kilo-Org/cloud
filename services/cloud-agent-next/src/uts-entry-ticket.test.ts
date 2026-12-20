import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { MintRequest } from '@kilocode/sts-contracts';
import { UTS_TICKET_SCOPE_MAPPING } from '@kilocode/uts-contracts';
import { cloudAgentEntryTicketResource } from '@kilocode/worker-uts-auth/ticket';
import { runWithFeedAuthWaitUntil } from '@kilocode/worker-uts-auth';
import type * as UtsAuth from '@kilocode/worker-uts-auth';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from './types.js';
import { redeemUtsEntryTicket } from './uts-entry-ticket.js';

vi.mock('@kilocode/worker-uts-auth', async importOriginal => {
  const actual = await importOriginal<typeof UtsAuth>();
  return { ...actual, runWithFeedAuthWaitUntil: vi.fn(actual.runWithFeedAuthWaitUntil) };
});

const TICKET = 'A'.repeat(43);
const SESSION = 'agent_00000000-0000-4000-8000-000000000001';
const target = { purpose: 'stream', cloudAgentSessionId: SESSION } as const;
const resource = cloudAgentEntryTicketResource(target);

function redeemer() {
  return {
    redeem: vi.fn(async () => ({
      status: 'redeemed',
      redemption: {
        sub: 'usr-entry',
        sid: '11111111-1111-4111-8111-111111111111',
        client_id: 'kilo-web',
        purpose: 'stream',
        audience: 'cloud-agent-stream',
        resource,
      },
    })),
  };
}

function issue(request: MintRequest) {
  return {
    status: 'ok' as const,
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'minted.redeem.token',
      jti: 'jti-redeem',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

// The function reads only these bindings; the full Worker Env has many unrelated required fields.
const envOf = (fields: Record<string, unknown>) => fields as unknown as Env;

describe('redeemUtsEntryTicket', () => {
  it('passes the minted STS caller token to UTS in production', async () => {
    const binding = redeemer();
    const mintTokens = vi.fn(async (request: MintRequest) => issue(request));
    const result = await redeemUtsEntryTicket(
      envOf({
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        STS: { mintTokens },
        UTS_TICKET_REDEEMER: binding,
      }),
      TICKET,
      target
    );
    expect(result).toMatchObject({ userId: 'usr-entry' });
    expect(mintTokens).toHaveBeenCalledWith(
      { tokens: [{ audience: 'uts', scope: 'uts:tickets.redeem' }] },
      expect.any(String)
    );
    expect(binding.redeem).toHaveBeenCalledWith(
      TICKET,
      'cloud-agent-stream',
      'stream',
      resource,
      true,
      'minted.redeem.token'
    );
  });

  it("runs the mint under the request's waitUntil", async () => {
    const binding = redeemer();
    const waitUntil = vi.fn();
    await redeemUtsEntryTicket(
      envOf({
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        STS: { mintTokens: vi.fn(async (request: MintRequest) => issue(request)) },
        UTS_TICKET_REDEEMER: binding,
      }),
      TICKET,
      target,
      { waitUntil }
    );
    const run = vi.mocked(runWithFeedAuthWaitUntil);
    expect(run).toHaveBeenCalledTimes(1);
    const forward = run.mock.calls[0]?.[1];
    const work = Promise.resolve();
    forward?.(work);
    expect(waitUntil).toHaveBeenCalledWith(work);
    expect(binding.redeem).toHaveBeenCalledWith(
      TICKET,
      'cloud-agent-stream',
      'stream',
      resource,
      true,
      'minted.redeem.token'
    );
  });

  it('answers 503 without redeeming when STS cannot mint the caller token', async () => {
    const binding = redeemer();
    const result = await redeemUtsEntryTicket(
      envOf({
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        STS: { mintTokens: async () => ({ status: 'unavailable', retryAfterSeconds: 1 }) },
        UTS_TICKET_REDEEMER: binding,
      }),
      TICKET,
      target
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(503);
    expect(binding.redeem).not.toHaveBeenCalled();
  });

  it('redeems without a caller token outside production', async () => {
    const binding = redeemer();
    const mintTokens = vi.fn();
    await redeemUtsEntryTicket(
      envOf({ ENVIRONMENT: 'development', STS: { mintTokens }, UTS_TICKET_REDEEMER: binding }),
      TICKET,
      target
    );
    expect(mintTokens).not.toHaveBeenCalled();
    expect(binding.redeem).toHaveBeenCalledWith(
      TICKET,
      'cloud-agent-stream',
      'stream',
      resource,
      true
    );
  });

  it('derives the terminal audience from the canonical ticket scope mapping', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./uts-entry-ticket.ts', import.meta.url).href),
      'utf8'
    );
    expect(source).toContain("UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:terminal'].audience");
    expect(source).not.toMatch(/['"]cloud-agent-(?:stream|terminal|preview)['"]/);
  });

  it('redeems a terminal ticket with the canonical terminal audience', async () => {
    const binding = redeemer();
    const terminalTarget = {
      purpose: 'terminal',
      cloudAgentSessionId: SESSION,
      ptyId: 'pty-1',
    } as const;
    await redeemUtsEntryTicket(
      envOf({ ENVIRONMENT: 'development', UTS_TICKET_REDEEMER: binding }),
      TICKET,
      terminalTarget
    );
    expect(binding.redeem).toHaveBeenCalledWith(
      TICKET,
      UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:terminal'].audience,
      'terminal',
      cloudAgentEntryTicketResource(terminalTarget),
      true
    );
  });
});
