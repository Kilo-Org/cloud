import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createClient } from './index.js';
import {
  apiOrigin,
  bufferBody,
  maxJsonBytes,
  defaultUrl,
  parseResponse,
  SandboxError,
  within,
  type Operation,
} from './transport.js';
import { sandboxScopes, type SandboxV1Scope } from './types.js';

const issuer = 'https://uts.kiloapps.io';
const audience = 'cloud-agent-next';
const scope = z.enum([sandboxScopes.use, sandboxScopes.read, sandboxScopes.config]);
const credential = z.object({
  url: z.string(),
  issuer: z.string(),
  organizationId: z.string().optional(),
  scopes: z.array(scope).min(1),
  refreshToken: z.string().min(1),
  privateKey: z.string().min(1),
});
const device = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  interval: z.number().int().positive(),
  expires_in: z.number().int().positive(),
});
const issued = z.object({
  access_token: z.string().min(1),
  audience: z.string(),
  scope,
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
});
const tokenResponse = z.object({
  issued_tokens: z.array(issued),
  refresh_token: z.string().min(1).optional(),
});
const oauthError = z.object({ error: z.string().regex(/^[a-z_]{1,60}$/) });

type Credentials = z.infer<typeof credential>;
type Token = z.infer<typeof issued>;

export type Connection = {
  url: string;
  issuer: string;
  organizationId?: string;
  signal: AbortSignal;
  fetch: typeof globalThis.fetch;
  env: NodeJS.ProcessEnv;
};

export function connection(
  env: NodeJS.ProcessEnv,
  options: Pick<Connection, 'signal' | 'fetch'> & { url?: string; organizationId?: string }
): Connection {
  return {
    ...options,
    url: apiOrigin(options.url ?? env.KILO_SANDBOX_URL ?? defaultUrl),
    issuer: apiOrigin(env.KILO_SANDBOX_ISSUER ?? issuer),
    organizationId: options.organizationId ?? env.KILO_SANDBOX_ORGANIZATION_ID,
    env,
  };
}

function credentialPath(env: NodeJS.ProcessEnv): string {
  return join(
    env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'kilo',
    'sandbox-credentials.json'
  );
}

async function load(config: Connection): Promise<Credentials | undefined> {
  const path = credentialPath(config.env);
  try {
    const mode = (await stat(path)).mode;
    if (mode & 0o077) {
      throw new SandboxError(
        'Set the sandbox credential file permissions to 0600.',
        'Unauthorized',
        'credential_file_permissions'
      );
    }
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    const saved = parseResponse(credential, raw);
    if (
      saved.url === config.url &&
      saved.issuer === config.issuer &&
      saved.organizationId === config.organizationId
    )
      return saved;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

async function save(config: Connection, saved: Credentials): Promise<void> {
  const path = credentialPath(config.env);
  const temp = `${path}.${randomUUID()}`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function proof(endpoint: string, privateKey: string): string {
  const key = createPrivateKey(privateKey);
  const header = {
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: createPublicKey(key).export({ format: 'jwk' }),
  };
  const claims = {
    jti: randomUUID(),
    htm: 'POST',
    htu: endpoint,
    iat: Math.floor(Date.now() / 1_000),
  };
  const parts = [header, claims].map(item =>
    Buffer.from(JSON.stringify(item)).toString('base64url')
  );
  const body = parts.join('.');
  const signature = sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' });
  return `${body}.${signature.toString('base64url')}`;
}

async function form(
  config: Connection,
  op: Operation,
  path: string,
  fields: Record<string, string>,
  privateKey?: string
) {
  const endpoint = config.issuer + path;
  const response = await op.run(() =>
    config.fetch(endpoint, {
      method: 'POST',
      body: new URLSearchParams({ client_id: 'kilo-cli', ...fields }),
      headers: privateKey === undefined ? undefined : { dpop: proof(endpoint, privateKey) },
      redirect: 'error',
      signal: op.signal,
    })
  );
  let json: unknown;
  try {
    const body = await bufferBody(op, response.body, maxJsonBytes);
    json = JSON.parse(await op.run(() => body.text()));
  } catch {
    op.signal.throwIfAborted();
    throw loginError('invalid_oauth_response', response.status);
  }
  return {
    json,
    failure: response.ok ? undefined : (oauthError.safeParse(json).data?.error ?? 'oauth_failed'),
    status: response.status,
  };
}

function loginError(code: string, status: number): SandboxError {
  return new SandboxError(`Sandbox sign-in failed (${code}).`, 'Unauthorized', code, status);
}

async function mint(config: Connection, saved: Credentials, requested: SandboxV1Scope) {
  return within(
    config,
    async op => {
      const response = await form(
        config,
        op,
        '/token',
        {
          grant_type: 'refresh_token',
          refresh_token: saved.refreshToken,
          resource: `urn:kilo:service:${audience}`,
          scope: requested,
        },
        saved.privateKey
      );
      if (response.failure) throw loginError(response.failure, response.status);
      return pickToken(parseResponse(tokenResponse, response.json).issued_tokens, requested);
    },
    30_000
  );
}

function pickToken(tokens: Token[], requested: SandboxV1Scope): Token {
  const token = tokens.find(item => item.audience === audience && item.scope === requested);
  if (!token) throw loginError('scope_not_issued', 401);
  return token;
}

export async function login(
  config: Connection,
  scopes: SandboxV1Scope[],
  showCode: (message: string) => void | Promise<void>
) {
  const direct = config.env.KILO_SANDBOX_TOKEN;
  if (direct) {
    const me = await createClient({ ...config, token: direct }).me(config);
    return { scopes: [me.scope], organizationId: me.organizationId };
  }

  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const scope = scopes.join(' ');
  const authorized = await within(
    config,
    op =>
      form(config, op, '/device_authorization', {
        scope,
        ...(config.organizationId ? { org: config.organizationId } : {}),
      }),
    30_000
  );
  if (authorized.failure) throw loginError(authorized.failure, authorized.status);
  const code = parseResponse(device, authorized.json);
  const verification = new URL(code.verification_uri);
  if (verification.origin !== config.issuer) throw loginError('invalid_verification_uri', 401);
  await showCode(`Open ${verification.href} and enter code ${code.user_code}.\n`);
  const saved = await within(
    { signal: config.signal, timeoutMs: code.expires_in * 1_000 },
    async op => {
      let delay = code.interval * 1_000;
      for (;;) {
        await op.sleep(delay);
        const response = await form(
          config,
          op,
          '/token',
          {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: code.device_code,
            resource: `urn:kilo:service:${audience}`,
            scope,
          },
          key
        );
        if (response.failure === 'authorization_pending') continue;
        if (response.failure === 'slow_down') {
          delay += 5_000;
          continue;
        }
        if (response.failure) throw loginError(response.failure, response.status);
        const { issued_tokens, refresh_token } = parseResponse(tokenResponse, response.json);
        for (const requested of scopes) pickToken(issued_tokens, requested);
        if (!refresh_token) throw loginError('refresh_token_missing', 401);
        return {
          url: config.url,
          issuer: config.issuer,
          organizationId: config.organizationId,
          privateKey: key,
          refreshToken: refresh_token,
          scopes,
        };
      }
    }
  );
  await save(config, saved);
  return { scopes, organizationId: config.organizationId ?? null };
}

export async function connect(config: Connection) {
  const direct = config.env.KILO_SANDBOX_TOKEN;
  if (direct) return createClient({ ...config, token: direct });

  const saved = await load(config);
  if (!saved)
    throw new SandboxError(
      'Run kilo sandbox login or set KILO_SANDBOX_TOKEN.',
      'Unauthorized',
      'missing_token'
    );
  const preference = [sandboxScopes.use, sandboxScopes.read, sandboxScopes.config].find(candidate =>
    saved.scopes.includes(candidate)
  );
  const cache = new Map<SandboxV1Scope, { token: string; expiresAt: number }>();
  const pending = new Map<SandboxV1Scope, Promise<string>>();
  return createClient({
    ...config,
    scope: preference,
    async token(requested) {
      const selected =
        requested === sandboxScopes.read &&
        !saved.scopes.includes(requested) &&
        saved.scopes.includes(sandboxScopes.use)
          ? sandboxScopes.use
          : requested;
      if (!saved.scopes.includes(selected)) {
        throw new SandboxError(
          'Run kilo sandbox login with the required scope.',
          'Unauthorized',
          'missing_scope',
          null,
          false,
          { scope: selected }
        );
      }
      const cached = cache.get(selected);
      if (cached && cached.expiresAt > Date.now()) return cached.token;
      const existing = pending.get(selected);
      if (existing) return existing;
      const request = mint(config, saved, selected)
        .then(token => {
          cache.set(selected, {
            token: token.access_token,
            expiresAt: Date.now() + (token.expires_in - 15) * 1_000,
          });
          return token.access_token;
        })
        .finally(() => pending.delete(selected));
      pending.set(selected, request);
      return request;
    },
  });
}
