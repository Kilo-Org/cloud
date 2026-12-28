import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudAgentWorktreeDeletionManifestSchema } from '@kilocode/session-ingest-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('../../src/db/pg.js', () => ({ getPgDb: vi.fn() }));
vi.mock('../../src/session/model-preflight.js', () => ({
  preflightSessionRuntime: vi.fn().mockResolvedValue(undefined),
  preflightExistingPromptModel: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import {
  CreateHostedWorkspaceInput,
  CreateHostedWorkspaceOutput,
  DeleteHostedWorkspaceSessionInput,
  DeleteHostedWorkspaceSessionOutput,
} from '../../src/router/handlers/hosted-workspace-mutations.js';
import {
  ContinueHostedWorkspaceOutput,
  ContinueHostedWorkspaceRequestSchema,
} from '../../src/router/handlers/hosted-workspace-continuation.js';
import {
  getHostedWorkspaceInput,
  getHostedWorkspaceOutput,
  hostedWorkspaceSummarySchema,
  listHostedWorkspacesInput,
  listHostedWorkspacesOutput,
} from '../../src/router/handlers/hosted-workspace-list.js';
import {
  listHostedWorkspaceRepositoriesInput,
  listHostedWorkspaceRepositoriesOutput,
} from '../../src/router/handlers/hosted-workspace-repositories.js';
import {
  listHostedWorkspaceEnvironmentsInput,
  listHostedWorkspaceEnvironmentsOutput,
} from '../../src/router/handlers/hosted-workspace-environments.js';
import {
  refreshHostedWorkspacePullRequestInput,
  refreshHostedWorkspacePullRequestOutput,
} from '../../src/router/handlers/hosted-workspace-pull-request-refresh.js';
import {
  getHostedWorkspaceStatusInput,
  getHostedWorkspaceStatusOutput,
} from '../../src/router/handlers/hosted-workspace-status.js';
import {
  clearHostedWorkspacePersonalDefaultProfileInput,
  clearHostedWorkspacePersonalDefaultProfileOutput,
  listHostedWorkspaceProfilesInput,
  listHostedWorkspaceProfilesOutput,
  setHostedWorkspacePersonalDefaultProfileInput,
  setHostedWorkspacePersonalDefaultProfileOutput,
} from '../../src/router/handlers/hosted-workspace-profiles.js';
import {
  CreateHostedWorkspaceSessionInput,
  CreateHostedWorkspaceSessionOutput,
} from '../../src/router/handlers/session-worktree.js';
import {
  DeleteWorktreeInput,
  DeleteWorktreeOutput,
} from '../../src/router/handlers/worktree-deletion.js';
import {
  getHostedWorkspaceChangeFileInput,
  getHostedWorkspaceChangeFileOutput,
  getHostedWorkspaceChangesInput,
  getHostedWorkspaceChangesOutput,
  getHostedWorkspacePullRequestFileInput,
  getHostedWorkspacePullRequestFileOutput,
  getHostedWorkspacePullRequestInput,
  getHostedWorkspacePullRequestOutput,
  refreshHostedWorkspaceChangesOutput,
} from '../../src/shared/hosted-workspace-changes.js';
import { appRouter } from '../../src/router.js';
import {
  SandboxLifecycleStatusSchema,
  SandboxProviderLabelSchema,
  SandboxStatusDetailCodeSchema,
} from '../../src/shared/sandbox-status.js';

const fixtureDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/hosted-workspace-contract'
);
const handlerDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/router/handlers'
);
const sessionRegistrationSource = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/session/session-registration.ts'
);
const sessionConflictSource = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/session/session-conflict.ts'
);
const contractSource = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/session-ingest-contracts/src/rpc-contract.ts'
);

const entrySchema = z
  .object({
    procedure: z.string().min(1),
    fields: z.array(z.string().min(1)).min(1),
    example: z.unknown(),
  })
  .strict();

const fixtureSchema = z
  .object({
    contractVersion: z.number().int().positive(),
    deletionManifestVersion: z.number().int().positive(),
    procedures: z.record(z.string(), z.enum(['query', 'mutation'])),
    requests: z.array(entrySchema),
    responses: z.array(entrySchema),
    status: z
      .object({
        computeStatuses: z.array(z.string().min(1)),
        detailCodes: z.array(z.string().min(1)),
        providers: z.array(z.string().min(1)),
        deletionStates: z.array(z.string().min(1)),
        deletionPhases: z.array(z.string().min(1)),
        wakeBlockedReasons: z.array(z.string().min(1)),
      })
      .strict(),
    errorCodes: z.array(z.string().min(1)).min(1),
  })
  .strict();

type Fixture = z.infer<typeof fixtureSchema>;
type FixtureEntry = Fixture['requests'][number];

const repositorySelectionFixtureSchema = fixtureSchema
  .pick({ procedures: true, requests: true, responses: true })
  .extend({
    contractVersion: z.literal(5),
    baseContractVersion: z.literal(4),
    errors: z.array(z.strictObject({ code: z.string(), message: z.string() })),
  })
  .strict();

const deletionIdentityFixtureSchema = repositorySelectionFixtureSchema
  .omit({ contractVersion: true, baseContractVersion: true })
  .extend({ contractVersion: z.literal(6), baseContractVersion: z.literal(5) })
  .strict();

const environmentSelectionFixtureSchema = repositorySelectionFixtureSchema
  .omit({ contractVersion: true, baseContractVersion: true })
  .extend({ contractVersion: z.literal(7), baseContractVersion: z.literal(6) })
  .strict();

type SchemaLike = {
  parse(value: unknown): unknown;
};

const requestSchemas: Record<string, unknown> = {
  listHostedWorkspaces: listHostedWorkspacesInput,
  listHostedWorkspaceRepositories: listHostedWorkspaceRepositoriesInput,
  listHostedWorkspaceEnvironments: listHostedWorkspaceEnvironmentsInput,
  getHostedWorkspace: getHostedWorkspaceInput,
  getHostedWorkspaceStatus: getHostedWorkspaceStatusInput,
  createHostedWorkspace: CreateHostedWorkspaceInput,
  createHostedWorkspaceSession: CreateHostedWorkspaceSessionInput,
  continueHostedWorkspace: ContinueHostedWorkspaceRequestSchema,
  deleteHostedWorkspaceSession: DeleteHostedWorkspaceSessionInput,
  listHostedWorkspaceProfiles: listHostedWorkspaceProfilesInput,
  setHostedWorkspacePersonalDefaultProfile: setHostedWorkspacePersonalDefaultProfileInput,
  clearHostedWorkspacePersonalDefaultProfile: clearHostedWorkspacePersonalDefaultProfileInput,
  deleteWorktree: DeleteWorktreeInput,
  refreshHostedWorkspacePullRequest: refreshHostedWorkspacePullRequestInput,
  getHostedWorkspaceChanges: getHostedWorkspaceChangesInput,
  refreshHostedWorkspaceChanges: getHostedWorkspaceChangesInput,
  getHostedWorkspaceChangeFile: getHostedWorkspaceChangeFileInput,
  getHostedWorkspacePullRequest: getHostedWorkspacePullRequestInput,
  getHostedWorkspacePullRequestFile: getHostedWorkspacePullRequestFileInput,
};

const responseSchemas: Record<string, unknown> = {
  listHostedWorkspaces: listHostedWorkspacesOutput,
  listHostedWorkspaceRepositories: listHostedWorkspaceRepositoriesOutput,
  listHostedWorkspaceEnvironments: listHostedWorkspaceEnvironmentsOutput,
  getHostedWorkspace: getHostedWorkspaceOutput,
  getHostedWorkspaceStatus: getHostedWorkspaceStatusOutput,
  createHostedWorkspace: CreateHostedWorkspaceOutput,
  createHostedWorkspaceSession: CreateHostedWorkspaceSessionOutput,
  continueHostedWorkspace: ContinueHostedWorkspaceOutput,
  deleteHostedWorkspaceSession: DeleteHostedWorkspaceSessionOutput,
  listHostedWorkspaceProfiles: listHostedWorkspaceProfilesOutput,
  setHostedWorkspacePersonalDefaultProfile: setHostedWorkspacePersonalDefaultProfileOutput,
  clearHostedWorkspacePersonalDefaultProfile: clearHostedWorkspacePersonalDefaultProfileOutput,
  deleteWorktree: DeleteWorktreeOutput,
  refreshHostedWorkspacePullRequest: refreshHostedWorkspacePullRequestOutput,
  getHostedWorkspaceChanges: getHostedWorkspaceChangesOutput,
  refreshHostedWorkspaceChanges: refreshHostedWorkspaceChangesOutput,
  getHostedWorkspaceChangeFile: getHostedWorkspaceChangeFileOutput,
  getHostedWorkspacePullRequest: getHostedWorkspacePullRequestOutput,
  getHostedWorkspacePullRequestFile: getHostedWorkspacePullRequestFileOutput,
};

const legacyWorkspaceSummarySchema = hostedWorkspaceSummarySchema.omit({ pullRequest: true });

const legacyResponseSchemas: Record<string, unknown> = {
  ...responseSchemas,
  listHostedWorkspaces: listHostedWorkspacesOutput.extend({
    items: z.array(legacyWorkspaceSummarySchema),
  }),
  getHostedWorkspace: legacyWorkspaceSummarySchema.nullable(),
};

function unwrapNullable(schema: unknown): unknown {
  const candidate = schema as { unwrap?: () => unknown };
  return typeof candidate.unwrap === 'function' ? candidate.unwrap() : schema;
}

function topLevelFields(schema: unknown): string[] {
  const shape = (unwrapNullable(schema) as { shape?: Record<string, unknown> }).shape;
  if (!shape) throw new Error('schema is not a strict object');
  return Object.keys(shape).sort();
}

function enumOptions(schema: unknown): readonly string[] {
  const options = (unwrapNullable(schema) as { options?: readonly string[] }).options;
  if (!options) throw new Error('schema is not an enum');
  return options;
}

async function loadFixture(
  contractVersion: 1 | 2 | 3 | 4
): Promise<{ fixture: Fixture; source: string }> {
  const [raw, ...sources] = await Promise.all([
    readFile(path.join(fixtureDir, `v${contractVersion}.json`), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-mutations.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-status.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-list.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-repositories.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-environments.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'session-worktree.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'worktree-deletion.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-changes.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-pull-request.ts'), 'utf8'),
    readFile(path.join(handlerDir, 'hosted-workspace-pull-request-refresh.ts'), 'utf8'),
    readFile(sessionRegistrationSource, 'utf8'),
    readFile(sessionConflictSource, 'utf8'),
    readFile(contractSource, 'utf8'),
  ]);
  return { fixture: fixtureSchema.parse(JSON.parse(raw)), source: sources.join('\n') };
}

function expectFieldLists(entries: FixtureEntry[], schemas: Record<string, unknown>): void {
  for (const entry of entries) {
    const schema = schemas[entry.procedure];
    expect(schema, `${entry.procedure} must export a schema`).toBeDefined();
    expect(topLevelFields(schema), `${entry.procedure} field drift`).toEqual(
      [...entry.fields].sort()
    );
    expect(
      (schema as SchemaLike).parse(entry.example),
      `${entry.procedure} example must parse`
    ).toBeDefined();
  }
}

describe('hosted workspace contract fixture', () => {
  async function loadRepositorySelectionFixture() {
    return repositorySelectionFixtureSchema.parse(
      JSON.parse(await readFile(path.join(fixtureDir, 'v5.json'), 'utf8'))
    );
  }

  function applyFixtureEntries(base: FixtureEntry[], overrides: FixtureEntry[]) {
    const replacements = new Set(overrides.map(entry => entry.procedure));
    return [...base.filter(entry => !replacements.has(entry.procedure)), ...overrides];
  }

  it('covers every registered workspace procedure exactly once in the latest contract', async () => {
    const [selection, deletionSource, environmentSource] = await Promise.all([
      loadRepositorySelectionFixture(),
      readFile(path.join(fixtureDir, 'v6.json'), 'utf8'),
      readFile(path.join(fixtureDir, 'v7.json'), 'utf8'),
    ]);
    const deletion = deletionIdentityFixtureSchema.parse(JSON.parse(deletionSource));
    const environment = environmentSelectionFixtureSchema.parse(JSON.parse(environmentSource));
    const { fixture } = await loadFixture(4);
    let procedures = { ...fixture.procedures, ...selection.procedures };
    let requests = applyFixtureEntries(fixture.requests, selection.requests);
    let responses = applyFixtureEntries(fixture.responses, selection.responses);
    for (const delta of [deletion, environment]) {
      procedures = { ...procedures, ...delta.procedures };
      requests = applyFixtureEntries(requests, delta.requests);
      responses = applyFixtureEntries(responses, delta.responses);
    }
    const expected = Object.keys(procedures).sort();
    const registered = Object.entries(appRouter._def.procedures)
      .filter(([name]) => name.includes('HostedWorkspace') || name === 'deleteWorktree')
      .map(([name]) => name)
      .sort();
    expect(registered).toEqual(expected);
    expect(requests.map(entry => entry.procedure).sort()).toEqual(expected);
    expect(responses.map(entry => entry.procedure).sort()).toEqual(expected);
    for (const name of expected) {
      const procedure = appRouter._def.procedures[name];
      expect(procedure, `${name} must be registered`).toBeDefined();
      expect(procedure?._def.type, `${name} procedure kind drift`).toBe(procedures[name]);
    }
  });

  it.each([1, 2, 3] as const)('keeps released contract versions append-only', async version => {
    const { fixture } = await loadFixture(version);
    for (const [name, kind] of Object.entries(fixture.procedures)) {
      const procedure = appRouter._def.procedures[name];
      expect(procedure, `v${version} procedure ${name} must remain registered`).toBeDefined();
      expect(procedure?._def.type, `v${version} ${name} procedure kind drift`).toBe(kind);
    }
  });

  it.each([1, 2, 3, 4] as const)(
    'matches every v%i request schema field list and example',
    async version => {
      const { fixture } = await loadFixture(version);
      expect(fixture.contractVersion).toBe(version);
      expectFieldLists(fixture.requests, {
        ...requestSchemas,
        createHostedWorkspace: CreateHostedWorkspaceInput.omit({
          additionalRepositoryIds: true,
          environment: true,
        }),
        deleteHostedWorkspaceSession: DeleteHostedWorkspaceSessionInput.omit({
          kiloSessionId: true,
        }),
      });
      const create = fixture.requests.find(entry => entry.procedure === 'createHostedWorkspace');
      expect(
        CreateHostedWorkspaceInput.parse(create?.example).additionalRepositoryIds
      ).toBeUndefined();
    }
  );

  it.each([1, 2, 3] as const)(
    'matches every legacy v%i response schema field list and example',
    async version => {
      const { fixture } = await loadFixture(version);
      expect(fixture.contractVersion).toBe(version);
      expectFieldLists(fixture.responses, legacyResponseSchemas);
    }
  );

  it('matches every v4 response schema field list and example', async () => {
    const { fixture } = await loadFixture(4);
    expect(fixture.contractVersion).toBe(4);
    expectFieldLists(fixture.responses, responseSchemas);
  });

  it('pins the status enums to the production schemas', async () => {
    const { fixture } = await loadFixture(4);
    expect([...fixture.status.computeStatuses].sort()).toEqual(
      [...SandboxLifecycleStatusSchema.options].sort()
    );
    expect([...fixture.status.detailCodes].sort()).toEqual(
      [...SandboxStatusDetailCodeSchema.options].sort()
    );
    expect([...fixture.status.providers].sort()).toEqual(
      [...SandboxProviderLabelSchema.options].sort()
    );
    const shape = getHostedWorkspaceStatusOutput.shape;
    expect([...fixture.status.deletionStates].sort()).toEqual(
      [...enumOptions(shape.deletionState)].sort()
    );
    expect([...fixture.status.deletionPhases].sort()).toEqual(
      [...enumOptions(shape.deletion.shape.phase)].sort()
    );
    expect([...fixture.status.wakeBlockedReasons].sort()).toEqual(
      [...enumOptions(shape.wakeOnInput.shape.blockedReason)].sort()
    );
  });

  it('keeps every documented error code in handler, session conflict or contract source', async () => {
    const { fixture, source } = await loadFixture(4);
    for (const code of fixture.errorCodes) {
      expect(source.includes(code), `${code} must remain a literal contract code`).toBe(true);
    }
  });

  it('validates the v5 catalog capability, promptless create example and typed error identifiers', async () => {
    const selection = await loadRepositorySelectionFixture();
    const { source } = await loadFixture(selection.baseContractVersion);
    expectFieldLists(selection.requests, {
      ...requestSchemas,
      createHostedWorkspace: CreateHostedWorkspaceInput.omit({ environment: true }),
    });
    expectFieldLists(selection.responses, responseSchemas);
    for (const { code, message } of selection.errors) {
      expect(source, `${code}: ${message}`).toContain(message);
    }
  });

  it('validates the v7 environment catalog, explicit create selector and typed error identifiers', async () => {
    const environment = environmentSelectionFixtureSchema.parse(
      JSON.parse(await readFile(path.join(fixtureDir, 'v7.json'), 'utf8'))
    );
    const { source } = await loadFixture(4);
    expectFieldLists(environment.requests, requestSchemas);
    expectFieldLists(environment.responses, responseSchemas);
    for (const { code, message } of environment.errors) {
      expect(source, `${code}: ${message}`).toContain(message);
    }
  });

  it('validates the v6 identity-pinned session delete while v5 deletes still parse', async () => {
    const deletion = deletionIdentityFixtureSchema.parse(
      JSON.parse(await readFile(path.join(fixtureDir, 'v6.json'), 'utf8'))
    );
    const { fixture, source } = await loadFixture(4);
    expectFieldLists(deletion.requests, requestSchemas);
    for (const { code, message } of deletion.errors) {
      expect(source, `${code}: ${message}`).toContain(message);
    }
    const previous = fixture.requests.find(
      entry => entry.procedure === 'deleteHostedWorkspaceSession'
    );
    expect(
      DeleteHostedWorkspaceSessionInput.parse(previous?.example).kiloSessionId
    ).toBeUndefined();
  });

  it('pins the deletion manifest version and rejects an unknown version', async () => {
    const { fixture } = await loadFixture(4);
    expect(() =>
      cloudAgentWorktreeDeletionManifestSchema.parse({
        version: fixture.deletionManifestVersion,
        sessions: [],
      })
    ).not.toThrow();
    expect(() =>
      cloudAgentWorktreeDeletionManifestSchema.parse({
        version: fixture.deletionManifestVersion + 1,
        sessions: [],
      })
    ).toThrow();
  });
});
