import { randomUUID } from 'node:crypto';
import type { LocalEnvironment } from './local-environment';

export type SyntheticActorKey = 'a' | 'b' | 'c' | 'admin' | 'superadmin' | 'd';

export type LocalIdentity = {
  key: SyntheticActorKey;
  id: string;
  email: string;
  name: string;
  adminFlag: boolean;
  superAdminFlag: boolean;
};

export type LocalIdentitySet = {
  a: LocalIdentity;
  b: LocalIdentity;
  c: LocalIdentity;
  admin: LocalIdentity;
  superadmin: LocalIdentity;
  d: LocalIdentity;
  organizations: {
    x: { id: string; name: string };
    y: { id: string; name: string };
    z: { id: string; name: string };
  };
  connectProfileId: string;
  sentinels: { personal: string; x: string; y: string };
};

export type LocalHttpResponse = {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
};

export type DeviceCredential = {
  token: string;
  cookie: string;
  sessionId: string | null;
};

export class LocalTrpcError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null) {
    super(message);
    this.name = 'LocalTrpcError';
    this.status = status;
    this.code = code;
  }
}

export async function localHttp(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | URLSearchParams;
    timeoutMs?: number;
    cookieJar?: Map<string, string>;
  } = {}
): Promise<LocalHttpResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.cookieJar && options.cookieJar.size > 0) {
    headers.cookie = [...options.cookieJar.entries()]
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body:
      options.body === undefined
        ? undefined
        : typeof options.body === 'string'
          ? options.body
          : options.body.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  });
  if (options.cookieJar) {
    for (const cookie of response.headers.getSetCookie()) {
      const first = cookie.split(';', 1)[0] ?? '';
      const separator = first.indexOf('=');
      if (separator > 0) {
        const name = first.slice(0, separator).trim();
        const value = first.slice(separator + 1).trim();
        if (value) options.cookieJar.set(name, value);
        else options.cookieJar.delete(name);
      }
    }
  }
  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

function parseJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class LocalIdentities {
  readonly env: LocalEnvironment;
  identitySet: LocalIdentitySet | null = null;
  private readonly browserCookies = new Map<string, string>();

  constructor(env: LocalEnvironment) {
    this.env = env;
  }

  private get baseUrl(): string {
    return this.env.state.urls.baseUrl;
  }

  get identities(): LocalIdentitySet {
    if (!this.identitySet) throw new Error('Local identities are not seeded yet');
    return this.identitySet;
  }

  async seed(): Promise<LocalIdentitySet> {
    const tag = this.env.state.runTag
      .replace(/[^a-z0-9]/gi, '')
      .toLowerCase()
      .slice(0, 10);
    const identity = (
      key: SyntheticActorKey,
      name: string,
      options?: { admin?: boolean; superadmin?: boolean }
    ): LocalIdentity => ({
      key,
      id: `kf-${tag}-${key}`,
      email:
        options?.admin || options?.superadmin
          ? `kf-${tag}-${key}@admin.example.com`
          : `kf-${tag}-${key}@example.com`,
      name,
      adminFlag: options?.admin ?? false,
      superAdminFlag: options?.superadmin ?? false,
    });
    const a = identity('a', 'Synthetic Granted A');
    const b = identity('b', 'Synthetic Granted B');
    const c = identity('c', 'Synthetic Ungranted C');
    const admin = identity('admin', 'Synthetic Platform Admin', { admin: true });
    const superadmin = identity('superadmin', 'Synthetic Superadmin', {
      admin: true,
      superadmin: true,
    });
    const deleteActor = identity('d', 'Synthetic Deletion D');

    for (const user of [a, b, c, admin, superadmin, deleteActor]) {
      await this.env.postgresQuery(
        'cloud',
        `insert into kilocode_users (
          id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id,
          is_admin, is_super_admin, can_access_factory, api_token_pepper, web_session_pepper
        ) values ($1, $2, $3, $4, $5, $6, $7, false, $8, $9)`,
        [
          user.id,
          user.email,
          user.name,
          'https://example.com/avatar.png',
          `cus_local_${tag}_${user.key}`,
          user.adminFlag,
          user.superAdminFlag,
          randomUUID(),
          randomUUID(),
        ]
      );
    }

    const orgX = { id: randomUUID(), name: `Synthetic Org X ${tag}` };
    const orgY = { id: randomUUID(), name: `Synthetic Org Y ${tag}` };
    const orgZ = { id: randomUUID(), name: `Synthetic Org Z ${tag}` };
    for (const org of [orgX, orgY, orgZ]) {
      await this.env.postgresQuery(
        'cloud',
        'insert into organizations (id, name, created_by_kilo_user_id) values ($1, $2, $3)',
        [org.id, org.name, a.id]
      );
    }

    const memberships: Array<[string, string, 'owner' | 'admin' | 'member']> = [
      [orgX.id, a.id, 'owner'],
      [orgX.id, b.id, 'member'],
      [orgX.id, c.id, 'member'],
      [orgX.id, admin.id, 'member'],
      [orgY.id, a.id, 'member'],
      [orgZ.id, a.id, 'owner'],
    ];
    for (const [organizationId, userId, role] of memberships) {
      await this.env.postgresQuery(
        'cloud',
        'insert into organization_memberships (organization_id, kilo_user_id, role) values ($1, $2, $3)',
        [organizationId, userId, role]
      );
    }

    const connectProfileId = randomUUID();
    await this.env.postgresQuery(
      'cloud',
      'insert into agent_environment_profiles (id, owned_by_user_id, created_by_user_id, name) values ($1, $2, $3, $4)',
      [connectProfileId, a.id, a.id, `Synthetic Dedicated Profile ${tag}`]
    );

    await this.env.postgresQuery(
      'factoryOwner',
      `insert into factory.access_grants (user_id, role) values ($1, 'factory_user') on conflict (user_id) do nothing`,
      [c.id]
    );

    this.identitySet = {
      a,
      b,
      c,
      admin,
      superadmin,
      d: deleteActor,
      organizations: { x: orgX, y: orgY, z: orgZ },
      connectProfileId,
      sentinels: {
        personal: `SENTINEL-PERSONAL-${tag}`,
        x: `SENTINEL-X-${tag}`,
        y: `SENTINEL-Y-${tag}`,
      },
    };
    return this.identitySet;
  }

  async signInBrowser(email: string, expectedUserId?: string): Promise<string> {
    const jar = new Map<string, string>();
    const csrf = await localHttp(this.baseUrl, '/api/auth/csrf', { cookieJar: jar });
    if (csrf.status !== 200) throw new Error(`CSRF request failed with ${csrf.status}`);
    const csrfToken =
      typeof csrf.json === 'object' &&
      csrf.json !== null &&
      typeof (csrf.json as { csrfToken?: unknown }).csrfToken === 'string'
        ? (csrf.json as { csrfToken: string }).csrfToken
        : null;
    if (!csrfToken) throw new Error('CSRF token missing');
    const form = new URLSearchParams({
      csrfToken,
      email,
      callbackUrl: `${this.baseUrl}/`,
      json: 'true',
    });
    const callback = await localHttp(this.baseUrl, '/api/auth/callback/fake-login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: this.baseUrl },
      body: form,
      cookieJar: jar,
    });
    if (callback.status !== 200 || !jar.has('next-auth.session-token')) {
      throw new Error(`Fake login failed for ${email} with HTTP ${callback.status}`);
    }
    if (
      !callback.json ||
      typeof callback.json !== 'object' ||
      'error' in (callback.json as object)
    ) {
      throw new Error(`Fake login returned an error for ${email}`);
    }
    const cookie = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    if (expectedUserId) {
      const session = await localHttp(this.baseUrl, '/api/auth/session', { headers: { cookie } });
      const userId =
        session.json && typeof session.json === 'object'
          ? (session.json as { kiloUserId?: unknown }).kiloUserId
          : null;
      if (userId !== expectedUserId)
        throw new Error(`Fake login resolved an unexpected user (${String(userId)})`);
    }
    this.browserCookies.set(email, cookie);
    return cookie;
  }

  async browserCookieFor(identity: LocalIdentity): Promise<string> {
    const existing = this.browserCookies.get(identity.email);
    if (existing) return existing;
    return this.signInBrowser(identity.email, identity.id);
  }

  async createDeviceCredential(identity: LocalIdentity): Promise<DeviceCredential> {
    const cookie = await this.signInBrowser(identity.email, identity.id);
    const created = await localHttp(this.baseUrl, '/api/device-auth/codes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.baseUrl },
      body: '{}',
    });
    if (created.status !== 200 || !created.json || typeof created.json !== 'object') {
      throw new Error(`Device code creation failed with HTTP ${created.status}`);
    }
    const codeBody = created.json as { user_code?: string; device_code?: string };
    if (!codeBody.user_code || !codeBody.device_code)
      throw new Error('Device code response missing fields');
    const approved = await localHttp(this.baseUrl, '/api/device-auth/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.baseUrl, cookie },
      body: JSON.stringify({ code: codeBody.user_code }),
    });
    if (approved.status !== 200)
      throw new Error(`Device approval failed with HTTP ${approved.status}`);
    const redeemed = await localHttp(this.baseUrl, '/api/device-auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.baseUrl },
      body: JSON.stringify({ deviceCode: codeBody.device_code, supportsRefresh: true }),
    });
    if (redeemed.status !== 200 || !redeemed.json || typeof redeemed.json !== 'object') {
      throw new Error(`Device token redemption failed with HTTP ${redeemed.status}`);
    }
    const tokenBody = redeemed.json as { status?: string; token?: string };
    if (tokenBody.status !== 'approved' || !tokenBody.token) {
      throw new Error(`Device token redemption was not approved (${String(tokenBody.status)})`);
    }
    const payload = parseJwtPayload(tokenBody.token);
    const sessionId = typeof payload?.deviceSessionId === 'string' ? payload.deviceSessionId : null;
    return { token: tokenBody.token, cookie, sessionId };
  }

  async trpcMutation<T>(cookie: string, procedure: string, input: unknown): Promise<T> {
    const response = await localHttp(this.baseUrl, `/api/trpc/${procedure}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.baseUrl, cookie },
      body: JSON.stringify(input ?? {}),
    });
    const body =
      response.json && typeof response.json === 'object'
        ? (response.json as {
            result?: { data?: T };
            error?: { message?: string; data?: { code?: string } };
          })
        : {};
    if (response.status !== 200 || body.error) {
      throw new LocalTrpcError(
        response.status,
        body.error?.message ?? `tRPC mutation ${procedure} failed`,
        body.error?.data?.code ?? null
      );
    }
    return body.result?.data as T;
  }

  async setKFactoryAccess(
    superadminCookie: string,
    userId: string,
    canAccessFactory: boolean
  ): Promise<{ changed: boolean; user: { id: string; can_access_factory: boolean } }> {
    return this.trpcMutation(superadminCookie, 'admin.users.setKFactoryAccess', {
      userId,
      canAccessFactory,
    });
  }

  async removeOrganizationMember(
    actorCookie: string,
    organizationId: string,
    memberId: string
  ): Promise<unknown> {
    return this.trpcMutation(actorCookie, 'organizations.members.remove', {
      organizationId,
      memberId,
    });
  }

  async adminAddOrganizationMember(
    superadminCookie: string,
    organizationId: string,
    userId: string,
    role: 'member' | 'admin' | 'owner'
  ): Promise<unknown> {
    return this.trpcMutation(superadminCookie, 'organizations.admin.addMember', {
      organizationId,
      userId,
      role,
    });
  }

  async adminDeleteOrganization(
    superadminCookie: string,
    organizationId: string
  ): Promise<unknown> {
    return this.trpcMutation(superadminCookie, 'organizations.admin.delete', {
      organizationId,
    });
  }

  async requestAccountDeletion(
    identity: LocalIdentity
  ): Promise<{ challengeId: string; devCode: string; status?: string }> {
    const cookie = await this.signInBrowser(identity.email, identity.id);
    const challenge = await this.trpcMutation<{ challengeId: string; devCode?: string }>(
      cookie,
      'user.requestAccountDeletionChallenge',
      {}
    );
    if (!challenge.devCode)
      throw new Error('Local account deletion challenge did not return a dev code');
    const result = await this.trpcMutation<{ status?: string }>(
      cookie,
      'user.requestAccountDeletion',
      {
        challengeId: challenge.challengeId,
        code: challenge.devCode,
      }
    );
    return {
      challengeId: challenge.challengeId,
      devCode: challenge.devCode,
      status: result.status,
    };
  }

  async kfactoryRequest(
    token: string,
    options: {
      method?: string;
      path: string;
      organizationId?: string | null;
      body?: unknown;
      idempotencyKey?: string;
      headers?: Record<string, string>;
    }
  ): Promise<LocalHttpResponse> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    };
    if (options.organizationId) headers['X-KiloCode-OrganizationId'] = options.organizationId;
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return localHttp(this.baseUrl, options.path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }
}
