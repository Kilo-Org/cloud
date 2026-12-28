import { and, eq } from 'drizzle-orm';
import {
  user_deletion_activity,
  user_deletion_requests,
  user_deletion_steps,
} from '@kilocode/db/schema';
import { UserDeletionStepKey, UserDeletionStepStatus } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import {
  handlePylonContact,
  PYLON_CONTACT_DELETE_CONCURRENCY,
} from '@/lib/user/deletion-queue/handlers/pylon-contact';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const TARGET_EMAIL = 'user@example.com';
const EXTRA_EMAIL = 'other@example.com';

describe('handlePylonContact', () => {
  const originalApiKey = process.env.PYLON_API_KEY;

  beforeEach(async () => {
    await cleanupDbForTest();
    process.env.PYLON_API_KEY = 'test-pylon-key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalApiKey === undefined) delete process.env.PYLON_API_KEY;
    else process.env.PYLON_API_KEY = originalApiKey;
  });

  it('is not applicable when search returns no contacts', async () => {
    const { request, step, context } = await setupContactRequest();
    mockPylon({ contacts: [] });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({ kind: 'not_applicable' });
  });

  it('is not applicable when search omits data', async () => {
    const { request, step, context } = await setupContactRequest();
    mockPylon({ searchBody: { request_id: '2cea4887-e3f3-452d-837b-bb3e590939de' } });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({ kind: 'not_applicable' });
  });

  it('needs attention when search data is not a contact list', async () => {
    const { request, step, context } = await setupContactRequest();
    mockPylon({ searchBody: { data: { unexpected: true } } });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'pylon_contact_lookup_incomplete',
    });
  });

  it('deletes nothing when the search returns a contact without the target email', async () => {
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: [
        { id: 'contact-1', email: 'User@Example.com' },
        { id: 'contact-2', email: 'unrelated@example.com' },
      ],
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'pylon_contact_lookup_incomplete',
    });
    expect(deletedContacts(fetchSpy)).toEqual([]);
  });

  it('blocks when an extra email belongs to another Kilo user', async () => {
    await insertTestUser({ google_user_email: EXTRA_EMAIL });
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: [{ id: 'contact-1', email: TARGET_EMAIL, emails: [TARGET_EMAIL, EXTRA_EMAIL] }],
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'pylon_contact_shared_identity',
    });
    expect(deletedContacts(fetchSpy)).toHaveLength(0);
  });

  it('blocks without partial writes when another contact has a shared identity', async () => {
    await insertTestUser({ google_user_email: 'second@example.com' });
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: [
        { id: 'contact-1', email: TARGET_EMAIL, emails: [TARGET_EMAIL, EXTRA_EMAIL] },
        { id: 'contact-2', email: TARGET_EMAIL, emails: [TARGET_EMAIL, 'second@example.com'] },
      ],
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'pylon_contact_shared_identity',
    });
    expect(deletedContacts(fetchSpy)).toHaveLength(0);
    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, request.id));
    expect(activities).toHaveLength(0);
  });

  it('batches extra email lookup and audit writes across contacts', async () => {
    const { request, step, context } = await setupContactRequest();
    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');
    const fetchSpy = mockPylon({
      contacts: [
        { id: 'contact-1', email: TARGET_EMAIL, emails: [TARGET_EMAIL, EXTRA_EMAIL] },
        { id: 'contact-2', email: TARGET_EMAIL, emails: [TARGET_EMAIL, 'third@example.com'] },
      ],
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: 2, clean_pass: false },
    });
    expect(deletedContacts(fetchSpy)).toEqual(expect.arrayContaining(['contact-1', 'contact-2']));
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(transactionSpy).toHaveBeenCalledTimes(1);

    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, request.id));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: 'pylon_contact_extra_email',
          details_json: { resource_hmac: await hmacDeletionEmail(EXTRA_EMAIL) },
        }),
        expect.objectContaining({
          event_type: 'pylon_contact_extra_email',
          details_json: { resource_hmac: await hmacDeletionEmail('third@example.com') },
        }),
      ])
    );
    expect(activities).toHaveLength(2);
  });

  it('deletes when an extra email has no Kilo user', async () => {
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: [{ id: 'contact-1', email: TARGET_EMAIL, emails: [TARGET_EMAIL, EXTRA_EMAIL] }],
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: 1, clean_pass: false },
    });
    expect(deletedContacts(fetchSpy)).toEqual(['contact-1']);

    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, request.id));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: 'pylon_contact_extra_email',
          details_json: { resource_hmac: await hmacDeletionEmail(EXTRA_EMAIL) },
        }),
      ])
    );
  });

  it('deletes contacts with bounded concurrency', async () => {
    const { request, step, context } = await setupContactRequest();
    const contacts = makeContacts(USER_DELETION_RESOURCE_BATCH_SIZE);
    let active = 0;
    let maxActive = 0;
    const pending: Array<() => void> = [];
    const fetchSpy = mockPylon({
      contacts,
      deleteResponse: () =>
        new Promise<Response>(resolve => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          pending.push(() => {
            active -= 1;
            resolve(new Response(null, { status: 200 }));
          });
        }),
    });

    const handler = handlePylonContact({ request, step, context });
    let settled = false;
    void handler.finally(() => {
      settled = true;
    });
    for (let wave = 0; wave < 20 && !settled; wave += 1) {
      await new Promise(resolve => setImmediate(resolve));
      for (const release of pending.splice(0)) release();
    }

    const outcome = await handler;
    expect(maxActive).toBe(PYLON_CONTACT_DELETE_CONCURRENCY);
    expect(maxActive).toBeLessThanOrEqual(PYLON_CONTACT_DELETE_CONCURRENCY);
    expect(maxActive).toBeGreaterThan(1);
    expect(deletedContacts(fetchSpy)).toHaveLength(USER_DELETION_RESOURCE_BATCH_SIZE);
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: USER_DELETION_RESOURCE_BATCH_SIZE, clean_pass: false },
    });
  });

  it('counts 404 responses as deleted', async () => {
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: makeContacts(2),
      deleteResponse: id => new Response(null, { status: id === 'contact-1' ? 404 : 200 }),
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: 2, clean_pass: false },
    });
    expect(deletedContacts(fetchSpy)).toHaveLength(2);
  });

  it('stops scheduling after first failure with partial progress', async () => {
    const { request, step, context } = await setupContactRequest();
    const fetchSpy = mockPylon({
      contacts: makeContacts(USER_DELETION_RESOURCE_BATCH_SIZE),
      deleteResponse: id => {
        if (id === 'contact-1') return new Response(null, { status: 500 });
        if (id === 'contact-2') {
          return new Response(null, { status: 429, headers: { 'retry-after': '5' } });
        }
        return new Response(null, { status: 200 });
      },
    });

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'http_500',
      httpStatusClass: '5xx',
      progress: { processed_count: 3 },
    });
    const deleted = deletedContacts(fetchSpy);
    expect(deleted).toHaveLength(PYLON_CONTACT_DELETE_CONCURRENCY);
    expect(deleted).not.toContain('contact-6');
  });

  it('stops starting deletions when the time budget is low', async () => {
    const { request, step, context } = await setupContactRequest();
    let startedDeletes = 0;
    const fetchSpy = mockPylon({
      contacts: makeContacts(7),
      deleteResponse: () => {
        startedDeletes += 1;
        return new Response(null, { status: 200 });
      },
    });
    context.remainingMs = () =>
      startedDeletes < PYLON_CONTACT_DELETE_CONCURRENCY ? 60_000 : 1_000;

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: PYLON_CONTACT_DELETE_CONCURRENCY },
    });
    expect(deletedContacts(fetchSpy)).toHaveLength(PYLON_CONTACT_DELETE_CONCURRENCY);
  });

  it('completes the batch when the final deletion crosses the reserve', async () => {
    const { request, step, context } = await setupContactRequest();
    let startedDeletes = 0;
    const fetchSpy = mockPylon({
      contacts: makeContacts(2),
      deleteResponse: () => {
        startedDeletes += 1;
        return new Response(null, { status: 200 });
      },
    });
    context.remainingMs = () => (startedDeletes < 2 ? 60_000 : 1_000);

    const outcome = await handlePylonContact({ request, step, context });
    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: 2, clean_pass: false },
    });
    expect(deletedContacts(fetchSpy)).toHaveLength(2);
  });
});

async function setupContactRequest() {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({ google_user_email: TARGET_EMAIL });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: TARGET_EMAIL, ...(user ? { trustedUserId: user.id } : {}) }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');

  const [request] = await db
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, result.requestId));
  if (!request) throw new Error('missing request');

  const claimToken = crypto.randomUUID();
  let [step] = await db
    .select()
    .from(user_deletion_steps)
    .where(
      and(
        eq(user_deletion_steps.request_id, request.id),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.PylonContact)
      )
    );
  if (!step) {
    const [inserted] = await db
      .insert(user_deletion_steps)
      .values({
        request_id: request.id,
        step_key: UserDeletionStepKey.PylonContact,
      })
      .returning();
    step = inserted;
  }
  if (!step) throw new Error('missing step');

  const [claimed] = await db
    .update(user_deletion_steps)
    .set({
      status: UserDeletionStepStatus.Running,
      claim_token: claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
      progress_json: {},
    })
    .where(eq(user_deletion_steps.id, step.id))
    .returning();
  if (!claimed) throw new Error('missing claimed step');

  const context: DeletionHandlerContext = {
    requestId: request.id,
    stepKey: UserDeletionStepKey.PylonContact,
    claimToken,
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
  return { request, step: claimed, context };
}

function makeContacts(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `contact-${index + 1}`,
    email: TARGET_EMAIL,
    emails: [TARGET_EMAIL],
  }));
}

function mockPylon(params: {
  contacts?: Array<{ id: string; email?: string; emails?: string[] }>;
  searchBody?: unknown;
  deleteResponse?: (id: string) => Response | Promise<Response>;
}) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/contacts/search') && method === 'POST') {
      return jsonResponse(
        params.searchBody ?? {
          data: params.contacts ?? [],
          pagination: { has_next_page: false },
        }
      );
    }
    const deleteMatch = url.match(/\/contacts\/([^/?]+)$/);
    if (deleteMatch && method === 'DELETE') {
      const id = decodeURIComponent(deleteMatch[1] ?? '');
      if (params.deleteResponse) return params.deleteResponse(id);
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
}

function deletedContacts(fetchSpy: jest.SpiedFunction<typeof fetch>) {
  return fetchSpy.mock.calls
    .filter(([, init]) => init?.method === 'DELETE')
    .map(([input]) => {
      const match = String(input).match(/\/contacts\/([^/?]+)$/);
      return match?.[1];
    });
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
