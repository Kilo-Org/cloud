import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, jest } from '@jest/globals';
import {
  agent_configs,
  github_app_installations,
  organizations,
  platform_integrations,
  web_browser_authorities,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import {
  fenceInstallationWorkGrants,
  workGrantRuntimeKeys,
  workGrantRuntimeSchema,
} from '@kilocode/db/unattended-work-grants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as BrowserSession from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray, sql } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<typeof BrowserSession>('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'http://127.0.0.1:3000',
    client: { createWorkflowGrant: async () => ({ kind: 'ok', value: crypto.randomUUID() }) },
  }),
  existingBrowserSessionSetup: () => ({
    appOrigin: 'http://127.0.0.1:3000',
    client: { createWorkflowGrant: async () => ({ kind: 'ok', value: crypto.randomUUID() }) },
  }),
}));

function repository(id: number) {
  return { id, name: `repo-${id}`, full_name: `fixture/repo-${id}`, private: true };
}

async function reviewBrowserContext(user: TRPCContext['user']) {
  const cookie = (await createBrowserBinding(false)).split(';')[0];
  const initial = await readBrowserAuthority(cookie, false);
  if (initial.kind !== 'initial') throw new Error('Missing test browser binding');
  const operation = randomUUID();
  const webSessionPepper = 'fixture-browser-pepper';
  await reserveBrowserAuthority(
    initial.authority.binding_hash,
    initial.authority.generation,
    operation,
    'issue'
  );
  const publication = await publishBrowserAuthority(
    initial.authority,
    operation,
    {
      generation: randomUUID(),
      family: 'uts',
      userId: user.id,
      credential: `${randomBytes(32).toString('base64url')}.${browserSessionPepperBinding(webSessionPepper)}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    false,
    cookie
  );
  if (!publication) throw new Error('Could not publish test browser authority');
  const ctx: TRPCContext = {
    user,
    webSessionPepper,
    interactiveUtsBrowser: true,
    headersList: new Headers({ cookie: publication.map(value => value.split(';')[0]).join('; ') }),
  };
  return { ctx, bindingHash: initial.authority.binding_hash };
}

it.each([
  { title: 'preserves unrelated active consent', disconnected: false },
  { title: 'does not restore missing consent on the unchanged installation', disconnected: true },
])('$title when another installation changes scope', async ({ disconnected }) => {
  // Import the enrollment boundary after Jest replaces its browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const orgId = randomUUID();
  await db.insert(organizations).values({ id: orgId, name: 'Consent fixtures' });
  const owner = { type: 'org' as const, id: orgId };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const primary = randomUUID();
  const secondary = randomUUID();
  const installIds = [randomUUID(), randomUUID()];
  const primaryTarget = `review-installation:${primary}`;
  const secondaryTarget = `review-installation:${secondary}`;
  const configId = randomUUID();
  const selection = {
    repository_selection_mode: 'selected',
    selected_repository_ids: [101, 102, 201],
  };
  const runtime = async () =>
    (await db.query.agent_configs.findFirst({ where: eq(agent_configs.id, configId) }))
      ?.runtime_state;
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const retiredGrants: string[] = [];
  try {
    const authorize = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!authorize) throw new Error('Missing consent fixture');
    await db.transaction(async tx => {
      const github = await tx
        .insert(github_app_installations)
        .values([
          {
            id: installIds[0],
            installation_id: '876500101',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(101), repository(102)],
          },
          {
            id: installIds[1],
            installation_id: '876500201',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(201)],
          },
        ])
        .returning();
      await tx.insert(platform_integrations).values(
        github.map((row, i): typeof platform_integrations.$inferInsert => ({
          id: i === 0 ? primary : secondary,
          owned_by_organization_id: orgId,
          platform: 'github',
          integration_type: 'app',
          integration_status: 'active',
          github_connection_role: 'workflow',
          github_app_type: 'standard',
          github_installation_id: row.id,
          platform_installation_id: row.installation_id,
        }))
      );
      const apply = await authorize(tx);
      const [config] = await tx
        .insert(agent_configs)
        .values({
          id: configId,
          owned_by_organization_id: orgId,
          platform: 'github',
          agent_type: 'code_review',
          created_by: user.id,
          is_enabled: true,
          config: selection,
        })
        .returning();
      await apply(config);
    });
    const before = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(before).toEqual({
      [primaryTarget]: expect.any(String),
      [secondaryTarget]: expect.any(String),
    });
    if (disconnected) {
      // Disconnect retires the grant; the installation is eligible again after reconnect.
      await db.transaction(tx => fenceInstallationWorkGrants(tx, [secondary]));
      retiredGrants.push(before[secondaryTarget]);
    }
    const update = reviewWorkGrantConsent(ctx, owner, 'github', 'scope');
    if (!update) throw new Error('Missing scope consent fixture');
    const [retirement] = await db.transaction(async tx => {
      const apply = await update(tx);
      const [previous] = await tx
        .select()
        .from(agent_configs)
        .where(eq(agent_configs.id, configId))
        .for('update');
      const [next] = await tx
        .update(agent_configs)
        .set({ config: { ...selection, selected_repository_ids: [102, 201] } })
        .where(eq(agent_configs.id, configId))
        .returning();
      return apply(next, previous);
    });
    if (retirement) retiredGrants.push(retirement.grant_id);
    const after = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(after[primaryTarget]).toEqual(expect.any(String));
    expect(after[primaryTarget]).not.toBe(before[primaryTarget]);
    expect(after[secondaryTarget]).toBe(disconnected ? undefined : before[secondaryTarget]);
    expect(retirement).toEqual({
      target: primaryTarget,
      grant_id: before[primaryTarget],
      authorizer_id: user.id,
    });
  } finally {
    env.restore();
    if (retiredGrants.length)
      await db
        .delete(work_grant_root_retirements)
        .where(inArray(work_grant_root_retirements.grant_id, retiredGrants));
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, orgId));
    await db
      .delete(github_app_installations)
      .where(inArray(github_app_installations.id, installIds));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});

it('refuses Review consent for a canonically bound roleless organization installation', async () => {
  // Import the enrollment boundary after Jest replaces its browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const orgId = randomUUID();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  try {
    const prepare = reviewWorkGrantConsent(
      { user },
      { type: 'org', id: orgId },
      'github',
      'enable'
    );
    if (!prepare) throw new Error('Missing Review consent fixture');
    await expect(
      db.transaction(async tx => {
        await tx.insert(organizations).values({ id: orgId, name: 'Roleless consent fixture' });
        const [installation] = await tx
          .insert(github_app_installations)
          .values({
            installation_id: '876500301',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(301)],
          })
          .returning();
        await tx.insert(platform_integrations).values({
          owned_by_organization_id: orgId,
          platform: 'github',
          integration_type: 'app',
          integration_status: 'active',
          github_installation_id: installation.id,
          platform_installation_id: installation.installation_id,
          github_app_type: 'standard',
          github_connection_role: null,
        });
        const [config] = await tx
          .insert(agent_configs)
          .values({
            owned_by_organization_id: orgId,
            platform: 'github',
            agent_type: 'code_review',
            created_by: user.id,
            is_enabled: true,
            config: { repository_selection_mode: 'selected', selected_repository_ids: [301] },
          })
          .returning();
        const apply = await prepare(tx);
        await apply(config);
        // Keep the test transaction isolated even if an ineligible root is admitted.
        throw new Error('Roleless Review consent was unexpectedly accepted');
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  } finally {
    env.restore();
  }
});

it('refuses to enable Review for a repository removed while enrollment waits for the association lock', async () => {
  // Load the writers after Jest replaces the browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const installationId = randomUUID();
  const integrationId = randomUUID();
  const configId = randomUUID();
  const released = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<number>();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  let removal: Promise<void> | undefined;
  let enabled: Promise<unknown> | undefined;
  try {
    const repositories = [repository(401), repository(402)];
    await db.insert(github_app_installations).values({
      id: installationId,
      installation_id: '876500401',
      github_app_type: 'standard',
      lifecycle_state: 'active',
      repositories,
    });
    const association = eq(platform_integrations.id, integrationId);
    await db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: user.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      github_connection_role: 'workflow',
      github_app_type: 'standard',
      github_installation_id: installationId,
      platform_installation_id: '876500401',
      repositories,
    });
    const config = eq(agent_configs.id, configId);
    await db.insert(agent_configs).values({
      id: configId,
      owned_by_user_id: user.id,
      platform: 'github',
      agent_type: 'code_review',
      created_by: user.id,
      is_enabled: false,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [401] },
    });

    // The removal writer changes the canonical list, updates its association, then fences roots.
    removal = db.transaction(async tx => {
      const remaining = [repository(402)];
      await tx
        .update(github_app_installations)
        .set({ repositories: remaining })
        .where(eq(github_app_installations.id, installationId));
      await tx.update(platform_integrations).set({ repositories: remaining }).where(association);
      await fenceInstallationWorkGrants(tx, [integrationId], ['401']);
      const {
        rows: [backend],
      } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      locked.resolve(backend.pid);
      await released.promise;
    });
    const pid = await Promise.race([
      locked.promise,
      removal.then(() => {
        throw new Error('Removal did not take the lock');
      }),
    ]);
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    enabled = setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent).then(
      () => null,
      (error: unknown) => error
    );
    let blocked = false;
    for (let i = 0; i < 2000 && !blocked; i++) {
      const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))`);
      blocked = rows.length > 0;
    }
    expect(blocked).toBe(true);
    released.resolve();
    await removal;
    expect(await enabled).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const saved = await db.query.agent_configs.findFirst({ where: config });
    expect(saved).toMatchObject({ is_enabled: false });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({});
  } finally {
    released.resolve();
    await Promise.allSettled([removal, enabled]);
    env.restore();
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installationId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});
