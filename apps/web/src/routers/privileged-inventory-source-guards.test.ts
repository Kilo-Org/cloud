import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADMIN_STEP_UP_SELF_GUARDED_ROUTES,
  findPrivilegedInventoryEntry,
  internalElevationSites,
  resolvesOwnStepUp,
  type StaffRoleRead,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';
import {
  REPO_ROOT,
  walkFiles,
  readRepoFile,
  type AstNode,
  parseSource,
  roleReferences,
  referenceSnippet,
  innermostBlock,
  awaitsGuard,
  isNegated,
  predicateCallProblems,
  reachesGuard,
  grantScope,
  throughProblems,
  serverSourceFiles,
  roleReadsIn,
  filesCalling,
  procedures,
  multisetDifference,
} from './privileged-inventory-test-helpers';

describe('privileged inventory covers every staff role reference', () => {
  const files = serverSourceFiles();

  test('the scanner sees each reference form and skips text, types and object keys', () => {
    const source = [
      'const url = "https://github.com/example/repo"; const a = user.is_admin;',
      'const quoted = "ctx.user.is_admin";',
      '// user.is_admin in a line comment',
      '/* tenant.is_admin in a block comment */',
      'const record = { is_admin: false, isAdmin: true };',
      'type Render = { render: ({ isGlobalAdmin }: Props) => void };',
      'type T = Pick<User, "is_admin">;',
      'const b = token?.isAdmin;',
      "const c = row['is_admin'];",
      'const { is_admin } = user;',
      'const { is_admin: staff, id } = user;',
      'const render = ({ organization, isGlobalAdmin }) => organization;',
      'const label = `${user.isKiloAdmin ? "staff" : "member"}`;',
      'const text = `user.is_admin is ${"masked"}`;',
      'function f({ isAdmin }) { return isAdmin; }',
      'call({ isAdmin });',
      'if (!ctx.user.is_admin ||',
      '    blocked) {',
      '  refuse();',
      '}',
    ].join('\n');
    const file = parseSource('case.ts', source);

    expect(roleReferences(file).map(reference => referenceSnippet(file, reference))).toEqual([
      'a=user.is_admin',
      'b=token?.isAdmin',
      "c=row['is_admin']",
      '{is_admin}',
      '{is_admin:staff,id}',
      '{organization,isGlobalAdmin}',
      'user.isKiloAdmin?"staff":"member"',
      '{isAdmin}',
      'if(!ctx.user.is_admin||blocked)',
    ]);
  });

  test('formatting does not change a reviewed snippet, code changes do', () => {
    const snippet = (source: string) => {
      const file = parseSource('case.ts', source);
      return roleReferences(file).map(reference => referenceSnippet(file, reference));
    };
    const compact = 'const tier = { kind: user.is_admin ? adminTierFor(user) : null };';

    expect(
      snippet('const tier = {\n  kind: user.is_admin\n    ? adminTierFor(user)\n    : null,\n};')
    ).toEqual(snippet(compact));
    expect(
      snippet('const tier = { kind: user.is_admin ? adminTierFor(user) : everything };')
    ).not.toEqual(snippet(compact));
  });

  test('the sidebar prefetch staff check is classified as a refusing prefilter', () => {
    const site = internalElevationSites.find(
      entry => entry.file === 'apps/web/src/routers/sidebar-prefetch-access.ts'
    );

    expect(site?.reads).toEqual([{ snippet: 'return!ctx.user.is_admin;', use: 'prefilter' }]);
  });

  test('the shared admin filter is classified as a guard', () => {
    const site = internalElevationSites.find(
      entry => entry.file === 'apps/web/src/lib/admin/admin-permissions.ts'
    );

    expect(site?.reads).toContainEqual({
      snippet: 'currentUserHasPermission(kiloUserId,user=>user.is_admin,options)',
      use: 'guard',
    });
  });

  test('every staff role reference is classified by its reviewed snippet', () => {
    const sitesByFile = new Map<string, StaffRoleRead[]>();
    const problems: string[] = [];
    for (const site of internalElevationSites) {
      if (sitesByFile.has(site.file)) problems.push(`${site.file}: listed twice`);
      sitesByFile.set(site.file, [...site.reads]);
    }

    const referencing = new Set<string>();
    for (const file of files) {
      const scanned = roleReadsIn(file);
      const actual = scanned?.reads.map(read => referenceSnippet(scanned.file, read)) ?? [];
      if (actual.length === 0) continue;
      referencing.add(file);
      const reviewed = (sitesByFile.get(file) ?? []).map(read => read.snippet);
      for (const snippet of multisetDifference(actual, reviewed)) {
        problems.push(`${file}: unclassified ${JSON.stringify(snippet)}`);
      }
      for (const snippet of multisetDifference(reviewed, actual)) {
        problems.push(`${file}: stale ${JSON.stringify(snippet)}`);
      }
    }
    for (const file of sitesByFile.keys()) {
      if (!referencing.has(file)) problems.push(`${file}: listed, but no reference remains`);
    }

    expect(problems).toEqual([]);
  });

  test('blockBlacklistedDomains classifies its non-admin guard as target metadata', () => {
    const relativeFile = 'apps/web/src/lib/abuse/block-blacklisted-domains.ts';
    const scanned = roleReadsIn(relativeFile);
    if (!scanned) throw new Error(`${relativeFile}: no staff role reference found`);
    const site = internalElevationSites.find(
      candidate => candidate.id === 'internal.abuse.blockBlacklistedDomains'
    );
    if (!site) throw new Error('missing blockBlacklistedDomains inventory entry');
    expect(site.reads).toEqual(
      scanned.reads.map(read => ({
        snippet: referenceSnippet(scanned.file, read),
        use: 'target_metadata',
      }))
    );
  });

  test('every grant awaits its staff guard and every prefilter only refuses', () => {
    const problems: string[] = [];

    for (const site of internalElevationSites) {
      if (!fs.existsSync(path.join(REPO_ROOT, site.file))) continue;
      const scanned = roleReadsIn(site.file);
      if (!scanned) continue;
      const readsBySnippet = new Map<string, AstNode[]>();
      for (const read of scanned.reads) {
        const snippet = referenceSnippet(scanned.file, read);
        readsBySnippet.set(snippet, [...(readsBySnippet.get(snippet) ?? []), read]);
      }
      for (const reviewed of site.reads) {
        const read = readsBySnippet.get(reviewed.snippet)?.shift();
        if (!read) continue;
        const where = `${site.file}: ${JSON.stringify(reviewed.snippet)}`;
        if (reviewed.use === 'prefilter' && !isNegated(scanned.file, read)) {
          problems.push(`${where} is not negated`);
        }
        if (reviewed.use !== 'grant') continue;
        if (reviewed.via === undefined && reviewed.through !== undefined) {
          problems.push(
            ...throughProblems(site.file, scanned.file, read, reviewed.through, reviewed.guard).map(
              problem => `${where} ${problem}`
            )
          );
          continue;
        }
        if (reviewed.via === undefined) {
          if (!awaitsGuard(scanned.file, innermostBlock(scanned.file, read), reviewed.guard)) {
            problems.push(`${where} grants without an awaited ${reviewed.guard}`);
          }
          continue;
        }
        problems.push(...predicateCallProblems(files, reviewed.via, reviewed.guard));
      }
    }

    expect(problems).toEqual([]);
  });

  test('a grant fails once its guard is removed, unawaited or outside its block', () => {
    const guarded = [
      'async function list(ctx) {',
      '  if (ctx.user.is_admin && !isReadOnlyStaffRequest(ctx)) {',

      "    await requireStaffAuthority(ctx, { actionClass: 'support_read' });",
      '    return everything();',
      '  }',
      '  return own();',
      '}',
    ].join('\n');
    const removed = guarded.replace(/^.*requireStaffAuthority.*\n/m, '');
    const verdict = (source: string) => {
      const file = parseSource('case.ts', source);
      const [reference] = roleReferences(file);
      return reference
        ? awaitsGuard(file, innermostBlock(file, reference), 'requireStaffAuthority')
        : false;
    };

    expect(verdict(guarded)).toBe(true);
    expect(verdict(removed)).toBe(false);
    expect(
      verdict(guarded.replace('await requireStaffAuthority', 'void requireStaffAuthority'))
    ).toBe(false);
    expect(
      verdict(guarded.replace('await requireStaffAuthority', '// await requireStaffAuthority'))
    ).toBe(false);
    expect(
      verdict(`${removed}\nasync function other(ctx) { await requireStaffAuthority(ctx, {}); }`)
    ).toBe(false);
  });

  test('a grant through a helper needs the helper awaited in its own condition and reaching the guard', () => {
    const guard = 'requireOrganizationStaffAuthority';
    const helper = [
      'export async function check(ctx) { return (await inner(ctx)).role; }',
      `async function inner(ctx) { await ${guard}(ctx); return { role: 'owner' }; }`,
    ].join('\n');
    expect(reachesGuard(parseSource('helper.ts', helper), 'check', guard)).toBe(true);
    expect(
      reachesGuard(
        parseSource('helper.ts', helper.replace(`await ${guard}(ctx);`, '')),
        'check',
        guard
      )
    ).toBe(false);

    const site = [
      'async function owner(ctx) {',
      "  await check(ctx, ['admin']);",
      "  if (ctx.user.is_admin && (await check(ctx, ['owner'])) === 'owner') return;",
      '}',
    ].join('\n');
    const verdict = (source: string) => {
      const file = parseSource('case.ts', source);
      const [reference] = roleReferences(file);
      return reference ? awaitsGuard(file, grantScope(file, reference), 'check') : false;
    };
    expect(verdict(site)).toBe(true);
    // The block's other await of the helper does not cover the condition.
    expect(verdict(site.replace("(await check(ctx, ['owner'])) === 'owner'", 'true'))).toBe(false);
  });

  test('a prefilter fails once its negation is dropped', () => {
    const negated = (source: string) => {
      const file = parseSource('case.ts', source);
      const [reference] = roleReferences(file);
      return reference ? isNegated(file, reference) : false;
    };

    expect(negated('if (!ctx.user.is_admin) throw refusal;')).toBe(true);
    expect(negated('if (!org || !user?.is_admin || enabled) throw refusal;')).toBe(true);
    expect(negated('if (ctx.user.is_admin) throw refusal;')).toBe(false);
  });
});

describe('staff admission has exact entrypoints', () => {
  const files = serverSourceFiles();

  test('only the transport cores call the shared admission', () => {
    expect(filesCalling(files, 'admitStaff')).toEqual([
      'packages/web-shared/src/lib/trpc/init.ts',
      'packages/web-shared/src/lib/user/server.ts',
    ]);
  });

  test('only the step-up route uses the no-proof session bootstrap', () => {
    expect(filesCalling(files, 'getUserFromSessionForStepUp')).toEqual([
      'apps/web/src/app/api/auth/step-up/route.ts',
    ]);
  });

  test('only the guard modules tag guard tiers', () => {
    expect(filesCalling(files, 'markPrivilegedGuard')).toEqual([
      'apps/web/src/lib/trpc/admin-procedures.ts',
      'packages/web-shared/src/lib/trpc/init.ts',
    ]);
  });

  test('the no-proof modes are the status read, the step-up bootstrap and the listed resolvers', () => {
    const init = readRepoFile('packages/web-shared/src/lib/trpc/init.ts');
    const server = readRepoFile('packages/web-shared/src/lib/user/server.ts');
    const proofModes = (source: string) => source.match(/kind:\s*'(?:bootstrap|resolver)'/g) ?? [];

    expect(proofModes(init)).toEqual(["kind: 'bootstrap'", "kind: 'resolver'"]);
    expect(init).toContain("const STEP_UP_STATUS_PROCEDURE = 'stepUp.getStatus';");
    expect(init).toContain(
      "if (params.path === STEP_UP_STATUS_PROCEDURE) return { kind: 'bootstrap' };"
    );
    expect(init).toContain("if (resolvesOwnStepUp(params.path)) return { kind: 'resolver' };");
    expect(proofModes(server)).toEqual(["kind: 'bootstrap'"]);
    expect(
      server
        .slice(0, server.indexOf("kind: 'bootstrap'"))
        .match(/export async function \w+/g)
        ?.at(-1)
    ).toBe('export async function getUserFromSessionForStepUp');
  });
});

describe('admin procedures that resolve their own step-up', () => {
  const ROUTERS_ROOT = path.join(REPO_ROOT, 'apps/web/src/routers');

  function filesCallingSupportStepUp(): string[] {
    return walkFiles(ROUTERS_ROOT)
      .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .filter(file => fs.readFileSync(file, 'utf8').includes('supportStepUpPort.requireFresh('));
  }

  test('every listed route is a mounted mutation with an inventory entry', () => {
    const problems: string[] = [];

    for (const route of ADMIN_STEP_UP_SELF_GUARDED_ROUTES) {
      const procedure = procedures[route];
      if (!procedure) {
        problems.push(`${route} (no procedure)`);
        continue;
      }
      if ((procedure._def?.type ?? 'query') !== 'mutation') {
        problems.push(`${route} (not a mutation)`);
      }
      const entry = findPrivilegedInventoryEntry({ surface: 'trpc', route, access: 'write' });
      if (!entry) problems.push(`${route} (no inventory entry)`);
    }

    expect(problems).toEqual([]);
  });

  test('the exemption list covers the resolvers that guard themselves', () => {
    // A resolver that calls the support step-up port is skipped by the admin
    // middleware, so it must be listed. The count of those call sites and the
    // length of the list must agree, so a new self-guard forces a list update.
    const files = filesCallingSupportStepUp();
    expect(files.length).toBeGreaterThan(0);

    const callSites = files
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .match(/supportStepUpPort\.requireFresh\(/g);

    expect(callSites).toHaveLength(ADMIN_STEP_UP_SELF_GUARDED_ROUTES.length);
  });

  test('a listed route is not skipped when the switch is off', () => {
    // The exemption only removes the middleware read. The resolver's own port
    // keeps the write classes fail-closed, which its own suite proves.
    expect(resolvesOwnStepUp(ADMIN_STEP_UP_SELF_GUARDED_ROUTES[0]!)).toBe(true);
    expect(resolvesOwnStepUp('admin.users.update')).toBe(false);
  });
});
