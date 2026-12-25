import { describe, expect, test } from '@jest/globals';
import path from 'node:path';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import { appShellProceduresRouter } from './app-shell-procedures-router';
import {
  ADMIN_REST_WRITING_GET_ROUTES,
  actionClassForEntry,
  findPrivilegedInventoryEntry,
  organizationElevationWriteSites,
  privilegedGuardTiers,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';
import { isAuditedAdminRoute } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  SUPPORT_NEVER_KEYS,
  SUPPORT_READ_ALLOWLIST,
  SUPPORT_WRITE_ALLOWLIST,
} from '@kilocode/web-shared/lib/admin/support-access';
import {
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
  organizationBillingMemberMutationProcedure,
  organizationBillingMemberProcedure,
  organizationBillingMutationProcedure,
  organizationBillingProcedure,
  organizationMemberMutationProcedure,
  organizationMemberOnlyMutationProcedure,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  REPO_ROOT,
  APP_ROOT,
  type ProcedureDef,
  walkFiles,
  routePathFromAppFile,
  discoverRESTRoutes,
  elevatedWriteActionsReachableFrom,
  procedures,
} from './privileged-inventory-test-helpers';

describe('admin console route writes are audited', () => {
  test('every admin API write handler is built with auditedAdminRoute', async () => {
    const writingGets = new Set(ADMIN_REST_WRITING_GET_ROUTES);
    const unaudited: string[] = [];

    for (const file of walkFiles(path.join(APP_ROOT, 'admin/api'))) {
      if (path.basename(file) !== 'route.ts') continue;
      const route = routePathFromAppFile(file);
      // The route set is discovered from the file tree, so the specifier is runtime data.
      const routeModule: Record<string, unknown> = await import(file);
      const methods = ['POST', 'PUT', 'PATCH', 'DELETE'];
      if (writingGets.delete(route)) methods.push('GET');
      for (const method of methods) {
        const handler = routeModule[method];
        if (handler !== undefined && !isAuditedAdminRoute(handler)) {
          unaudited.push(`${route} ${method}`);
        }
      }
    }

    expect(unaudited).toEqual([]);
    // A writing GET that moved or was renamed must not drop out of the check.
    expect([...writingGets]).toEqual([]);
  }, 120_000);
});

describe('organization admin bypass write sites are audited', () => {
  const classified = new Set(
    organizationElevationWriteSites.map(site => `${site.route} ${site.method}`)
  );

  test('every route write behind an organization guard has an audit classification', () => {
    const unclassified: string[] = [];

    for (const discovered of discoverRESTRoutes()) {
      if (!discovered.organizationContext || discovered.route.startsWith('/admin/')) continue;
      for (const method of discovered.methods) {
        // GET is checked too: an OAuth callback writes on a GET.
        if (method === 'HEAD' || method === 'OPTIONS') continue;
        if (!classified.has(`${discovered.route} ${method}`)) {
          unclassified.push(
            `${discovered.route} ${method} (${path.relative(REPO_ROOT, discovered.file)})`
          );
        }
      }
    }

    expect(unclassified).toEqual([]);
  });

  test('every classified site is a mounted handler with recorded actions or a reason', () => {
    const mounted = new Map(
      discoverRESTRoutes().map(discovered => [discovered.route, discovered.methods])
    );
    const problems: string[] = [];

    for (const site of organizationElevationWriteSites) {
      if (!mounted.get(site.route)?.includes(site.method)) {
        problems.push(`${site.route} ${site.method}: no such route handler`);
      }
      if (site.audit.kind === 'skipped' && site.audit.reason.trim() === '') {
        problems.push(`${site.route} ${site.method}: skipped without a reason`);
      }
    }

    expect(problems).toEqual([]);
    expect(classified.size).toBe(organizationElevationWriteSites.length);
  });

  test('every recorded site reaches runElevatedOrganizationWrite with each action it lists', () => {
    const routeFiles = new Map(
      discoverRESTRoutes().map(discovered => [discovered.route, discovered.file])
    );
    // A route without a handler file is reported by the test above.
    const recorded = organizationElevationWriteSites.flatMap(site => {
      const file = routeFiles.get(site.route);
      return site.audit.kind === 'recorded' && file !== undefined
        ? [{ file, method: site.method, route: site.route, actions: site.audit.actions }]
        : [];
    });

    const reached = elevatedWriteActionsReachableFrom(recorded);

    const problems = recorded.flatMap((site, index) =>
      site.actions
        .filter(action => !reached[index]?.includes(action))
        .map(action => `${site.route} ${site.method}: never records ${action}`)
    );
    expect(recorded.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});

describe('support access allowlists agree with the privileged inventory', () => {
  const allowlist = [...SUPPORT_READ_ALLOWLIST, ...SUPPORT_WRITE_ALLOWLIST];

  test('every allowlist entry resolves to the matching inventory action class', () => {
    const problems: string[] = [];

    for (const entry of allowlist) {
      const access = entry.actionClass === 'support_write' ? 'write' : 'read';
      const inventory = findPrivilegedInventoryEntry({
        surface: entry.surface,
        route: entry.key,
        access,
      });
      if (!inventory) {
        problems.push(`${entry.surface} ${entry.key} (no inventory entry)`);
        continue;
      }
      const actionClass = actionClassForEntry(inventory, access);
      if (actionClass !== entry.actionClass) {
        problems.push(`${entry.key}: allowlist ${entry.actionClass}, inventory ${actionClass}`);
      }
    }

    expect(problems).toEqual([]);
  });

  test('every tRPC allowlist key is a real procedure of the matching type', () => {
    const problems: string[] = [];

    for (const entry of allowlist) {
      if (entry.surface !== 'trpc') continue;
      const procedure = procedures[entry.key];
      if (!procedure) {
        problems.push(`${entry.key} (no procedure)`);
        continue;
      }
      const expectedType = entry.actionClass === 'support_write' ? 'mutation' : 'query';
      const actualType = procedure._def?.type ?? 'query';
      if (actualType !== expectedType) {
        problems.push(`${entry.key}: ${actualType}, expected ${expectedType}`);
      }
    }

    expect(problems).toEqual([]);
  });

  test('the never list is disjoint from both allowlists', () => {
    const keys = new Set(allowlist.map(entry => entry.key));
    expect(SUPPORT_NEVER_KEYS.filter(key => keys.has(key))).toEqual([]);
  });
});

describe('support never-list keys resolve to real surfaces', () => {
  test('tRPC never keys are real procedures', () => {
    const missing = SUPPORT_NEVER_KEYS.filter(key => !key.startsWith('/') && !procedures[key]);
    expect(missing).toEqual([]);
  });

  test('every tRPC never key is guarded or denylisted for MCP catalog.invoke', () => {
    // A procedure sensitive enough to bar support access must never run
    // unguarded under a delegated MCP call: it is either behind the guarded
    // approval gate or withheld from the catalog entirely.
    const exposed = SUPPORT_NEVER_KEYS.filter(
      key => !key.startsWith('/') && !isGuardedMcpTarget(key) && !isDenylistedPath(key)
    );
    expect(exposed).toEqual([]);
  });

  test('path never keys are real app routes', () => {
    const routes = new Set(
      walkFiles(APP_ROOT).map(file => {
        const relative = path.relative(APP_ROOT, path.resolve(file));
        const segments = relative.split(path.sep).filter(segment => !/^\(.+\)$/.test(segment));
        return `/${segments.join('/')}`;
      })
    );
    const missing = SUPPORT_NEVER_KEYS.filter(
      key => key.startsWith('/') && !routes.has(`${key}/page.tsx`) && !routes.has(`${key}/route.ts`)
    );
    expect(missing).toEqual([]);
  });
});

describe('support never-list payment and credential procedures use real membership only', () => {
  // The payment, credential and connection subset of the never-list. The other
  // never-list keys (member changes, pending-installation cancel, deletes,
  // agent operations) keep their guarded legacy staff path on purpose.
  const MEMBERSHIP_ONLY_NEVER_PROCEDURES = [
    'organizations.autoTopUp.toggle',
    'organizations.autoTopUp.changePaymentMethod',
    'organizations.autoTopUp.updateAmount',
    'organizations.autoTopUp.updateThreshold',
    'organizations.autoTopUp.removePaymentMethod',
    'organizations.subscription.cancel',
    'organizations.subscription.updateSeatCount',
    'organizations.subscription.changeBillingCycle',
    'organizations.subscription.getCustomerPortalUrl',
    'organizations.subscription.getSubscriptionStripeUrl',
    'organizations.billingDetails.get',
    'organizations.billingDetails.updateCustomer',
    'organizations.billingDetails.addTaxId',
    'organizations.billingDetails.deleteTaxId',
    'organizations.kiloPass.createCheckout',
    'organizations.kiloPass.cancel',
    'organizations.bitbucket.connect',
    'organizations.bitbucket.replaceToken',
    'organizations.cloudAgentNext.createWorktreeChat',
    'organizations.reviewAgent.rotateGitLabWebhookSecret',
  ];
  // A builder's own guard is its last middleware; every procedure built on it
  // carries that same function.
  const membershipOnlyGuards = new Set(
    [
      organizationMemberOnlyMutationProcedure,
      organizationBillingMemberProcedure,
      organizationBillingMemberMutationProcedure,
    ].map(builder => (builder as ProcedureDef)._def?.middlewares?.at(-1))
  );
  const staffReachingGuards = new Set(
    [
      organizationMemberProcedure,
      organizationMemberMutationProcedure,
      organizationAdminProcedure,
      organizationAdminMutationProcedure,
      organizationBillingProcedure,
      organizationBillingMutationProcedure,
    ].map(builder => (builder as ProcedureDef)._def?.middlewares?.at(-1))
  );
  const staffHelpers =
    /\b(?:ensureOrganizationAccess|ensureOrganizationAccessAndFetchOrg|resolveOrganizationAccess|requireOrganizationStaffAuthority|requireStaffAuthority|getAuthorizedOrgContext|elevateViaKiloAdmin)\b/;

  test('the subset is on the never-list and the guard sets are distinct functions', () => {
    expect(
      MEMBERSHIP_ONLY_NEVER_PROCEDURES.filter(key => !SUPPORT_NEVER_KEYS.includes(key))
    ).toEqual([]);
    expect(membershipOnlyGuards.size).toBe(3);
    expect(staffReachingGuards.size).toBe(6);
    expect([...membershipOnlyGuards].filter(guard => staffReachingGuards.has(guard))).toEqual([]);
  });

  test('each procedure runs a membership-only guard and nothing that reaches the staff branch', () => {
    const problems = MEMBERSHIP_ONLY_NEVER_PROCEDURES.flatMap(key => {
      const def = procedures[key]?._def;
      if (!def) return [`${key}: not mounted`];
      const middlewares = def.middlewares ?? [];
      const found: string[] = [];
      if (!middlewares.some(middleware => membershipOnlyGuards.has(middleware))) {
        found.push(`${key}: no membership-only guard`);
      }
      if (middlewares.some(middleware => staffReachingGuards.has(middleware))) {
        found.push(`${key}: legacy organization guard with a staff branch`);
      }
      if (privilegedGuardTiers(middlewares).length > 0) found.push(`${key}: privileged guard tier`);
      for (const code of [...middlewares, def.resolver]) {
        if (staffHelpers.test(String(code ?? ''))) {
          found.push(`${key}: calls a staff-reaching helper`);
          break;
        }
      }
      return found;
    });

    expect(problems).toEqual([]);
  });

  // It stores an organization credential but has no builder guard: its
  // resolver checks real owner or billing-manager membership only when the
  // input names an organization, so pin it by its source. A personal connect
  // stays an ordinary call with no staff classification. The app shell mounts
  // the same procedure object.
  test('gitlab.connectWithPAT checks real membership on its organization branch only', () => {
    const key = 'gitlab.connectWithPAT';
    const def = procedures[key]?._def;
    const appShellProcedures = appShellProceduresRouter._def.procedures as Record<
      string,
      ProcedureDef
    >;
    const middlewares = def?.middlewares ?? [];
    const resolver = String(def?.resolver ?? '');

    expect(SUPPORT_NEVER_KEYS).toContain(key);
    expect(appShellProcedures[key]?._def).toBe(def);
    expect(resolver).toMatch(
      /if \(input\.organizationId\) \{\s*await \(?(?:0, )?[\w.]*ensureMemberOrganizationAccess\)?\(\s*ctx\.user,\s*input\.organizationId,\s*[\w.]*ORGANIZATION_BILLING_ROLES,?\s*\)/
    );
    expect(
      [...middlewares, def?.resolver].filter(code => staffHelpers.test(String(code ?? '')))
    ).toEqual([]);
    expect(middlewares.filter(middleware => staffReachingGuards.has(middleware))).toEqual([]);
    expect(privilegedGuardTiers(middlewares)).toEqual([]);
    expect(findPrivilegedInventoryEntry({ surface: 'trpc', route: key })).toBeUndefined();
  });

  // Credential issuers and stores with no builder guard: each resolver checks
  // real membership first, on its organization branch, before it reads, stores
  // or deletes the credential. A personal call stays ordinary. Each pattern
  // pins the opening statements of the compiled resolver, comments removed.
  const call = (name: string) => String.raw`await \(?(?:0, )?[\w.]*${name}\)?\(`;
  const member = (organizationId: string, roles: string) =>
    String.raw`${call('ensureMemberOrganizationAccess')}\s*ctx\.user,\s*${organizationId},\s*[\w.]*${roles},?\s*\)`;
  const optionalInputOrganization = String.raw`(?:input\?\.organizationId|input === null \|\| input === void 0 \? void 0 : input\.organizationId)`;
  const RESOLVER_BRANCH_NEVER_PROCEDURES: {
    key: string;
    opening: string;
    inventoryId: string | null;
  }[] = [
    {
      key: 'dolthub.getInstallationCredentials',
      opening: String.raw`if \(${optionalInputOrganization}\) \{\s*${member(String.raw`input\.organizationId`, 'ORGANIZATION_BILLING_ROLES')};?\s*\}\s*const owner = \(?(?:0, )?[\w.]*resolveOwner\)?\(ctx, ${optionalInputOrganization}\)`,
      inventoryId: null,
    },
    {
      key: 'byok.create',
      opening: String.raw`const \{\s*organizationId,\s*provider_id,\s*api_key\s*\} = input;\s*const organizationRole = organizationId \? ${member('organizationId', 'ORGANIZATION_BILLING_ROLES')} : null;`,
      inventoryId: null,
    },
    {
      key: 'byok.update',
      opening: String.raw`const \{\s*organizationId,\s*id,\s*api_key\s*\} = input;\s*const organizationRole = organizationId \? ${member('organizationId', 'ORGANIZATION_BILLING_ROLES')} : null;`,
      inventoryId: null,
    },
    {
      key: 'byok.delete',
      opening: String.raw`const \{\s*organizationId,\s*id\s*\} = input;\s*if \(organizationId\) \{\s*${member('organizationId', 'ORGANIZATION_BILLING_ROLES')};?\s*\}`,
      inventoryId: null,
    },
  ];

  test('each credential resolver checks real membership before it touches the credential', () => {
    const appShellProcedures = appShellProceduresRouter._def.procedures as Record<
      string,
      ProcedureDef
    >;
    const problems = RESOLVER_BRANCH_NEVER_PROCEDURES.flatMap(({ key, opening, inventoryId }) => {
      const def = procedures[key]?._def;
      if (!def) return [`${key}: not mounted`];
      const middlewares = def.middlewares ?? [];
      const resolver = String(def.resolver ?? '').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
      const found: string[] = [];
      if (!SUPPORT_NEVER_KEYS.includes(key)) found.push(`${key}: not on the never-list`);
      if (appShellProcedures[key]) found.push(`${key}: mounted on the app shell`);
      if (!new RegExp(String.raw`=>\s*\{\s*${opening}`).test(resolver)) {
        found.push(`${key}: does not open with the membership check`);
      }
      if ([...middlewares, def.resolver].some(code => staffHelpers.test(String(code ?? '')))) {
        found.push(`${key}: calls a staff-reaching helper`);
      }
      if (middlewares.some(middleware => staffReachingGuards.has(middleware))) {
        found.push(`${key}: legacy organization guard with a staff branch`);
      }
      if (privilegedGuardTiers(middlewares).length > 0) found.push(`${key}: privileged guard tier`);
      const entry = findPrivilegedInventoryEntry({ surface: 'trpc', route: key });
      if ((entry?.id ?? null) !== inventoryId) {
        found.push(`${key}: inventory entry ${entry?.id ?? 'none'}`);
      }
      return found;
    });

    expect(problems).toEqual([]);
  });

  test('a credential resolver pattern rejects a dropped or moved membership check', () => {
    const byokDelete = RESOLVER_BRANCH_NEVER_PROCEDURES.find(row => row.key === 'byok.delete');
    const pattern = new RegExp(String.raw`=>\s*\{\s*${byokDelete?.opening ?? '(?!)'}`);
    const guarded = [
      'async ({ input, ctx })=>{',
      '  const { organizationId, id } = input;',
      '  if (organizationId) {',
      '    await (0, _utils.ensureMemberOrganizationAccess)(ctx.user, organizationId, _organizations.ORGANIZATION_BILLING_ROLES);',
      '  }',
      '  const [existingKey] = await db.select();',
      '}',
    ].join('\n');

    expect(pattern.test(guarded)).toBe(true);
    expect(pattern.test(guarded.replace(/ {2}if \(organizationId\) \{\n.*\n {2}\}\n/, ''))).toBe(
      false
    );
    expect(
      pattern.test(guarded.replace('ORGANIZATION_BILLING_ROLES', 'ORGANIZATION_MEMBER_ROLES'))
    ).toBe(false);
    expect(
      pattern.test(
        guarded.replace(
          '  const { organizationId, id } = input;\n',
          '  const { organizationId, id } = input;\n  await deleteKey(id);\n'
        )
      )
    ).toBe(false);
  });
});
