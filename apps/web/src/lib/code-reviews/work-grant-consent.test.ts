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
import { workGrantRuntimeKeys, workGrantRuntimeSchema } from '@kilocode/db/unattended-work-grants';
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
import { eq, inArray } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<typeof BrowserSession>('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'http://127.0.0.1:3000',
    client: { createWorkflowGrant: async () => ({ kind: 'ok', value: crypto.randomUUID() }) },
  }),
}));

function repository(id: number) {
  return { id, name: `repo-${id}`, full_name: `fixture/repo-${id}`, private: true };
}

it('enrolls the primary and secondary workflows from the transaction and keeps unrelated consent on a scope change', async () => {
  // Import the enrollment boundary after Jest replaces its browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const orgId = randomUUID();
  await db.insert(organizations).values({ id: orgId, name: 'Consent fixtures' });
  const owner = { type: 'org' as const, id: orgId };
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
  let retiredGrant: string | undefined;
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
    retiredGrant = retirement?.grant_id;
    const after = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(after[primaryTarget]).toEqual(expect.any(String));
    expect(after[primaryTarget]).not.toBe(before[primaryTarget]);
    expect(after[secondaryTarget]).toBe(before[secondaryTarget]);
    expect(retirement).toEqual({
      target: primaryTarget,
      grant_id: before[primaryTarget],
      authorizer_id: user.id,
    });
  } finally {
    env.restore();
    if (retiredGrant)
      await db
        .delete(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, retiredGrant));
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
      .where(eq(web_browser_authorities.binding_hash, initial.authority.binding_hash));
  }
});
