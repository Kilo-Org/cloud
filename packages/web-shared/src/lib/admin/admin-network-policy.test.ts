import { describe, expect, jest, test } from '@jest/globals';
import {
  ADMIN_EDGE_PATH_PATTERNS,
  ADMIN_ONLY_TRPC_NAMESPACES,
  ADMIN_ONLY_TRPC_PROCEDURES,
  adminNetworkFirewallRule,
  canonicalAdminPath,
  checkAdminAllowedNetworksForDeployment,
  classifyAdminEdgePath,
  isAdminEdgePath,
  isAdminEdgePrefix,
  normalizeClientAddress,
  parseAdminAllowedNetworks,
} from '@kilocode/web-shared/lib/admin/admin-network-policy';

describe('parseAdminAllowedNetworks', () => {
  test('parses IPv4 and IPv6 addresses and CIDR ranges', () => {
    expect(
      parseAdminAllowedNetworks('192.0.2.10,198.51.100.0/24,2001:db8::1,2001:db8:1::/48')
    ).toEqual({
      kind: 'valid',
      entries: [
        { family: 'ipv4', address: '192.0.2.10', prefix: null },
        { family: 'ipv4', address: '198.51.100.0', prefix: 24 },
        { family: 'ipv6', address: '2001:db8::1', prefix: null },
        { family: 'ipv6', address: '2001:db8:1::', prefix: 48 },
      ],
    });
  });

  test('trims whitespace around entries', () => {
    expect(parseAdminAllowedNetworks(' 192.0.2.10 ,\t203.0.113.0/24 ')).toEqual({
      kind: 'valid',
      entries: [
        { family: 'ipv4', address: '192.0.2.10', prefix: null },
        { family: 'ipv4', address: '203.0.113.0', prefix: 24 },
      ],
    });
  });

  test('reads an IPv4-mapped IPv6 entry as IPv4', () => {
    expect(parseAdminAllowedNetworks('::ffff:192.0.2.10,::ffff:198.51.100.0/120')).toEqual({
      kind: 'valid',
      entries: [
        { family: 'ipv4', address: '192.0.2.10', prefix: null },
        { family: 'ipv4', address: '198.51.100.0', prefix: 24 },
      ],
    });
  });

  test('accepts the break-glass ranges', () => {
    expect(parseAdminAllowedNetworks('0.0.0.0/0,::/0')).toMatchObject({ kind: 'valid' });
  });

  test.each([undefined, '', '   '])('treats %j as empty', value => {
    expect(parseAdminAllowedNetworks(value)).toEqual({ kind: 'empty' });
  });

  test.each([
    ['192.0.2.10,not-an-ip', 'entry 2'],
    ['192.0.2.10,', 'entry 2'],
    ['192.0.2.0/33', 'entry 1'],
    ['2001:db8::/129', 'entry 1'],
    ['192.0.2.0/-1', 'entry 1'],
    ['192.0.2.0/', 'entry 1'],
    ['192.0.2.256', 'entry 1'],
    ['::ffff:192.0.2.0/64', 'entry 1'],
  ])('rejects the whole value %j', (value, position) => {
    const parsed = parseAdminAllowedNetworks(value);
    expect(parsed.kind).toBe('invalid');
    expect(parsed.kind === 'invalid' && parsed.message).toContain(position);
  });

  test('never echoes an invalid entry', () => {
    const parsed = parseAdminAllowedNetworks('203.0.113.999');
    expect(parsed.kind === 'invalid' && parsed.message).not.toContain('203.0.113.999');
  });

  test.each([
    ['192.0.2.10/24', 'entry 1: host bits set'],
    ['203.0.113.0/24,2001:db8::1/64', 'entry 2: host bits set'],
    ['198.51.100.128/24', 'entry 1: host bits set'],
    ['2001:db8:0:1::/48', 'entry 1: host bits set'],
    ['::ffff:192.0.2.1/120', 'entry 1: host bits set'],
  ])('rejects %j because a range has host bits set', (value, message) => {
    const parsed = parseAdminAllowedNetworks(value);
    expect(parsed).toEqual({ kind: 'invalid', message });
  });

  test.each(['192.0.2.10/32', '198.51.100.128/25', '2001:db8::1/128', '2001:db8:0:1::/64'])(
    'accepts the network address %j',
    value => {
      expect(parseAdminAllowedNetworks(value).kind).toBe('valid');
    }
  );

  test('rejects an IPv6 zone index', () => {
    expect(parseAdminAllowedNetworks('fe80::1%eth0').kind).toBe('invalid');
  });
});

describe('checkAdminAllowedNetworksForDeployment', () => {
  test.each([
    ['a local build', {}],
    ['a CI build', { CI: 'true', NODE_ENV: 'production' }],
    ['a development vercel build', { VERCEL: '1', VERCEL_ENV: 'development' }],
    ['VERCEL_ENV without VERCEL', { VERCEL_ENV: 'production' }],
  ])('skips %s, even with no list', (_label, env) => {
    expect(checkAdminAllowedNetworksForDeployment(env)).toEqual({ kind: 'skipped' });
  });

  test.each(['production', 'preview'])('accepts a valid list on a %s deployment', vercelEnv => {
    expect(
      checkAdminAllowedNetworksForDeployment({
        VERCEL: '1',
        VERCEL_ENV: vercelEnv,
        ADMIN_ALLOWED_NETWORKS: '203.0.113.7,2001:db8::/32',
      })
    ).toEqual({ kind: 'valid' });
  });

  test.each([undefined, '', ' '])('refuses a deployment whose list is %j', networks => {
    expect(
      checkAdminAllowedNetworksForDeployment({
        VERCEL: '1',
        VERCEL_ENV: 'production',
        ADMIN_ALLOWED_NETWORKS: networks,
      })
    ).toEqual({
      kind: 'refused',
      message: expect.stringContaining('ADMIN_ALLOWED_NETWORKS is unset or empty'),
    });
  });

  test('refuses an invalid list by entry position, without echoing any entry', () => {
    const check = checkAdminAllowedNetworksForDeployment({
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      ADMIN_ALLOWED_NETWORKS: '203.0.113.7,192.0.2.10/24,not-an-address',
    });

    expect(check).toEqual({
      kind: 'refused',
      message: expect.stringContaining(
        'entry 2: host bits set; entry 3: not an IP address or CIDR range'
      ),
    });
    const message = check.kind === 'refused' ? check.message : '';
    expect(message).not.toContain('203.0.113.7');
    expect(message).not.toContain('192.0.2.10');
    expect(message).not.toContain('not-an-address');
  });
});

describe('normalizeClientAddress', () => {
  test.each([
    ['192.0.2.10', { family: 'ipv4', address: '192.0.2.10' }],
    ['2001:db8::1', { family: 'ipv6', address: '2001:db8::1' }],
    ['::ffff:192.0.2.10', { family: 'ipv4', address: '192.0.2.10' }],
    ['::FFFF:c000:20a', { family: 'ipv4', address: '192.0.2.10' }],
    ['0:0:0:0:0:ffff:192.0.2.10', { family: 'ipv4', address: '192.0.2.10' }],
    ['0:0::ffff:192.0.2.10', { family: 'ipv4', address: '192.0.2.10' }],
    ['::0:ffff:c000:20a', { family: 'ipv4', address: '192.0.2.10' }],
    ['0::ffff:c000:020a', { family: 'ipv4', address: '192.0.2.10' }],
    ['::ffff:0:c000:20a', { family: 'ipv6', address: '::ffff:0:c000:20a' }],
    ['2001:db8::ffff:192.0.2.10', { family: 'ipv6', address: '2001:db8::ffff:192.0.2.10' }],
  ])('normalizes %s', (value, expected) => {
    expect(normalizeClientAddress(value)).toEqual(expected);
  });

  test.each(['', 'unknown', '192.0.2.10:443'])('rejects %j', value => {
    expect(normalizeClientAddress(value)).toBeNull();
  });
});

describe('admin edge path patterns', () => {
  test.each([
    '/admin',
    '/admin/',
    '/admin/users',
    '/admin/api/users',
    '/ADMIN/api/users',
    '/api/trpc/admin.users.list',
    '/api/trpc/user.getMe,admin.users.list',
    '/api/trpc/user.getMe%2Cadmin.users.list',
    '/api/trpc/user.getMe%2cadmin.users.list',
    '/api/trpc/organizations.admin.list',
    '/api/trpc/user.getMe,codeIndexing.admin.getSummaryStats',
    '/api/trpc/codingPlans.adminListSubscriptions',
    '/api/trpc/debug.unhandledError',
    '/api/trpc/organizations.updatePlan',
    '/api/trpc/organizations.list,organizations.seatPurchases',
    '/api/trpc/organizations.seatPurchases?batch=1&input=%7B%7D',
    '/api/trpc/organizations.sso.createConfig%2Corganizations.list',
    '/api/trpc/organizations.sso.deleteConfig',
    '/api/trpc/test.adminHello',
    '/api/trpc/Admin.users.list',
    '/api/trpc/organizations.updatePlan,user.getMe',
    '/api/trpc/organizations.updatePlan%2Cuser.getMe',
    '/api/trpc/user.getMe,organizations.sso.createConfig,organizations.list',
    '/api/trpc/organizations.sso.generateAdminPortalLink',
    '/api/trpc/organizations.sso.generateAdminPortalLink?batch=1&input=%7B%7D',
    '/api/trpc/organizations.sso.generateAdminPortalLink,user.getMe',
    '/api/trpc/organizations.sso.generateAdminPortalLink%2Cuser.getMe',
    '/api/trpc/organizations.reviewAgent.triggerBitbucketCodeReview?batch=1',
  ])('matches %s', pathname => {
    expect(isAdminEdgePath(pathname)).toBe(true);
  });

  test.each([
    '/administrator',
    '/admins',
    '/api/admin',
    '/api/trpc/user.getMe',
    '/api/trpc/user.getMe,cliSessionsV2.list',
    '/api/trpc/organizations.list',
    '/api/trpc/organizations.getById,organizations.members.list',
    '/api/trpc/codeIndexing.search',
    '/api/trpc/codingPlans.listPlans',
    '/api/trpc/stepUp.getStatus',
    '/api/trpc/stepUp.getStatus,user.getMe',
    '/api/trpc/organizations.sso.getConfig',
    '/api/trpc/organizations.sso.generateAdminPortalLinkX',
    '/api/trpc/organizations.updatePlanDraft',
    '/api/trpc/organizations.updatePlanFoo',
    '/api/trpc/organizations.sso.createConfigX',
    '/api/trpc/user.getMe,organizations.sso.createConfigX',
    '/api/trpc/organizations.seatPurchasesSummary,user.getMe',
    '/api/trpc/user.getMe?input=organizations.updatePlan',
    '/api/trpc/organizations.reviewAgent.getBitbucketReadiness,organizations.reviewAgent.getReviewConfig',
    '/api/trpc/user.admin',
    '/app-shell/api/trpc/admin.x',
    '/api/trpc-mobile/admin.users.list',
    '/api/trpc/cliSessionsV2.list?batch=1&input=%7B%22repo%22%3A%22x-admin.git%22%7D',
    '/api/trpc/user.getMe?batch=1&input=a,admin.b',
    '/api/trpc/user.getMe?batch=1&input=a%2Cadmin.b',
  ])('does not match %s', pathname => {
    expect(isAdminEdgePath(pathname)).toBe(false);
  });
});

describe('ADMIN_ONLY_TRPC_PROCEDURES', () => {
  test.each(ADMIN_ONLY_TRPC_PROCEDURES)(
    'matches the canonical admin-only procedure %s on the edge',
    procedure => {
      const pathname = `/api/trpc/${procedure}`;
      expect(isAdminEdgePath(pathname)).toBe(true);
      expect(
        ADMIN_EDGE_PATH_PATTERNS.some(pattern => new RegExp(pattern, 'i').test(pathname))
      ).toBe(true);
    }
  );

  test('keeps the canonical procedure registry complete', () => {
    expect(ADMIN_ONLY_TRPC_PROCEDURES).toEqual([
      'organizations.reviewAgent.triggerBitbucketCodeReview',
      'organizations.seatPurchases',
      'organizations.sso.addSsoDomain',
      'organizations.sso.createConfig',
      'organizations.sso.deleteConfig',
      'organizations.sso.generateAdminPortalLink',
      'organizations.sso.removeSsoDomain',
      'organizations.updatePlan',
      'organizations.updateSeatsRequired',
      'test.adminHello',
    ]);
  });

  test('does not expose step-up status to the edge policy', () => {
    expect(ADMIN_ONLY_TRPC_PROCEDURES).not.toContain('stepUp.getStatus');
    expect(isAdminEdgePath('/api/trpc/stepUp.getStatus')).toBe(false);
  });

  test('covers every non-namespace procedure name from the shared registry', () => {
    const names = ADMIN_ONLY_TRPC_PROCEDURES.filter(
      procedure => !ADMIN_ONLY_TRPC_NAMESPACES.some(namespace => procedure.startsWith(namespace))
    );
    expect(names.length).toBeGreaterThan(0);
    for (const procedure of names) {
      expect(isAdminEdgePath(`/api/trpc/${procedure}`)).toBe(true);
    }
  });
});

describe('adminNetworkFirewallRule', () => {
  test('denies each admin path pattern outside the normalized list', () => {
    const parsed = parseAdminAllowedNetworks('203.0.113.7, 2001:db8::/32,::ffff:192.0.2.1');
    if (parsed.kind !== 'valid') throw new Error('fixture must parse');

    const ipCondition = {
      type: 'ip_address',
      op: 'ninc',
      value: ['203.0.113.7', '2001:db8::/32', '192.0.2.1'],
    };
    expect(adminNetworkFirewallRule(parsed.entries)).toEqual({
      name: 'Admin network allowlist',
      description: 'Deny admin paths outside ADMIN_ALLOWED_NETWORKS',
      active: true,
      conditionGroup: ADMIN_EDGE_PATH_PATTERNS.map(pattern => ({
        conditions: [{ type: 'path', op: 're', value: pattern }, ipCondition],
      })),
      action: { mitigate: { action: 'deny' } },
    });
  });
});

describe('canonicalAdminPath', () => {
  test.each([
    ['/%61dmin/api/users', '/admin/api/users'],
    ['/%2561dmin/api/users', '/admin/api/users'],
    ['/%2Fadmin', '/admin'],
    ['/admin%2E', '/admin.'],
    [String.raw`\admin\users`, '/admin/users'],
  ])('decodes %s to %s', (raw, decoded) => {
    expect(canonicalAdminPath(raw)).toEqual({
      kind: 'canonical',
      pathname: decoded,
      encoded: true,
    });
  });

  test('reports a plain path as unencoded', () => {
    expect(canonicalAdminPath('/admin/users')).toEqual({
      kind: 'canonical',
      pathname: '/admin/users',
      encoded: false,
    });
  });

  test.each([
    '/admin/users/oauth%2Fgoogle%3A123',
    '/admin/users/oauth%2fgithub%3a456/webhooks/trigger-1',
    '/admin/api/users/oauth%2Fgitlab%3Aabc123/kill-balance-cache',
  ])('keeps the legacy OAuth ID in a single route segment for %s', pathname => {
    expect(canonicalAdminPath(pathname)).toMatchObject({ kind: 'canonical', pathname });
  });

  test.each(['/%ZZadmin', '/admin/%4', '/admin/%'])('refuses the malformed path %s', raw => {
    expect(canonicalAdminPath(raw)).toEqual({ kind: 'malformed' });
  });

  test('treats a decoded percent as a literal, not a new sequence', () => {
    expect(canonicalAdminPath('/admin%25')).toEqual({
      kind: 'canonical',
      pathname: '/admin%',
      encoded: true,
    });
  });

  test('stops at a speculative decode that fails instead of refusing the path', () => {
    // The wire decodes `%25FF` once to the literal `%FF`; only a second,
    // speculative round fails on it.
    expect(canonicalAdminPath('/api/scim/v2/Users/%25FF')).toEqual({
      kind: 'canonical',
      pathname: '/api/scim/v2/Users/%FF',
      encoded: true,
    });
  });
});

describe('isAdminEdgePrefix', () => {
  test.each([
    ['/%61dmin/api/users/%ZZ', true],
    ['//admin/api/users/%ZZ', true],
    ['/%2561dmin/users/%ZZ', true],
    ['/%61pi/trpc/admin.users.list%ZZ', true],
    ['/profile/%ZZ', false],
    ['/%61bout/%ZZ', false],
  ])('a malformed path %s names an admin prefix: %s', (pathname, expected) => {
    expect(isAdminEdgePrefix(pathname)).toBe(expected);
  });
});

describe('classifyAdminEdgePath', () => {
  test('plain non-admin paths classify without running a regex', () => {
    const regexTest = jest.spyOn(RegExp.prototype, 'test');
    let plain: ReturnType<typeof classifyAdminEdgePath>;
    let withQuery: ReturnType<typeof classifyAdminEdgePath>;
    let regexCalls: number;
    try {
      plain = classifyAdminEdgePath('/users/profile');
      withQuery = classifyAdminEdgePath('/api/users/profile?x=1');
      regexCalls = regexTest.mock.calls.length;
    } finally {
      regexTest.mockRestore();
    }
    expect(regexCalls).toBe(0);
    expect(plain).toEqual({ kind: 'other' });
    expect(withQuery).toEqual({ kind: 'other' });
  });

  test.each(['/admin', '/admin/users', '/ADMIN/api/users', '/api/trpc/admin.users.list'])(
    'matches %s as sent',
    raw => {
      expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'plain-admin' });
    }
  );

  test.each([
    '/%61dmin/api/users',
    '/%2561dmin/api/users',
    '/%2Fadmin',
    '/api/trpc/%61dmin.users.list',
    '/api/trpc/%61dmin.users.list%2F',
    // An encoded `?` is batch-member data: the later comma member is still an
    // admin procedure the guard must see.
    '/api/trpc/foo%3Fbar,%61dmin.users.list',
  ])('matches %s only after decoding', raw => {
    expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'encoded-admin' });
    expect(isAdminEdgePath(raw)).toBe(true);
  });

  test.each([
    '/administrator',
    '/admin%2E',
    '/users/profile',
    '/api/scim/v2/Users/%25FF',
    '/api/trpc/organizations.updatePlan%3Fbatch=1',
  ])('leaves %s alone', raw => {
    expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'other' });
    expect(isAdminEdgePath(raw)).toBe(false);
  });

  test('strips a wire query before decoding and keeps later batch members', () => {
    expect(classifyAdminEdgePath('/api/trpc/organizations.updatePlan?batch=1')).toEqual({
      kind: 'plain-admin',
    });
    expect(classifyAdminEdgePath('/api/trpc/foo%3Fbar,admin.users.list')).toEqual({
      kind: 'plain-admin',
    });
  });

  test.each(['/api/trpc/admin.users.list/', '/api/trpc/organizations.updatePlan/'])(
    'matches the trailing-slash form %s as sent',
    raw => {
      expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'plain-admin' });
      expect(isAdminEdgePath(raw)).toBe(true);
    }
  );

  test.each(['/api/trpc/user.getMe%2Cadmin.users.list', '/api/trpc/user.getMe%2cadmin.users.list'])(
    'matches the encoded batch separator %s as sent',
    raw => {
      // A `%2C` batch already carries the encoded separator the firewall
      // pattern matches, so it is not an evasion and the proxy lets it reach
      // the app guard.
      expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'plain-admin' });
    }
  );

  test.each([
    '/admin//api/users',
    '/admin/api/%2e%2e/users',
    '/admin/api/..%2fusers',
    '/admin/users/other%2Fgoogle%3A123',
    '/admin/users/oauth%2Fgoogle%3A123%2Fusage',
    '/admin/users/oauth%2Fgoogle%3A123/%2e%2e',
    '/admin/api/users/oauth%2Fgithub%3A456/dev%2Finsert-usage-record',
    '/admin/organizations/oauth%2Fgoogle%3A123',
    '/admin\\api\\users',
    '/api/trpc/admin.users.list%2fextra',
  ])('refuses the separator-altering spelling %s under a plain admin prefix', raw => {
    expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'encoded-admin' });
  });

  test.each(['/%ZZadmin', '/admin/%4'])('refuses the malformed path %s', raw => {
    expect(classifyAdminEdgePath(raw)).toEqual({ kind: 'malformed' });
    expect(isAdminEdgePath(raw)).toBe(false);
  });
});
