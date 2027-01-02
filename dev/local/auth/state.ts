import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { generateEnvelopeKeypair, LOCAL_ENVELOPE_KEY_SPECS } from '../envelope-keys';
import { authDir } from './paths';

const httpWorkloads = ['web', 'ai-gateway', 'dev-stack', 'cloud-agent-next', 'factory'] as const;

export function privateFile(name: string, create: () => string, directory = authDir): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  if (!existsSync(path)) {
    const temporary = join(directory, `.${randomBytes(16).toString('hex')}`);
    try {
      writeFileSync(temporary, create(), { flag: 'wx', mode: 0o600 });
      linkSync(temporary, path);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error(`Local auth file is not private: ${name}`);
  }
  return path;
}

export function localIdentityFiles(directory = authDir) {
  return Object.fromEntries(
    httpWorkloads.map(workload => [
      workload,
      privateFile(`${workload}.identity`, () => randomBytes(32).toString('base64url'), directory),
    ])
  );
}

export function localIdentityProofs(directory = authDir) {
  return Object.fromEntries(
    Object.entries(localIdentityFiles(directory)).map(([workload, file]) => {
      const proof = readFileSync(file, 'utf8');
      if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) {
        throw new Error(
          `Invalid local STS proof: ${basename(file)}. Stop the stack, remove that file and restart.`
        );
      }
      return [workload, proof];
    })
  );
}

const webJwkSchema = z.strictObject({
  crv: z.literal('Ed25519'),
  kty: z.literal('OKP'),
  x: z.string(),
  d: z.string(),
  kid: z.string(),
});

export function localWebJwk() {
  const file = privateFile('web.UTS_KILO_WEB_CLIENT_KEY', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { crv, kty, x, d } = privateKey.export({ format: 'jwk' });
    const hash = createHash('sha256').update(JSON.stringify({ crv, kty, x })).digest('base64url');
    return JSON.stringify(webJwkSchema.parse({ crv, kty, x, d, kid: `kilo-web-${hash}` }));
  });
  return {
    ...webJwkSchema.parse(JSON.parse(readFileSync(file, 'utf8'))),
    alg: 'EdDSA',
    use: 'sig',
  };
}

const gitAssertionJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string(),
  d: z.string(),
  kid: z.string(),
});

/** The private JWK Web signs its legacy git user assertion with; the worker verifies it. */
export function localGitAssertionKey(): string {
  return privateFile('web.GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY', () =>
    JSON.stringify(
      gitAssertionJwkSchema.parse({
        ...generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }),
        kid: 'kilo-web-local',
      })
    )
  );
}

/** The public JWKS the local git-token-service verifies Web's legacy assertion against. */
export function localGitAssertionJwks(): string {
  const { d: _private, ...publicJwk } = gitAssertionJwkSchema.parse(
    JSON.parse(readFileSync(localGitAssertionKey(), 'utf8'))
  );
  return JSON.stringify({ keys: [publicJwk] });
}

export function localGitEnvelopeVars(includePublicKey: boolean): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const spec of LOCAL_ENVELOPE_KEY_SPECS) {
    vars[spec.keyIdEnv] = spec.keyId;
    if (!includePublicKey) continue;
    const path = privateFile(
      `git-token-service-dev.${spec.privateKeyEnv}`,
      () => generateEnvelopeKeypair().privateKey
    );
    const privateKey = Buffer.from(readFileSync(path, 'utf8'), 'base64').toString('utf8');
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
    vars[spec.publicKeyEnv] = Buffer.from(publicKey).toString('base64');
  }
  return vars;
}

export function localGitEnvelopePrivateVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const spec of LOCAL_ENVELOPE_KEY_SPECS) {
    const path = privateFile(
      `git-token-service-dev.${spec.privateKeyEnv}`,
      () => generateEnvelopeKeypair().privateKey
    );
    vars[spec.privateKeyEnv] = readFileSync(path, 'utf8');
  }
  return vars;
}

function syntheticValue(name: string): string {
  if (LOCAL_ENVELOPE_KEY_SPECS.some(spec => spec.privateKeyEnv === name))
    return generateEnvelopeKeypair().privateKey;
  if (name === 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY') return randomBytes(32).toString('base64');
  if (name.endsWith('_PRIVATE_KEY')) {
    return generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
  }
  if (name === 'UTS_RUNTIME_DELEGATION_PEPPER') return `1:${randomBytes(32).toString('base64url')}`;
  return randomBytes(32).toString('base64url');
}

export function localRoutingDecisionSecretFile(): string {
  return privateFile('auto-routing.AUTO_ROUTING_DECISION_SECRET', () =>
    syntheticValue('AUTO_ROUTING_DECISION_SECRET')
  );
}

/**
 * A local service signs a credential with one of these shared secrets and another verifies it, so
 * both must read the same value. A shell override that differs from the env file would give them
 * different values. Fail with the variable name, and never the values.
 */
export function resolveSharedSecret(
  name: string,
  fileVars: Record<string, string>,
  env: Record<string, string | undefined>
): string | undefined {
  const fileValue = fileVars[name];
  const envValue = env[name];
  if (envValue !== undefined && fileValue !== undefined && envValue !== fileValue) {
    throw new Error(
      `${name} is set in the environment and differs from the local env file. ` +
        'Unset the environment value or make the two match, so local services share one secret.'
    );
  }
  return envValue ?? fileValue;
}

const GITHUB_APP_PLAIN_SECRETS = [
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_LITE_APP_CLIENT_SECRET',
  'GITHUB_LITE_APP_WEBHOOK_SECRET',
] as const;

const GITHUB_APP_KEY_SECRETS = ['GITHUB_APP_PRIVATE_KEY', 'GITHUB_LITE_APP_PRIVATE_KEY'] as const;

const GITHUB_APP_IDENTITY_VARS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_BOT_USER_ID',
  'GITHUB_LITE_APP_ID',
  'GITHUB_LITE_APP_CLIENT_ID',
  'GITHUB_LITE_APP_SLUG',
  'GITHUB_LITE_APP_BOT_USER_ID',
] as const;

function nonEmptyValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim() === '' ? undefined : value;
}

function normalizePemValue(value: string | undefined): string | undefined {
  const text = nonEmptyValue(value);
  return text === undefined ? undefined : text.replaceAll('\\n', '\n');
}

function toPkcs8Pem(name: string, pem: string): string {
  try {
    return createPrivateKey(pem).export({ format: 'pem', type: 'pkcs8' }).toString();
  } catch {
    throw new Error(
      `${name} is not a valid PEM private key. Fix or clear it in the local env file.`
    );
  }
}

/**
 * Resolves optional GitHub App secrets from local env files/process env for the local STS bundle.
 * Empty values are treated as unset so the bundle falls back to synthetic keys. Private keys are
 * normalized to PKCS#8 so both Node (`apps/web`) and Workers (`git-token-service`) accept them.
 */
export function resolveLocalGitHubAppSecrets(
  fileVars: Record<string, string>,
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const name of GITHUB_APP_PLAIN_SECRETS) {
    const fileValue = nonEmptyValue(fileVars[name]);
    const envValue = nonEmptyValue(env[name]);
    result[name] = resolveSharedSecret(
      name,
      fileValue === undefined ? {} : { [name]: fileValue },
      envValue === undefined ? {} : { [name]: envValue }
    );
  }
  for (const name of GITHUB_APP_KEY_SECRETS) {
    const fileValue = normalizePemValue(fileVars[name]);
    const envValue = normalizePemValue(env[name]);
    const resolved = resolveSharedSecret(
      name,
      fileValue === undefined ? {} : { [name]: fileValue },
      envValue === undefined ? {} : { [name]: envValue }
    );
    result[name] = resolved === undefined ? undefined : toPkcs8Pem(name, resolved);
  }
  return result;
}

/**
 * Resolves optional non-secret GitHub App identity vars from local env files/process env so
 * `git-token-service` (whose local profile does not load `.dev.vars`) receives the same app id,
 * client id, slug, and bot user id as `apps/web`. Empty values are omitted so checked-in defaults
 * stay intact when a personal dev app is not configured.
 */
export function resolveLocalGitHubAppIdentityVars(
  fileVars: Record<string, string>,
  env: Record<string, string | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of GITHUB_APP_IDENTITY_VARS) {
    const fileValue = nonEmptyValue(fileVars[name]);
    const envValue = nonEmptyValue(env[name]);
    const resolved = resolveSharedSecret(
      name,
      fileValue === undefined ? {} : { [name]: fileValue },
      envValue === undefined ? {} : { [name]: envValue }
    );
    if (resolved !== undefined) result[name] = resolved;
  }
  return result;
}

function readLocalAppEnvFiles(): Record<string, string> {
  if (process.env.KILO_DEV_ISOLATED_INSTANCE) return {};
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const vars: Record<string, string> = {};
  for (const name of ['.env.local', '.env.development.local']) {
    const appFile = join(root, 'apps/web', name);
    const file = existsSync(appFile) ? appFile : join(root, name);
    if (existsSync(file)) Object.assign(vars, parseEnv(readFileSync(file, 'utf8')));
  }
  return vars;
}

export function localFactoryIdentityVars(
  fileVars: Record<string, string> = readLocalAppEnvFiles(),
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  const secret = env.FACTORY_IDENTITY_DEV_SECRET ?? fileVars.FACTORY_IDENTITY_DEV_SECRET;
  if (!secret) return {};
  const web = env.KILO_DEV_ORIGIN ?? fileVars.KILO_DEV_ORIGIN;
  if (
    !web ||
    !/^http:\/\/localhost:[1-9]\d{0,4}$/.test(web) ||
    ['APP_URL_OVERRIDE', 'NEXTAUTH_URL'].some(name => {
      const configured = env[name] ?? fileVars[name];
      return configured && configured !== web;
    })
  )
    throw new Error('Factory requires the registered local Web origin');
  return {
    KILO_DEV_ORIGIN: web,
    FACTORY_IDENTITY_DEV_SECRET: secret,
    FACTORY_CLOUD_PORT: env.FACTORY_CLOUD_PORT ?? fileVars.FACTORY_CLOUD_PORT ?? '8788',
    FACTORY_GITHUB_DEV_ORIGIN:
      env.FACTORY_GITHUB_DEV_ORIGIN ?? fileVars.FACTORY_GITHUB_DEV_ORIGIN ?? '',
  };
}

export function localGitHubAppIdentityVars(
  fileVars: Record<string, string> = readLocalAppEnvFiles(),
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  return resolveLocalGitHubAppIdentityVars(fileVars, env);
}

function localAppSecrets(): Record<string, string | undefined> {
  const vars = readLocalAppEnvFiles();
  const openRouterKey = process.env.OPENROUTER_API_KEY ?? vars.OPENROUTER_API_KEY;
  return {
    // Session Ingest verifies the Web and Worker legacy bearers with this shared secret, so its
    // STS bundle must serve the same value those callers sign with, not a synthetic one.
    NEXTAUTH_SECRET: resolveSharedSecret('NEXTAUTH_SECRET', vars, process.env),
    INTERNAL_API_SECRET: resolveSharedSecret('INTERNAL_API_SECRET', vars, process.env),
    // The web app's code-review status route verifies the derived callback token with its
    // `CALLBACK_TOKEN_SECRET`, so the local bundle serves that same value.
    CODE_REVIEW_CALLBACK_TOKEN_SECRET: resolveSharedSecret(
      'CALLBACK_TOKEN_SECRET',
      vars,
      process.env
    ),
    // Local security-auto-analysis reads its legacy callback HMAC over STS and must match Web.
    CALLBACK_TOKEN_SECRET: resolveSharedSecret('CALLBACK_TOKEN_SECRET', vars, process.env),
    OPENROUTER_API_KEY:
      openRouterKey === 'sk-or-v1-your-openrouter-key' ? undefined : openRouterKey,
    AI_GATEWAY_PROVIDER_API_KEY:
      process.env.VERCEL_AI_GATEWAY_API_KEY ?? vars.VERCEL_AI_GATEWAY_API_KEY,
    ...resolveLocalGitHubAppSecrets(vars, process.env),
  };
}

/**
 * The shared value every local Worker and apps/web must agree on, read from the same app env files
 * the Web dev server loads. Undefined when the local env files do not set it.
 */
export function localSharedAppSecret(
  name: 'NEXTAUTH_SECRET' | 'INTERNAL_API_SECRET'
): string | undefined {
  return localAppSecrets()[name];
}

// A synthetic value would make the Worker call the provider with a key that cannot work.
const OPTIONAL_PROVIDER_KEYS = new Set(['OPENROUTER_API_KEY', 'AI_GATEWAY_PROVIDER_API_KEY']);

export function localFixtureValues(
  workloads: Record<string, { secrets: string[] }>
): Record<string, Record<string, string>> {
  const shared = localAppSecrets();
  return Object.fromEntries(
    Object.entries(workloads).map(([workload, { secrets }]) => [
      workload,
      Object.fromEntries(
        secrets
          .filter(name => !OPTIONAL_PROVIDER_KEYS.has(name) || shared[name])
          .map(name => [
            name,
            name === 'UTS_KILO_WEB_CLIENT_KEY'
              ? JSON.stringify(localWebJwk())
              : name === 'GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY'
                ? readFileSync(localGitAssertionKey(), 'utf8')
                : (shared[name] ??
                  readFileSync(
                    privateFile(`${workload}.${name}`, () => syntheticValue(name)),
                    'utf8'
                  )),
          ])
      ),
    ])
  );
}
