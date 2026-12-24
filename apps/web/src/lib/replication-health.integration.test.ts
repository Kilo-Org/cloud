import { samplePrimaryWal, samplePrimaryWalCounters } from './replication-health';

it('reads WAL and checkpoint counters from the connected PostgreSQL version without losing precision', async () => {
  const primary = await samplePrimaryWal('before');
  if (!primary) throw new Error('Primary WAL sample unavailable');

  const counters = await samplePrimaryWalCounters(primary.server_version_num);
  if (!counters) throw new Error('Primary WAL counters unavailable');

  const decimal = expect.stringMatching(/^\d+$/);
  expect(counters).toMatchObject({
    wal_records: decimal,
    wal_fpi: decimal,
    wal_bytes: decimal,
    checkpoints_timed: decimal,
    checkpoints_requested: decimal,
    checkpoint_buffers_written: decimal,
  });
  expect(Date.parse(counters.sampled_at)).toBeGreaterThanOrEqual(Date.parse(primary.sampled_at));
});
