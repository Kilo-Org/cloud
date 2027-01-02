import { and, eq } from 'drizzle-orm';
import {
  user_deletion_audit_events,
  user_deletion_requests,
  user_deletion_steps,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionManualEvidence,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { catalogForVersion } from '@/lib/user/deletion-queue/deletion-catalog';
import {
  cancelPendingDeletionRequest,
  enqueueUserDeletionTargets,
  scrubControlPlanePii,
} from '@/lib/user/deletion-queue/deletion-enqueue';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { DeletionRefusalCode } from '@/lib/user/deletion-queue/deletion-intake';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('enqueueUserDeletionTargets', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('creates one request with the current catalog tasks', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'queue-target@example.com' });

    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });

    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') return;
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.user_id).toBe(user.id);
    expect(request?.target_email).toBe('queue-target@example.com');
    expect(request?.cloud_subject_resolution).toBe(UserDeletionCloudSubjectResolution.CurrentUser);
    expect(request?.catalog_version).toBe(USER_DELETION_CATALOG_VERSION);
    expect(USER_DELETION_CATALOG_VERSION).toBe(5);

    const steps = await db
      .select()
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.request_id, result.requestId));
    expect(steps.map(step => step.step_key).sort()).toEqual(
      catalogForVersion(USER_DELETION_CATALOG_VERSION)
        .map(entry => entry.stepKey)
        .sort()
    );
    expect(steps.map(step => step.step_key)).toContain(UserDeletionStepKey.Iterable);
    expect(steps.map(step => step.step_key)).toContain(UserDeletionStepKey.ApiRequestLogs);
    expect(steps.map(step => step.step_key)).toContain(UserDeletionStepKey.KfactoryData);
  });

  it('inserts the v1 catalog when catalogVersion is 1', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'queue-v1@example.com' });

    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
      catalogVersion: 1,
    });

    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') return;
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.catalog_version).toBe(1);

    const steps = await db
      .select()
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.request_id, result.requestId));
    expect(steps.map(step => step.step_key)).toEqual(
      catalogForVersion(1).map(entry => entry.stepKey)
    );
  });

  it('persists the Cloud user raw email and treats case variants as the same target', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'User@Example.com' });

    const [first] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'user@example.com', trustedUserId: user.id }],
    });
    expect(first.status).toBe('enqueued');
    if (first.status !== 'enqueued') return;

    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, first.requestId));
    expect(request?.target_email).toBe('User@Example.com');

    const [second] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'USER@example.com' }],
    });
    expect(second).toMatchObject({
      status: 'already_active',
      requestId: first.requestId,
    });
  });

  it('enqueues an email with no Cloud user as authoritative_absence', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: 'enqueue-actor@example.com',
    });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email: '  User@Example.com  ' }],
    });
    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') return;
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.user_id).toBeNull();
    expect(request?.target_email).toBe('User@Example.com');
    expect(request?.cloud_subject_resolution).toBe(
      UserDeletionCloudSubjectResolution.AuthoritativeAbsence
    );
    expect(request?.requested_by_email).toBe('enqueue-actor@example.com');
  });

  it('rejects schema-invalid emails before touching the database', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const results = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [
        { email: 'user@' },
        { email: '  user@  ' },
        { email: 'user@', pylonTicket: 'bad ticket with spaces' },
        { email: '', pylonTicket: 'bad ticket with spaces' },
      ],
    });
    expect(results).toEqual([
      { status: 'invalid', code: DeletionRefusalCode.MalformedEmail },
      { status: 'invalid', code: DeletionRefusalCode.MalformedEmail },
      { status: 'invalid', code: DeletionRefusalCode.MalformedEmail },
      { status: 'invalid', code: DeletionRefusalCode.MalformedTicket },
    ]);
    const rows = await db.select().from(user_deletion_requests);
    expect(rows).toHaveLength(0);
  });

  it('enqueues a ticket-only target without Pylon HTTP', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: 'ticket-actor@example.com',
    });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ pylonTicket: '#iss-ticket-only' }],
    });
    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') return;
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.pylon_ticket_ref).toBe('#iss-ticket-only');
    expect(request?.target_email).toBeNull();
    expect(request?.target_email_hmac).toBeNull();
    expect(request?.user_id).toBeNull();
    expect(request?.cloud_subject_resolution).toBe(UserDeletionCloudSubjectResolution.Unresolved);
    expect(request?.requested_by_email).toBe('ticket-actor@example.com');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('returns already_active for a duplicate ticket-only enqueue', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const [first] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ pylonTicket: '#iss-dup' }],
    });
    const [second] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ pylonTicket: 'iss-dup' }],
    });
    expect(first.status).toBe('enqueued');
    expect(second).toMatchObject({
      status: 'already_active',
      requestId: first.status === 'enqueued' ? first.requestId : undefined,
    });
  });

  it('returns already_active for a duplicate email', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'dup@example.com' });
    const first = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'dup@example.com', trustedUserId: user.id }],
    });
    const second = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'DUP@example.com' }],
    });
    expect(first[0]?.status).toBe('enqueued');
    expect(second[0]).toMatchObject({
      status: 'already_active',
      requestId: first[0] && first[0].status === 'enqueued' ? first[0].requestId : undefined,
    });
  });

  it('returns already_active when the email HMAC no longer matches but the user does', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'userid-dup@example.com' });
    const [first] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(first.status).toBe('enqueued');
    if (first.status !== 'enqueued') return;

    await db
      .update(user_deletion_requests)
      .set({ target_email_hmac: `dummy-${crypto.randomUUID()}` })
      .where(eq(user_deletion_requests.id, first.requestId));

    const [second] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email }],
    });
    expect(second).toMatchObject({
      status: 'already_active',
      requestId: first.requestId,
    });
  });

  it('short-circuits repeated email targets when the first matches by user id', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'userid-batch@example.com' });
    const [first] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(first.status).toBe('enqueued');
    if (first.status !== 'enqueued') return;

    await db
      .update(user_deletion_requests)
      .set({ target_email_hmac: `dummy-${crypto.randomUUID()}` })
      .where(eq(user_deletion_requests.id, first.requestId));

    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets: [{ email: user.google_user_email }, { email: user.google_user_email }],
      });

      expect(transactionCount).toBe(1);
      expect(results).toEqual([
        { status: 'already_active', requestId: first.requestId },
        { status: 'already_active', requestId: first.requestId },
      ]);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('refuses self-deletion without creating a request', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: 'self-delete@example.com',
    });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email: admin.google_user_email }],
    });
    expect(result).toEqual({ status: 'refused', code: 'protected_self' });
    const requests = await db.select().from(user_deletion_requests);
    expect(requests).toHaveLength(0);
    const audits = await db.select().from(user_deletion_audit_events);
    expect(
      audits.some(event => event.event_type === UserDeletionAuditEventType.IntakeRefused)
    ).toBe(true);
  });

  it('refuses blocked relay emails', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'hi@app.kilocode.ai' }],
    });
    expect(result).toEqual({ status: 'refused', code: 'relay_or_internal_email' });
  });

  it('enqueues another staff-domain user', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: 'actor@kilocode.ai',
    });
    const staff = await insertTestUser({ google_user_email: 'cx@kilo.ai' });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email: staff.google_user_email }],
    });
    expect(result.status).toBe('enqueued');
    if (result.status === 'enqueued') {
      await db
        .delete(user_deletion_requests)
        .where(eq(user_deletion_requests.id, result.requestId));
    }
  });

  it('returns already_active when another active request holds the same Pylon ticket', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const firstUser = await insertTestUser({ google_user_email: 'ticket-one@example.com' });
    const secondUser = await insertTestUser({ google_user_email: 'ticket-two@example.com' });
    const [first] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [
        {
          email: firstUser.google_user_email,
          pylonTicket: '#iss-shared',
          trustedUserId: firstUser.id,
        },
      ],
    });
    expect(first.status).toBe('enqueued');
    if (first.status !== 'enqueued') return;

    const [second] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [
        {
          email: secondUser.google_user_email,
          pylonTicket: 'iss-shared',
          trustedUserId: secondUser.id,
        },
      ],
    });
    expect(second).toMatchObject({
      status: 'already_active',
      requestId: first.requestId,
    });
  });

  it('rejects a mismatched trusted user-id hint', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'hint@example.com' });
    const other = await insertTestUser({ google_user_email: 'other-hint@example.com' });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: other.id }],
    });
    expect(result).toEqual({ status: 'invalid', code: 'user_hint_mismatch' });
  });

  it('rejects a null trusted user-id hint when the email now matches a Cloud user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'null-hint@example.com' });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: null }],
    });
    expect(result).toEqual({ status: 'invalid', code: 'user_hint_mismatch' });
  });

  it('enqueues authoritative absence when a null trusted user-id hint still has no Cloud user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: 'still-absent@example.com', trustedUserId: null }],
    });
    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') return;
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.user_id).toBeNull();
    expect(request?.cloud_subject_resolution).toBe(
      UserDeletionCloudSubjectResolution.AuthoritativeAbsence
    );
  });

  it('deduplicates repeated targets, preserves result order, and uses one transaction', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const first = await insertTestUser({ google_user_email: 'batch-one@example.com' });
    const second = await insertTestUser({ google_user_email: 'batch-two@example.com' });
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets: [
          { email: 'bad@' },
          { email: 'BATCH-ONE@example.com', trustedUserId: first.id },
          { email: 'batch-one@example.com' },
          { pylonTicket: '#iss-batch' },
          { pylonTicket: 'iss-batch' },
          { email: second.google_user_email, trustedUserId: second.id },
        ],
      });

      expect(transactionCount).toBe(1);
      expect(results[0]).toEqual({ status: 'invalid', code: DeletionRefusalCode.MalformedEmail });
      expect(results[1]).toMatchObject({ status: 'enqueued' });
      const firstRequestId = results[1]?.status === 'enqueued' ? results[1].requestId : '';
      expect(firstRequestId).toBeTruthy();
      expect(results[2]).toEqual({ status: 'already_active', requestId: firstRequestId });
      expect(results[3]).toMatchObject({ status: 'enqueued' });
      const ticketRequestId = results[3]?.status === 'enqueued' ? results[3].requestId : '';
      expect(ticketRequestId).toBeTruthy();
      expect(results[4]).toEqual({ status: 'already_active', requestId: ticketRequestId });
      expect(results[5]).toMatchObject({ status: 'enqueued' });
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('enqueues a distinct email target when the previous group entry matched only its ticket', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'shared-ticket-email@example.com' });
    const [ticketRequest] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ pylonTicket: '#iss-shared-group' }],
    });
    expect(ticketRequest?.status).toBe('enqueued');
    if (ticketRequest?.status !== 'enqueued') return;

    const results = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [
        { email: user.google_user_email, pylonTicket: '#iss-shared-group' },
        { email: user.google_user_email },
      ],
    });

    expect(results[0]).toEqual({
      status: 'already_active',
      requestId: ticketRequest.requestId,
    });
    expect(results[1]?.status).toBe('enqueued');
    if (results[1]?.status !== 'enqueued') return;
    expect(results[1].requestId).not.toBe(ticketRequest.requestId);
    const [emailRequest] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, results[1].requestId));
    expect(emailRequest?.target_email).toBe('shared-ticket-email@example.com');
    expect(emailRequest?.pylon_ticket_ref).toBeNull();
    expect(emailRequest?.user_id).toBe(user.id);
  });

  it('rolls back request, step, and audit writes when the batch transaction fails after writing', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const targets = Array.from({ length: 8 }, (_, index) => ({
      email: `batch-fail-${index}@example.com`,
    }));
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    let completedResults = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async run => {
      transactionCount++;
      return transaction(async tx => {
        const results = await run(tx);
        completedResults = Array.isArray(results) ? results.length : 0;
        throw new Error('enqueue failed');
      });
    });

    try {
      await expect(
        enqueueUserDeletionTargets({
          actor: { kiloUserId: admin.id },
          targets,
        })
      ).rejects.toThrow('enqueue failed');
      expect(transactionCount).toBe(1);
      expect(completedResults).toBe(targets.length);
      expect(await db.select().from(user_deletion_requests)).toHaveLength(0);
      expect(await db.select().from(user_deletion_steps)).toHaveLength(0);
      expect(await db.select().from(user_deletion_audit_events)).toHaveLength(0);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('retries once when an active-target unique conflict indicates a concurrent enqueue', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const email = 'retry-conflict@example.com';
    const user = await insertTestUser({ google_user_email: email });
    const targetEmailHmac = await hmacDeletionEmail(email);
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    let concurrentRequestId = '';
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async run => {
      transactionCount++;
      if (transactionCount === 1) {
        const [concurrent] = await db
          .insert(user_deletion_requests)
          .values({
            user_id: user.id,
            target_email: email,
            target_email_hmac: targetEmailHmac,
            cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
          })
          .returning({ id: user_deletion_requests.id });
        if (!concurrent) throw new Error('expected concurrent request');
        concurrentRequestId = concurrent.id;
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          cause: { constraint: 'UQ_user_deletion_requests_active_email_hmac' },
        });
      }
      return transaction(run);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets: [{ email, trustedUserId: user.id }],
      });
      expect(transactionCount).toBe(2);
      expect(results).toEqual([{ status: 'already_active', requestId: concurrentRequestId }]);
      const requests = await db.select().from(user_deletion_requests);
      expect(requests.map(request => request.id)).toEqual([concurrentRequestId]);
      expect(requests[0]?.status).toBe(UserDeletionRequestStatus.Pending);
      expect(await db.select().from(user_deletion_steps)).toHaveLength(0);
      expect(await db.select().from(user_deletion_audit_events)).toHaveLength(0);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('deduplicates distinct email targets sharing a normalized ticket in input order within one transaction', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets: [
          { email: 'ticket-race-first@example.com', pylonTicket: '#iss-race' },
          { email: 'ticket-race-second@example.com', pylonTicket: 'iss-race' },
        ],
      });
      expect(transactionCount).toBe(1);
      expect(results[0]?.status).toBe('enqueued');
      if (results[0]?.status !== 'enqueued') return;
      expect(results[1]).toEqual({
        status: 'already_active',
        requestId: results[0].requestId,
      });
      const requests = await db.select().from(user_deletion_requests);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.target_email).toBe('ticket-race-first@example.com');
      expect(requests[0]?.pylon_ticket_ref).toBe('#iss-race');
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('deduplicates a ticket-only target ahead of an email target sharing its normalized ticket within one transaction', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets: [
          { pylonTicket: '#iss-ticket-race' },
          { email: 'ticket-race-email@example.com', pylonTicket: 'iss-ticket-race' },
        ],
      });
      expect(transactionCount).toBe(1);
      expect(results[0]?.status).toBe('enqueued');
      if (results[0]?.status !== 'enqueued') return;
      expect(results[1]).toEqual({
        status: 'already_active',
        requestId: results[0].requestId,
      });
      const [request] = await db
        .select()
        .from(user_deletion_requests)
        .where(eq(user_deletion_requests.id, results[0].requestId));
      expect(request?.target_email).toBeNull();
      expect(request?.pylon_ticket_ref).toBe('#iss-ticket-race');
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('batches distinct targets into one transaction and preserves input order', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const targets = Array.from({ length: 8 }, (_, index) => ({
      email: `batch-concurrent-${index}@example.com`,
    }));
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id },
        targets,
      });
      expect(transactionCount).toBe(1);
      expect(results).toHaveLength(targets.length);
      expect(results.every(result => result.status === 'enqueued')).toBe(true);

      const requests = await db.select().from(user_deletion_requests);
      expect(requests).toHaveLength(targets.length);
      const byId = new Map(requests.map(request => [request.id, request]));
      const emails = results.map(result =>
        result.status === 'enqueued' ? byId.get(result.requestId)?.target_email : null
      );
      expect(emails).toEqual(targets.map(target => target.email));
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('cancels only a pending request and scrubs the raw email', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: 'cancel-actor@example.com',
    });
    const user = await insertTestUser({ google_user_email: 'cancel-me@example.com' });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(enqueued.status).toBe('enqueued');
    if (enqueued.status !== 'enqueued') return;
    const cancelled = await cancelPendingDeletionRequest({
      requestId: enqueued.requestId,
      actorKiloUserId: admin.id,
    });
    expect(cancelled).toEqual({ cancelled: true });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Cancelled);
    expect(request?.target_email).toBeNull();
    expect(request?.requested_by_email).toBeNull();
    expect(request?.user_id).toBeNull();
    expect(request?.cancelled_at).toBeTruthy();
  });

  it('cancels a pending request for a hold-enrolled account without throwing on outbox enqueue', async () => {
    const previousCopy = process.env.UTS_BROWSER_SESSIONS;
    process.env.UTS_BROWSER_SESSIONS = 'on';
    try {
      const admin = await insertTestUser({
        is_admin: true,
        google_user_email: 'cancel-hold-actor@example.com',
      });
      const user = await insertTestUser({ google_user_email: 'cancel-hold-me@example.com' });
      await db.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: user.id,
        source_version: 1,
        hold_required: true,
      });
      const [enqueued] = await enqueueUserDeletionTargets({
        actor: { kiloUserId: admin.id, email: admin.google_user_email },
        targets: [{ email: user.google_user_email, trustedUserId: user.id }],
      });
      expect(enqueued.status).toBe('enqueued');
      if (enqueued.status !== 'enqueued') return;
      const cancelled = await cancelPendingDeletionRequest({
        requestId: enqueued.requestId,
        actorKiloUserId: admin.id,
      });
      expect(cancelled).toEqual({ cancelled: true });
      const outbox = await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id));
      expect(outbox).toEqual([]);
    } finally {
      if (previousCopy === undefined) delete process.env.UTS_BROWSER_SESSIONS;
      else process.env.UTS_BROWSER_SESSIONS = previousCopy;
    }
  });
});

describe('scrubControlPlanePii', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('clears manual evidence text and last_error_code without nulling evidence', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      google_user_email: `scrub-${crypto.randomUUID()}@example.com`,
    });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(enqueued.status).toBe('enqueued');
    if (enqueued.status !== 'enqueued') {
      throw new Error('expected enqueued deletion request');
    }

    const recordedAt = new Date().toISOString();
    const evidence = {
      reason: 'Jane Doe confirmed deletion in the provider UI',
      evidence: 'Support agent Jane Doe saw the account gone',
      actor_kilo_user_id: admin.id,
      recorded_at: recordedAt,
    } satisfies UserDeletionManualEvidence;

    await db
      .update(user_deletion_steps)
      .set({
        status: UserDeletionStepStatus.ManuallyVerified,
        last_error_code: 'provider_timeout',
        manual_evidence_json: evidence,
      })
      .where(
        and(
          eq(user_deletion_steps.request_id, enqueued.requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Customerio)
        )
      );

    await db.transaction(async tx => {
      await scrubControlPlanePii(tx, enqueued.requestId, UserDeletionRequestStatus.Completed);
    });

    const [verified] = await db
      .select()
      .from(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, enqueued.requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Customerio)
        )
      );
    expect(verified?.last_error_code).toBeNull();
    expect(verified?.manual_evidence_json).toEqual({
      reason: '',
      evidence: '',
      actor_kilo_user_id: admin.id,
      recorded_at: recordedAt,
    });
  });
});
