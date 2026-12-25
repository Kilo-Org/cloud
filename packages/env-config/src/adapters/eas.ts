import { z } from 'zod';
import { ProtectedVarConflictError, type ReconcilePlan } from '../diff';
import type { TargetDefinition } from '../schema';
import { validateEasVariableValue } from '../provider-limits';
import { fetchWithRetry, readJsonBody, RemoteApiError, type HttpRetryOptions } from './http';

const EXPO_GRAPHQL_URL = 'https://api.expo.dev/graphql';
const EXPO_USER_AGENT = 'kilo-env-config';

const EasGraphqlErrorSchema = z.object({
  extensions: z
    .object({
      errorCode: z.string().optional(),
      code: z.string().optional(),
    })
    .optional(),
});

const EasRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  environments: z.array(z.string()).nullable().optional(),
  scope: z.string().nullable().optional(),
  visibility: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
});
const EasVariableSchema = EasRecordSchema.extend({ value: z.string().nullish() });

const EasListResponseSchema = z.object({
  data: z
    .object({
      app: z
        .object({
          byId: z
            .object({
              id: z.string().min(1),
              environmentVariables: z.array(EasVariableSchema).optional(),
              ownerAccount: z
                .object({
                  id: z.string().min(1),
                  name: z.string().min(1),
                  environmentVariables: z.array(EasVariableSchema),
                })
                .nullish(),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(EasGraphqlErrorSchema).optional(),
});

const EasWriteResponseSchema = z.object({
  data: z
    .object({
      environmentVariable: z.object({
        createEnvironmentVariableForApp: EasRecordSchema.nullish(),
        createEnvironmentVariableForAccount: EasRecordSchema.nullish(),
        updateEnvironmentVariable: EasRecordSchema.nullish(),
      }),
    })
    .nullable()
    .optional(),
  errors: z.array(EasGraphqlErrorSchema).optional(),
});

const EasDeleteResponseSchema = z.object({
  data: z
    .object({
      environmentVariable: z.object({
        deleteEnvironmentVariable: z.object({ id: z.string().min(1) }),
      }),
    })
    .nullable()
    .optional(),
  errors: z.array(EasGraphqlErrorSchema).optional(),
});

export type EasTargetScope = Omit<Extract<TargetDefinition, { kind: 'eas' }>, 'kind'>;

export type EasAdapterDeps = {
  expoToken: string;
  apiUrl?: string;
  /**
   * Expo's `deleteEnvironmentVariable(id)` GraphQL mutation accepts no server-side visibility or
   * environment predicate. Automatic unattended pruning is therefore refused by default; pass
   * `allowDelete: true` only for explicit operator-approved pruning in an exclusive window.
   */
  allowDelete?: boolean;
  retry?: HttpRetryOptions;
};

export type EasApplyState = {
  recordIds: ReadonlyMap<string, string>;
  accountId?: string;
};

type EasReadResult = EasApplyState & {
  current: Map<string, string>;
  skippedProtected: string[];
};

const RECORD_FIELDS = 'id name environments scope visibility type';

const LIST_QUERY = `
query EnvironmentVariablesByAppId($appId: String!, $shared: Boolean!, $filterNames: [String!]) {
  app {
    byId(appId: $appId) {
      id
      environmentVariables(filterNames: $filterNames) @skip(if: $shared) {
        ${RECORD_FIELDS} value
      }
      ownerAccount @include(if: $shared) {
        id
        name
        environmentVariables(filterNames: $filterNames) {
          ${RECORD_FIELDS} value
        }
      }
    }
  }
}
`;

const CREATE_APP_MUTATION = `
mutation CreateEnvironmentVariableForApp($input: CreateEnvironmentVariableInput!, $appId: ID!) {
  environmentVariable {
    createEnvironmentVariableForApp(environmentVariableData: $input, appId: $appId) {
      ${RECORD_FIELDS}
    }
  }
}
`;

const CREATE_ACCOUNT_MUTATION = `
mutation CreateEnvironmentVariableForAccount($input: CreateSharedEnvironmentVariableInput!, $accountId: ID!) {
  environmentVariable {
    createEnvironmentVariableForAccount(environmentVariableData: $input, accountId: $accountId) {
      ${RECORD_FIELDS}
    }
  }
}
`;

const UPDATE_MUTATION = `
mutation UpdateEnvironmentVariable($input: UpdateEnvironmentVariableInput!) {
  environmentVariable {
    updateEnvironmentVariable(environmentVariableData: $input) {
      ${RECORD_FIELDS}
    }
  }
}
`;

const DELETE_MUTATION = `
mutation DeleteEnvironmentVariable($id: ID!) {
  environmentVariable {
    deleteEnvironmentVariable(id: $id) {
      id
    }
  }
}
`;

function safeGraphqlErrorCode(
  errors: ReadonlyArray<z.infer<typeof EasGraphqlErrorSchema>> | undefined
): string | undefined {
  if (!errors || errors.length === 0) return undefined;
  const raw = errors[0]?.extensions?.errorCode ?? errors[0]?.extensions?.code;
  if (raw && /^[A-Z0-9_.-]{1,64}$/i.test(raw)) {
    return raw;
  }
  return 'GRAPHQL_ERROR';
}

async function callExpoGraphql(
  deps: EasAdapterDeps,
  query: string,
  variables: Record<string, unknown>,
  operationLabel: string
): Promise<unknown> {
  const url = deps.apiUrl ?? EXPO_GRAPHQL_URL;
  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deps.expoToken}`,
        'Content-Type': 'application/json',
        'User-Agent': EXPO_USER_AGENT,
      },
      body: JSON.stringify({ query, variables }),
    },
    deps.retry
  );

  if (!response.ok) {
    throw new RemoteApiError(
      `Expo EAS GraphQL ${operationLabel} failed (HTTP ${String(response.status)})`,
      response.status,
      response.status === 429 || response.status === 503
    );
  }
  return await readJsonBody(response);
}

async function listTargetVariables(
  scope: EasTargetScope,
  deps: EasAdapterDeps,
  filterNames?: string[]
): Promise<{ variables: Array<z.infer<typeof EasVariableSchema>>; accountId?: string }> {
  const shared = scope.scope === 'shared';
  const raw = await callExpoGraphql(
    deps,
    LIST_QUERY,
    { appId: scope.projectId, shared, filterNames },
    'list'
  );
  const parsed = EasListResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Expo EAS GraphQL list returned an unexpected response shape');
  }
  const errCode = safeGraphqlErrorCode(parsed.data.errors);
  if (errCode !== undefined) {
    throw new Error(`Expo EAS GraphQL list failed (${errCode})`);
  }
  const app = parsed.data.data?.app?.byId;
  if (!app || app.id !== scope.projectId) {
    throw new Error(`Expo EAS project '${scope.projectId}' not found`);
  }
  if (shared) {
    const owner = app.ownerAccount;
    if (!owner || owner.name !== scope.accountName) {
      throw new Error(
        `Expo EAS project '${scope.projectId}' does not belong to the configured account`
      );
    }
    return { variables: owner.environmentVariables, accountId: owner.id };
  }
  if (!app.environmentVariables) {
    throw new Error('Expo EAS GraphQL list returned no project variables');
  }
  return { variables: app.environmentVariables };
}

function matchesTarget(item: z.infer<typeof EasRecordSchema>, target: EasTargetScope): boolean {
  const envs = item.environments;
  return (
    item.scope === target.scope.toUpperCase() &&
    envs?.length === target.environments.length &&
    target.environments.every(env => envs.some(actual => actual.toLowerCase() === env))
  );
}

function isPublicString(item: z.infer<typeof EasRecordSchema>): boolean {
  return item.visibility === 'PUBLIC' && item.type === 'STRING';
}

export async function readEasPlainVars(
  scope: EasTargetScope,
  deps: EasAdapterDeps
): Promise<EasReadResult> {
  const { variables, accountId } = await listTargetVariables(scope, deps);
  const current = new Map<string, string>();
  const recordIds = new Map<string, string>();
  const skippedProtected: string[] = [];
  const targetScope = scope.scope.toUpperCase();
  const targetEnvironments = new Set<string>(scope.environments);

  for (const item of variables) {
    if (!item.scope) {
      skippedProtected.push(item.name);
      continue;
    }
    if (item.scope !== targetScope) continue;
    if (!matchesTarget(item, scope)) {
      if (
        !item.environments ||
        item.environments.length === 0 ||
        item.environments.some(env => targetEnvironments.has(env.toLowerCase()))
      ) {
        skippedProtected.push(item.name);
      }
      continue;
    }
    if (!isPublicString(item) || typeof item.value !== 'string') {
      skippedProtected.push(item.name);
      continue;
    }
    if (recordIds.has(item.name)) {
      throw new Error(`Expo EAS returned duplicate managed records for '${item.name}'`);
    }

    current.set(item.name, item.value);
    recordIds.set(item.name, item.id);
  }

  return { current, recordIds, skippedProtected, accountId };
}

function readWriteAcknowledgment(
  raw: unknown,
  field:
    | 'createEnvironmentVariableForApp'
    | 'createEnvironmentVariableForAccount'
    | 'updateEnvironmentVariable',
  label: string,
  key: string,
  scope: EasTargetScope,
  expectedId?: string
): void {
  const parsed = EasWriteResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Expo EAS ${label} returned an unexpected response shape`);
  }
  const errCode = safeGraphqlErrorCode(parsed.data.errors);
  if (errCode !== undefined) {
    throw new Error(`Expo EAS ${label} failed (${errCode})`);
  }
  const item = parsed.data.data?.environmentVariable[field];
  if (
    !item ||
    item.name !== key ||
    (expectedId !== undefined && item.id !== expectedId) ||
    !isPublicString(item) ||
    !matchesTarget(item, scope)
  ) {
    throw new Error(`Expo EAS ${label} returned an unverified mutation acknowledgment`);
  }
}

export async function applyEasPlan(
  scope: EasTargetScope,
  plan: ReconcilePlan,
  state: EasApplyState,
  deps: EasAdapterDeps
): Promise<void> {
  if (plan.conflicts.length > 0) {
    throw new ProtectedVarConflictError(plan.targetId, plan.conflicts);
  }
  if (plan.deletes.length > 0 && deps.allowDelete !== true) {
    throw new Error(
      `Refusing automatic EAS pruning for ${plan.deletes.map(d => `'${d.key}'`).join(', ')}: Expo's deleteEnvironmentVariable mutation has no atomic visibility/environment predicate. Re-run with --allow-eas-prune in an exclusive maintenance window to prune.`
    );
  }

  const shared = scope.scope === 'shared';
  if (shared && !state.accountId) {
    throw new Error('Refusing to apply EAS shared variables without a verified owner account');
  }
  for (const op of plan.creates) {
    const violation = validateEasVariableValue(op.value);
    if (violation !== undefined) {
      throw new Error(`EAS variable '${op.key}' ${violation}`);
    }
    const input = {
      name: op.key,
      value: op.value,
      visibility: 'PUBLIC',
      type: 'STRING',
      environments: scope.environments,
    };
    const label = `create '${op.key}'`;
    const raw = await callExpoGraphql(
      deps,
      shared ? CREATE_ACCOUNT_MUTATION : CREATE_APP_MUTATION,
      shared ? { accountId: state.accountId, input } : { appId: scope.projectId, input },
      label
    );
    readWriteAcknowledgment(
      raw,
      shared ? 'createEnvironmentVariableForAccount' : 'createEnvironmentVariableForApp',
      label,
      op.key,
      scope
    );
  }

  const reverifyPhase = async (
    action: 'update' | 'delete',
    ops: ReadonlyArray<{ key: string }>
  ): Promise<Map<string, string>> => {
    const verified = new Map<string, string>();
    if (ops.length === 0) return verified;

    // Batch all phase keys into one filtered GraphQL query, then index the returned records by
    // ID (keeping the first match) so every exact ID is verified before any mutation is sent.
    const { variables, accountId } = await listTargetVariables(
      scope,
      deps,
      ops.map(op => op.key)
    );
    const byId = new Map<string, (typeof variables)[number]>();
    for (const item of variables) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    for (const op of ops) {
      const expectedId = state.recordIds.get(op.key);
      if (!expectedId) {
        throw new Error(`Refusing EAS ${action} for '${op.key}': no eligible PUBLIC record found`);
      }
      const liveItem = byId.get(expectedId);
      if (
        accountId !== state.accountId ||
        !liveItem ||
        liveItem.name !== op.key ||
        !isPublicString(liveItem) ||
        !matchesTarget(liveItem, scope)
      ) {
        throw new Error(
          `Refusing EAS ${action} for '${op.key}': record '${expectedId}' is no longer an eligible PUBLIC variable`
        );
      }
      verified.set(op.key, expectedId);
    }
    return verified;
  };

  for (const op of plan.updates) {
    const violation = validateEasVariableValue(op.after);
    if (violation !== undefined) {
      throw new Error(`EAS variable '${op.key}' ${violation}`);
    }
  }
  const updateIds = await reverifyPhase('update', plan.updates);
  for (const op of plan.updates) {
    const id = updateIds.get(op.key);
    if (!id) continue;
    const label = `update '${op.key}'`;
    const raw = await callExpoGraphql(
      deps,
      UPDATE_MUTATION,
      { input: { id, value: op.after } },
      label
    );
    readWriteAcknowledgment(raw, 'updateEnvironmentVariable', label, op.key, scope, id);
  }

  const deleteIds = await reverifyPhase('delete', plan.deletes);
  for (const op of plan.deletes) {
    const id = deleteIds.get(op.key);
    if (!id) continue;

    const raw = await callExpoGraphql(deps, DELETE_MUTATION, { id }, `delete '${op.key}'`);
    const parsed = EasDeleteResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Expo EAS delete '${op.key}' returned an unexpected response shape`);
    }
    const errCode = safeGraphqlErrorCode(parsed.data.errors);
    if (errCode !== undefined) {
      throw new Error(`Expo EAS delete '${op.key}' failed (${errCode})`);
    }
    const deleted = parsed.data.data?.environmentVariable.deleteEnvironmentVariable;
    if (!deleted || deleted.id !== id) {
      throw new Error(`Expo EAS delete '${op.key}' returned an unverified mutation acknowledgment`);
    }
  }
}
