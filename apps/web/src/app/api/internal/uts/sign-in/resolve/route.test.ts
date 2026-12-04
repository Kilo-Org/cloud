import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { kilocode_users, user_auth_provider, uts_web_authority_outbox, uts_web_authority_versions } from '@kilocode/db/schema';
import type { AccountImportDelivery, WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { verifyServiceToken } from '@/lib/internal-api-auth';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: () => ({ environment: 'development', origin: 'http://localhost:3000' }),
  verifyServiceToken: jest.fn(),
}));
const mockSend = jest.fn<Promise<AccountImportDelivery>, [WebMirrorImportRequest]>();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
  webMirrorAccountOperator: () => ({ deliverAccountImport: mockSend }),
}));

const users: string[] = [];
const initialSwitch = process.env.UTS_WEB_ACCOUNT_COPY;
const initialBrowser = process.env.UTS_BROWSER_SESSIONS;
const grant = { workload: 'uts', caller: 'uts', scope: 'web:uts-sign-in.resolve' };
const call = (body: object) => POST(new Request('http://localhost:3000/api/internal/uts/sign-in/resolve', {
  method: 'POST', body: JSON.stringify(body),
}));

beforeEach(() => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  jest.mocked(verifyServiceToken).mockResolvedValue({ ok: true, grant });
  mockSend.mockReset().mockImplementation(async snapshot => ({ status: 200, retryAfterMs: 0,
    result: { outcome: 'imported', source_version: snapshot.source_version } }));
});

afterEach(async () => {
  if (initialSwitch === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
  else process.env.UTS_WEB_ACCOUNT_COPY = initialSwitch;
  if (initialBrowser === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = initialBrowser;
  if (users.length === 0) return;
  await clearUtsCopyFixtures(users);
  await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  users.length = 0;
});

async function seed(provider: 'google' | 'linkedin') {
  const id = randomUUID();
  const email = `${id}@gmail.com`;
  const subject = randomUUID();
  users.push(id);
  await db.insert(kilocode_users).values(defineTestUserInsert({ id, google_user_email: email }));
  await db.insert(user_auth_provider).values({ provider, provider_account_id: subject, kilo_user_id: id, email, avatar_url: '' });
  return { id, email, subject };
}

it('separates the collision prompt from exact provider ownership, even when email is identical', async () => {
  const fixture = await seed('google');
  expect(await (await call({ provider: 'google', subject: 'unlinked', emailHint: fixture.email })).json())
    .toEqual({ outcome: 'email_in_use' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json())
    .toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ app_user_id: fixture.id,
    verified_identities: [expect.objectContaining({ provider: 'google', provider_subject: fixture.subject })] }));
});

it('enrolls a redeemed current mailbox without importing a LinkedIn pairwise subject', async () => {
  const fixture = await seed('linkedin');
  expect(await (await call({ provider: 'linkedin', subject: fixture.subject, emailHint: fixture.email })).json())
    .toEqual({ outcome: 'email_in_use' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(await (await call({ provider: 'email', subject: fixture.email })).json())
    .toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(mockSend).toHaveBeenLastCalledWith(expect.objectContaining({ app_user_id: fixture.id, verified_identities: [
    expect.objectContaining({ provider: 'email', provider_subject: fixture.email, verified_email: fixture.email }),
  ] }));
  const providers = await db.select({ provider: user_auth_provider.provider }).from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id)).orderBy(user_auth_provider.provider);
  expect(providers).toEqual([{ provider: 'email' }, { provider: 'linkedin' }]);
});

it('does not enroll an unconfirmed primary, even when the proof address matches it exactly', async () => {
  const fixture = await seed('linkedin');
  await db.insert(uts_web_authority_versions).values({ stream: 'user', subject: fixture.id,
    source_version: 40, mailbox_unconfirmed: true });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
  const methods = await db.select({ provider: user_auth_provider.provider }).from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(methods).toEqual([{ provider: 'linkedin' }]);
});

it('rolls back the Web method if the issuer rejects the snapshot containing it', async () => {
  const fixture = await seed('linkedin');
  mockSend.mockResolvedValue({ status: 409, retryAfterMs: 0,
    result: { outcome: 'refused', error: 'credential_recovery_required' } });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({ outcome: 'refused' });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ verified_identities: [
    expect.objectContaining({ provider: 'email', provider_subject: fixture.email }),
  ] }));
  const methods = await db.select({ provider: user_auth_provider.provider }).from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(methods).toEqual([{ provider: 'linkedin' }]);
});

it('queues an exact removal even when a newer snapshot cannot prove a portable primary mailbox', async () => {
  const fixture = await seed('linkedin');
  mockSend.mockResolvedValue({ status: 503, retryAfterMs: 2000, result: { outcome: 'unavailable' } });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({ outcome: 'retry' });
  const [attempted] = mockSend.mock.calls[0];
  const authority = await db.query.uts_web_authority_versions.findFirst({
    where: eq(uts_web_authority_versions.subject, fixture.id), columns: { source_version: true },
  });
  expect(authority?.source_version).toBeGreaterThan(attempted.source_version);
  const removal = await db.query.uts_web_authority_outbox.findFirst({
    where: eq(uts_web_authority_outbox.subject, fixture.id), columns: { kind: true, source_version: true, body: true },
  });
  expect(removal).toMatchObject({ kind: 'credential-removal', body: {
    credential: { kind: 'identity', provider: 'email', provider_subject: fixture.email },
  } });
  expect(removal?.source_version).toBeGreaterThan(attempted.source_version);
  const methods = await db.select({ provider: user_auth_provider.provider }).from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(methods).toEqual([{ provider: 'linkedin' }]);
});

it('finds and enrolls a mixed-case primary with no normalized email', async () => {
  const fixture = await seed('linkedin');
  await db.update(kilocode_users).set({ google_user_email: fixture.email.toUpperCase(), normalized_email: null })
    .where(eq(kilocode_users.id, fixture.id));
  expect(await (await call({ provider: 'email', subject: fixture.email })).json())
    .toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ app_user_id: fixture.id,
    primary_email: fixture.email }));
});

it('requires service authorization and enables exact copy at browser cutover', async () => {
  const fixture = await seed('google');
  jest.mocked(verifyServiceToken).mockResolvedValueOnce({ ok: false, status: 403, error: 'insufficient_scope',
    reason: 'scope', response: new Response(null, { status: 403 }) });
  expect((await call({ provider: 'google', subject: fixture.subject })).status).toBe(403);
  delete process.env.UTS_WEB_ACCOUNT_COPY;
  process.env.UTS_BROWSER_SESSIONS = 'off';
  expect((await call({ provider: 'google', subject: fixture.subject })).status).toBe(404);
  expect(mockSend).not.toHaveBeenCalled();
  process.env.UTS_BROWSER_SESSIONS = 'on';
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json())
    .toEqual({ outcome: 'ready', accountId: fixture.id });
});
