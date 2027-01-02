import { describe, expect, test } from '@jest/globals';
import path from 'node:path';
import { ZodEnum } from 'zod';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import {
  apiRequestLogExporterProcedure,
  creditManagerProcedure,
  internalReadProxyProcedure,
  sessionViewerProcedure,
  superadminProcedure,
} from '@/lib/trpc/admin-procedures';
import { appShellProceduresRouter } from './app-shell-procedures-router';
import {
  ADMIN_AREA_POLICIES,
  TARGET_ID_FIELD_BY_ADMIN_PROCEDURE,
  actionClassForAdminProcedure,
  actionClassForRoute,
  derivedTargetForAdminProcedure,
  findPrivilegedInventoryEntry,
  organizationElevationWriteSites,
  privilegedGuardTiers,
  resolvesOwnStepUp,
  targetIdFieldForAdminProcedure,
  targetIdFromInput,
  targetKindForInputField,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';
import { isOperationStepUpClass } from '@kilocode/web-shared/lib/admin/step-up-policy';
import { adminMutationsMissingAuditSpec } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  ADMIN_ONLY_TRPC_NAMESPACES,
  ADMIN_ONLY_TRPC_PROCEDURES,
  isAdminEdgePath,
} from '@kilocode/web-shared/lib/admin/admin-network-policy';
import {
  SUPPORT_READ_ALLOWLIST,
  SUPPORT_WRITE_ALLOWLIST,
} from '@kilocode/web-shared/lib/admin/support-access';
import {
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
  organizationBillingMutationProcedure,
  organizationBillingProcedure,
  organizationMemberMutationProcedure,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  REPO_ROOT,
  BROAD_WILDCARDS,
  type ProcedureDef,
  parseSource,
  parseRepoFile,
  within,
  calleeName,
  defaultExportBody,
  isRouteParamsAwait,
  adminPageGuardProblem,
  dataCapableImport,
  adminApiHandlerProblems,
  accessKindsFor,
  discoverRESTRoutes,
  isPrivilegedRoute,
  discoverServerComponents,
  procedures,
  discoveredProcedures,
  adminProcedures,
  privilegedProcedures,
} from './privileged-inventory-test-helpers';

describe('privileged inventory covers discovered tRPC procedures', () => {
  test('the MCP issuer refuses all mounted staff-guarded paths', () => {
    const unblocked = privilegedProcedures
      .map(procedure => procedure.path)
      .filter(path => !isGuardedMcpTarget(path));
    expect(unblocked).toEqual([]);
  });

  test('every mounted admin area has a checked-in policy', () => {
    const areas = new Set(
      adminProcedures
        .filter(procedure => procedure.path.split('.').length > 2)
        .map(procedure => procedure.path.split('.')[1] as string)
    );
    const missing = [...areas].filter(area => !(area in ADMIN_AREA_POLICIES));
    expect(missing).toEqual([]);
  });

  test('every admin procedure carries the admin guard and a read/write entry', () => {
    const missing: string[] = [];
    const unguarded: string[] = [];

    for (const procedure of adminProcedures) {
      const access = procedure.type === 'mutation' ? 'write' : 'read';
      const entry = findPrivilegedInventoryEntry({
        surface: 'trpc',
        route: procedure.path,
        access,
      });
      if (!entry) missing.push(procedure.path);
      if (!procedure.tiers.includes('admin')) unguarded.push(procedure.path);
    }

    expect(missing).toEqual([]);
    expect(unguarded).toEqual([]);
  });

  test('every guarded procedure outside admin.* has an explicit entry', () => {
    const problems: string[] = [];

    for (const procedure of privilegedProcedures) {
      const access = procedure.type === 'mutation' ? 'write' : 'read';
      const entry = findPrivilegedInventoryEntry({
        surface: 'trpc',
        route: procedure.path,
        access,
      });
      if (!entry) {
        problems.push(`${procedure.path} (no entry)`);
        continue;
      }
      if (!procedure.path.startsWith('admin.') && BROAD_WILDCARDS.has(entry.route)) {
        problems.push(`${procedure.path} (swallowed by ${entry.route})`);
      }
    }

    expect(problems).toEqual([]);
  });

  test('specialized guard middlewares are recognized on real procedures', () => {
    const tiers = new Set(privilegedProcedures.flatMap(procedure => procedure.tiers));

    expect(tiers).toEqual(
      new Set([
        'admin',
        'superadmin',
        'credit_manager',
        'session_viewer',
        'api_request_log_exporter',
        'internal_read_proxy_user',
      ])
    );
  });

  test('each exported specialized admin procedure carries its admin guard and tier tag', () => {
    const expected = [
      ['credit_manager', creditManagerProcedure],
      ['superadmin', superadminProcedure],
      ['session_viewer', sessionViewerProcedure],
      ['api_request_log_exporter', apiRequestLogExporterProcedure],
      ['internal_read_proxy_user', internalReadProxyProcedure],
    ] as const;

    for (const [tier, procedure] of expected) {
      const middlewares = procedure._def.middlewares as unknown[];
      expect(privilegedGuardTiers(middlewares)).toEqual(['admin', tier]);
    }
  });

  test('the guarded procedure list is reviewed as a snapshot', () => {
    const covered = privilegedProcedures
      .map(procedure => {
        const access = procedure.type === 'mutation' ? 'write' : 'read';
        const entry = findPrivilegedInventoryEntry({
          surface: 'trpc',
          route: procedure.path,
          access,
        });
        return `${procedure.path} ${procedure.type} [${[...procedure.tiers].sort().join(',')}] -> ${entry?.id ?? 'NONE'}`;
      })
      .sort();

    expect(covered).toMatchSnapshot('guarded-trpc-procedures');
  });

  test('every procedure the admin edge rule matches carries the admin guard', () => {
    const unguarded = discoveredProcedures
      .filter(procedure => isAdminEdgePath(`/api/trpc/${procedure.path}`))
      .filter(procedure => !procedure.tiers.includes('admin'))
      .map(procedure => procedure.path);

    expect(unguarded).toEqual([]);
  });

  test('every admin procedure is refused at the edge off-network, except reviewed ones', () => {
    // An admin procedure the edge does not match still meets the in-app
    // network check; listing one here only gives up the edge layer for it.
    const edgeExclusions: Record<string, string> = {
      'stepUp.getStatus':
        'StepUpProvider mounts app-wide and, for a signed-in admin with step-up enabled, polls it ' +
        "on every page beside the page's own procedures, so an edge match would refuse whole " +
        'batches on normal pages',
    };
    const adminPaths = new Set(
      discoveredProcedures
        .filter(procedure => procedure.tiers.includes('admin'))
        .map(procedure => procedure.path)
    );

    const uncovered = [...adminPaths].filter(
      path => !(path in edgeExclusions) && !isAdminEdgePath(`/api/trpc/${path}`)
    );
    const staleExclusions = Object.keys(edgeExclusions).filter(
      path => !adminPaths.has(path) || isAdminEdgePath(`/api/trpc/${path}`)
    );

    expect(uncovered).toEqual([]);
    expect(staleExclusions).toEqual([]);
  });

  test('the app-shell router mounts only reviewed admin procedures', () => {
    // `/app-shell/api/trpc` is outside the admin edge rule, which must not
    // match it: the shell batches org owners' calls, so an edge match would
    // refuse whole batches for non-admins. Admin procedures mounted there rely
    // on the in-app network check alone.
    const appShellAdminExceptions: Record<string, string> = {};
    const appShellProcedures = appShellProceduresRouter._def.procedures as Record<
      string,
      ProcedureDef
    >;
    const appShellAdminPaths = Object.entries(appShellProcedures)
      .filter(([, def]) => privilegedGuardTiers(def?._def?.middlewares ?? []).includes('admin'))
      .map(([procedurePath]) => procedurePath);

    expect(appShellAdminPaths.sort()).toEqual(Object.keys(appShellAdminExceptions).sort());
    // No app-shell path, alone or batched with another, may meet the edge rule.
    const appShellPaths = Object.keys(appShellProcedures);
    expect(
      [...appShellPaths, appShellPaths.join(',')].filter(procedurePath =>
        isAdminEdgePath(`/app-shell/api/trpc/${procedurePath}`)
      )
    ).toEqual([]);
  });

  test('every staff-reachable organization mutation is audited by its builder', () => {
    // Identified by the guard that admits staff, not by a marker on the
    // builder, and checked against the guard's own body, so removing the audit
    // call from any builder fails here.
    const staffGuards = new Set(
      [
        organizationMemberProcedure,
        organizationMemberMutationProcedure,
        organizationAdminProcedure,
        organizationAdminMutationProcedure,
        organizationBillingProcedure,
        organizationBillingMutationProcedure,
      ].map(builder => (builder as ProcedureDef)._def?.middlewares?.at(-1))
    );
    const candidates = discoveredProcedures.filter(
      procedure =>
        procedure.type === 'mutation' &&
        (procedure.def?._def?.middlewares ?? []).some(middleware => staffGuards.has(middleware))
    );
    const unaudited = candidates.flatMap(procedure => {
      const middlewares = procedure.def?._def?.middlewares ?? [];
      const guard = middlewares.find(middleware => staffGuards.has(middleware));
      if (!guard) return [`${procedure.path}: no staff-reaching guard`];
      if (!String(guard).includes('runOrganizationMutationAudit')) {
        return [`${procedure.path}: guard does not call runOrganizationMutationAudit`];
      }
      return [];
    });

    expect(candidates.length).toBeGreaterThan(0);
    expect(unaudited).toEqual([]);
  });

  test('the sensitive staff writes outside the organization builders record their own rows', () => {
    const routes = [
      'githubApps.cancelPendingInstallation',
      'codeIndexing.delete',
      'codeIndexing.deleteBeforeDate',
    ];
    expect(routes.filter(route => !(route in procedures))).toEqual([]);

    const resolvers = routes.map(route => String(procedures[route]?._def?.resolver ?? ''));
    expect(resolvers[0]).toContain('github_app.pending_installation.cancel');
    expect(resolvers[1]).toContain('deleteCodeIndexFiles');
    expect(resolvers[2]).toContain('code_index.delete_before_date');
  });

  test('every admin edge namespace and exact name still names mounted procedures', () => {
    const unusedNamespaces = ADMIN_ONLY_TRPC_NAMESPACES.filter(
      namespace => !discoveredProcedures.some(procedure => procedure.path.startsWith(namespace))
    );
    const unmountedProcedures = ADMIN_ONLY_TRPC_PROCEDURES.filter(name => !(name in procedures));

    expect(unusedNamespaces).toEqual([]);
    expect(unmountedProcedures).toEqual([]);
  });

  test('known non-admin elevation procedures are classified', () => {
    const routes = [
      'autoRoutingAnalytics.getDailySavings',
      'autoRoutingAnalytics.getSavings',
      'autoRoutingAnalytics.getSavingsBreakdown',
      'codeIndexing.search',
      'organizations.securityAgent.getAuditReport',
      'organizations.securityAgent.getAuditReportSummary',
      'organizations.securityAgent.listAuditReportFindingEvents',
    ];

    for (const route of routes) {
      expect(
        findPrivilegedInventoryEntry({ surface: 'trpc', route, access: 'read' })
      ).toBeDefined();
    }
  });

  test('each guard tier is one middleware, and specialized tiers run after the admin guard', () => {
    const middlewaresByTier = new Map<string, Set<unknown>>();
    const problems: string[] = [];

    for (const procedure of discoveredProcedures) {
      const middlewares = procedure.def?._def?.middlewares ?? [];
      const tiers = middlewares.map(middleware => privilegedGuardTiers([middleware])[0]);
      const adminIndex = tiers.indexOf('admin');
      tiers.forEach((tier, index) => {
        if (tier === undefined) return;
        const seen = middlewaresByTier.get(tier) ?? new Set<unknown>();
        seen.add(middlewares[index]);
        middlewaresByTier.set(tier, seen);
        if (tier !== 'admin' && (adminIndex === -1 || adminIndex > index)) {
          problems.push(`${procedure.path}: ${tier} without the admin guard before it`);
        }
      });
    }

    // A second middleware tagged with a tier would be a parallel guard.
    expect(
      [...middlewaresByTier].filter(([, seen]) => seen.size !== 1).map(([tier]) => tier)
    ).toEqual([]);
    expect(problems).toEqual([]);
  });

  test('admin-tier operations that reach the organization staff branch bind their proof to it', () => {
    // The shared organization admission reuses the admin guard's admission
    // only when its proof names the same organization; an unbound proof never
    // covers it. A resolver that calls one of these helpers therefore needs
    // the validated `organizationId` declared, or its own exact resolver mode.
    const helpers =
      /\b(?:ensureOrganizationAccess|ensureOrganizationAccessAndFetchOrg|ensureMemberOrganizationAccess|resolveOrganizationAccess|requireOrganizationStaffAuthority|getAuthorizedOrgContext)\b/;
    const reaching = discoveredProcedures.filter(
      procedure =>
        procedure.tiers.includes('admin') &&
        isOperationStepUpClass(
          actionClassForAdminProcedure(procedure.path, procedure.type).actionClass
        ) &&
        helpers.test(String(procedure.def?._def?.resolver ?? ''))
    );
    const problems = reaching
      .filter(procedure => !resolvesOwnStepUp(procedure.path))
      .flatMap(procedure => {
        const field = targetIdFieldForAdminProcedure(procedure.path);
        const { targetKind } = actionClassForAdminProcedure(procedure.path, procedure.type);
        return field === 'organizationId' && targetKind === 'organization'
          ? []
          : [`${procedure.path}: field ${field ?? 'none'}, target ${targetKind}`];
      });

    // The resolver source is visible, so the scan is not vacuous.
    expect(reaching.map(procedure => procedure.path)).toContain(
      'organizations.sso.generateAdminPortalLink'
    );
    expect(problems).toEqual([]);
  });

  test('every declared target field is a validated input the resolver receives unchanged', () => {
    const sample = '00000000-0000-4000-8000-000000000000';
    // Non-UUID target fields: `kid` uses `uts-token-...`, `userProfileId` uses `uprof_...`, and `admin.internalBotUsers.remove` uses `bot-internal-<slug>`.
    const sampleFor = (route: string, field: string) => {
      if (field === 'kid') return `uts-token-00-${'A'.repeat(43)}`;
      if (field === 'userProfileId') return 'uprof_011CZkZCu8hGbp5mYRQgUmz9';
      if (route === 'admin.internalBotUsers.remove' && field === 'userId') {
        return 'bot-internal-sample';
      }
      return sample;
    };
    type FieldSchema = { safeParse: (value: unknown) => { success: boolean; data?: unknown } };
    const problems: string[] = [];

    for (const [route, field] of Object.entries(TARGET_ID_FIELD_BY_ADMIN_PROCEDURE)) {
      if (field === null) continue;
      const schemas = (procedures[route]?._def?.inputs ?? []).flatMap(input => {
        const schema = (input as { shape?: Record<string, FieldSchema | undefined> }).shape?.[
          field
        ];
        return schema ? [schema] : [];
      });
      if (schemas.length === 0) {
        problems.push(`${route}: no validated ${field} input`);
        continue;
      }
      for (const schema of schemas) {
        for (const candidate of schema instanceof ZodEnum
          ? schema.options
          : [sampleFor(route, field)]) {
          const parsed = schema.safeParse(candidate);
          if (!parsed.success || parsed.data !== candidate) {
            problems.push(`${route}: ${field} transforms its value`);
          }
        }
      }
    }

    expect(problems).toEqual([]);
  });
});

describe('privileged inventory covers discovered route handlers', () => {
  test('every /admin/api route is classified for each exported method', () => {
    const problems: string[] = [];

    for (const discovered of discoverRESTRoutes()) {
      if (!discovered.route.startsWith('/admin/api/')) continue;
      for (const access of accessKindsFor(discovered.methods)) {
        if (
          !findPrivilegedInventoryEntry({
            surface: 'rest',
            route: discovered.route,
            access,
          })
        ) {
          problems.push(`${discovered.route} ${access}`);
        }
      }
    }

    expect(problems).toEqual([]);
  });

  test('every route handler with an explicit admin or org-context guard is classified', () => {
    const problems: string[] = [];

    for (const discovered of discoverRESTRoutes()) {
      if (!isPrivilegedRoute(discovered)) continue;
      for (const access of accessKindsFor(discovered.methods)) {
        if (
          !findPrivilegedInventoryEntry({
            surface: 'rest',
            route: discovered.route,
            access,
          })
        ) {
          problems.push(
            `${discovered.route} ${access} (${path.relative(REPO_ROOT, discovered.file)})`
          );
        }
      }
    }

    expect(problems).toEqual([]);
  });

  test('the privileged route-to-entry mapping is reviewed as a snapshot', () => {
    const mapping = discoverRESTRoutes()
      .filter(isPrivilegedRoute)
      .flatMap(discovered =>
        accessKindsFor(discovered.methods).map(access => {
          const entry = findPrivilegedInventoryEntry({
            surface: 'rest',
            route: discovered.route,
            access,
          });
          return `${discovered.route} ${access} -> ${entry?.id ?? 'NONE'}`;
        })
      )
      .sort();

    expect(mapping).toMatchSnapshot('privileged-rest-routes');
  });

  test('every /admin/api handler guards each exported method', () => {
    const adminTrpcPaths = new Set(
      discoveredProcedures
        .filter(procedure => procedure.tiers.includes('admin'))
        .map(procedure => procedure.path)
    );
    const problems = discoverRESTRoutes()
      .filter(discovered => discovered.route.startsWith('/admin/api/'))
      .flatMap(discovered =>
        adminApiHandlerProblems(
          parseRepoFile(path.relative(REPO_ROOT, discovered.file)),
          adminTrpcPaths
        ).map(problem => `${path.relative(REPO_ROOT, discovered.file)} ${problem}`)
      );

    expect(problems).toEqual([]);
  });

  test('every server-rendered admin page guards itself or renders a data-free shell', () => {
    // Next renders a layout and its page concurrently, so the admin layout's
    // guard does not stop a page's own server code. A page that reads data
    // awaits `requireAdminPage` first; any other page may only render client
    // components, which reach data through guarded tRPC or `/admin/api` calls.
    const problems: string[] = [];

    for (const component of discoverServerComponents()) {
      if (component.route !== '/admin' && !component.route.startsWith('/admin/')) continue;
      const relative = path.relative(REPO_ROOT, component.file);
      const file = parseRepoFile(relative);
      if (file.nodes.some(node => node.directive === 'use server'))
        problems.push(`${relative}: server action`);
      if (
        file.nodes.some(node =>
          ['requireAdminPage', 'getAdminServerComponentAuth', 'getUserFromAuth'].includes(
            calleeName(node) ?? ''
          )
        )
      ) {
        const problem = adminPageGuardProblem(file);
        if (problem) problems.push(`${relative}: ${problem}`);
        continue;
      }
      const body = defaultExportBody(file);
      const dataAwait = body
        ? file.nodes.some(
            node =>
              node.type === 'AwaitExpression' && within(node, body) && !isRouteParamsAwait(node)
          )
        : true;
      if (dataAwait) problems.push(`${relative}: awaits data without the admin page guard`);
      const capable = dataCapableImport(component.file);
      if (capable) problems.push(`${relative}: shell reaches data (${capable})`);
    }

    expect(problems).toEqual([]);
  });

  test('code-index routes class the personal staff branch; an organization request is classed at its admission', () => {
    expect(
      actionClassForRoute({ surface: 'rest', route: '/api/code-indexing/enabled', method: 'GET' })
    ).toEqual({
      actionClass: 'platform_read',
      inventoryId: 'rest.codeIndexing.enabled',
      targetKind: 'user',
    });
    expect(
      actionClassForRoute({
        surface: 'rest',
        route: '/api/code-indexing/upsert-by-file',
        method: 'PUT',
      })
    ).toEqual({
      actionClass: 'platform_write',
      inventoryId: 'rest.codeIndexing.upsertByFile',
      targetKind: 'user',
    });
    expect(
      actionClassForRoute({ surface: 'rest', route: '/api/code-indexing/delete', method: 'POST' })
    ).toEqual({
      actionClass: 'platform_write',
      inventoryId: 'rest.codeIndexing.delete',
      targetKind: 'user',
    });
    // Each entry serves only its route's method; retired siblings match none.
    for (const [route, access] of [
      ['/api/code-indexing/enabled', 'write'],
      ['/api/code-indexing/upsert-by-file', 'read'],
      ['/api/code-indexing/delete', 'read'],
      ['/api/code-indexing/search', 'write'],
      ['/api/code-indexing/manifest', 'read'],
    ] as const) {
      expect(findPrivilegedInventoryEntry({ surface: 'rest', route, access })).toBeUndefined();
    }
    // Mapping them adds no support allowlist entry and no edge rule.
    expect(
      [...SUPPORT_READ_ALLOWLIST, ...SUPPORT_WRITE_ALLOWLIST].filter(entry =>
        entry.key.startsWith('/api/code-indexing')
      )
    ).toEqual([]);
    expect(
      [
        '/api/code-indexing/enabled',
        '/api/code-indexing/upsert-by-file',
        '/api/code-indexing/delete',
      ].filter(route => isAdminEdgePath(route))
    ).toEqual([]);
  });

  test('a custom-router delete is classed by its own pathname and method, and stays audited', () => {
    // The staff admission classes the request it sees; the concrete delete
    // pathname and method resolve to an organization support write.
    for (const route of [
      '/api/auto-routing/custom-routers/organization/team',
      '/api/auto-routing/custom-routers/organization/team/client-entries',
    ]) {
      expect(actionClassForRoute({ surface: 'rest', route, method: 'DELETE' })).toEqual({
        actionClass: 'support_write',
        inventoryId: 'rest.autoRouting',
        targetKind: 'organization',
      });
      expect(isAdminEdgePath(route)).toBe(false);
    }
    expect(
      actionClassForRoute({
        surface: 'rest',
        route: '/api/auto-routing/custom-routers/organization/team',
        method: 'GET',
      }).actionClass
    ).toBe('support_read');
    // Each write keeps its own recorded action; the delete and the
    // client-entry removal stay distinct.
    expect(
      organizationElevationWriteSites
        .filter(site => site.route.startsWith('/api/auto-routing/custom-routers'))
        .map(site => [
          site.route,
          site.method,
          site.audit.kind === 'recorded' ? site.audit.actions : site.audit.reason,
        ])
    ).toEqual([
      ['/api/auto-routing/custom-routers', 'POST', ['organization.custom_router.create']],
      [
        '/api/auto-routing/custom-routers/[scope]/[slug]',
        'PATCH',
        ['organization.custom_router.update'],
      ],
      [
        '/api/auto-routing/custom-routers/[scope]/[slug]',
        'DELETE',
        ['organization.custom_router.delete'],
      ],
      [
        '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries',
        'POST',
        ['organization.custom_router.client_entry.register'],
      ],
      [
        '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries',
        'DELETE',
        ['organization.custom_router.client_entry.remove'],
      ],
    ]);
  });

  test('wildcards stop at path-segment boundaries', () => {
    expect(
      findPrivilegedInventoryEntry({ surface: 'rest', route: '/organizationsX', access: 'read' })
    ).toBeUndefined();
    expect(
      findPrivilegedInventoryEntry({
        surface: 'rest',
        route: '/api/organizations/00000000-0000-0000-0000-000000000000/user-tokens',
        access: 'write',
      })?.id
    ).toBe('rest.organizationTokens');
  });

  test('admin and organization server components are classified', () => {
    const missing: string[] = [];

    for (const component of discoverServerComponents()) {
      if (
        !findPrivilegedInventoryEntry({
          surface: 'server-component',
          route: component.route,
          access: 'read',
        })
      ) {
        missing.push(component.route);
      }
    }

    expect(missing).toEqual([]);
  });
});

describe('structural guard checks reject their known bypasses', () => {
  const page = (source: string) => adminPageGuardProblem(parseSource('page.tsx', source));
  const route = (source: string, adminPaths: ReadonlySet<string>) =>
    adminApiHandlerProblems(parseSource('route.ts', source), adminPaths);

  test('an admin page must await its guard first and return unless it admitted a user', () => {
    const guarded = [
      'export default async function Page({ params }) {',
      '  const access = await requireAdminPage();',
      '  if (!access.user) {',
      '    return <AdminStepUpGate requirement={access.stepUp} />;',
      '  }',
      '  const { id } = await params;',
      '  return <Detail row={await load(id)} />;',
      '}',
    ].join('\n');

    expect(page(guarded)).toBeNull();
    expect(
      page(guarded.replace('await requireAdminPage()', 'await getAdminServerComponentAuth()'))
    ).toBeNull();
    expect(
      page(guarded.replace('const access =', 'const rows = await load();\n  const access ='))
    ).toBe('the first awaited call is not the admin page guard');
    expect(page(guarded.replace(/ {2}if \(!access\.user\) \{\n.*\n {2}\}\n/, ''))).toBe(
      'the next statement does not refuse when the guard admitted no user'
    );
    expect(page(guarded.replace('return <AdminStepUpGate', 'void <AdminStepUpGate'))).toBe(
      'the refusal branch does not return'
    );
    expect(
      page(
        guarded.replace(
          'await requireAdminPage()',
          "await getUserFromAuth({ stepUpSurface: 'server-component' })"
        )
      )
    ).toBe('getUserFromAuth without adminOnly: true');
  });

  test('an /admin/api handler must keep adminOnly and return the refusal', () => {
    const adminPaths = new Set(['admin.enrichmentData.upsert']);
    const guarded = [
      'export async function GET() {',
      '  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });',
      '  if (authFailedResponse) return authFailedResponse;',
      '  return Response.json(await rows());',
      '}',
    ].join('\n');
    const forwarding = [
      'export async function PUT(request) {',
      '  return handleTRPCRequest(request, async caller => caller.admin.enrichmentData.upsert(body));',
      '}',
    ].join('\n');
    const audited = [
      "export const POST = auditedAdminRoute({ kind: 'handler', actions: ['user.bulk_block'] }, async request => {",
      '  const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: true });',
      '  if (authFailedResponse) return authFailedResponse;',
      '  return Response.json(await block(user, request));',
      '});',
    ].join('\n');
    const auditedForwarding = [
      "export const PUT = auditedAdminRoute({ kind: 'exempt', reason: 'tRPC records it' }, async request =>",
      '  handleTRPCRequest(request, async caller => caller.admin.enrichmentData.upsert(body))',
      ');',
    ].join('\n');

    expect(route(guarded, adminPaths)).toEqual([]);
    expect(route(forwarding, adminPaths)).toEqual([]);
    expect(route(audited, adminPaths)).toEqual([]);
    expect(route(auditedForwarding, adminPaths)).toEqual([]);
    expect(route(audited.replace('adminOnly: true', 'adminOnly: false'), adminPaths)).toEqual([
      'POST: getUserFromAuth without adminOnly: true',
    ]);
    expect(
      route(
        auditedForwarding.replace('caller.admin.enrichmentData.upsert', 'caller.user.getMe'),
        adminPaths
      )
    ).toEqual(['PUT: forwards to user.getMe']);
    expect(
      route(
        "export const POST = auditedAdminRoute({ kind: 'handler', actions: ['user.bulk_block'] }, handlePost);",
        adminPaths
      )
    ).toEqual(['POST: not a function declaration or an auditedAdminRoute handler']);
    expect(route(guarded.replace('adminOnly: true', 'adminOnly: false'), adminPaths)).toEqual([
      'GET: getUserFromAuth without adminOnly: true',
    ]);
    expect(
      route(
        guarded.replace('return authFailedResponse;', 'console.warn(authFailedResponse);'),
        adminPaths
      )
    ).toEqual(['GET: authFailedResponse is not returned']);
    expect(
      route(
        forwarding.replace('caller.admin.enrichmentData.upsert', 'caller.user.getMe'),
        adminPaths
      )
    ).toEqual(['PUT: forwards to user.getMe']);
    expect(
      route('export const GET = withAnything(async () => Response.json(await rows()));', adminPaths)
    ).toEqual(['GET: not a function declaration or an auditedAdminRoute handler']);
  });
});

describe('targetIdFromInput', () => {
  test('reads userId for admin.users.resetAPIKey', () => {
    const field = targetIdFieldForAdminProcedure('admin.users.resetAPIKey');
    expect(field).toBe('userId');
    expect(targetIdFromInput(field, { userId: 'user-1' })).toBe('user-1');
  });

  test('reads kilo_user_id for admin.users.addNote', () => {
    const field = targetIdFieldForAdminProcedure('admin.users.addNote');
    expect(field).toBe('kilo_user_id');
    expect(targetIdFromInput(field, { kilo_user_id: 'user-2' })).toBe('user-2');
  });

  test('reads note_id for admin.users.deleteNote and names it under no entity kind', () => {
    const field = targetIdFieldForAdminProcedure('admin.users.deleteNote');
    expect(field).toBe('note_id');
    expect(targetIdFromInput(field, { note_id: 'note-1' })).toBe('note-1');
    expect(targetKindForInputField('note_id')).toBe('none');
  });

  test('reads organizationId for admin.salesDemo.reset', () => {
    const field = targetIdFieldForAdminProcedure('admin.salesDemo.reset');
    expect(field).toBe('organizationId');
    expect(targetIdFromInput(field, { organizationId: 'org-1' })).toBe('org-1');
  });

  test('reads userId for an account-area procedure that is not listed', () => {
    const field = targetIdFieldForAdminProcedure('admin.users.updateBlockStatus');
    expect(field).toBe('userId');
    expect(targetIdFromInput(field, { userId: 'user-4' })).toBe('user-4');
  });

  test('records the kind the field names', () => {
    expect(targetKindForInputField('userId')).toBe('user');
    expect(targetKindForInputField('kilo_user_id')).toBe('user');
    expect(targetKindForInputField('organizationId')).toBe('organization');
  });

  test('refuses to guess a kind for a field it does not declare', () => {
    expect(() => targetKindForInputField('grantId')).toThrow(
      'No target kind is declared for input field grantId'
    );
    expect(() => targetKindForInputField('constructor')).toThrow();
  });

  test('names no field for procedures without a single target', () => {
    expect(targetIdFieldForAdminProcedure('admin.supportAccess.deny')).toBeNull();
    expect(targetIdFieldForAdminProcedure('admin.unknown.procedure')).toBeNull();
  });

  test('binds kilo_user_id when a body also carries userId', () => {
    const field = targetIdFieldForAdminProcedure('admin.users.addNote');
    expect(targetIdFromInput(field, { kilo_user_id: 'user-2', userId: 'user-9' })).toBe('user-2');
  });

  test('derives the emergency-issue target from organization and effective duration', () => {
    const derived = derivedTargetForAdminProcedure('admin.supportAccess.emergencyIssue');
    expect(derived?.kind).toBe('organization');
    // Omitted duration binds the write maximum, matching the resolver.
    expect(derived?.id({ organizationId: 'org-1' })).toBe('org-1/duration/900s');
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 300 })).toBe(
      'org-1/duration/300s'
    );
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 99999 })).toBe(
      'org-1/duration/900s'
    );
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 0 })).toBeNull();
    expect(targetIdFieldForAdminProcedure('admin.supportAccess.emergencyIssue')).toBeNull();
  });

  test('names no target for a body that carries an extra organizationId', () => {
    const field = targetIdFieldForAdminProcedure('admin.supportAccess.deny');
    expect(targetIdFromInput(field, { grantId: 'grant-1', organizationId: 'org-1' })).toBeNull();
  });

  test('returns null for a null field', () => {
    expect(targetIdFromInput(null, { organizationId: 'org-1' })).toBeNull();
  });

  test('returns null when the input names no such field', () => {
    expect(targetIdFromInput('userId', { organizationId: 'org-1' })).toBeNull();
  });

  test('returns null for an empty id', () => {
    expect(targetIdFromInput('userId', { userId: '' })).toBeNull();
  });

  test('returns null for an id longer than the client schema allows', () => {
    expect(targetIdFromInput('userId', { userId: 'u'.repeat(201) })).toBeNull();
    expect(targetIdFromInput('userId', { userId: 'u'.repeat(200) })).toBe('u'.repeat(200));
  });

  test('returns null for input that is not an object', () => {
    expect(targetIdFromInput('userId', 'user-1')).toBeNull();
    expect(targetIdFromInput('userId', null)).toBeNull();
    expect(targetIdFromInput('userId', undefined)).toBeNull();
  });

  test('reads a FormData body', () => {
    const body = new FormData();
    body.set('userId', 'user-3');
    expect(targetIdFromInput('userId', body)).toBe('user-3');
  });
});

describe('admin target id fields name mounted mutations', () => {
  test('every key of the map is a mounted mutation', () => {
    const problems: string[] = [];

    for (const [route, field] of Object.entries(TARGET_ID_FIELD_BY_ADMIN_PROCEDURE)) {
      const procedure = procedures[route];
      if (!procedure) {
        problems.push(`${route} (no procedure)`);
        continue;
      }
      if ((procedure._def?.type ?? 'query') !== 'mutation') {
        problems.push(`${route}: ${procedure._def?.type ?? 'query'}, expected mutation`);
      }
      if (field !== null && field.trim().length === 0) problems.push(`${route} (empty field)`);
      if (field !== null) {
        try {
          targetKindForInputField(field);
        } catch {
          problems.push(`${route}: ${field} has no target kind`);
        }
      }
    }

    expect(problems).toEqual([]);
  });
});

describe('admin mutations declare how they are audited', () => {
  test('every admin-guarded mutation carries valid adminAudit meta', () => {
    expect(adminMutationsMissingAuditSpec(procedures)).toEqual([]);
  });
});

describe('admin.secrets step-up classes', () => {
  test('approval decisions ride the session proof; other writes keep the operation proof', () => {
    expect(actionClassForAdminProcedure('admin.secrets.approvalChallenge', 'mutation')).toEqual({
      actionClass: 'platform_read',
      inventoryId: 'trpc.admin.secrets.approvalChallenge',
      targetKind: 'service',
    });
    expect(actionClassForAdminProcedure('admin.secrets.approve', 'mutation').actionClass).toBe(
      'platform_write'
    );
    expect(actionClassForAdminProcedure('admin.secrets.reject', 'mutation').actionClass).toBe(
      'platform_write'
    );
    expect(actionClassForAdminProcedure('admin.secrets.devRead', 'mutation').actionClass).toBe(
      'platform_write'
    );
    expect(actionClassForAdminProcedure('admin.secrets.devExport', 'mutation').actionClass).toBe(
      'platform_write'
    );
    for (const path of [
      'admin.secrets.devWrite',
      'admin.secrets.devDelete',
      'admin.secrets.submitRequest',
      'admin.secrets.executeWrite',
      'admin.secrets.executeDelete',
    ]) {
      expect(actionClassForAdminProcedure(path, 'mutation').actionClass).toBe('worker_admin');
    }
  });
});
