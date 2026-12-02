import { run } from './backfill-inherited-membership';

const gate = process.env.UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL;
const outbox = process.env.UTS_WEB_AUTHORITY_OUTBOX;
const scrub = process.env.UTS_WEB_AUTHORITY_SCRUB;

afterEach(() => {
  if (gate === undefined) delete process.env.UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL;
  else process.env.UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL = gate;
  if (outbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = outbox;
  if (scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = scrub;
});

it('refuses to run without the operator gate', async () => {
  delete process.env.UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL;
  await expect(run()).rejects.toThrow('UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL');
});

it('refuses to run while the authority outbox is disabled', async () => {
  process.env.UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL = 'on';
  delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  await expect(run()).rejects.toThrow('web authority outbox is not enabled');
});
