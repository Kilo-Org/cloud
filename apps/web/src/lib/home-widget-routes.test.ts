import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';
import { user_activity_tokens, type User } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { authenticateHomeWidget } from '@/lib/auth/home-widget-credential';
import { buildHomeWidgetResponseForUser } from '@/lib/glanceable-agents-snapshot-server';
import { GET } from '@/app/api/mobile/widgets/route';
import { POST } from '@/app/api/mobile/widgets/push-token/route';

jest.mock('@/lib/auth/home-widget-credential', () => ({ authenticateHomeWidget: jest.fn() }));
jest.mock('@/lib/glanceable-agents-snapshot-server', () => ({
  buildHomeWidgetResponseForUser: jest.fn(),
}));

const token = 'ab'.repeat(32);
const grant = '11111111-1111-4111-8111-111111111111';
const otherGrant = '22222222-2222-4222-8222-222222222222';
const revision = 1_800_000_000_000;
const laterRevision = revision + 60_000;
const expiresAt = 1_800_003_600;
const auth = jest.mocked(authenticateHomeWidget);
const source = jest.mocked(buildHomeWidgetResponseForUser);

let user: User;
let otherUser: User;

function epoch(value: string | null | undefined): number | null {
  return value === null || value === undefined ? null : new Date(value).getTime();
}

function identify(
  as: User,
  grantId: string | null,
  grantRevision = revision,
  grantExpiresAt = expiresAt
): void {
  auth.mockResolvedValue({
    userId: as.id,
    organizationId: null,
    grantId,
    grantRevision: grantId === null ? null : grantRevision,
    grantExpiresAt: grantId === null ? null : grantExpiresAt,
  });
}

beforeEach(async () => {
  jest.clearAllMocks();
  user = await insertTestUser();
  otherUser = await insertTestUser();
  identify(user, grant);
  const data = buildHomeWidgetData({
    userId: user.id,
    organizationId: null,
    now: Date.now(),
    sessions: [],
  });
  source.mockResolvedValue({
    ...data,
    home: buildHomeWidgetPresentation(data, Date.now()),
    refreshAt: homeWidgetRefreshAt(data, Date.now()),
  });
});

afterEach(cleanupDbForTest);

function post(body: unknown): NextRequest {
  return new NextRequest('https://example.test/api/mobile/widgets/push-token', {
    method: 'POST',
    headers: { Authorization: 'Bearer widget-test' },
    body: JSON.stringify(body),
  });
}

function register(sequence: number, rowToken = token): Promise<Response> {
  return POST(post({ token: rowToken, enabled: true, sequence }));
}

function unregister(sequence: number, rowToken = token): Promise<Response> {
  return POST(post({ token: rowToken, enabled: false, sequence }));
}

function legacyRegister(rowToken = token): Promise<Response> {
  return POST(post({ token: rowToken, enabled: true }));
}

function legacyUnregister(rowToken = token): Promise<Response> {
  return POST(post({ token: rowToken, enabled: false }));
}

function widgetRows(rowToken: string) {
  return db
    .select()
    .from(user_activity_tokens)
    .where(
      and(eq(user_activity_tokens.token, rowToken), eq(user_activity_tokens.kind, 'ios_widget'))
    );
}

async function insertWidgetRow(values: {
  token: string;
  userId: string;
  grantId: string | null;
  grantRevision?: number;
  grantExpiresAt?: number;
  operationSequence?: number;
  retired?: boolean;
}): Promise<void> {
  await db.insert(user_activity_tokens).values({
    token: values.token,
    user_id: values.userId,
    organization_id: null,
    kind: 'ios_widget',
    platform: 'ios',
    grant_id: values.grantId,
    grant_revision: values.grantId === null ? null : (values.grantRevision ?? revision),
    grant_expires_at:
      values.grantId === null
        ? null
        : new Date((values.grantExpiresAt ?? expiresAt) * 1000).toISOString(),
    operation_sequence: values.operationSequence ?? 0,
    retired_at: values.retired ? new Date().toISOString() : null,
  });
}

describe('dedicated native widget routes', () => {
  it('reads only the credential scope and returns uncached HomeWidgetResponse JSON', async () => {
    const request = new NextRequest(
      'https://example.test/api/mobile/widgets?organizationId=foreign',
      {
        headers: { Authorization: 'Bearer widget-test' },
      }
    );
    const response = await GET(request);
    expect(auth).toHaveBeenCalledWith(request.headers);
    expect(source).toHaveBeenCalledWith(
      {
        userId: user.id,
        organizationId: null,
        grantId: grant,
        grantRevision: revision,
        grantExpiresAt: expiresAt,
      },
      expect.any(AbortSignal)
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toMatchObject({
      snapshot: { status: 'empty' },
      home: { status: 'empty' },
    });
  });

  it('fails closed before a source read or registration when authentication is revoked', async () => {
    auth.mockRejectedValue(new TRPCError({ code: 'UNAUTHORIZED' }));
    expect((await GET(new NextRequest('https://example.test/api/mobile/widgets'))).status).toBe(
      401
    );
    expect((await register(1)).status).toBe(401);
    expect(source).not.toHaveBeenCalled();
    expect(await widgetRows(token)).toEqual([]);
  });

  it('binds the installation to the ordering grant, its deadline and the operation', async () => {
    const response = await register(4);
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const [row] = await widgetRows(token);
    expect(row).toMatchObject({
      token,
      user_id: user.id,
      organization_id: null,
      grant_id: grant,
      grant_revision: revision,
      operation_sequence: 4,
      retired_at: null,
      kind: 'ios_widget',
      platform: 'ios',
    });
    expect(epoch(row?.grant_expires_at)).toBe(expiresAt * 1000);
  });

  it('replaces another grant only with a strictly newer issuer revision', async () => {
    await insertWidgetRow({ token, userId: otherUser.id, grantId: otherGrant });
    identify(user, grant, laterRevision);

    expect((await register(1)).status).toBe(200);

    const [row] = await widgetRows(token);
    expect(row).toMatchObject({
      user_id: user.id,
      grant_id: grant,
      grant_revision: laterRevision,
    });
  });

  it('lets no older grant undo a newer binding, whatever its access-token time', async () => {
    await insertWidgetRow({
      token,
      userId: otherUser.id,
      grantId: otherGrant,
      grantRevision: laterRevision,
    });
    identify(user, grant, revision);

    expect((await register(1)).status).toBe(409);
    const [row] = await widgetRows(token);
    expect(row).toMatchObject({
      user_id: otherUser.id,
      grant_id: otherGrant,
      grant_revision: laterRevision,
    });
  });

  it('refuses two grants with the same revision, never deciding by arrival', async () => {
    await insertWidgetRow({ token, userId: otherUser.id, grantId: otherGrant });

    expect((await register(1)).status).toBe(409);
    expect((await widgetRows(token))[0]).toMatchObject({ grant_id: otherGrant });
  });

  it('accepts repeat registration by the same grant with a newer operation', async () => {
    expect((await register(1)).status).toBe(200);
    expect((await register(2)).status).toBe(200);
    expect(await widgetRows(token)).toEqual([
      expect.objectContaining({ grant_id: grant, operation_sequence: 2, retired_at: null }),
    ]);
  });

  it('writes a tombstone when a removal reaches the database first', async () => {
    expect((await unregister(3)).status).toBe(200);
    const [retired] = await widgetRows(token);
    expect(retired).toMatchObject({
      grant_id: grant,
      grant_revision: revision,
      operation_sequence: 3,
    });
    expect(retired?.retired_at).not.toBeNull();

    expect((await register(2)).status).toBe(409);
    expect((await widgetRows(token))[0]?.retired_at).toBe(retired?.retired_at);

    expect((await register(4)).status).toBe(200);
    expect((await widgetRows(token))[0]).toMatchObject({
      retired_at: null,
      operation_sequence: 4,
    });
  });

  it('keeps a retired binding retired against a delayed enable of the same grant', async () => {
    expect((await register(5)).status).toBe(200);
    expect((await unregister(6)).status).toBe(200);
    const [retired] = await widgetRows(token);
    expect(retired?.retired_at).not.toBeNull();

    expect((await register(5)).status).toBe(409);
    expect((await widgetRows(token))[0]?.retired_at).toBe(retired?.retired_at);
  });

  it('keeps a legacy row working and lets a later grant take it over', async () => {
    identify(user, null);
    expect((await register(1)).status).toBe(200);
    expect((await widgetRows(token)).map(row => row.grant_id)).toEqual([null]);

    identify(user, grant);
    expect((await register(2)).status).toBe(200);
    expect((await widgetRows(token)).map(row => row.grant_id)).toEqual([grant]);
  });

  it('rejects a legacy write that conflicts with a grant-bound row', async () => {
    await insertWidgetRow({
      token,
      userId: otherUser.id,
      grantId: otherGrant,
      grantRevision: laterRevision,
    });
    identify(user, null);

    expect((await register(1)).status).toBe(409);
    const [row] = await widgetRows(token);
    expect(row).toMatchObject({
      user_id: otherUser.id,
      grant_id: otherGrant,
      grant_revision: laterRevision,
    });
  });

  it('refuses to claim a row of another kind for the installation', async () => {
    await db.insert(user_activity_tokens).values({
      token,
      user_id: user.id,
      organization_id: null,
      kind: 'ios_activity',
      platform: 'ios',
    });
    expect((await register(1)).status).toBe(409);
    expect(
      (
        await db.select().from(user_activity_tokens).where(eq(user_activity_tokens.token, token))
      ).map(row => row.kind)
    ).toEqual(['ios_activity']);
  });

  it('retires only the rows the same grant registered', async () => {
    const otherToken = 'cd'.repeat(32);
    await insertWidgetRow({ token, userId: user.id, grantId: grant });
    await insertWidgetRow({ token: otherToken, userId: user.id, grantId: otherGrant });

    expect((await unregister(1)).status).toBe(200);
    expect((await widgetRows(token))[0]?.retired_at).not.toBeNull();
    expect((await widgetRows(otherToken))[0]?.retired_at).toBeNull();
    expect((await widgetRows(otherToken)).map(row => row.grant_id)).toEqual([otherGrant]);
  });

  it('never retires grant-bound rows through a legacy credential', async () => {
    await insertWidgetRow({ token, userId: user.id, grantId: grant });

    identify(user, null);
    expect((await unregister(1)).status).toBe(200);
    expect((await widgetRows(token))[0]?.retired_at).toBeNull();
  });

  it('never retires a newer binding through an older operation of the same grant', async () => {
    await insertWidgetRow({
      token,
      userId: user.id,
      grantId: grant,
      operationSequence: 9,
    });

    expect((await unregister(8)).status).toBe(200);
    expect((await widgetRows(token))[0]?.retired_at).toBeNull();
  });

  it('lets a strictly newer grant retire an older owner with its own tombstone', async () => {
    await insertWidgetRow({
      token,
      userId: otherUser.id,
      grantId: otherGrant,
      grantRevision: 1,
      operationSequence: 5,
    });
    identify(user, grant, 2);

    expect((await unregister(6)).status).toBe(200);
    const [row] = await widgetRows(token);
    expect(row).toMatchObject({
      user_id: user.id,
      grant_id: grant,
      grant_revision: 2,
      operation_sequence: 6,
    });
    expect(row?.retired_at).not.toBeNull();
  });

  it('keeps an unsequenced legacy client working on legacy rows', async () => {
    identify(user, null);
    expect((await legacyRegister()).status).toBe(200);
    expect((await legacyRegister()).status).toBe(200);
    expect((await widgetRows(token)).map(row => row.grant_id)).toEqual([null]);

    expect((await legacyUnregister()).status).toBe(200);
    expect(await widgetRows(token)).toEqual([]);
  });

  it('never touches grant-bound rows through an unsequenced legacy request', async () => {
    await insertWidgetRow({ token, userId: user.id, grantId: grant });

    identify(user, null);
    expect((await legacyUnregister()).status).toBe(200);
    expect((await legacyRegister()).status).toBe(409);
    expect((await widgetRows(token)).map(row => row.grant_id)).toEqual([grant]);
  });

  it('refuses client-controlled org/kind changes and malformed token payloads', async () => {
    for (const body of [
      { token, enabled: true, organizationId: 'foreign', sequence: 1 },
      { token, enabled: true, kind: 'ios_activity', sequence: 1 },
      { token: 'not-an-apns-token', enabled: true, sequence: 1 },
      { token, enabled: true, sequence: -1 },
    ]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(await widgetRows(token)).toEqual([]);
  });
});
