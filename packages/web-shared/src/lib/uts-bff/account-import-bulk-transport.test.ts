import { ACCOUNT_IMPORT_BATCH_MAX_BYTES } from '@kilocode/uts-contracts';
import { randomUUID } from 'node:crypto';
import { createUtsBulkImportTransport } from './account-import-bulk-transport';

const issuer = 'http://127.0.0.1:1';
const accounts = ['fixture', 'fixture-peer'].map(app_user_id => ({
  app_user_id,
  encoded: JSON.stringify({ app_user_id }),
}));
const wire = { accounts, preparedUntil: Infinity };
const deadline = AbortSignal.timeout(10_000);
const allowed = async () => performance.now() + 500;

it('rejects an oversized UTF-8 request before minting or dispatching', async () => {
  const mint = jest.fn();
  const fetchImpl = jest.fn();
  const beforeStart = jest.fn();
  const send = createUtsBulkImportTransport({ issuer, mint, fetchImpl });
  await expect(
    send(
      {
        ...wire,
        accounts: [{ ...accounts[0], encoded: 'é'.repeat(ACCOUNT_IMPORT_BATCH_MAX_BYTES / 2 + 1) }],
      },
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
    credentialStarted: true,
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
    credentialStarted: true,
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
  expect(await send({ ...wire, admissions }, async () => 'fence', deadline)).toEqual({
    kind: 'fenced',
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('discards a snapshot that expires during final confirmation', async () => {
  jest.useFakeTimers();
  try {
    const fetchImpl = jest.fn();
    const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
    const confirm = jest.fn(async () => {
      jest.advanceTimersByTime(1);
      return performance.now() + 500;
    });
    await expect(
      send({ ...wire, preparedUntil: performance.now() + 1 }, confirm, deadline)
    ).resolves.toEqual({ kind: 'not_started' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('does not write an admission when the run is closed', async () => {
  const admissions = accounts.map(({ app_user_id }) => ({
    epoch: randomUUID(),
    subject: app_user_id,
    sourceVersion: 1,
    snapshotDigest: 'a'.repeat(64),
  }));
  const fetchImpl = jest.fn();
  const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture', fetchImpl });
  expect(await send({ ...wire, admissions }, allowed, deadline, async () => false)).toEqual({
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
    credentialStarted: false,
    reason: 'invalid_receipt',
  });
  expect(beforeStart).not.toHaveBeenCalled();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
