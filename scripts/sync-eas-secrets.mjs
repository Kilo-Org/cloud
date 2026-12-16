import { z } from 'zod';

const EXPO_URL = 'https://api.expo.dev/graphql';
const APP_ID = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
const ACCOUNT_NAME = 'kilocode';
const ENVIRONMENTS = ['production', 'preview', 'development'];
const FIELDS = 'id name scope visibility environments type';
const LIST = `
query KiloBuildSecrets($appId: String!) {
  app {
    byId(appId: $appId) {
      id
      environmentVariables(filterNames: ["SENTRY_AUTH_TOKEN"]) { ${FIELDS} }
      ownerAccount {
        id
        name
        environmentVariablesIncludingSensitive(filterNames: ["APPSFLYER_DEV_KEY"]) {
          ${FIELDS} value
        }
      }
    }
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
const listData = z.object({
  app: z.object({
    byId: z.object({
      id: z.literal(APP_ID),
      environmentVariables: z.array(record),
      ownerAccount: z.object({
        id: z.string().min(1),
        name: z.literal(ACCOUNT_NAME),
        environmentVariablesIncludingSensitive: z.array(
          record.extend({ value: z.string().nullish() })
        ),
      }),
    }),
  }),
});

class SyncError extends Error {}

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

function hasBuildBindings(item, desired) {
  const envs = item.environments;
  return (
    item.name === desired.name &&
    item.scope === desired.scope &&
    item.visibility === desired.visibility &&
    item.type === 'STRING' &&
    envs?.length === ENVIRONMENTS.length &&
    ENVIRONMENTS.every(env => envs.some(actual => actual.toLowerCase() === env))
  );
}

function selectExisting(records, desired) {
  const overlapping = records.filter(
    item =>
      item.name === desired.name &&
      (item.scope === desired.scope || item.scope == null) &&
      (!item.environments?.length ||
        item.environments.some(env => ENVIRONMENTS.includes(env.toLowerCase())))
  );
  const existing = overlapping[0];
  if (overlapping.length > 1 || (existing && !hasBuildBindings(existing, desired))) {
    throw new SyncError(`${desired.name}: unexpected or ambiguous EAS bindings; refusing to write`);
  }
  return existing;
}

async function upsert(fetchImpl, token, accountId, desired, existing, value) {
  const { name, scope, visibility } = desired;
  const input = existing
    ? { id: existing.id, value, visibility }
    : { name, value, visibility, type: 'STRING', environments: ENVIRONMENTS };
  // Pin visibility on update so a concurrent reclassification cannot expose a secret value.
  const { field, parameters, argumentsText, variables } = existing
    ? {
        field: 'updateEnvironmentVariable',
        parameters: '$input: UpdateEnvironmentVariableInput!',
        argumentsText: 'environmentVariableData: $input',
        variables: { input },
      }
    : scope === 'SHARED'
      ? {
          field: 'createEnvironmentVariableForAccount',
          parameters: '$input: CreateSharedEnvironmentVariableInput!, $accountId: ID!',
          argumentsText: 'environmentVariableData: $input, accountId: $accountId',
          variables: { input, accountId },
        }
      : {
          field: 'createEnvironmentVariableForApp',
          parameters: '$input: CreateEnvironmentVariableInput!, $appId: ID!',
          argumentsText: 'environmentVariableData: $input, appId: $appId',
          variables: { input, appId: APP_ID },
        };
  const data = await request(
    fetchImpl,
    token,
    `${existing ? 'update' : 'create'} ${name}`,
    `mutation KiloWriteBuildSecret(${parameters}) {
      environmentVariable { result: ${field}(${argumentsText}) { ${FIELDS} } }
    }`,
    variables,
    z.object({ environmentVariable: z.object({ result: record }) })
  );
  const result = data.environmentVariable.result;
  if (!hasBuildBindings(result, desired) || (existing && result.id !== existing.id)) {
    throw new SyncError(`${name}: mutation acknowledgment could not be verified`);
  }
}

export async function syncEasSecrets({
  mode,
  failOnDiff = false,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (mode !== 'plan' && mode !== 'apply') {
    throw new SyncError('Expected plan or apply mode');
  }
  for (const name of ['EXPO_TOKEN', 'APPSFLYER_DEV_KEY', 'SENTRY_AUTH_TOKEN']) {
    if (!env[name]?.trim()) throw new SyncError(`${name} is required`);
  }

  const data = await request(fetchImpl, env.EXPO_TOKEN, 'list', LIST, { appId: APP_ID }, listData);
  const { environmentVariables, ownerAccount } = data.app.byId;
  const settings = [
    {
      name: 'APPSFLYER_DEV_KEY',
      scope: 'SHARED',
      visibility: 'SENSITIVE',
      records: ownerAccount.environmentVariablesIncludingSensitive,
    },
    {
      name: 'SENTRY_AUTH_TOKEN',
      scope: 'PROJECT',
      visibility: 'SECRET',
      records: environmentVariables,
    },
  ];
  const actions = settings.map(({ records, ...desired }) => ({
    desired,
    existing: selectExisting(records, desired),
  }));

  let drift = false;
  for (const { desired, existing } of actions) {
    const { name, visibility } = desired;
    const matches = visibility === 'SENSITIVE' && existing?.value === env[name];
    if (mode === 'plan') {
      drift ||= !existing || (visibility === 'SENSITIVE' && !matches);
      if (!existing) log(`${name}: missing`);
      else if (visibility === 'SECRET') log(`${name}: present (value unreadable)`);
      else if (existing.value == null) {
        throw new SyncError(`${name}: present but Expo did not return its sensitive value`);
      } else {
        log(`${name}: ${matches ? 'present and matches' : 'present but differs'}`);
      }
      continue;
    }
    if (matches) {
      log(`${name}: unchanged`);
      continue;
    }
    await upsert(fetchImpl, env.EXPO_TOKEN, ownerAccount.id, desired, existing, env[name]);
    log(`${name}: ${existing ? 'updated' : 'created'}`);
  }
  return drift && failOnDiff ? 2 : 0;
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
