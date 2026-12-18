import { describe, expect, test } from 'vitest';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environments,
  type CloudAgentEnvironment,
} from '@kilocode/db/schema';
import type { EnvironmentOwner } from './environment-contracts';
import type { EnvironmentTransaction } from './environment-service';
import { createSetupRunWithDraft } from './environment-setup-service';

const DRAFT_ENV_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ENV_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const OWNER: EnvironmentOwner = { type: 'user', id: 'user-1' };

type RecordedStatement =
  | { kind: 'select'; table: unknown }
  | { kind: 'insert'; table: unknown; rows: unknown }
  | { kind: 'update'; table: unknown; values: Record<string, unknown> };

function targetRow(overrides: Partial<CloudAgentEnvironment> = {}): CloudAgentEnvironment {
  return {
    id: TARGET_ENV_ID,
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    created_by_user_id: 'user-1',
    name: 'target environment',
    platform: 'github',
    repo_full_name: 'acme/widgets',
    gitlab_clone_url: null,
    bitbucket_workspace_uuid: null,
    bitbucket_repository_uuid: null,
    repositories: null,
    commands: [],
    start_commands: [],
    configuration_revision: 4,
    sandbox_allocation: null,
    egress_mode: null,
    egress_allowlist: null,
    is_draft: false,
    draft_for_environment_id: null,
    egress_required_hosts: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createFakeDatabase(target: CloudAgentEnvironment | null) {
  const statements: RecordedStatement[] = [];

  class SelectQuery {
    private table: unknown = undefined;
    constructor(private selection: unknown) {}
    from(table: unknown) {
      this.table = table;
      return this;
    }
    where() {
      return this;
    }
    orderBy() {
      return this;
    }
    for() {
      return this;
    }
    private async run(): Promise<unknown[]> {
      statements.push({ kind: 'select', table: this.table });
      if (this.table === cloud_agent_environments && target !== null) return [target];
      return [];
    }
    then<TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class InsertQuery {
    private rows: unknown = undefined;
    constructor(private table: unknown) {}
    values(rows: unknown) {
      this.rows = rows;
      return this;
    }
    returning() {
      return this;
    }
    onConflictDoUpdate() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'insert', table: this.table, rows: this.rows });
      if (this.table === cloud_agent_environments) return [{ id: DRAFT_ENV_ID }];
      if (this.table === cloud_agent_environment_setup_runs) return [{ id: RUN_ID }];
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class UpdateQuery {
    private values: Record<string, unknown> = {};
    constructor(private table: unknown) {}
    set(values: Record<string, unknown>) {
      this.values = values;
      return this;
    }
    where() {
      return this;
    }
    returning() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'update', table: this.table, values: this.values });
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  const db = {
    select: (selection?: unknown) => new SelectQuery(selection),
    insert: (table: unknown) => new InsertQuery(table),
    update: (table: unknown) => new UpdateQuery(table),
  };

  return {
    db: db as unknown as EnvironmentTransaction,
    statements,
    draftUpdate: () => {
      const statement = statements.find(
        entry => entry.kind === 'update' && entry.table === cloud_agent_environments
      );
      if (!statement || statement.kind !== 'update') {
        throw new Error('expected a draft environment update');
      }
      return statement.values;
    },
    insertedRunData: () => {
      const statement = statements.find(
        entry =>
          entry.kind === 'insert' && entry.table === cloud_agent_environment_setup_runs
      );
      if (!statement || statement.kind !== 'insert') {
        throw new Error('expected a setup run insert');
      }
      const rows = statement.rows as { data: Record<string, unknown> };
      return rows.data;
    },
  };
}

async function createDraftWithTarget(options: {
  target: CloudAgentEnvironment | null;
  egressMode: 'unrestricted' | 'allowlist';
}) {
  const fake = createFakeDatabase(options.target);
  await createSetupRunWithDraft(fake.db, '', {
    owner: OWNER,
    createdByUserId: OWNER.id,
    repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
    targetEnvironmentId: options.target === null ? undefined : TARGET_ENV_ID,
    egressMode: options.egressMode,
    requirements: 'Run tests',
    model: 'test/model',
    launchRepoFullName: 'acme/widgets',
    sandboxOptions: ['standard-2'],
  });
  return {
    draftUpdate: fake.draftUpdate(),
    runData: fake.insertedRunData(),
  };
}

describe('createSetupRunWithDraft egress required hosts', () => {
  test.each([
    { name: 'unrestricted', egressMode: 'unrestricted' as const },
    { name: 'null', egressMode: null },
  ])(
    'drops unapproved required hosts when tightening a $name target to allowlist',
    async ({ egressMode }) => {
      const target = targetRow({
        egress_mode: egressMode,
        egress_required_hosts: ['recorded.example.com'],
      });

      const { draftUpdate, runData } = await createDraftWithTarget({
        target,
        egressMode: 'allowlist',
      });

      expect(draftUpdate.egress_required_hosts).toBeNull();
      expect(runData.target_settings_at_fork).toEqual({
        sandboxAllocation: null,
        egressMode,
        egressAllowlist: null,
        egressRequiredHosts: ['recorded.example.com'],
      });
    }
  );

  test('preserves required hosts when refining an allowlist target', async () => {
    const target = targetRow({
      egress_mode: 'allowlist',
      egress_allowlist: ['api.example.com'],
      egress_required_hosts: ['api.example.com', 'cdn.example.com'],
    });

    const { draftUpdate, runData } = await createDraftWithTarget({
      target,
      egressMode: 'allowlist',
    });

    expect(draftUpdate.egress_required_hosts).toEqual(['api.example.com', 'cdn.example.com']);
    expect(runData.target_settings_at_fork).toEqual({
      sandboxAllocation: null,
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
      egressRequiredHosts: ['api.example.com', 'cdn.example.com'],
    });
  });

  test.each([
    { name: 'unrestricted target', egressMode: 'unrestricted' as const },
    { name: 'allowlist target loosened to unrestricted', egressMode: 'allowlist' as const },
  ])('copies required hosts when the draft is $name', async ({ egressMode }) => {
    const target = targetRow({
      egress_mode: egressMode,
      egress_allowlist: egressMode === 'allowlist' ? ['api.example.com'] : null,
      egress_required_hosts: ['recorded.example.com'],
    });

    const { draftUpdate } = await createDraftWithTarget({
      target,
      egressMode: 'unrestricted',
    });

    expect(draftUpdate.egress_required_hosts).toEqual(['recorded.example.com']);
  });

  test('leaves required hosts null when there is no target', async () => {
    const { draftUpdate, runData } = await createDraftWithTarget({
      target: null,
      egressMode: 'allowlist',
    });

    expect(draftUpdate.egress_required_hosts).toBeNull();
    expect(runData.target_settings_at_fork).toBeNull();
  });
});
