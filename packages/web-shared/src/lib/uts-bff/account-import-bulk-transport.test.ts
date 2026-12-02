import { ACCOUNT_IMPORT_BATCH_MAX_BYTES } from '@kilocode/uts-contracts';
import { randomUUID } from 'node:crypto';
import { createUtsBulkImportTransport } from './account-import-bulk-transport';

const issuer = 'http://127.0.0.1:1';
const accounts = [{ app_user_id: 'fixture' }, { app_user_id: 'fixture-peer' }];
const wire = { accounts, body: JSON.stringify({ accounts }) };
const deadline = AbortSignal.timeout(10_000);
const allowed = async () => performance.now() + 500;

it('rejects an oversized UTF-8 request before minting or dispatching', async () => {
  const mint = jest.fn();
  const fetchImpl = jest.fn();
  const beforeStart = jest.fn();
  const send = createUtsBulkImportTransport({ issuer, mint, fetchImpl });
  await expect(
    send(
      { ...wire, body: 'é'.repeat(ACCOUNT_IMPORT_BATCH_MAX_BYTES / 2 + 1) },
      beforeStart,
      deadline
    )
  ).rejects.toThrow('size');
  expect(mint).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(beforeStart).not.toHaveBeenCalled();
});

it('preserves Retry-After but never acknowledges uncorrelated results', async () => {
  const fetchImpl = jest.fn(async () =>
    Response.json(
      {
        results: [
          { app_user_id: 'fixture', outcome: 'imported', account_id: 'fixture' },
          { app_user_id: 'missing', outcome: 'refused', error: 'deleted' },
        ],
      },
      { headers: { 'Retry-After': '30' } }
    )
  );
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send(wire, allowed, deadline)).toEqual({
    kind: 'unavailable',
    reason: 'invalid_receipt',
    status: 200,
    retryAfterMs: 30_000,
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('discards an expired permit before invoking fetch', async () => {
  const fetchImpl = jest.fn();
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send(wire, async () => performance.now() - 100, deadline)).toEqual({
    kind: 'not_started',
  });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('reports an HTTP status and its requested cooldown separately from a lost receipt', async () => {
  const send = createUtsBulkImportTransport({
    issuer,
    mint: async () => 'fixture',
    fetchImpl: async () => new Response(null, { status: 503, headers: { 'Retry-After': '120' } }),
  });
  expect(await send(wire, allowed, deadline)).toEqual({
    kind: 'unavailable',
    reason: 'http_status',
    status: 503,
    retryAfterMs: 120_000,
  });
});

it('does not send credentials when the final confirmation refuses', async () => {
  const admissions = accounts.map(({ app_user_id }) => ({
    epoch: randomUUID(),
    subject: app_user_id,
    sourceVersion: 1,
    snapshotDigest: 'a'.repeat(64),
  }));
  const fetchImpl = jest.fn(async () =>
    Response.json({ results: admissions.map(ref => ({ ...ref, outcome: 'admitted' })) })
  );
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send({ ...wire, admissions }, allowed, deadline, async () => false)).toEqual({
    kind: 'fenced',
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('does not write an admission after the paced permit is refused', async () => {
  const admissions = accounts.map(({ app_user_id }) => ({
    epoch: randomUUID(),
    subject: app_user_id,
    sourceVersion: 1,
    snapshotDigest: 'a'.repeat(64),
  }));
  const fetchImpl = jest.fn();
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send({ ...wire, admissions }, async () => null, deadline)).toEqual({
    kind: 'not_started',
  });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('does not dispatch snapshots if an admission receipt names different evidence', async () => {
  const admissions = accounts.map(({ app_user_id }) => ({
    epoch: randomUUID(),
    subject: app_user_id,
    sourceVersion: 1,
    snapshotDigest: 'a'.repeat(64),
  }));
  const fetchImpl = jest.fn(async () =>
    Response.json({
      results: admissions.map(ref => ({
        ...ref,
        snapshotDigest: 'b'.repeat(64),
        outcome: 'admitted',
      })),
    })
  );
  const beforeStart = jest.fn(allowed);
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send({ ...wire, admissions }, beforeStart, deadline)).toMatchObject({
    kind: 'unavailable',
    reason: 'invalid_receipt',
  });
  expect(beforeStart).toHaveBeenCalledTimes(1);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
