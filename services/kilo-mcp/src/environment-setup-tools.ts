import {
  cloudAgentAuthorityInputSchema,
  cloudAgentAuthorityProcedures,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';
import { z } from 'zod';
import {
  environmentSetupAgentOperations,
  environmentSetupProcedure,
} from '../../../packages/worker-utils/src/environment-setup-authority';
import { SETUP_SCRIPT_LIMITS } from '../../../packages/worker-utils/src/setup-script';
import { assertInputMatchesSchema, callCatalogEndpoint, MAX_RESULT_BYTES } from './call';
import { JsonRpcFailure, type Catalog, type ForwardedAuth } from './types';

const ENVIRONMENT_SETUP_MUTATION_RESULT_BYTES =
  MAX_RESULT_BYTES + 3 * SETUP_SCRIPT_LIMITS.MAX_LENGTH;

export const ENVIRONMENT_SETUP_INSTRUCTIONS =
  'This session is an environment setup session. Use the environment setup tools to read, change, verify, and complete the draft environment; do not edit environments any other way.';

export const environmentSetupOperations = [
  {
    name: 'get_environment_draft',
    procedure: 'getDraft',
    description:
      'Read the draft environment, optional user guidance, script, variable keys, limits, secret requests, and verification. Never returns secret values. Call first and after each follow-up.',
  },
  {
    name: 'update_environment_draft',
    procedure: 'updateDraft',
    description:
      'Save changes to the draft. Pass expectedRevision from get_environment_draft. script replaces the setup script (one Bash script, at most 16,000 characters; empty string removes it). plainVars replaces all plain variables. secrets adds or deletes secrets you generated yourself; never put user-owned credentials here. sandboxAllocation must be offered. Leave the network policy and hosts unchanged. Any change invalidates earlier verifications.',
  },
  {
    name: 'request_environment_secrets',
    procedure: 'requestSecrets',
    description:
      'Ask the user for credentials you cannot generate. For each key give a reason and where the repository uses it (repoFullName, path, line). The user enters values in the environment editor, not in chat. After calling, end your turn and wait for the follow-up message. Never ask for secret values in chat.',
  },
  {
    name: 'verify_environment_draft',
    procedure: 'startVerification',
    description:
      'Run setup from scratch in a fresh sandbox, then run your checks (name, command, expected result). You receive results as a message; call report_verification_results. Fix failures in this setup session before retrying.',
  },
  {
    name: 'report_verification_results',
    procedure: 'recordVerification',
    description:
      'Record the results the verification session reported, for the given childSessionId. The platform adds the facts it observed (setup outcome, revision, duration, network mode) and returns whether the completion gate passes and what is missing.',
  },
  {
    name: 'complete_environment_setup',
    procedure: 'complete',
    description:
      'Finish the run with a short summary for the user. The platform checks the completion gate and then publishes the environment automatically, or asks the user to resolve a conflict. If the gate fails, the error says what is missing.',
  },
  {
    name: 'fail_environment_setup',
    procedure: 'fail',
    description:
      'Stop the run with a specific reason when the requirements cannot be met in a Cloud Agent sandbox or under the current network policy.',
  },
] as const;

export const ENVIRONMENT_SETUP_TOOL_NAMES = new Set<string>(
  environmentSetupOperations.map(operation => operation.name)
);

type EnvironmentSetupOperation = (typeof environmentSetupOperations)[number];

const environmentSetupOperationByName: ReadonlyMap<string, EnvironmentSetupOperation> = new Map(
  environmentSetupOperations.map(operation => [operation.name, operation])
);

const updateDraftInputSchema = environmentSetupAgentOperations.updateDraft.schema.omit({
  runId: true,
  requiredHosts: true,
});

const ENVIRONMENT_SETUP_TOOL_SCHEMA_CACHE_MAX_ENTRIES = 32;
const ENVIRONMENT_SETUP_TOOL_SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedEnvironmentSetupToolSchema = {
  inputSchema: Record<string, unknown>;
  expiresAt: number;
};

const environmentSetupToolSchemaCache = new Map<string, CachedEnvironmentSetupToolSchema>();

export function clearEnvironmentSetupToolSchemaCache(): void {
  environmentSetupToolSchemaCache.clear();
}

function assertEnvironmentSetupProcedureGranted(
  authority: CloudAgentAuthority,
  procedure: EnvironmentSetupOperation['procedure']
): void {
  if (!cloudAgentAuthorityProcedures(authority).includes(environmentSetupProcedure(procedure))) {
    throw new Error('Cloud Agent authority does not permit this procedure');
  }
}

function setupToolInputSchema(
  authority: CloudAgentAuthority,
  procedure: EnvironmentSetupOperation['procedure']
) {
  if (procedure === 'updateDraft') {
    return z.toJSONSchema(updateDraftInputSchema, { io: 'input' });
  }
  return cloudAgentAuthorityInputSchema(authority, environmentSetupProcedure(procedure));
}

function cachedSetupToolInputSchema(
  authority: CloudAgentAuthority,
  procedure: EnvironmentSetupOperation['procedure']
): Record<string, unknown> {
  assertEnvironmentSetupProcedureGranted(authority, procedure);
  // Environment setup schemas strip runId and never embed authority or
  // organization fields, so the grant check above is the only authority
  // constraint and the procedure alone keys the cached schema.
  const key = procedure;
  const now = Date.now();
  const cached = environmentSetupToolSchemaCache.get(key);
  if (cached && cached.expiresAt > now) return cached.inputSchema;
  if (cached) environmentSetupToolSchemaCache.delete(key);
  const inputSchema = setupToolInputSchema(authority, procedure);
  if (environmentSetupToolSchemaCache.size >= ENVIRONMENT_SETUP_TOOL_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldestKey = environmentSetupToolSchemaCache.keys().next().value;
    if (oldestKey !== undefined) environmentSetupToolSchemaCache.delete(oldestKey);
  }
  environmentSetupToolSchemaCache.set(key, {
    inputSchema,
    expiresAt: now + ENVIRONMENT_SETUP_TOOL_SCHEMA_CACHE_TTL_MS,
  });
  return inputSchema;
}

export function environmentSetupTools(authority: CloudAgentAuthority) {
  if (!authority.environmentSetup) return [];
  return environmentSetupOperations.map(operation => ({
    name: operation.name,
    description: operation.description,
    inputSchema: cachedSetupToolInputSchema(authority, operation.procedure),
    annotations: {
      readOnlyHint: operation.procedure === 'getDraft',
      destructiveHint: false,
      idempotentHint: operation.procedure === 'getDraft',
      openWorldHint: false,
    },
  }));
}

export async function runEnvironmentSetupTool(options: {
  name: string;
  args: Record<string, unknown>;
  auth: ForwardedAuth;
  catalog: Catalog;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; truncated: boolean }> {
  const { name, args, auth, catalog } = options;
  const operation = environmentSetupOperationByName.get(name);
  if (!operation) throw new JsonRpcFailure(-32602, 'Unknown environment setup tool.');
  const authority = auth.cloudAgentAuthority;
  if (
    !authority?.environmentSetup ||
    authority.ownerId !== auth.kiloUserId ||
    authority.organizationId !== (auth.organizationId ?? null) ||
    authority.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    throw new JsonRpcFailure(-32602, 'Environment setup authority required.');
  }
  const path = environmentSetupProcedure(operation.procedure);
  const row = catalog[path];
  if (!row)
    throw new JsonRpcFailure(
      -32000,
      'Environment setup operation is unavailable in the Kilo catalog.'
    );
  assertInputMatchesSchema(
    { ...row, inputSchema: cachedSetupToolInputSchema(authority, operation.procedure) },
    name,
    args
  );
  return callCatalogEndpoint({
    ...options,
    path,
    input: { ...args, runId: authority.environmentSetup.runId },
    maxResultBytes:
      operation.procedure === 'getDraft'
        ? Number.POSITIVE_INFINITY
        : ENVIRONMENT_SETUP_MUTATION_RESULT_BYTES,
  });
}
