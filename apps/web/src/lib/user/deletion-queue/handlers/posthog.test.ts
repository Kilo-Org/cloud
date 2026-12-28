import { and, eq } from 'drizzle-orm';
import {
  user_deletion_activity,
  user_deletion_requests,
  user_deletion_steps,
} from '@kilocode/db/schema';
import { UserDeletionStepKey, UserDeletionStepStatus } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_DEFAULT_POSTHOG_HOST } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { encryptDeletionResourceIds } from '@/lib/user/deletion-queue/deletion-crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { hmacResourceRef } from '@/lib/user/deletion-queue/deletion-hmac';
import { enqueueHistoricalUserDeletion } from '@/lib/user/deletion-queue/deletion-legacy-backfill';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handlePosthog } from '@/lib/user/deletion-queue/handlers/posthog';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const PERSON_A = 'person-a';
const PERSON_B = 'person-b';
const ENVIRONMENT_ID = 'proj-test';
const NUMERIC_ID = '999';
const KILO_USER_ID = 'oauth/GitHub/CaseSensitive+42';

describe('handlePosthog', () => {
  const originalApiKey = process.env.POSTHOG_PERSONAL_API_KEY;
  const originalProjectId = process.env.POSTHOG_ENVIRONMENT_ID;
  const originalHost = process.env.POSTHOG_HOST;

  beforeEach(async () => {
    await cleanupDbForTest();
    process.env.POSTHOG_PERSONAL_API_KEY = 'test-posthog-key';
    process.env.POSTHOG_ENVIRONMENT_ID = ENVIRONMENT_ID;
    delete process.env.POSTHOG_HOST;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalApiKey === undefined) delete process.env.POSTHOG_PERSONAL_API_KEY;
    else process.env.POSTHOG_PERSONAL_API_KEY = originalApiKey;
    if (originalProjectId === undefined) delete process.env.POSTHOG_ENVIRONMENT_ID;
    else process.env.POSTHOG_ENVIRONMENT_ID = originalProjectId;
    if (originalHost === undefined) delete process.env.POSTHOG_HOST;
    else process.env.POSTHOG_HOST = originalHost;
  });

  it('deletes an exact user-ID match without requiring or looking up an email', async () => {
    const { request, step, context } = await setupUserIdRequest();
    const fetchSpy = mockPosthogFetch({
      email: 'former@example.com',
      persons: [
        {
          uuid: PERSON_A,
          id: NUMERIC_ID,
          emails: ['former@example.com'],
          distinctIds: [KILO_USER_ID, 'former@example.com'],
        },
      ],
    });

    await expect(
      handlePosthog({ request: { ...request, target_email: null }, step, context })
    ).resolves.toMatchObject({ kind: 'succeeded' });

    const lookupUrls = fetchSpy.mock.calls
      .map(call => String(call[0]))
      .filter(url => new URL(url).pathname.endsWith('/persons/'));
    expect(lookupUrls).toEqual([
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?distinct_id=${encodeURIComponent(KILO_USER_ID)}`,
    ]);
    const submit = fetchSpy.mock.calls.find(call =>
      String(call[0]).endsWith('/persons/bulk_delete/')
    );
    expect(JSON.parse(String(submit?.[1]?.body))).toEqual({
      ids: [PERSON_A],
      delete_events: true,
      delete_recordings: true,
      keep_person: false,
    });
  });

  it.each([null, KILO_USER_ID.toLowerCase(), 'unrelated-user'])(
    'skips absent or nonmatching user IDs without email fallback: %p',
    async distinctId => {
      const { request, step, context, email } = await setupUserIdRequest();
      const fetchSpy = mockPosthogFetch({
        email,
        persons:
          distinctId === null
            ? []
            : [{ uuid: PERSON_A, emails: [email], distinctIds: [distinctId] }],
      });

      await expect(handlePosthog({ request, step, context })).resolves.toEqual({
        kind: 'not_applicable',
      });
      expect(fetchSpy.mock.calls.map(call => String(call[0]))).toEqual([
        `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?distinct_id=${encodeURIComponent(KILO_USER_ID)}`,
      ]);
    }
  );

  it('requires the user ID for an ID-only request instead of falling back to email', async () => {
    const { request, step, context } = await setupUserIdRequest();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      handlePosthog({ request: { ...request, user_id: null }, step, context })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'user_missing' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { results: [null] },
    { results: [{ uuid: PERSON_A }] },
    { results: [{ uuid: PERSON_A, distinct_ids: [null] }] },
    { results: [{ uuid: PERSON_A, distinct_ids: [KILO_USER_ID, null] }] },
    {
      results: [
        { uuid: PERSON_A, distinct_ids: [KILO_USER_ID] },
        { uuid: PERSON_B, distinct_ids: [null] },
      ],
    },
    { results: [], next: 'https://posthog.test/persons/?offset=100' },
  ])('does not treat an incomplete user-ID lookup as absence: %j', async payload => {
    const { request, step, context } = await setupUserIdRequest();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(payload));

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'posthog_lookup_incomplete',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('requires a UUID for a person matched by user ID', async () => {
    const { request, step, context } = await setupUserIdRequest();
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse({ results: [{ id: NUMERIC_ID, distinct_ids: [KILO_USER_ID] }] })
      );

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'manual_action_required',
      errorCode: 'posthog_manual_required',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each(['reserved', 'submitted'])(
    'resumes an ID-only %s checkpoint without another deletion',
    async providerRef => {
      const { request, step, context } = await setupSubmittedEffect([PERSON_A], {
        providerRef,
        userIdOnly: true,
      });
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/persons/')) {
          expect(url.searchParams.get('distinct_id')).toBe(KILO_USER_ID);
          expect(url.searchParams.has('email')).toBe(false);
          return jsonResponse({ results: [] });
        }
        if (url.pathname.endsWith(`/persons/${PERSON_A}/`)) {
          return new Response(null, { status: 404 });
        }
        if (url.pathname.endsWith('/persons/deletion_status/')) {
          expect(url.searchParams.get('person_uuid')).toBe(PERSON_A);
          return completedDeletionStatus(PERSON_A);
        }
        throw new Error(`unexpected fetch ${url.pathname}`);
      });

      await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
        kind: 'succeeded',
      });
      expect(
        fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
      ).toBe(false);
      const lookups = fetchSpy.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/persons/')
      );
      expect(lookups).toHaveLength(providerRef === 'reserved' ? 1 : 0);
    }
  );

  it('follows validated next pagination for email lookups and deletes every page', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    const nextUrl = new URL(
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/`
    );
    nextUrl.searchParams.set('email', email);
    nextUrl.searchParams.set('cursor', 'page-2');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/persons/')) {
        expect(init?.headers).toEqual(
          expect.objectContaining({ Authorization: 'Bearer test-posthog-key' })
        );
        if (url.searchParams.get('cursor') === 'page-2') {
          return jsonResponse({
            results: [{ uuid: PERSON_B, distinct_ids: [email], properties: { email } }],
          });
        }
        if (url.searchParams.get('email') === email) {
          return jsonResponse({
            results: [{ uuid: PERSON_A, distinct_ids: [email], properties: { email } }],
            next: nextUrl.toString(),
          });
        }
        return jsonResponse({ results: [] });
      }
      if (url.pathname.endsWith('/persons/bulk_delete/')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse(
          {
            id: 'deletion-mock',
            persons_found: body.ids.length,
            persons_deleted: body.ids.length,
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
            deletion_errors: [],
          },
          202
        );
      }
      if (url.pathname.includes('/persons/deletion_status/')) {
        return completedDeletionStatus(url.searchParams.get('person_uuid') ?? '');
      }
      if (
        url.pathname.endsWith(`/persons/${PERSON_A}/`) ||
        url.pathname.endsWith(`/persons/${PERSON_B}/`)
      ) {
        return new Response(null, { status: 404 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });

    const submit = fetchSpy.mock.calls.find(call =>
      String(call[0]).endsWith('/persons/bulk_delete/')
    );
    expect(JSON.parse(String(submit?.[1]?.body))).toEqual({
      ids: [PERSON_A, PERSON_B],
      delete_events: true,
      delete_recordings: true,
      keep_person: false,
    });
    const paginatedCalls = fetchSpy.mock.calls.filter(
      call => new URL(String(call[0])).searchParams.get('cursor') === 'page-2'
    );
    expect(paginatedCalls).toHaveLength(1);
    expect(String(paginatedCalls[0][0])).toBe(nextUrl.toString());
  });

  it('follows validated next pagination for user-ID lookups and deletes every page', async () => {
    const { request, step, context } = await setupUserIdRequest();
    const nextUrl = new URL(
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/`
    );
    nextUrl.searchParams.set('distinct_id', KILO_USER_ID);
    nextUrl.searchParams.set('cursor', 'page-2');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/persons/')) {
        expect(init?.headers).toEqual(
          expect.objectContaining({ Authorization: 'Bearer test-posthog-key' })
        );
        if (url.searchParams.get('cursor') === 'page-2') {
          return jsonResponse({
            results: [{ uuid: PERSON_B, distinct_ids: [KILO_USER_ID] }],
          });
        }
        if (url.searchParams.get('distinct_id') === KILO_USER_ID) {
          return jsonResponse({
            results: [{ uuid: PERSON_A, distinct_ids: [KILO_USER_ID] }],
            next: nextUrl.toString(),
          });
        }
        return jsonResponse({ results: [] });
      }
      if (url.pathname.endsWith('/persons/bulk_delete/')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse(
          {
            id: 'deletion-mock',
            persons_found: body.ids.length,
            persons_deleted: body.ids.length,
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
            deletion_errors: [],
          },
          202
        );
      }
      if (url.pathname.includes('/persons/deletion_status/')) {
        return completedDeletionStatus(url.searchParams.get('person_uuid') ?? '');
      }
      if (
        url.pathname.endsWith(`/persons/${PERSON_A}/`) ||
        url.pathname.endsWith(`/persons/${PERSON_B}/`)
      ) {
        return new Response(null, { status: 404 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });

    const submit = fetchSpy.mock.calls.find(call =>
      String(call[0]).endsWith('/persons/bulk_delete/')
    );
    expect(JSON.parse(String(submit?.[1]?.body))).toEqual({
      ids: [PERSON_A, PERSON_B],
      delete_events: true,
      delete_recordings: true,
      keep_person: false,
    });
    const paginatedCalls = fetchSpy.mock.calls.filter(
      call => new URL(String(call[0])).searchParams.get('cursor') === 'page-2'
    );
    expect(paginatedCalls).toHaveLength(1);
    expect(String(paginatedCalls[0][0])).toBe(nextUrl.toString());
  });

  it.each<[string, (url: URL, email: string) => unknown]>([
    ['looping cursor', url => url.toString()],
    [
      'wrong environment',
      (_url, email) => {
        const url = new URL(
          `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/other-environment/persons/`
        );
        url.searchParams.set('email', email);
        return url.toString();
      },
    ],
    ['malformed next', () => 42],
    ['empty next', () => ''],
  ])('rejects %s pagination as incomplete without following it', async (_name, makeNext) => {
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/persons/')) {
        return jsonResponse({ results: [], next: makeNext(url, email) });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'posthog_lookup_incomplete',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('looks up by distinct_id and email on environments URLs with trailing slashes', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email] }],
    });

    await handlePosthog({ request, step, context });

    const urls = fetchSpy.mock.calls.map(call => String(call[0]));
    expect(urls).toContain(
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?distinct_id=${encodeURIComponent(email)}`
    );
    expect(urls).toContain(
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?email=${encodeURIComponent(email)}`
    );
    expect(urls.some(url => url.endsWith('/persons/bulk_delete/'))).toBe(true);
  });

  it('deletes an active-catalog person keyed only by the Kilo user ID', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    expect(request.user_id).toBeTruthy();
    const userId = request.user_id ?? '';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/persons/')) {
        if (url.searchParams.get('distinct_id') === userId) {
          return jsonResponse({
            results: [
              {
                uuid: PERSON_A,
                distinct_ids: [userId],
                properties: {},
              },
            ],
          });
        }
        return jsonResponse({ results: [] });
      }
      if (url.pathname.endsWith('/persons/bulk_delete/')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse(
          {
            id: 'deletion-mock',
            persons_found: body.ids.length,
            persons_deleted: body.ids.length,
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
            deletion_errors: [],
          },
          202
        );
      }
      if (url.pathname.endsWith(`/persons/${PERSON_A}/`)) {
        return new Response(null, { status: 404 });
      }
      if (url.pathname.endsWith('/persons/deletion_status/')) {
        return completedDeletionStatus(url.searchParams.get('person_uuid') ?? '');
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });

    const lookupUrls = fetchSpy.mock.calls
      .map(call => String(call[0]))
      .filter(url => new URL(url).pathname.endsWith('/persons/'));
    expect(lookupUrls).toEqual([
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?distinct_id=${encodeURIComponent(email)}`,
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?email=${encodeURIComponent(email)}`,
      `${USER_DELETION_DEFAULT_POSTHOG_HOST}/api/environments/${ENVIRONMENT_ID}/persons/?distinct_id=${encodeURIComponent(userId)}`,
    ]);
    const submit = fetchSpy.mock.calls.find(call =>
      String(call[0]).endsWith('/persons/bulk_delete/')
    );
    expect(JSON.parse(String(submit?.[1]?.body))).toEqual({
      ids: [PERSON_A],
      delete_events: true,
      delete_recordings: true,
      keep_person: false,
    });
  });

  it('deletes by uuid, not id, and sends recordings plus keep_person false', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, id: NUMERIC_ID, emails: [email] }],
    });

    const outcome = await handlePosthog({ request, step, context });
    expect(outcome.kind).toBe('succeeded');

    const submit = fetchSpy.mock.calls.find(call =>
      String(call[0]).endsWith('/persons/bulk_delete/')
    );
    expect(submit).toBeDefined();
    const init = submit?.[1];
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      ids: [PERSON_A],
      delete_events: true,
      delete_recordings: true,
      keep_person: false,
    });
  });

  it('requires full bulk-delete acceptance', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email] }],
      acceptance: {
        persons_found: 1,
        persons_deleted: 1,
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
        deletion_errors: [],
      },
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });
  });

  it('accepts an async bulk-delete that queues every person for background removal', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email] }],
      acceptance: {
        persons_found: 1,
        persons_deleted: 0,
        persons_queued_for_deletion: 1,
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
        deletion_errors: [],
      },
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });
  });

  it('returns needs_attention when bulk-delete acceptance is incomplete', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email] }],
      acceptance: {
        persons_found: 1,
        persons_deleted: 0,
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
        deletion_errors: [],
      },
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'posthog_acceptance_incomplete',
    });
  });

  it('blocks deletion when the person is shared with another active user', async () => {
    const extra = await insertTestUser({
      google_user_email: `extra-${crypto.randomUUID()}@example.com`,
    });
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email, extra.google_user_email] }],
    });

    const outcome = await handlePosthog({ request, step, context });
    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'posthog_shared_identity' });
    expect(
      fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
    ).toBe(false);

    const activity = await db
      .select()
      .from(user_deletion_activity)
      .where(
        and(
          eq(user_deletion_activity.request_id, request.id),
          eq(user_deletion_activity.event_type, 'posthog_shared_identity')
        )
      );
    expect(activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details_json: { resource_hmac: await hmacResourceRef(extra.id) },
        }),
      ])
    );
  });

  it('batches extra-identity email and distinct_id lookups into a single query', async () => {
    const extraA = await insertTestUser({
      google_user_email: `extra-a-${crypto.randomUUID()}@example.com`,
    });
    const extraB = await insertTestUser({
      google_user_email: `extra-b-${crypto.randomUUID()}@example.com`,
    });
    const extraC = await insertTestUser({
      google_user_email: `extra-c-${crypto.randomUUID()}@example.com`,
    });
    const { request, step, context, email } = await setupLookupRequest();
    mockPosthogFetch({
      email,
      persons: [
        {
          uuid: PERSON_A,
          emails: [email, extraA.google_user_email, extraB.google_user_email],
          distinctIds: [email, extraA.google_user_email, extraB.google_user_email, extraC.id],
        },
      ],
    });
    const selectSpy = jest.spyOn(db, 'select');

    const outcome = await handlePosthog({ request, step, context });
    const userLookupCalls = selectSpy.mock.calls.filter(([fields]) => {
      const selection = fields as unknown;
      return selection !== null && typeof selection === 'object' && 'blocked_reason' in selection;
    });
    selectSpy.mockRestore();
    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'posthog_shared_identity' });
    expect(userLookupCalls).toHaveLength(1);
    const activity = await db
      .select()
      .from(user_deletion_activity)
      .where(
        and(
          eq(user_deletion_activity.request_id, request.id),
          eq(user_deletion_activity.event_type, 'posthog_shared_identity')
        )
      );
    expect(activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details_json: { resource_hmac: await hmacResourceRef(extraA.id) },
        }),
        expect.objectContaining({
          details_json: { resource_hmac: await hmacResourceRef(extraB.id) },
        }),
        expect.objectContaining({
          details_json: { resource_hmac: await hmacResourceRef(extraC.id) },
        }),
      ])
    );
  });

  it('ignores soft-deleted and subject users when checking shared identities', async () => {
    const deleted = await insertTestUser({
      google_user_email: `deleted-${crypto.randomUUID()}@example.com`,
      blocked_reason: 'soft-deleted at 2026-08-26T00:00:00.000Z',
    });
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = mockPosthogFetch({
      email,
      persons: [
        {
          uuid: PERSON_A,
          emails: [email, deleted.google_user_email],
          distinctIds: [email, deleted.id],
        },
      ],
    });

    const outcome = await handlePosthog({ request, step, context });
    expect(outcome.kind).toBe('succeeded');
    expect(
      fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
    ).toBe(true);
  });

  it('matches email-like distinct IDs against kilo user IDs', async () => {
    const sharedUserId = `oauth/email:${crypto.randomUUID()}@example.com`;
    const shared = await insertTestUser({
      id: sharedUserId,
      google_user_email: `shared-${crypto.randomUUID()}@example.com`,
    });
    const { request, step, context, email } = await setupLookupRequest();
    mockPosthogFetch({
      email,
      persons: [
        {
          uuid: PERSON_A,
          emails: [email],
          distinctIds: [email, shared.id],
        },
      ],
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'posthog_shared_identity',
    });
  });

  it('allows deletion when a shared identity belongs to a user already being deleted', async () => {
    const deleting = await insertTestUser({
      google_user_email: `deleting-${crypto.randomUUID()}@example.com`,
      blocked_reason: 'deletion-in-progress at 2026-08-26T00:00:00.000Z',
    });
    const { request, step, context, email } = await setupLookupRequest();
    const fetchSpy = mockPosthogFetch({
      email,
      persons: [
        {
          uuid: PERSON_A,
          emails: [email, deleting.google_user_email],
          distinctIds: [email, deleting.id],
        },
      ],
    });

    const outcome = await handlePosthog({ request, step, context });
    expect(outcome.kind).toBe('succeeded');
    expect(
      fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
    ).toBe(true);
  });

  it.each([
    { distinct_ids: undefined },
    { distinct_ids: null },
    { distinct_ids: 'email' },
    { distinct_ids: [null] },
  ])(
    'does not treat an email lookup with malformed distinct_ids as complete: %j',
    async ({ distinct_ids }) => {
      const { request, step, context, email } = await setupLookupRequest();
      const person: Record<string, unknown> = {
        uuid: PERSON_A,
        properties: { email },
      };
      if (distinct_ids !== undefined) person.distinct_ids = distinct_ids;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(jsonResponse({ results: [person] }));

      await expect(handlePosthog({ request, step, context })).resolves.toEqual({
        kind: 'needs_attention',
        errorCode: 'posthog_lookup_incomplete',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
  );

  it.each([{ results: [null] }, { results: [], next: 'https://posthog.test/persons/?offset=100' }])(
    'does not treat an incomplete email lookup as absence: %j',
    async payload => {
      const { request, step, context } = await setupLookupRequest();
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(payload));

      await expect(handlePosthog({ request, step, context })).resolves.toEqual({
        kind: 'needs_attention',
        errorCode: 'posthog_lookup_incomplete',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
  );

  it('ignores email lookup records that do not carry the target email', async () => {
    const other = await insertTestUser({
      google_user_email: `other-${crypto.randomUUID()}@example.com`,
    });
    const { request, step, context } = await setupLookupRequest();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/persons/')) {
        return jsonResponse({
          results: [
            {
              uuid: PERSON_A,
              distinct_ids: [other.google_user_email],
              properties: { email: other.google_user_email },
            },
          ],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'not_applicable',
    });
    expect(
      fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
    ).toBe(false);
  });

  it('returns manual_action_required on 401', async () => {
    const { request, step, context } = await setupLookupRequest();
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unauthorized', { status: 401 }));

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'manual_action_required',
      errorCode: 'posthog_manual_required',
    });
  });

  it('returns manual_action_required when a person has no uuid', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.includes('/persons/?')) {
        return jsonResponse({
          results: [{ id: NUMERIC_ID, distinct_ids: [email], properties: { email } }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'manual_action_required',
      errorCode: 'posthog_manual_required',
    });
  });

  it('succeeds and logs posthog_verify_unconfirmed after three pending verification checks without blocking on PostHog weekly deletes', async () => {
    const { request, context } = await setupSubmittedEffect([PERSON_A]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith(`/persons/${PERSON_A}/`)) return new Response(null, { status: 404 });
      if (url.includes('deletion_status/')) {
        return jsonResponse({
          results: [
            {
              person_uuid: PERSON_A,
              status: 'pending',
              created_at: new Date().toISOString(),
              delete_verified_at: null,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const step = await loadStep(request.id);
      const outcome = await handlePosthog({ request, step, context });
      expect(outcome.kind).toBe('continue');
      if (outcome.kind !== 'continue') throw new Error('expected continue');
      expect(outcome.progress?.verify_attempt_count).toBe(attempt);
    }

    const finalStep = await loadStep(request.id);
    const outcome = await handlePosthog({ request, step: finalStep, context });
    expect(outcome).toEqual({ kind: 'succeeded', progress: finalStep.progress_json });
    expect(finalStep.progress_json.encrypted_resource_ids).toBeTruthy();
    expect(finalStep.progress_json.provider_ref).toBe('submitted');
    expect(
      fetchSpy.mock.calls.some(call => String(call[0]).endsWith('/persons/bulk_delete/'))
    ).toBe(false);

    const activity = await db
      .select()
      .from(user_deletion_activity)
      .where(
        and(
          eq(user_deletion_activity.request_id, request.id),
          eq(user_deletion_activity.step_key, UserDeletionStepKey.Posthog),
          eq(user_deletion_activity.event_type, 'posthog_verify_unconfirmed')
        )
      );
    expect(activity).toHaveLength(1);
  });

  it('returns claim_lost without overwriting progress when the claim is lost during verification', async () => {
    const { request, step, context } = await setupSubmittedEffect([PERSON_A]);
    const reassignedClaim = crypto.randomUUID();
    await db
      .update(user_deletion_steps)
      .set({ claim_token: reassignedClaim })
      .where(
        and(
          eq(user_deletion_steps.request_id, request.id),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
        )
      );
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith(`/persons/${PERSON_A}/`)) return jsonResponse({ uuid: PERSON_A });
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toEqual({
      kind: 'retry',
      errorCode: 'claim_lost',
      httpStatusClass: 'error',
    });

    const updated = await loadStep(request.id);
    expect(updated.claim_token).toBe(reassignedClaim);
    expect(updated.progress_json).toEqual(step.progress_json);
  });

  it('does not overwrite progress when the claim is lost while reserving the effect', async () => {
    const { request, step, context, email } = await setupLookupRequest();
    const reassignedClaim = crypto.randomUUID();
    mockPosthogFetch({
      email,
      persons: [{ uuid: PERSON_A, emails: [email] }],
    });
    const originalRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async (name, fallback) => {
      if (name === 'USER_DELETION_ENCRYPTION_KEY') {
        await db
          .update(user_deletion_steps)
          .set({ claim_token: reassignedClaim })
          .where(
            and(
              eq(user_deletion_steps.request_id, request.id),
              eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
            )
          );
      }
      return originalRead ? originalRead(name, fallback) : fallback;
    });
    try {
      await expect(handlePosthog({ request, step, context })).resolves.toEqual({
        kind: 'retry',
        errorCode: 'claim_lost',
        httpStatusClass: 'error',
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }

    const updated = await loadStep(request.id);
    expect(updated.claim_token).toBe(reassignedClaim);
    expect(updated.progress_json).toEqual(step.progress_json);
  });

  it('does not succeed when the first person is gone but another remains', async () => {
    const { request, step, context } = await setupSubmittedEffect([PERSON_A, PERSON_B]);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith(`/persons/${PERSON_A}/`)) return new Response(null, { status: 404 });
      if (url.includes('deletion_status/') && url.includes(`person_uuid=${PERSON_A}`)) {
        return completedDeletionStatus(PERSON_A);
      }
      if (url.endsWith(`/persons/${PERSON_B}/`)) return jsonResponse({ uuid: PERSON_B });
      throw new Error(`unexpected fetch ${url}`);
    });

    const outcome = await handlePosthog({ request, step, context });
    expect(outcome.kind).toBe('continue');
  });

  it('succeeds a reserved checkpoint when the email lookup is empty and checkpointed persons are gone', async () => {
    const { request, step, context } = await setupSubmittedEffect([PERSON_A, PERSON_B], {
      providerRef: 'reserved',
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.includes('/persons/?')) return jsonResponse({ results: [] });
      if (url.endsWith(`/persons/${PERSON_A}/`) || url.endsWith(`/persons/${PERSON_B}/`)) {
        return new Response(null, { status: 404 });
      }
      if (url.includes('deletion_status/')) {
        const personUuid = new URL(url).searchParams.get('person_uuid') ?? '';
        return completedDeletionStatus(personUuid);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });
  });

  it('succeeds when every checkpointed person is gone and deletion_status is completed', async () => {
    const { request, step, context } = await setupSubmittedEffect([PERSON_A, PERSON_B]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith(`/persons/${PERSON_A}/`) || url.endsWith(`/persons/${PERSON_B}/`)) {
        return new Response(null, { status: 404 });
      }
      if (url.includes('deletion_status/')) {
        const personUuid = new URL(url).searchParams.get('person_uuid') ?? '';
        return completedDeletionStatus(personUuid);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    await expect(handlePosthog({ request, step, context })).resolves.toMatchObject({
      kind: 'succeeded',
    });
    expect(fetchSpy).toHaveBeenCalled();
  });
});

type MockPerson = {
  uuid: string;
  id?: string;
  emails: string[];
  distinctIds?: string[];
};

type AcceptanceBody = {
  persons_found: number;
  persons_deleted: number;
  persons_queued_for_deletion?: number;
  events_queued_for_deletion: boolean;
  recordings_queued_for_deletion: boolean;
  deletion_errors: unknown[];
};

function mockPosthogFetch(options: {
  email: string;
  persons: MockPerson[];
  acceptance?: AcceptanceBody;
}): jest.SpyInstance {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/persons/') && parsed.searchParams.has('distinct_id')) {
      return personsLookupResponse(options.persons);
    }
    if (parsed.pathname.endsWith('/persons/') && parsed.searchParams.has('email')) {
      return personsLookupResponse(options.persons);
    }
    if (parsed.pathname.endsWith('/persons/bulk_delete/')) {
      const ids = options.persons.map(person => person.uuid);
      const acceptance = options.acceptance ?? {
        persons_found: ids.length,
        persons_deleted: ids.length,
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
        deletion_errors: [],
      };
      expect(init?.method).toBe('POST');
      return jsonResponse({ id: 'deletion-mock', ...acceptance }, 202);
    }
    const personMatch = parsed.pathname.match(/\/persons\/([^/]+)\/$/);
    if (personMatch && !parsed.pathname.includes('deletion_status')) {
      return new Response(null, { status: 404 });
    }
    if (parsed.pathname.endsWith('/persons/deletion_status/')) {
      const personUuid = parsed.searchParams.get('person_uuid') ?? '';
      return completedDeletionStatus(personUuid);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function personsLookupResponse(persons: MockPerson[]): Response {
  return jsonResponse({
    results: persons.map(person => ({
      uuid: person.uuid,
      id: person.id ?? person.uuid,
      distinct_ids: person.distinctIds ?? person.emails,
      properties: { email: person.emails[0] },
    })),
  });
}

function completedDeletionStatus(
  personUuid: string,
  createdAt = new Date().toISOString()
): Response {
  return jsonResponse({
    results: [
      {
        person_uuid: personUuid,
        status: 'completed',
        created_at: createdAt,
        delete_verified_at: createdAt,
      },
    ],
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function setupLookupRequest() {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `posthog-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');

  const { request, step, context } = await loadRunningStep(result.requestId);
  return { request, step, context, email: user.google_user_email };
}

async function setupUserIdRequest() {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    id: KILO_USER_ID,
    google_user_email: `deleted+${KILO_USER_ID}@deleted.invalid`,
    blocked_reason: 'soft-deleted at 2026-08-26T00:00:00.000Z',
  });
  const result = await enqueueHistoricalUserDeletion({
    userId: user.id,
    adminUserId: admin.id,
    execute: true,
  });
  if (result.status !== 'enqueued') throw new Error(`expected enqueued, got ${result.status}`);
  const { request, step, context } = await loadRunningStep(result.requestId);
  return { request, step, context, email: user.google_user_email };
}

async function setupSubmittedEffect(
  personIds: string[],
  options: { providerRef?: string; userIdOnly?: boolean } = {}
) {
  const { request, context, email } = await (options.userIdOnly
    ? setupUserIdRequest()
    : setupLookupRequest());
  await db
    .update(user_deletion_steps)
    .set({
      progress_json: {
        provider_ref: options.providerRef ?? 'submitted',
        encrypted_resource_ids: await encryptDeletionResourceIds(personIds),
        checkpoint_at: new Date().toISOString(),
      },
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, request.id),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
      )
    );
  const step = await loadStep(request.id);
  return { request, step, context, email };
}

async function loadRunningStep(requestId: string) {
  const [request] = await db
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, requestId));
  if (!request) throw new Error('missing request');

  const context: DeletionHandlerContext = {
    requestId: request.id,
    stepKey: UserDeletionStepKey.Posthog,
    claimToken: crypto.randomUUID(),
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };

  await db
    .update(user_deletion_steps)
    .set({
      status: UserDeletionStepStatus.Running,
      claim_token: context.claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, request.id),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
      )
    );

  const step = await loadStep(request.id);
  return { request, step, context };
}

async function loadStep(requestId: string) {
  const [step] = await db
    .select()
    .from(user_deletion_steps)
    .where(
      and(
        eq(user_deletion_steps.request_id, requestId),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
      )
    );
  if (!step) throw new Error('missing step');
  return step;
}
