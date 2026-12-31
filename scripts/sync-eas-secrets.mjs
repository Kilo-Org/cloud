import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { z } from 'zod';

const EXPO_URL = 'https://api.expo.dev/graphql';
const ACCOUNT_NAME = 'kilocode';
const NAME = 'SENTRY_AUTH_TOKEN';
const VISIBILITY = 'SECRET';
const ENVIRONMENTS = ['production'];
const FIELDS = 'id name scope visibility environments type';
const LIST = `
query KiloBuildSecrets($appId: String!) {
  app {
    byId(appId: $appId) {
      id
      ownerAccount { name }
      environmentVariables(filterNames: ["${NAME}"]) { ${FIELDS} }
    }
  }
}`;
const CREATE = `
mutation CreateKiloBuildSecret($appId: ID!, $input: CreateEnvironmentVariableInput!) {
  environmentVariable {
    result: createEnvironmentVariableForApp(appId: $appId, environmentVariableData: $input) { ${FIELDS} }
  }
}`;
const UPDATE = `
mutation UpdateKiloBuildSecret($input: UpdateEnvironmentVariableInput!) {
  environmentVariable {
    result: updateEnvironmentVariable(environmentVariableData: $input) { ${FIELDS} }
  }
}`;

const record = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scope: z.string().nullish(),
  visibility: z.string().nullish(),
  environments: z.array(z.string()).nullish(),
  type: z.string().nullish(),
});
const writeData = z.object({ environmentVariable: z.object({ result: record }) });

class SyncError extends Error {}

const targetsSchema = z.object({
  targets: z.object({
    'eas:mobile': z.object({
      kind: z.literal('eas'),
      projectId: z.uuid(),
    }),
  }),
});

function defaultTargetsPath(env = process.env) {
  const candidates = [
    fileURLToPath(new URL('../config/env/targets.yaml', import.meta.url)),
    resolve(process.cwd(), 'config/env/targets.yaml'),
    resolve(process.cwd(), 'target-repo/config/env/targets.yaml'),
  ];
  if (env.GITHUB_WORKSPACE) {
    candidates.push(resolve(env.GITHUB_WORKSPACE, 'target-repo/config/env/targets.yaml'));
  }
  return candidates.find(existsSync) ?? candidates[0];
}

export function loadEasMobileProjectId(targetsPath) {
  const resolved = targetsPath ?? defaultTargetsPath();
  let source;
  try {
    source = readFileSync(resolved, 'utf8');
  } catch {
    throw new SyncError('Unable to read config/env/targets.yaml');
  }
  let manifest;
  try {
    manifest = load(source);
  } catch {
    throw new SyncError('Unable to parse config/env/targets.yaml');
  }
  const parsed = targetsSchema.safeParse(manifest);
  if (!parsed.success) {
    throw new SyncError('config/env/targets.yaml is missing a valid eas:mobile target');
  }
  return parsed.data.targets['eas:mobile'].projectId;
}

async function request(fetchImpl, token, operation, query, variables, dataSchema) {
  let response;
  try {
    response = await fetchImpl(EXPO_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'kilo-eas-secret-sync',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ query, variables }),
    });
  } catch {
    throw new SyncError(`Expo EAS ${operation}: request failed`);
  }
  if (!response.ok) {
    throw new SyncError(`Expo EAS ${operation}: HTTP ${response.status}`);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new SyncError(`Expo EAS ${operation}: invalid JSON`);
  }
  const parsed = z
    .object({ data: dataSchema.nullish(), errors: z.array(z.unknown()).optional() })
    .safeParse(body);
  if (!parsed.success || parsed.data.errors?.length || parsed.data.data == null) {
    throw new SyncError(`Expo EAS ${operation}: response could not be verified`);
  }
  return parsed.data.data;
}

function hasBuildBindings(item) {
  const envs = item.environments;
  return (
    item.name === NAME &&
    item.scope === 'PROJECT' &&
    item.visibility === VISIBILITY &&
    item.type === 'STRING' &&
    envs?.length === ENVIRONMENTS.length &&
    ENVIRONMENTS.every(env => envs.some(actual => actual.toLowerCase() === env))
  );
}

export async function syncEasSecrets({
  mode,
  failOnDiff = false,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
  targetsPath,
}) {
  if (mode !== 'plan' && mode !== 'apply') {
    throw new SyncError('Expected plan or apply mode');
  }
  const expoToken = env.EXPO_TOKEN?.trim();
  if (!expoToken) throw new SyncError('EXPO_TOKEN is required');
  const value = mode === 'apply' ? env[NAME]?.trim() : undefined;
  if (mode === 'apply' && !value) throw new SyncError(`${NAME} is required`);

  const appId = loadEasMobileProjectId(targetsPath);
  const listData = z.object({
    app: z.object({
      byId: z.object({
        id: z.literal(appId),
        ownerAccount: z.object({ name: z.literal(ACCOUNT_NAME) }),
        environmentVariables: z.array(record),
      }),
    }),
  });
  const data = await request(fetchImpl, expoToken, 'list', LIST, { appId }, listData);
  const overlapping = data.app.byId.environmentVariables.filter(
    item =>
      item.name === NAME &&
      (item.scope === 'PROJECT' || item.scope == null) &&
      (!item.environments?.length ||
        item.environments.some(env => ENVIRONMENTS.includes(env.toLowerCase())))
  );
  const existing = overlapping[0];
  if (overlapping.length > 1 || (existing && !hasBuildBindings(existing))) {
    throw new SyncError(`${NAME}: unexpected or ambiguous EAS bindings; refusing to write`);
  }
  if (mode === 'plan') {
    log(`${NAME}: ${existing ? 'present (value unreadable)' : 'missing'}`);
    return !existing && failOnDiff ? 2 : 0;
  }

  const written = await request(
    fetchImpl,
    expoToken,
    `${existing ? 'update' : 'create'} ${NAME}`,
    existing ? UPDATE : CREATE,
    existing
      ? // Pin visibility and environments so a concurrent edit cannot expose the token or widen it to non-production builds.
        { input: { id: existing.id, value, visibility: VISIBILITY, environments: ENVIRONMENTS } }
      : {
          appId,
          input: {
            name: NAME,
            value,
            visibility: VISIBILITY,
            type: 'STRING',
            environments: ENVIRONMENTS,
          },
        },
    writeData
  );
  const result = written.environmentVariable.result;
  if (!hasBuildBindings(result) || (existing && result.id !== existing.id)) {
    throw new SyncError(`${NAME}: mutation acknowledgment could not be verified`);
  }
  log(`${NAME}: ${existing ? 'updated' : 'created'}`);
  return 0;
}

if (import.meta.main) {
  const [mode, flag, ...rest] = process.argv.slice(2);
  try {
    if (rest.length || (flag !== undefined && (flag !== '--fail-on-diff' || mode !== 'plan'))) {
      throw new SyncError('Usage: sync-eas-secrets.mjs plan [--fail-on-diff] | apply');
    }
    process.exitCode = await syncEasSecrets({ mode, failOnDiff: flag === '--fail-on-diff' });
  } catch (error) {
    console.error(error instanceof SyncError ? error.message : 'EAS build-secret sync failed');
    process.exitCode = 1;
  }
}
