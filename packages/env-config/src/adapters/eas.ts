import { z } from 'zod';
import { ProtectedVarConflictError, type ReconcilePlan } from '../diff';
import { fetchWithRetry, RemoteApiError, type HttpRetryOptions } from './http';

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

const EasVariableSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  value: z.string().nullable().optional(),
  environments: z.array(z.string()).nullable().optional(),
  scope: z.string().nullable().optional(),
  visibility: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
});

const EasListResponseSchema = z.object({
  data: z
    .object({
      app: z
        .object({
          byId: z
            .object({
              id: z.string().min(1),
              environmentVariables: z.array(EasVariableSchema),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(EasGraphqlErrorSchema).optional(),
});

const EasMutatedRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  visibility: z.string().nullable().optional(),
});

const EasCreateResponseSchema = z.object({
  data: z
    .object({
      environmentVariable: z.object({
        createEnvironmentVariableForApp: EasMutatedRecordSchema,
      }),
    })
    .nullable()
    .optional(),
  errors: z.array(EasGraphqlErrorSchema).optional(),
});

const EasUpdateResponseSchema = z.object({
  data: z
    .object({
      environmentVariable: z.object({
        updateEnvironmentVariable: EasMutatedRecordSchema,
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

export type EasTargetScope = {
  projectId: string;
};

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

export type EasManagedRecord = {
  id: string;
  key: string;
  value: string;
};

export type EasReadResult = {
  current: Map<string, string>;
  records: Map<string, EasManagedRecord>;
  /**
   * Keys skipped because they are SECRET/SENSITIVE, FILE type, SHARED account-scoped, or attached
   * to additional environments beyond `production`.
   */
  skippedProtected: string[];
};

const LIST_QUERY = `
query EnvironmentVariablesByAppId(
  $appId: String!
  $environment: EnvironmentVariableEnvironment
  $filterNames: [String!]
) {
  app {
    byId(appId: $appId) {
      id
      environmentVariables(environment: $environment, filterNames: $filterNames) {
        id
        name
        value
        environments
        scope
        visibility
        type
      }
    }
  }
}
`;

const CREATE_MUTATION = `
mutation CreateEnvironmentVariableForApp($input: CreateEnvironmentVariableInput!, $appId: ID!) {
  environmentVariable {
    createEnvironmentVariableForApp(environmentVariableData: $input, appId: $appId) {
      id
      name
      visibility
    }
  }
}
`;

const UPDATE_MUTATION = `
mutation UpdateEnvironmentVariable($input: UpdateEnvironmentVariableInput!) {
  environmentVariable {
    updateEnvironmentVariable(environmentVariableData: $input) {
      id
      name
      visibility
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
  return await response.json();
}

/**
 * Reads production-exclusive `PUBLIC` string project variables directly from Expo's GraphQL API.
 * No child process is spawned and no `app.config.ts` code is evaluated.
 */
export async function readEasProductionPlainVars(
  scope: EasTargetScope,
  deps: EasAdapterDeps
): Promise<EasReadResult> {
  const raw = await callExpoGraphql(
    deps,
    LIST_QUERY,
    // EnvironmentVariableEnvironment is a custom scalar; Expo EAS CLI passes lowercase 'production'.
    { appId: scope.projectId, environment: 'production' },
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
  if (!app) {
    throw new Error(`Expo EAS project '${scope.projectId}' not found`);
  }

  const current = new Map<string, string>();
  const records = new Map<string, EasManagedRecord>();
  const skippedProtected: string[] = [];

  for (const item of app.environmentVariables) {
    const envs = (item.environments ?? []).map(e => e.toLowerCase());
    const isProductionExclusive = envs.length === 1 && envs[0] === 'production';
    const isPublicStringProject =
      item.visibility?.toUpperCase() === 'PUBLIC' &&
      item.type?.toUpperCase() === 'STRING' &&
      item.scope?.toUpperCase() === 'PROJECT';

    if (!isPublicStringProject || !isProductionExclusive || typeof item.value !== 'string') {
      skippedProtected.push(item.name);
      continue;
    }

    current.set(item.name, item.value);
    records.set(item.name, {
      id: item.id,
      key: item.name,
      value: item.value,
    });
  }

  return { current, records, skippedProtected };
}

/**
 * Applies a reconciliation plan to EAS production-exclusive `PUBLIC` variables via Expo's
 * ID-bound GraphQL mutations. Value-only updates send only `{ id, value }` (never resetting
 * visibility or environments), and every mutation verifies the exact returned record ID and metadata.
 */
export async function applyEasPlan(
  scope: EasTargetScope,
  plan: ReconcilePlan,
  existingRecords: ReadonlyMap<string, EasManagedRecord>,
  deps: EasAdapterDeps
): Promise<void> {
  if (plan.conflicts.length > 0) {
    throw new ProtectedVarConflictError(plan.targetId, plan.conflicts);
  }

  for (const op of plan.creates) {
    if (op.value.length === 0) {
      throw new Error(`EAS variable '${op.key}' cannot have an empty string value`);
    }
    const raw = await callExpoGraphql(
      deps,
      CREATE_MUTATION,
      {
        appId: scope.projectId,
        input: {
          name: op.key,
          value: op.value,
          visibility: 'PUBLIC',
          type: 'STRING',
          environments: ['production'],
        },
      },
      `create '${op.key}'`
    );
    const parsed = EasCreateResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Expo EAS create '${op.key}' returned an unexpected response shape`);
    }
    const errCode = safeGraphqlErrorCode(parsed.data.errors);
    if (errCode !== undefined) {
      throw new Error(`Expo EAS create '${op.key}' failed (${errCode})`);
    }
    const created = parsed.data.data?.environmentVariable.createEnvironmentVariableForApp;
    if (!created || created.name !== op.key || created.visibility?.toUpperCase() !== 'PUBLIC') {
      throw new Error(`Expo EAS create '${op.key}' returned an unverified mutation acknowledgment`);
    }
  }

  for (const op of plan.updates) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing EAS update for '${op.key}': no eligible production-exclusive PUBLIC record found`
      );
    }
    if (op.after.length === 0) {
      throw new Error(`EAS variable '${op.key}' cannot have an empty string value`);
    }
    const raw = await callExpoGraphql(
      deps,
      UPDATE_MUTATION,
      {
        // Send only id + value so an update never changes visibility or environment bindings.
        input: {
          id: existing.id,
          value: op.after,
        },
      },
      `update '${op.key}'`
    );
    const parsed = EasUpdateResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Expo EAS update '${op.key}' returned an unexpected response shape`);
    }
    const errCode = safeGraphqlErrorCode(parsed.data.errors);
    if (errCode !== undefined) {
      throw new Error(`Expo EAS update '${op.key}' failed (${errCode})`);
    }
    const updated = parsed.data.data?.environmentVariable.updateEnvironmentVariable;
    if (
      !updated ||
      updated.id !== existing.id ||
      updated.name !== op.key ||
      updated.visibility?.toUpperCase() !== 'PUBLIC'
    ) {
      throw new Error(`Expo EAS update '${op.key}' returned an unverified mutation acknowledgment`);
    }
  }

  if (plan.deletes.length > 0 && deps.allowDelete !== true) {
    throw new Error(
      `Refusing automatic EAS pruning for ${plan.deletes.map(d => `'${d.key}'`).join(', ')}: Expo's deleteEnvironmentVariable mutation has no atomic visibility/environment predicate. Re-run with --allow-eas-prune in an exclusive maintenance window to prune.`
    );
  }

  for (const op of plan.deletes) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing EAS delete for '${op.key}': no eligible production-exclusive PUBLIC record found`
      );
    }
    // Expo's deleteEnvironmentVariable(id) accepts no visibility/environment predicate.
    // Re-verify live eligibility immediately before deleting so a record reclassified as
    // SECRET/SENSITIVE or shared with preview/development after planning is never deleted.
    const liveCheckRaw = await callExpoGraphql(
      deps,
      LIST_QUERY,
      { appId: scope.projectId, environment: 'production', filterNames: [op.key] },
      `re-verify '${op.key}' before delete`
    );
    const liveCheckParsed = EasListResponseSchema.safeParse(liveCheckRaw);
    if (
      !liveCheckParsed.success ||
      safeGraphqlErrorCode(liveCheckParsed.data.errors) !== undefined
    ) {
      throw new Error(`Refusing EAS delete for '${op.key}': live eligibility re-check failed`);
    }
    const liveItem = liveCheckParsed.data.data?.app?.byId?.environmentVariables.find(
      item => item.id === existing.id
    );
    const liveEnvs = (liveItem?.environments ?? []).map(e => e.toLowerCase());
    const stillEligible =
      liveItem !== undefined &&
      liveItem.name === op.key &&
      liveItem.visibility?.toUpperCase() === 'PUBLIC' &&
      liveItem.type?.toUpperCase() === 'STRING' &&
      liveItem.scope?.toUpperCase() === 'PROJECT' &&
      liveEnvs.length === 1 &&
      liveEnvs[0] === 'production';
    if (!stillEligible) {
      throw new Error(
        `Refusing EAS delete for '${op.key}': record '${existing.id}' is no longer an eligible production-exclusive PUBLIC variable`
      );
    }

    const raw = await callExpoGraphql(
      deps,
      DELETE_MUTATION,
      { id: existing.id },
      `delete '${op.key}'`
    );
    const parsed = EasDeleteResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Expo EAS delete '${op.key}' returned an unexpected response shape`);
    }
    const errCode = safeGraphqlErrorCode(parsed.data.errors);
    if (errCode !== undefined) {
      throw new Error(`Expo EAS delete '${op.key}' failed (${errCode})`);
    }
    const deleted = parsed.data.data?.environmentVariable.deleteEnvironmentVariable;
    if (!deleted || deleted.id !== existing.id) {
      throw new Error(`Expo EAS delete '${op.key}' returned an unverified mutation acknowledgment`);
    }
  }
}
