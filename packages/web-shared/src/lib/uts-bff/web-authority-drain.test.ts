import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { PgDialect } from 'drizzle-orm/pg-core';
import { UTS_AUTHORITY_SCOPE } from '@kilocode/uts-contracts';
import {
  createWebAuthoritySender,
  RETIRED_WEB_AUTHORITY_ALIASES,
  retiredWebAuthorityRow,
} from './web-authority-drain';
import { credentialResetAuthorityEvent, workosRelinkAuthorityEvent } from './web-authority-outbox';

const issuer = 'http://127.0.0.1:8800';

describe('the retired web-authority predicate', () => {
  it('accepts the leased reclaim alias alongside the claim aliases', () => {
    expect(RETIRED_WEB_AUTHORITY_ALIASES).toEqual(['leased', 'q', 'previous', 'retired', 'w']);
  });

  it.each(RETIRED_WEB_AUTHORITY_ALIASES)(
    'qualifies both the stream and kind filters with the %s alias',
    alias => {
      const { params, sql: statement } = new PgDialect().sqlToQuery(retiredWebAuthorityRow(alias));
      expect(statement).toBe(
        `("${alias}".stream = 'organization' OR "${alias}".kind IN ('membership', 'sso-organization'))`
      );
      expect(params).toEqual([]);
    }
  );
});

describe('the credential-reset sender', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function row() {
    const event = credentialResetAuthorityEvent('User@Example.test', 'system:account-recovery');
    return {
      kind: event.kind,
      body: event.body,
      operation_id: randomUUID(),
      subject: randomUUID(),
      source_version: 12,
      attempts: 1,
    };
  }

  it('posts the delivered mailbox to the authority path with the authority sync scope', async () => {
    const scopes: string[] = [];
    const send = createWebAuthoritySender({
      issuer,
      mint: async scope => {
        scopes.push(scope);
        return 'synthetic';
      },
    });
    const sent = row();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ outcome: 'applied', operation_id: sent.operation_id })
      );
    await expect(send(sent)).resolves.toEqual({ state: 'done' });
    expect(scopes).toEqual([UTS_AUTHORITY_SCOPE]);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toEqual(new URL(`${issuer}/internal/authority/credential-reset`));
    const body = init?.body;
    if (typeof body !== 'string') throw new Error('the sender posts a JSON text body');
    expect(JSON.parse(body)).toEqual({
      actor: 'system:account-recovery',
      primary_email: 'user@example.test',
      subject: sent.subject,
      operation_id: sent.operation_id,
      source_version: 12,
    });
  });

  it('settles a quarantine dead with its reason, and retries a UTS that lacks the route', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    fetch.mockImplementationOnce(async () =>
      Response.json(
        {
          outcome: 'refused',
          error: 'credential_recovery_required',
          operation_id: sent.operation_id,
        },
        { status: 409 }
      )
    );
    await expect(send(sent)).resolves.toEqual({
      state: 'dead',
      reason: 'credential_recovery_required',
    });
    fetch.mockImplementationOnce(async () =>
      Response.json({ error: 'not_found' }, { status: 404 })
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry' });
    fetch.mockImplementationOnce(async () =>
      Response.json(
        { error: 'temporarily_unavailable' },
        { status: 503, headers: { 'Retry-After': '2' } }
      )
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry', retryAfter: 2 });
  });

  it('never delivers a body with a key the contract does not name', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(
      send({ ...sent, body: { ...sent.body, keep: [{ provider: 'workos' }] } })
    ).resolves.toEqual({ state: 'dead', reason: 'invalid_event' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('the workos-relink sender', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function row() {
    const event = workosRelinkAuthorityEvent(
      {
        providerSubject: 'user_01relink',
        verifiedEmail: 'Member@Company.test',
        workosConnectionId: 'conn_01relink',
        deletePasskeys: true,
      },
      'system:workos-relink'
    );
    return {
      kind: event.kind,
      body: event.body,
      operation_id: randomUUID(),
      subject: randomUUID(),
      source_version: 14,
      attempts: 1,
    };
  }

  it('posts the relinked identity to the authority path', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ outcome: 'applied', operation_id: sent.operation_id })
      );
    await expect(send(sent)).resolves.toEqual({ state: 'done' });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toEqual(new URL(`${issuer}/internal/authority/workos-relink`));
    const body = init?.body;
    if (typeof body !== 'string') throw new Error('the sender posts a JSON text body');
    expect(JSON.parse(body)).toEqual({
      actor: 'system:workos-relink',
      provider_subject: 'user_01relink',
      verified_email: 'member@company.test',
      workos_connection_id: 'conn_01relink',
      delete_passkeys: true,
      subject: sent.subject,
      operation_id: sent.operation_id,
      source_version: 14,
    });
  });

  it('settles a quarantine dead with its reason, and retries a UTS that lacks the route', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    fetch.mockImplementationOnce(async () =>
      Response.json(
        {
          outcome: 'refused',
          error: 'credential_recovery_required',
          operation_id: sent.operation_id,
        },
        { status: 409 }
      )
    );
    await expect(send(sent)).resolves.toEqual({
      state: 'dead',
      reason: 'credential_recovery_required',
    });
    fetch.mockImplementationOnce(async () =>
      Response.json({ error: 'not_found' }, { status: 404 })
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry' });
  });
});
