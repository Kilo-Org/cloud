import { describe, expect, it } from 'vitest';

import { computeSignalFingerprint } from '@kilocode/app-shared/observability';

import {
  actorLoopApl,
  keySightingApl,
  readRefusals,
  refusalApl,
  releaseDeltaApl,
  requestPrelude,
  routeFailureApl,
} from './telemetry';

import {
  boundEvidence,
  boundMechanism,
  boundedRefusalSlug,
  detectNewRefusalReason,
  detectRepetitionLoop,
  detectZeroSuccess,
  evaluateNewRefusalReason,
  evaluateReleaseDelta,
  evaluateReleaseDeltaRoutes,
  evaluateRepetitionLoop,
  evaluateZeroSuccess,
  MAX_FINDINGS_PER_DETECTOR,
  MAX_MECHANISM_CHARS,
  newRefusalFingerprint,
  refusalIdentity,
  refusalKey,
  trpcProcedureFromRoute,
} from './detectors';
import {
  classifyNoise,
  expandTrpcBatch,
  FAILURE_STATUS_MIN,
  filterSignalRows,
  isFailureStatus,
  isNotFoundOrMethodNotAllowed,
  isSuccessStatus,
  MIXED_TRPC_BATCH_STATUS,
  normalizeRoute,
  NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES,
  servedKey,
  SignalEventRowSchema,
  SUCCESS_STATUS_MAX_EXCLUSIVE,
  SUCCESS_STATUS_MIN,
  type SignalEventRow,
} from './noise-filters';
import { createClosedEpisode } from './episode-machine';
import { buildWebhookPayload } from './runner';

const T0 = 1_700_000_000_000;

function segmentRoute(ch: string): string {
  return `${ch.repeat(20)}-${ch.repeat(20)}-${ch.repeat(20)}`;
}

function row(overrides: Partial<SignalEventRow> = {}): SignalEventRow {
  return {
    route: '/github/link',
    method: 'POST',
    status: 500,
    actorId: 'actor-1',
    timestampMs: T0,
    ...overrides,
  };
}

function rowsForActors(
  actors: string[],
  overrides: Partial<SignalEventRow> = {},
  perActor = 1
): SignalEventRow[] {
  return actors.flatMap((actorId, index) =>
    Array.from({ length: perActor }, (_, n) =>
      row({ actorId, timestampMs: T0 + index * 1000 + n, ...overrides })
    )
  );
}

describe('route normalization', () => {
  it('strips query strings and duplicates slashes', () => {
    expect(normalizeRoute('/github/link?code=abc&state=x')).toBe('/github/link');
    expect(normalizeRoute('//github//link/')).toBe('/github/link');
  });

  it('redacts UUID, numeric ID, opaque token, and email segments', () => {
    expect(normalizeRoute('/api/users/550e8400-e29b-41d4-a716-446655440000/sessions')).toBe(
      '/api/users/[id]/sessions'
    );
    expect(normalizeRoute('/api/orgs/12345/members')).toBe('/api/orgs/[id]/members');
    expect(normalizeRoute('/api/chat/tok_9f8e7d6c5b4a3210fedcba98/messages')).toBe(
      '/api/chat/[param]/messages'
    );
    expect(normalizeRoute('/invite/jane.doe@example.com/accept')).toBe('/invite/[email]/accept');
    expect(normalizeRoute('/invite/jane.doe%40example.com/accept')).toBe('/invite/[email]/accept');
    expect(normalizeRoute('/api/users/550e8400-e29b-41d4-a716-44665544000%30/sessions')).toBe(
      '/api/users/[id]/sessions'
    );
    expect(normalizeRoute('/api/orgs/%31%32%33%34%35/members')).toBe('/api/orgs/[id]/members');
    // Static and version segments pass through unchanged.
    expect(normalizeRoute('/v1/chat/completions')).toBe('/v1/chat/completions');
    expect(normalizeRoute('/api/trpc/auth.signIn')).toBe('/api/trpc/auth.signIn');
  });

  it('replaces every non-allowlisted segment with [param]', () => {
    // Base64 carrying `+`, `/`, and `=` (percent-encoded and raw forms).
    expect(normalizeRoute('/cb/aGVsbG8rd29ybGQvZXF1YWxzPQ%3D%3D/done')).toBe('/cb/[param]/done');
    expect(normalizeRoute('/cb/abc+def/ghi=/done')).toBe('/cb/[param]/[param]/done');
    // A dotted JWT is one segment that is not word-like.
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c';
    expect(normalizeRoute(`/auth/${jwt}/callback`)).toBe('/auth/[param]/callback');
    // Short mixed token and digit-free mixed-case token.
    expect(normalizeRoute('/s/Ab3dE9xQ/view')).toBe('/s/[param]/view');
    expect(normalizeRoute('/s/aBcDeFgHiJkLmNoPqRsT/view')).toBe('/s/[param]/view');
    // A dated model id carries an 8-digit date run.
    expect(normalizeRoute('/models/claude-sonnet-4-20250514/chat')).toBe('/models/[param]/chat');
    // Static product routes and tRPC procedures stay byte-identical.
    expect(normalizeRoute('/api/openrouter/chat/completions')).toBe(
      '/api/openrouter/chat/completions'
    );
    expect(normalizeRoute('/api/trpc/user.get')).toBe('/api/trpc/user.get');
    // Distinct static procedures/routes must not collapse into [param]:
    // camelCase parts with a short trailing/internal digit group survive,
    // and so do long hyphenated cron names up to 64 chars.
    expect(normalizeRoute('/api/trpc/cliSessionsV2.list')).toBe('/api/trpc/cliSessionsV2.list');
    expect(normalizeRoute('/api/trpc/kiloPass.getAverageMonthlyUsageLast3Months')).toBe(
      '/api/trpc/kiloPass.getAverageMonthlyUsageLast3Months'
    );
    expect(normalizeRoute('/api/cron/dispatch-bouncer-credit-event-outbox')).toBe(
      '/api/cron/dispatch-bouncer-credit-event-outbox'
    );
    // A dotless segment after `trpc` gets no camelCase allowance: token
    // shapes collapse to `[procedure]`, plain lowercase words survive.
    expect(normalizeRoute('/api/trpc/aB3dE9xQ')).toBe('/api/trpc/[procedure]');
    expect(normalizeRoute('/api/trpc/aBcDeFgHiJkLmNoPqRsT')).toBe('/api/trpc/[procedure]');
    expect(normalizeRoute('/api/trpc/health')).toBe('/api/trpc/health');
    // Digits split across separators still add up outside tRPC.
    expect(normalizeRoute('/accounts/acct-123-456-789/view')).toBe('/accounts/[param]/view');
    expect(normalizeRoute('/auth/oauth2/callback')).toBe('/auth/oauth2/callback');
    expect(normalizeRoute('/api/openai-v1/models')).toBe('/api/openai-v1/models');
    expect(normalizeRoute('/storage/s3/buckets')).toBe('/storage/s3/buckets');
    expect(normalizeRoute('/users/accept-invite')).toBe('/users/accept-invite');
    expect(normalizeRoute('/.well-known/vercel/flags')).toBe('/.well-known/vercel/flags');
  });

  it('decodes allowlisted percent-encoded segments to their canonical route', () => {
    expect(normalizeRoute('/github/%6cink')).toBe('/github/link');
    expect(normalizeRoute('/api/%761/chat')).toBe('/api/v1/chat');
    expect(normalizeRoute('/%2ewell-known/vercel/flags')).toBe('/.well-known/vercel/flags');
    expect(normalizeRoute('/.well-known/%76ercel/flags')).toBe('/.well-known/vercel/flags');
    expect(normalizeRoute('/api/%74rpc/auth.signIn')).toBe('/api/trpc/auth.signIn');
    expect(expandTrpcBatch('/api/%74rpc/auth.signIn,auth.devicePoll?batch=1')).toEqual([
      '/api/trpc/auth.signIn',
      '/api/trpc/auth.devicePoll',
    ]);
    // Percent-encoded tRPC procedure names stay redacted verbatim.
    expect(normalizeRoute('/api/trpc/auth%2EsignIn')).toBe('/api/trpc/[procedure]');
    expect(normalizeRoute('/api/%74rpc/%61uth.signIn')).toBe('/api/trpc/[procedure]');
    // Non-allowlisted encoded segments, including double encoding, stay redacted.
    expect(normalizeRoute('/cb/a%2Fb/done')).toBe('/cb/[param]/done');
    expect(normalizeRoute('/api/%252e%252e/users')).toBe('/api/[param]/users');
    expect(normalizeRoute('/api/%5Bid%5D/users')).toBe('/api/[param]/users');
    expect(normalizeRoute('/api/%E0%A4%A/users')).toBe('/api/[param]/users');
    // Encoded variants are idempotent and share served keys.
    for (const route of [
      '/%2ewell-known/vercel/flags',
      '/github/%6cink',
      '/api/%74rpc/auth.signIn',
    ]) {
      const normalized = normalizeRoute(route);
      expect(normalizeRoute(normalized)).toBe(normalized);
    }
    expect(servedKey('GET', normalizeRoute('/github/%6cink'))).toBe(
      servedKey('GET', normalizeRoute('/github/link'))
    );
  });

  it('filters percent-encoded well-known vercel probes as noise', () => {
    expect(classifyNoise(row({ route: '/%2ewell-known/vercel/flags', status: 500 }))).toEqual({
      noise: true,
      reason: 'well_known_vercel',
    });
    expect(
      filterSignalRows([
        row({ route: '/%2ewell-known/vercel/flags', status: 500 }),
        row({ route: '/github/%6cink', status: 500 }),
      ]).map(r => r.route)
    ).toEqual(['/github/link']);
  });

  it('merges percent-encoded route variants in detector aggregation', () => {
    const canonical = { method: 'GET', okCount: 0, failCount: 10, failingActors: 3 };
    const encoded = { ...canonical, failingActors: 5 };
    const worked = new Set([servedKey('GET', '/github/link')]);
    const [finding] = evaluateZeroSuccess(
      [
        { ...canonical, route: '/github/link' },
        { ...encoded, route: '/github/%6cink' },
      ],
      { workedPrior7d: worked, windowMinutes: 15 }
    );
    expect(finding?.evidence).toMatchObject({ failCount: 20, distinctActors: 5 });
    expect(finding?.evidence.route).toBe('/github/link');
  });

  it('splits tRPC batch paths into one route per procedure', () => {
    expect(expandTrpcBatch('/api/trpc/auth.signIn,auth.devicePoll?batch=1')).toEqual([
      '/api/trpc/auth.signIn',
      '/api/trpc/auth.devicePoll',
    ]);
    expect(expandTrpcBatch('/api/trpc/auth.signIn')).toEqual(['/api/trpc/auth.signIn']);
    expect(
      filterSignalRows([row({ route: '/api/trpc/a.one,a.two?batch=1' })]).map(r => r.route)
    ).toEqual(['/api/trpc/a.one', '/api/trpc/a.two']);
  });
});

describe('noise filters (negative controls)', () => {
  it.each([
    ['WAF denial', row({ wafAction: 'block' }), 'waf_denial'],
    ['404', row({ status: 404 }), 'not_found_or_method_not_allowed'],
    ['405', row({ status: 405 }), 'not_found_or_method_not_allowed'],
    ['415', row({ status: 415 }), 'not_found_or_method_not_allowed'],
    [
      'well-known vercel probe',
      row({ route: '/.well-known/vercel/flags', status: 500 }),
      'well_known_vercel',
    ],
    ['synthetic header', row({ headers: { 'X-Kilo-Synthetic': '1' } }), 'synthetic'],
    ['synthetic flag', row({ synthetic: true }), 'synthetic'],
    ['bot flagged', row({ botFlagged: true }), 'bot_or_bouncer'],
    ['bouncer flagged', row({ bouncerFlagged: true }), 'bot_or_bouncer'],
  ] as const)('classifies %s as noise', (_label, input, reason) => {
    expect(classifyNoise(input)).toEqual({ noise: true, reason });
    expect(filterSignalRows([input])).toEqual([]);
  });

  it('classifies a HEAD probe against a never-served surface as noise only with prior context', () => {
    const head = row({ method: 'HEAD', status: 500 });
    expect(classifyNoise(head)).toEqual({ noise: false });
    expect(
      classifyNoise(head, { priorServed2xx: new Set([servedKey('POST', '/github/link')]) })
    ).toEqual({
      noise: true,
      reason: 'never_served_2xx',
    });
  });

  it('checks priorServed2xx per expanded tRPC procedure, not the batch route', () => {
    const batch = row({ route: '/api/trpc/auth.signIn,auth.devicePoll?batch=1', status: 500 });
    const onlySignInServed = new Set([servedKey('POST', '/api/trpc/auth.signIn')]);
    expect(
      filterSignalRows([batch], { priorServed2xx: onlySignInServed }).map(r => r.route)
    ).toEqual(['/api/trpc/auth.signIn']);
    const onlyDeviceServed = new Set([servedKey('POST', '/api/trpc/auth.devicePoll')]);
    expect(
      filterSignalRows([batch], { priorServed2xx: onlyDeviceServed }).map(r => r.route)
    ).toEqual(['/api/trpc/auth.devicePoll']);
    // The unexpanded batch route as a served key must not keep either row.
    const batchKeyServed = new Set([servedKey('POST', '/api/trpc/auth.signIn,auth.devicePoll')]);
    expect(filterSignalRows([batch], { priorServed2xx: batchKeyServed })).toEqual([]);
  });

  it('keeps a real 500 from a human actor', () => {
    expect(filterSignalRows([row()])).toHaveLength(1);
  });

  it.each(['', '   ', '0', ' 0 ', 'false', ' False '])(
    'treats falsey synthetic header value %j as non-synthetic',
    value => {
      const input = row({ headers: { 'x-kilo-synthetic': value } });
      expect(classifyNoise(input)).toEqual({ noise: false });
      expect(filterSignalRows([input])).toEqual([input]);
    }
  );

  it('matches the synthetic header name case-insensitively for falsey values', () => {
    const input = row({ headers: { 'X-KILO-SYNTHETIC': ' False ' } });
    expect(classifyNoise(input)).toEqual({ noise: false });
    expect(filterSignalRows([input])).toEqual([input]);
  });
});

describe('detectZeroSuccess', () => {
  const worked = new Set([servedKey('POST', '/github/link')]);

  const actors = ['a', 'b', 'c', 'd', 'e'];

  it('fires for /github/link failing for every actor after working in the prior 7d', () => {
    const rows = rowsForActors(actors, { route: '/github/link?next=/home' }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: worked,
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.detectorId).toBe('zero_success');
    expect(findings[0]?.signalClass).toBe('A');
    expect(findings[0]?.evidence).toMatchObject({ distinctActors: 5, okCount: 0, failCount: 10 });
  });

  it('fires for a surface first seen in the current deployment', () => {
    const rows = rowsForActors(actors, {}, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set(),
      firstSeenInDeployment: worked,
      currentDeploymentId: 'deploy-2',
      windowMinutes: 15,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence.deploymentId).toBe('deploy-2');
  });

  it('requires at least 5 distinct failing actors', () => {
    const rows = rowsForActors(['a', 'b', 'c', 'd'], {}, 3);
    expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
  });

  it('requires at least 10 failed requests', () => {
    const nineFails = rowsForActors(actors, {}, 2).slice(0, 9);
    expect(detectZeroSuccess(nineFails, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
    const tenFails = rowsForActors(actors, {}, 2);
    expect(detectZeroSuccess(tenFails, { workedPrior7d: worked, windowMinutes: 15 })).toHaveLength(
      1
    );
  });

  it('does not fire when any actor succeeds', () => {
    const rows = [...rowsForActors(actors, {}, 2), row({ status: 200, actorId: 'f' })];
    expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
  });

  it('does not fire for a single failing actor (bad-BYOK control shape)', () => {
    const rows = rowsForActors(['only-one'], {}, 20);
    expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
  });

  it('does not fire for a never-worked, not-new surface', () => {
    const rows = rowsForActors(actors, {}, 2);
    expect(detectZeroSuccess(rows, { workedPrior7d: new Set(), windowMinutes: 15 })).toEqual([]);
  });

  it('gates a tRPC procedure on prior 2xx history instead of deployment first-seen', () => {
    const rows = rowsForActors(actors, { route: '/api/trpc/user.get' }, 2);
    const key = servedKey('POST', '/api/trpc/user.get');
    expect(
      detectZeroSuccess(rows, {
        workedPrior7d: new Set(),
        firstSeenInDeployment: new Set([key]),
        windowMinutes: 15,
      })
    ).toEqual([]);
    expect(
      detectZeroSuccess(rows, { workedPrior7d: new Set([key]), windowMinutes: 15 })
    ).toHaveLength(1);
  });

  it('does not fire on WAF, 404, 405, 415, or synthetic evidence', () => {
    for (const overrides of [
      { wafAction: 'block' },
      { status: 404 },
      { status: 405 },
      { status: 415 },
      { synthetic: true },
    ]) {
      const rows = rowsForActors(actors, overrides, 2);
      expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
    }
  });
});

describe('detectNewRefusalReason', () => {
  it('fires when a refusal reason absent for 14d hits 3 actors within 1h', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      status: 403,
      event: 'sign_in_settled',
      reason: 'sso_domain_mismatch_v2',
    });
    const findings = detectNewRefusalReason(rows, {
      priorRefusalKeys: new Set(),
      windowMinutes: 60,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.signalClass).toBe('B');
  });

  it('uses (route, status, code) when no event is present', () => {
    const sample = row({ status: 401, code: 'TOKEN_REVOKED_V3' });
    expect(refusalKey(sample)).toBe('route:/github/link|status:401|code:token_revoked_v3');
  });

  it('does not fire for a refusal seen in the prior 14d', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      status: 403,
      event: 'sign_in_settled',
      reason: 'known',
    });
    const prior = new Set([refusalIdentity('api', refusalKey(rows[0] as SignalEventRow))]);
    expect(detectNewRefusalReason(rows, { priorRefusalKeys: prior, windowMinutes: 60 })).toEqual(
      []
    );
  });

  it('does not fire when the 3 actors are spread beyond the 1h window', () => {
    const rows = ['a', 'b', 'c'].map((actorId, i) =>
      row({
        actorId,
        status: 403,
        code: 'token_revoked_v3',
        timestampMs: T0 + i * 2 * 60 * 60 * 1000,
      })
    );
    expect(
      detectNewRefusalReason(rows, { priorRefusalKeys: new Set(), windowMinutes: 240 })
    ).toEqual([]);
  });
});

describe('detectRepetitionLoop', () => {
  function loopRows(actorId: string, route: string, fails: number, oks = 0): SignalEventRow[] {
    return [
      ...Array.from({ length: fails }, (_, i) =>
        row({ actorId, route, status: 401, timestampMs: T0 + i * 1000 })
      ),
      ...Array.from({ length: oks }, (_, i) =>
        row({ actorId, route, status: 200, timestampMs: T0 + (fails + i) * 1000 })
      ),
    ];
  }

  it('fires for the kilo-chat 401 storm shape: 3 actors looping against one route', () => {
    const rows = [
      ...loopRows('a', '/api/kilo-chat/messages', 40),
      ...loopRows('b', '/api/kilo-chat/messages', 35),
      ...loopRows('c', '/api/kilo-chat/messages', 31),
    ];
    const findings = detectRepetitionLoop(rows, { windowMinutes: 10, surface: 'api' });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.signalClass).toBe('C');
    expect(findings[0]?.evidence.distinctActors).toBe(3);
  });

  it('does not fire for a single looping actor (single-user bad-BYOK control case)', () => {
    const rows = loopRows('only-one', '/settings/byok', 200);
    expect(detectRepetitionLoop(rows, { windowMinutes: 10 })).toEqual([]);
  });

  it('does not fire when looping actors also succeed at >= 5%', () => {
    // Successes interleaved 1-in-6, so every 30-fail window also holds >= 5
    // successes and no window ever drops below 5% success.
    const interleaved = (actorId: string): SignalEventRow[] =>
      Array.from({ length: 36 }, (_, i) =>
        row({
          actorId,
          route: '/api/kilo-chat/messages',
          status: i % 6 === 5 ? 200 : 401,
          timestampMs: T0 + i * 1000,
        })
      );
    const rows = [...interleaved('a'), ...interleaved('b'), ...interleaved('c')];
    expect(detectRepetitionLoop(rows, { windowMinutes: 10 })).toEqual([]);
  });

  it('does not fire below 30 fails per actor inside 10 minutes', () => {
    const rows = [
      ...loopRows('a', '/x', 29),
      ...loopRows('b', '/x', 29),
      ...loopRows('c', '/x', 29),
    ];
    expect(detectRepetitionLoop(rows, { windowMinutes: 10 })).toEqual([]);
  });

  it('evaluates rows sharing a timestamp together regardless of input order', () => {
    const equalTimestampRows = (actorId: string): SignalEventRow[] => [
      ...Array.from({ length: 30 }, () =>
        row({ actorId, route: '/api/kilo-chat/messages', status: 401, timestampMs: T0 })
      ),
      ...Array.from({ length: 2 }, () =>
        row({ actorId, route: '/api/kilo-chat/messages', status: 200, timestampMs: T0 })
      ),
    ];
    const rows = [
      ...equalTimestampRows('a'),
      ...equalTimestampRows('b'),
      ...equalTimestampRows('c'),
    ];
    expect(detectRepetitionLoop(rows, { windowMinutes: 10 })).toEqual([]);
  });

  it('evicts failures that fall outside the 10-minute window', () => {
    const rows = ['a', 'b', 'c'].flatMap(actorId => [
      ...Array.from({ length: 29 }, (_, i) =>
        row({
          actorId,
          route: '/api/kilo-chat/messages',
          status: 401,
          timestampMs: T0 + i * 1000,
        })
      ),
      row({
        actorId,
        route: '/api/kilo-chat/messages',
        status: 401,
        timestampMs: T0 + 10 * 60 * 1000 + 1,
      }),
    ]);
    expect(detectRepetitionLoop(rows, { windowMinutes: 10 })).toEqual([]);
  });

  it('includes the exact 10-minute boundary in the sliding window', () => {
    const rows = ['a', 'b', 'c'].flatMap(actorId => [
      ...Array.from({ length: 29 }, (_, i) =>
        row({
          actorId,
          route: '/api/kilo-chat/messages',
          status: 401,
          timestampMs: T0 + i * 1000,
        })
      ),
      row({
        actorId,
        route: '/api/kilo-chat/messages',
        status: 401,
        timestampMs: T0 + 10 * 60 * 1000,
      }),
    ]);
    const findings = detectRepetitionLoop(rows, { windowMinutes: 10 });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence.distinctActors).toBe(3);
  });

  it('drops early successes once they expire out of the sliding window', () => {
    const rows = ['a', 'b', 'c'].flatMap(actorId => [
      row({ actorId, route: '/api/kilo-chat/messages', status: 200, timestampMs: T0 }),
      row({ actorId, route: '/api/kilo-chat/messages', status: 200, timestampMs: T0 + 1000 }),
      ...Array.from({ length: 30 }, (_, i) =>
        row({
          actorId,
          route: '/api/kilo-chat/messages',
          status: 401,
          timestampMs: T0 + 10 * 60 * 1000 + 2000 + i * 1000,
        })
      ),
    ]);
    const findings = detectRepetitionLoop(rows, { windowMinutes: 10 });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence.distinctActors).toBe(3);
  });
});

describe('evaluateReleaseDelta', () => {
  const base = {
    surface: 'api' as const,
    route: '/api/sessions',
    method: 'POST',
    minutesSinceDeploy: 30,
    currentDeploymentId: 'deploy-2',
    windowMinutes: 60,
    prior: { okCount: 980, failCount: 20, distinctActors: 100 },
    current: { okCount: 800, failCount: 200, distinctActors: 50 },
  };

  it('fires when the ratio at least doubles and gains >= 5pp within 60m of deploy', () => {
    const finding = evaluateReleaseDelta(base);
    expect(finding?.signalClass).toBe('D');
    expect(finding?.evidence.deploymentId).toBe('deploy-2');
  });

  it('does not fire after the 60m deploy window', () => {
    expect(evaluateReleaseDelta({ ...base, minutesSinceDeploy: 61 })).toBeNull();
  });

  it('does not fire when the ratio doubles but gains < 5pp', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        prior: { okCount: 990, failCount: 10, distinctActors: 100 },
        current: { okCount: 980, failCount: 20, distinctActors: 50 },
      })
    ).toBeNull();
  });

  it('does not fire below 10 distinct actors', () => {
    expect(
      evaluateReleaseDelta({ ...base, current: { okCount: 0, failCount: 30, distinctActors: 9 } })
    ).toBeNull();
  });

  it('does not count healthy actors toward the failing-actor floor', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { ...base.current, distinctActors: 50, failingActors: 9 },
      })
    ).toBeNull();
  });

  it('does not fire when fewer than 20 requests failed', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        prior: { okCount: 100, failCount: 0, distinctActors: 100 },
        current: { okCount: 0, failCount: 19, distinctActors: 50, failingActors: 10 },
      })
    ).toBeNull();
  });

  it('fires using failingActors when provided and falls back to distinctActors otherwise', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { ...base.current, distinctActors: 2, failingActors: 10 },
      })
    ).not.toBeNull();
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { ...base.current, distinctActors: 10, failingActors: 9 },
      })
    ).toBeNull();
    expect(evaluateReleaseDelta(base)).not.toBeNull();
  });

  it('fires at the 10-actor and 20-fail floors', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { okCount: 0, failCount: 20, distinctActors: 9 },
      })
    ).toBeNull();
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { okCount: 0, failCount: 19, distinctActors: 10 },
      })
    ).toBeNull();
    expect(
      evaluateReleaseDelta({
        ...base,
        current: { okCount: 0, failCount: 20, distinctActors: 10 },
      })
    ).not.toBeNull();
  });

  it('fires on exact +5pp and 2x boundaries', () => {
    for (const [priorFail, priorTotal, currentFail, currentTotal] of [
      [4, 400, 24, 400],
      [20, 400, 40, 400],
      [4, 120, 20, 240],
      [0, 400, 20, 400],
    ] as const) {
      const finding = evaluateReleaseDelta({
        ...base,
        prior: {
          okCount: priorTotal - priorFail,
          failCount: priorFail,
          distinctActors: 100,
        },
        current: {
          okCount: currentTotal - currentFail,
          failCount: currentFail,
          distinctActors: 50,
        },
      });
      expect(
        finding,
        `${priorFail}/${priorTotal} -> ${currentFail}/${currentTotal}`
      ).not.toBeNull();
    }
  });

  it('does not fire strictly below +5pp', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        prior: { okCount: 99, failCount: 1, distinctActors: 100 },
        current: { okCount: 9401, failCount: 599, distinctActors: 50 },
      })
    ).toBeNull();
  });

  it('does not fire strictly below 2x the prior ratio', () => {
    expect(
      evaluateReleaseDelta({
        ...base,
        prior: { okCount: 180, failCount: 20, distinctActors: 100 },
        current: { okCount: 162, failCount: 38, distinctActors: 50 },
      })
    ).toBeNull();
  });
});

describe('evaluateReleaseDeltaRoutes', () => {
  const context = { minutesSinceDeploy: 30, windowMinutes: 60, currentDeploymentId: 'deploy-2' };
  const prior = { okCount: 980, failCount: 20, distinctActors: 100 };
  const current = { okCount: 800, failCount: 200, distinctActors: 50 };

  it('merges raw current and prior routes by normalized key, summing counts and maxing actors', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        {
          method: 'POST',
          route: '/api/orgs/12345/members',
          okCount: 0,
          failCount: 10,
          distinctActors: 10,
        },
        {
          method: 'POST',
          route: '/api/orgs/67890/members',
          okCount: 0,
          failCount: 10,
          distinctActors: 10,
        },
      ],
      [
        {
          method: 'POST',
          route: '/api/orgs/11111/members',
          okCount: 490,
          failCount: 10,
          distinctActors: 100,
        },
        {
          method: 'POST',
          route: '/api/orgs/22222/members',
          okCount: 490,
          failCount: 10,
          distinctActors: 100,
        },
      ],
      context
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toMatchObject({
      route: '/api/orgs/[id]/members',
      okCount: 0,
      failCount: 20,
      distinctActors: 10,
      windowMinutes: 60,
      deploymentId: 'deploy-2',
    });
  });

  it('fails to fire when merged failingActors is below the floor despite summing above it', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        {
          method: 'POST',
          route: '/api/orgs/12345/members',
          okCount: 0,
          failCount: 10,
          distinctActors: 10,
          failingActors: 6,
        },
        {
          method: 'POST',
          route: '/api/orgs/67890/members',
          okCount: 0,
          failCount: 10,
          distinctActors: 10,
          failingActors: 6,
        },
      ],
      [{ method: 'POST', route: '/api/orgs/11111/members', ...prior }],
      context
    );
    expect(findings).toEqual([]);
  });

  it('fires only when current traffic sums across raw routes to a surging ratio', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        {
          method: 'POST',
          route: '/api/orgs/12345/members',
          okCount: 198,
          failCount: 2,
          distinctActors: 10,
        },
        {
          method: 'POST',
          route: '/api/orgs/67890/members',
          okCount: 2,
          failCount: 18,
          distinctActors: 10,
        },
      ],
      [
        {
          method: 'POST',
          route: '/api/orgs/11111/members',
          okCount: 100,
          failCount: 0,
          distinctActors: 100,
        },
      ],
      context
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toMatchObject({ okCount: 200, failCount: 20 });
  });

  it('merges prior raw routes before comparing ratios', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        {
          method: 'POST',
          route: '/api/orgs/12345/members',
          okCount: 170,
          failCount: 30,
          distinctActors: 10,
        },
      ],
      [
        {
          method: 'POST',
          route: '/api/orgs/11111/members',
          okCount: 200,
          failCount: 0,
          distinctActors: 100,
        },
        {
          method: 'POST',
          route: '/api/orgs/22222/members',
          okCount: 180,
          failCount: 20,
          distinctActors: 100,
        },
      ],
      context
    );
    expect(findings).toHaveLength(1);
  });

  it('merges prior raw routes before comparing ratios regardless of order', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        {
          method: 'POST',
          route: '/api/orgs/12345/members',
          okCount: 170,
          failCount: 30,
          distinctActors: 10,
        },
      ],
      [
        {
          method: 'POST',
          route: '/api/orgs/22222/members',
          okCount: 180,
          failCount: 20,
          distinctActors: 100,
        },
        {
          method: 'POST',
          route: '/api/orgs/11111/members',
          okCount: 200,
          failCount: 0,
          distinctActors: 100,
        },
      ],
      context
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toMatchObject({ okCount: 170, failCount: 30 });
  });

  it('joins prior routes by normalized key, isolates methods, and ignores prior-only routes', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [
        { method: 'POST', route: '/api/orgs/12345/members', ...current },
        { method: 'GET', route: '/api/orgs/12345/members', ...current },
      ],
      [
        { method: 'POST', route: '/api/orgs/67890/members', ...prior },
        { method: 'DELETE', route: '/api/orgs/12345/members', ...prior },
      ],
      context
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.mechanism).toContain('POST');
    expect(findings[0]?.mechanism).toContain('/api/orgs/[id]/members');
    expect(findings[0]?.evidence).toMatchObject({ okCount: 800, failCount: 200 });
  });

  it('drops /.well-known/vercel probe routes before evaluation', () => {
    const findings = evaluateReleaseDeltaRoutes(
      [{ method: 'GET', route: '/.well-known/vercel/probe', ...current }],
      [{ method: 'GET', route: '/.well-known/vercel/probe', ...prior }],
      context
    );
    expect(findings).toEqual([]);
  });

  it('propagates surface precedence, deployment id, and window minutes', () => {
    const [fromContext] = evaluateReleaseDeltaRoutes(
      [{ method: 'POST', route: '/api/sessions', surface: 'gateway', ...current }],
      [{ method: 'POST', route: '/api/sessions', ...prior }],
      { ...context, surface: 'web' }
    );
    expect(fromContext?.surface).toBe('web');
    expect(fromContext?.evidence.windowMinutes).toBe(60);
    expect(fromContext?.evidence.deploymentId).toBe('deploy-2');

    const [fromAggregate] = evaluateReleaseDeltaRoutes(
      [{ method: 'POST', route: '/api/sessions', surface: 'gateway', ...current }],
      [{ method: 'POST', route: '/api/sessions', ...prior }],
      { minutesSinceDeploy: 30, windowMinutes: 45 }
    );
    expect(fromAggregate?.surface).toBe('gateway');
    expect(fromAggregate?.evidence.windowMinutes).toBe(45);
    expect(fromAggregate?.evidence.deploymentId).toBeUndefined();

    const [fallback] = evaluateReleaseDeltaRoutes(
      [{ method: 'POST', route: '/api/sessions', ...current }],
      [{ method: 'POST', route: '/api/sessions', ...prior }],
      { minutesSinceDeploy: 30, windowMinutes: 60 }
    );
    expect(fallback?.surface).toBe('api');
  });

  it('does not fire outside the deploy window', () => {
    expect(
      evaluateReleaseDeltaRoutes(
        [{ method: 'POST', route: '/api/sessions', ...current }],
        [{ method: 'POST', route: '/api/sessions', ...prior }],
        { ...context, minutesSinceDeploy: 61 }
      )
    ).toEqual([]);
  });

  it('sorts by descending failCount and caps findings', () => {
    const total = MAX_FINDINGS_PER_DETECTOR + 2;
    const routeAt = (index: number) =>
      `/api/routes/route-${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(
        97 + Math.floor(index / 26)
      )}`;
    const findings = evaluateReleaseDeltaRoutes(
      Array.from({ length: total }, (_, index) => ({
        method: 'POST',
        route: routeAt(index),
        okCount: 0,
        failCount: 100 + index,
        distinctActors: 10,
      })),
      Array.from({ length: total }, (_, index) => ({
        method: 'POST',
        route: routeAt(index),
        okCount: 100,
        failCount: 0,
        distinctActors: 100,
      })),
      context
    );
    expect(findings).toHaveLength(MAX_FINDINGS_PER_DETECTOR);
    expect(findings[0]?.evidence.failCount).toBe(100 + total - 1);
    expect(findings.at(-1)?.evidence.failCount).toBe(100 + total - MAX_FINDINGS_PER_DETECTOR);
    for (let i = 1; i < findings.length; i += 1) {
      expect(findings[i - 1]?.evidence.failCount).toBeGreaterThanOrEqual(
        findings[i]?.evidence.failCount ?? 0
      );
    }
  });

  it('retains a lower-volume page finding ahead of higher-volume ticket findings', () => {
    const ticketCount = MAX_FINDINGS_PER_DETECTOR + 2;
    const ticketRouteAt = (index: number) =>
      `/api/routes/route-${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(
        97 + Math.floor(index / 26)
      )}`;
    const pageRoute = '/api/trpc/auth.signIn';
    const current = [
      { method: 'POST' as const, route: pageRoute, okCount: 0, failCount: 100, distinctActors: 10 },
      ...Array.from({ length: ticketCount }, (_, index) => ({
        method: 'POST' as const,
        route: ticketRouteAt(index),
        okCount: 0,
        failCount: 200 + index,
        distinctActors: 10,
      })),
    ];
    const prior = current.map(({ method, route }) => ({
      method,
      route,
      okCount: 100,
      failCount: 0,
      distinctActors: 100,
    }));
    const findings = evaluateReleaseDeltaRoutes(current, prior, context);
    expect(findings).toHaveLength(MAX_FINDINGS_PER_DETECTOR);
    expect(findings[0]?.severity).toBe('page');
    expect(findings[0]?.evidence.route).toBe(pageRoute);
    const ticketFindings = findings.slice(1);
    expect(ticketFindings.every(finding => finding.severity === 'ticket')).toBe(true);
    for (let i = 1; i < ticketFindings.length; i += 1) {
      expect(ticketFindings[i - 1]?.evidence.failCount).toBeGreaterThanOrEqual(
        ticketFindings[i]?.evidence.failCount ?? 0
      );
    }
  });
});

describe('releaseDeltaApl', () => {
  it('counts only failing actors toward the distinct actor floor', () => {
    const apl = releaseDeltaApl({
      window: { startMs: T0, endMs: T0 + 60 * 60 * 1000 },
      project: 'kilocode-app',
      deploymentIds: ['dpl_abc123'],
    });
    expect(apl).not.toBeNull();
    expect(apl).toContain(
      'distinctActors = dcountif(actorId, status >= 400 and isnotempty(actorId))'
    );
  });
});

describe('tRPC procedure labels', () => {
  it('keeps only registered-name shapes and builds evidence from the canonical label', () => {
    const EMAIL = 'jane.doe@example.com';
    const TOKEN = 'tok_9f8e7d6c5b4a3210fedcba98';
    const JWT_PART = 'eyJhbGciOiJIUzI1NiJ9';
    expect(normalizeRoute(`/app-shell/api/trpc/${EMAIL}`)).toBe('/app-shell/api/trpc/[procedure]');
    expect(normalizeRoute(`/api/trpc/user.get,${TOKEN}`)).toBe('/api/trpc/user.get,[procedure]');
    expect(normalizeRoute(`/api/trpc/${encodeURIComponent('user.get')}x%40y`)).toBe(
      '/api/trpc/[procedure]'
    );
    expect(normalizeRoute(`/api/trpc/user.${'a'.repeat(130)}`)).toBe('/api/trpc/[procedure]');
    expect(normalizeRoute('/app-shell/api/trpc/cliSessionsV2.list')).toBe(
      '/app-shell/api/trpc/cliSessionsV2.list'
    );

    const findings = evaluateNewRefusalReason(
      [EMAIL, TOKEN, JWT_PART].map(label => ({
        route: `/app-shell/api/trpc/${label}`,
        status: 403,
        failCount: 10,
        distinctActors: 4,
        peakWindowActors: 4,
      })),
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence.route).toBe('/app-shell/api/trpc/[procedure]');
    expect(findings[0]?.mechanism).toBe(
      'new_refusal:route:/app-shell/api/trpc/[procedure]|status:403|code:'
    );
  });
});

describe('new-refusal identity', () => {
  it('matches an active episode on its own surface whatever the row order', () => {
    const route = '/api/shared';
    const aggregate = { route, status: 403, failCount: 10, distinctActors: 4, peakWindowActors: 4 };
    const key = refusalKey({ route, status: 403 });
    const apiFingerprint = newRefusalFingerprint('api', key);
    const context = {
      priorRefusalKeys: new Set([refusalIdentity('api', key), refusalIdentity('gateway', key)]),
      activeFingerprints: new Set([apiFingerprint]),
      windowMinutes: 60,
    };
    for (const rows of [
      [
        { ...aggregate, surface: 'gateway' as const },
        { ...aggregate, surface: 'api' as const },
      ],
      [
        { ...aggregate, surface: 'api' as const },
        { ...aggregate, surface: 'gateway' as const },
      ],
    ]) {
      expect(evaluateNewRefusalReason(rows, context).map(finding => finding.fingerprint)).toEqual([
        apiFingerprint,
      ]);
    }
  });
});

describe('aggregate evaluators', () => {
  it('excludes HTTP 415 in requestPrelude APL alongside 404 and 405', () => {
    const apl = requestPrelude(0, 60_000);
    expect(apl).toContain('status != 404 and status != 405 and status != 415');
  });

  it('counts a mixed tRPC batch (207) as neither success nor failure', () => {
    const window = { startMs: 0, endMs: 60_000 };
    for (const apl of [
      routeFailureApl(window),
      actorLoopApl(window),
      keySightingApl(window),
      releaseDeltaApl({ window, project: 'kilocode-app', deploymentIds: ['dpl_a'] }),
    ]) {
      expect(apl).toContain('(status >= 200 and status < 300 and status != 207) or status >= 400');
    }
    expect(isSuccessStatus(207)).toBe(false);
    expect(isFailureStatus(207)).toBe(false);
    expect(isSuccessStatus(200)).toBe(true);
  });

  it('derives telemetry status predicates from the shared row bounds', async () => {
    const window = { startMs: 0, endMs: 60_000 };
    const ignored = NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES.map(
      status => `status != ${status}`
    ).join(' and ');
    const success = `status >= ${SUCCESS_STATUS_MIN} and status < ${SUCCESS_STATUS_MAX_EXCLUSIVE} and status != ${MIXED_TRPC_BATCH_STATUS}`;
    const failure = `status >= ${FAILURE_STATUS_MIN}`;
    const okCount = `countif(status < ${SUCCESS_STATUS_MAX_EXCLUSIVE})`;
    const releaseApl = releaseDeltaApl({
      window,
      project: 'kilocode-app',
      deploymentIds: ['dpl_a'],
    });

    expect(requestPrelude(0, 60_000)).toContain(ignored);
    expect(routeFailureApl(window)).toContain(`| where (${success}) or ${failure}`);
    expect(routeFailureApl(window)).toContain(
      `okCount = ${okCount}, failCount = countif(${failure}), failingActors = dcountif(actorId, ${failure} and isnotempty(actorId))`
    );
    expect(actorLoopApl(window)).toContain(`okCount = ${okCount}, failCount = countif(${failure})`);
    expect(releaseApl).toContain(`| where (${success}) or ${failure}`);
    expect(releaseApl).toContain(
      `okCount = ${okCount}, failCount = countif(${failure}), distinctActors = dcountif(actorId, ${failure} and isnotempty(actorId))`
    );
    expect(keySightingApl(window)).toContain(`okCount = ${okCount}`);
    expect(refusalApl(window)).toContain(`| where ${failure}`);

    let rowSchema: { safeParse: (value: unknown) => { success: boolean } } | undefined;
    await readRefusals(async query => {
      rowSchema = query.rowSchema;
      return { status: 'ok', rows: [] };
    }, window);
    const refusalRow = {
      project: 'kilocode-app',
      surface: 'api',
      route: '/api/thing',
      failCount: 1,
      distinctActors: 1,
    };
    expect(rowSchema?.safeParse({ ...refusalRow, status: FAILURE_STATUS_MIN - 1 }).success).toBe(
      false
    );
    expect(rowSchema?.safeParse({ ...refusalRow, status: FAILURE_STATUS_MIN }).success).toBe(true);
  });

  it('applies the shared status bounds to row filtering', () => {
    for (const status of NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES) {
      expect(isNotFoundOrMethodNotAllowed(status)).toBe(true);
      expect(classifyNoise(row({ status, route: '/api/thing', method: 'POST' }))).toEqual({
        noise: true,
        reason: 'not_found_or_method_not_allowed',
      });
    }
    expect(isNotFoundOrMethodNotAllowed(403)).toBe(false);
    expect(isSuccessStatus(SUCCESS_STATUS_MIN - 1)).toBe(false);
    expect(isSuccessStatus(SUCCESS_STATUS_MIN)).toBe(true);
    expect(isSuccessStatus(MIXED_TRPC_BATCH_STATUS)).toBe(false);
    expect(isSuccessStatus(SUCCESS_STATUS_MAX_EXCLUSIVE - 1)).toBe(true);
    expect(isSuccessStatus(SUCCESS_STATUS_MAX_EXCLUSIVE)).toBe(false);
    expect(isFailureStatus(FAILURE_STATUS_MIN - 1)).toBe(false);
    expect(isFailureStatus(FAILURE_STATUS_MIN)).toBe(true);
    const options = { priorServed2xx: new Set<string>() };
    expect(
      classifyNoise(
        row({ status: FAILURE_STATUS_MIN - 1, route: '/api/thing', method: 'POST' }),
        options
      )
    ).toEqual({ noise: false });
    expect(
      classifyNoise(
        row({ status: FAILURE_STATUS_MIN, route: '/api/thing', method: 'POST' }),
        options
      )
    ).toEqual({ noise: true, reason: 'never_served_2xx' });
  });

  it('bounds the routes one request can add', () => {
    const apl = requestPrelude(0, 60_000);
    expect(apl).toContain('mv-expand routeParts to typeof(string) limit 50');
    expect(apl).toContain('where strlen(route) <= 256');
  });

  it('never sums actor counts of raw routes that normalize to one key', () => {
    // Two raw paths, four failing actors each: the same actor can sit in both,
    // so the merged key holds at least four actors, not eight.
    const aggregate = { method: 'POST', okCount: 0, failCount: 10, failingActors: 4 };
    const worked = new Set([servedKey('POST', '/api/orgs/[id]/members')]);
    expect(
      evaluateZeroSuccess(
        [
          { ...aggregate, route: '/api/orgs/12345/members' },
          { ...aggregate, route: '/api/orgs/67890/members' },
        ],
        { workedPrior7d: worked, windowMinutes: 15 }
      )
    ).toEqual([]);
    const [finding] = evaluateZeroSuccess(
      [
        { ...aggregate, route: '/api/orgs/12345/members', failingActors: 5 },
        { ...aggregate, route: '/api/orgs/67890/members' },
      ],
      { workedPrior7d: worked, windowMinutes: 15 }
    );
    expect(finding?.evidence).toMatchObject({ distinctActors: 5, failCount: 20 });
    expect(finding?.evidence.route).toBe('/api/orgs/[id]/members');
  });

  it('counts a looping actor once across raw routes that normalize to one key', () => {
    const loop = { method: 'GET', okCount: 0, failCount: 40, looping: true };
    const aggregates = [
      { ...loop, route: '/api/chat/111111/messages', actorId: 'a' },
      { ...loop, route: '/api/chat/222222/messages', actorId: 'a' },
      { ...loop, route: '/api/chat/333333/messages', actorId: 'b' },
    ];
    expect(evaluateRepetitionLoop(aggregates, { windowMinutes: 10 })).toEqual([]);
    const [finding] = evaluateRepetitionLoop(
      [...aggregates, { ...loop, route: '/api/chat/444444/messages', actorId: 'c' }],
      { windowMinutes: 10 }
    );
    expect(finding?.evidence).toMatchObject({ distinctActors: 3, failCount: 160 });
  });
});

describe('SignalEventRowSchema Axiom nulls', () => {
  it('parses null optional fields Axiom projects for missing values, normalized to undefined', () => {
    const parsed = SignalEventRowSchema.parse({
      route: '/github/link',
      method: 'POST',
      status: 500,
      actorId: 'actor-1',
      timestampMs: T0,
      event: null,
      reason: null,
      code: null,
      deploymentId: null,
      wafAction: null,
      synthetic: null,
    });
    expect(parsed.event).toBeUndefined();
    expect(parsed.reason).toBeUndefined();
    expect(parsed.code).toBeUndefined();
    expect(parsed.deploymentId).toBeUndefined();
    expect(parsed.wafAction).toBeUndefined();
    expect(parsed.synthetic).toBeUndefined();
    // A parsed Axiom row must flow through the noise filter without noise.
    expect(filterSignalRows([parsed])).toHaveLength(1);
  });

  it('keeps present optional fields intact', () => {
    const parsed = SignalEventRowSchema.parse({
      route: '/x',
      method: 'GET',
      status: 403,
      timestampMs: T0,
      event: 'sign_in_settled',
      synthetic: false,
    });
    expect(parsed.event).toBe('sign_in_settled');
    expect(parsed.synthetic).toBe(false);
  });
});

describe('tRPC and refusal-event flow resolution', () => {
  it('extracts the procedure from a tRPC route', () => {
    expect(trpcProcedureFromRoute('/api/trpc/auth.signIn')).toBe('auth.signIn');
    expect(trpcProcedureFromRoute('/github/link')).toBeUndefined();
  });

  it('pages a zero-success /api/trpc/auth.signIn as Tier-1 sign_in', () => {
    const route = '/api/trpc/auth.signIn';
    const rows = rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', route)]),
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('sign_in');
    expect(findings[0]?.severity).toBe('page');
  });

  it('pages a new refusal keyed by a Tier-1 refusal event even on an off-manifest route', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      route: '/some/internal/path',
      status: 402,
      event: 'checkout_settled',
      reason: 'card_network_new_code',
    });
    const findings = detectNewRefusalReason(rows, {
      priorRefusalKeys: new Set(),
      windowMinutes: 60,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('checkout_topup');
    expect(findings[0]?.severity).toBe('page');
  });

  it('normalizes refusal event names before flow resolution', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      route: '/some/internal/path',
      status: 402,
      event: '  Checkout_Settled  ',
      reason: 'card_network_new_code',
    });
    const findings = detectNewRefusalReason(rows, {
      priorRefusalKeys: new Set(),
      windowMinutes: 60,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('checkout_topup');
    expect(findings[0]?.severity).toBe('page');
  });

  it('tickets a Tier-2 manifest route while preserving flowId and route', () => {
    const route = '/github/link';
    const rows = rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', route)]),
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('bot_link');
    expect(findings[0]?.severity).toBe('ticket');
    expect(findings[0]?.evidence.route).toBe(route);
  });

  it('tickets a Tier-2 tRPC procedure while preserving flowId and route', () => {
    const route = '/api/trpc/integrations.linkGithub';
    const rows = rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', route)]),
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('bot_link');
    expect(findings[0]?.severity).toBe('ticket');
    expect(findings[0]?.evidence.route).toBe(route);
  });

  it('tickets a Tier-2 refusal event on an off-manifest route while preserving flowId', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      route: '/some/internal/path',
      status: 403,
      event: 'org_switch_settled',
      reason: 'org_switch_denied',
    });
    const findings = detectNewRefusalReason(rows, {
      priorRefusalKeys: new Set(),
      windowMinutes: 60,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.flowId).toBe('org_switch');
    expect(findings[0]?.severity).toBe('ticket');
    expect(findings[0]?.evidence.route).toBe('/some/internal/path');
  });

  it('tickets an off-manifest route without matching procedure or refusal event and omits flowId', () => {
    const route = '/off/manifest/route';
    const rows = rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', route)]),
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe('ticket');
    expect(findings[0]).not.toHaveProperty('flowId');
    expect(findings[0]?.evidence.route).toBe(route);
  });
});

describe('mechanism bound', () => {
  it('leaves a mechanism at the exact 200-char boundary unchanged', () => {
    const exact = 'm'.repeat(MAX_MECHANISM_CHARS);
    expect(boundMechanism('api', exact, 'failure')).toBe(exact);
  });

  it('truncates an oversized mechanism to 200 chars with a deterministic fingerprint suffix', () => {
    const mechanism = 'm'.repeat(MAX_MECHANISM_CHARS + 50);
    const failure = 'oversized_failure';
    const suffix = computeSignalFingerprint({ surface: 'api', mechanism, failure }).slice(-8);
    const bounded = boundMechanism('api', mechanism, failure);
    expect(bounded).toHaveLength(MAX_MECHANISM_CHARS);
    expect(bounded.slice(-9)).toMatch(/^:[0-9a-f]{8}$/);
    expect(bounded).toBe(`${mechanism.slice(0, 191)}:${suffix}`);
    expect(boundMechanism('api', mechanism, failure)).toBe(bounded);
  });

  it('keeps oversized mechanisms sharing a 200-char prefix distinct', () => {
    const prefix = 'p'.repeat(210);
    const first = `${prefix}:first`;
    const second = `${prefix}:second`;
    const boundedFirst = boundMechanism('api', first, 'same_failure');
    const boundedSecond = boundMechanism('api', second, 'same_failure');
    expect(boundedFirst).not.toBe(boundedSecond);
    expect(boundedFirst.slice(0, 191)).toBe(boundedSecond.slice(0, 191));
    expect(
      computeSignalFingerprint({ surface: 'api', mechanism: boundedFirst, failure: 'same_failure' })
    ).not.toBe(
      computeSignalFingerprint({
        surface: 'api',
        mechanism: boundedSecond,
        failure: 'same_failure',
      })
    );
  });

  it('bounds and distinguishes findings for long multi-segment allowlisted routes', () => {
    const segment = (ch: string) => `${ch.repeat(20)}-${ch.repeat(20)}-${ch.repeat(20)}`;
    const sharedSegments = [segment('a'), segment('b'), segment('c')];
    const routeFor = (last: string) => `/${[...sharedSegments, segment(last)].join('/')}`;
    const firstRoute = routeFor('d');
    const secondRoute = routeFor('e');
    expect(normalizeRoute(firstRoute)).toBe(firstRoute);
    expect(normalizeRoute(secondRoute)).toBe(secondRoute);

    const detectFor = (route: string) =>
      detectZeroSuccess(rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2), {
        workedPrior7d: new Set([servedKey('POST', normalizeRoute(route))]),
        windowMinutes: 15,
        surface: 'api',
      })[0];
    const first = detectFor(firstRoute);
    const second = detectFor(secondRoute);
    if (first === undefined || second === undefined) throw new Error('expected findings');

    expect(`zero_success:${servedKey('POST', firstRoute)}`.length).toBeGreaterThan(
      MAX_MECHANISM_CHARS
    );
    expect(first.mechanism).toHaveLength(MAX_MECHANISM_CHARS);
    expect(second.mechanism).toHaveLength(MAX_MECHANISM_CHARS);
    expect(first.mechanism.slice(0, 191)).toBe(second.mechanism.slice(0, 191));
    expect(first.mechanism).not.toBe(second.mechanism);
    expect(first.fingerprint).not.toBe(second.fingerprint);
    for (const finding of [first, second]) {
      const payload = buildWebhookPayload({
        finding,
        episode: createClosedEpisode(),
        observedAtMs: T0,
        dispatchMode: 'shadow',
      });
      expect(payload.mechanism).toBe(finding.mechanism);
      expect(payload.fingerprint).toBe(finding.fingerprint);
    }
  });

  it('bounds oversized new-refusal route mechanisms with newRefusalFingerprint', () => {
    const longRoute = `/${['a', 'b', 'c', 'd'].map(segmentRoute).join('/')}`;
    const findings = detectNewRefusalReason(
      rowsForActors(['a', 'b', 'c'], {
        route: longRoute,
        status: 401,
        code: 'token_revoked_v3',
      }),
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    expect(findings).toHaveLength(1);
    const finding = findings[0];
    if (finding === undefined) throw new Error('expected a finding');
    const key = `route:${normalizeRoute(longRoute)}|status:401|code:token_revoked_v3`;
    expect(`new_refusal:${key}`.length).toBeGreaterThan(MAX_MECHANISM_CHARS);
    expect(finding.mechanism).toHaveLength(MAX_MECHANISM_CHARS);
    expect(finding.fingerprint).toBe(newRefusalFingerprint('api', key));
    const payload = buildWebhookPayload({
      finding,
      episode: createClosedEpisode(),
      observedAtMs: T0,
      dispatchMode: 'shadow',
    });
    expect(payload.mechanism).toBe(finding.mechanism);
  });

  it('keeps an oversized route mechanism <= 200 chars and builds a valid webhook payload', () => {
    const route = `/${'a'.repeat(600)}`;
    const rows = rowsForActors(['a', 'b', 'c', 'd', 'e'], { route, status: 500 }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', normalizeRoute(route))]),
      windowMinutes: 15,
      surface: 'api',
    });
    expect(findings).toHaveLength(1);
    const finding = findings[0];
    if (finding === undefined) throw new Error('expected a finding');
    expect(finding.mechanism.length).toBeLessThanOrEqual(MAX_MECHANISM_CHARS);
    const payload = buildWebhookPayload({
      finding,
      episode: createClosedEpisode(),
      observedAtMs: T0,
      dispatchMode: 'shadow',
    });
    expect(payload.mechanism.length).toBeLessThanOrEqual(200);
    expect(payload.fingerprint).toBe(finding.fingerprint);
  });

  it('keeps an oversized refusal reason mechanism <= 200 chars by collapsing it to other', () => {
    const findingsFor = (reason: string) =>
      detectNewRefusalReason(
        rowsForActors(['a', 'b', 'c'], {
          status: 403,
          event: 'sign_in_settled',
          reason,
        }),
        { priorRefusalKeys: new Set(), windowMinutes: 60 }
      );
    const oversized = findingsFor('r'.repeat(300))[0];
    expect(oversized?.mechanism.length).toBeLessThanOrEqual(MAX_MECHANISM_CHARS);
    expect(oversized?.mechanism).toContain('reason:other');
    // Distinct safe reasons keep distinct slugs and fingerprints.
    const first = findingsFor('sso_domain_mismatch')[0];
    const second = findingsFor('mfa_required')[0];
    expect(first?.mechanism).not.toBe(second?.mechanism);
    expect(first?.fingerprint).not.toBe(second?.fingerprint);
  });
});

describe('boundEvidence', () => {
  it('slices deploymentId to 128 chars and sampleRoutes to 5 entries', () => {
    const bounded = boundEvidence({
      distinctActors: 3,
      okCount: 0,
      failCount: 5,
      windowMinutes: 15,
      route: `/${'r'.repeat(600)}`,
      deploymentId: 'd'.repeat(300),
      sampleRoutes: Array.from({ length: 7 }, (_, i) => `/s${i}/${'x'.repeat(600)}`),
    });
    expect(bounded.deploymentId).toHaveLength(128);
    expect(bounded.sampleRoutes).toHaveLength(5);
    expect(bounded.sampleRoutes?.every(route => route.length <= 512)).toBe(true);
    expect(bounded.route).toHaveLength(512);
  });
});

describe('boundedRefusalSlug', () => {
  it('lowercases safe values and collapses identifiers to other', () => {
    expect(boundedRefusalSlug('SSO_Domain_Mismatch')).toBe('sso_domain_mismatch');
    expect(boundedRefusalSlug('jane.doe@example.com')).toBe('other');
    expect(boundedRefusalSlug('550e8400-e29b-41d4-a716-446655440000')).toBe('other');
    expect(boundedRefusalSlug('tok_9f8e7d6c5b4a3210fedcba98')).toBe('other');
    expect(boundedRefusalSlug('acct_123456789012345')).toBe('other');
    expect(boundedRefusalSlug('user:381641234567')).toBe('other');
    expect(boundedRefusalSlug('tok_ab12cd34ef')).toBe('other');
    // Identifier digits split across separators still add up whole-slug.
    expect(boundedRefusalSlug('acct_1234_5678_9012')).toBe('other');
    expect(boundedRefusalSlug('user_ab12_cd34_ef56')).toBe('other');
    expect(boundedRefusalSlug('token_revoked_v3')).toBe('token_revoked_v3');
    expect(boundedRefusalSlug('insufficient_funds')).toBe('insufficient_funds');
    expect(boundedRefusalSlug('rate_limited_429')).toBe('rate_limited_429');
    expect(boundedRefusalSlug('x'.repeat(65))).toBe('other');
    expect(boundedRefusalSlug('has spaces')).toBe('other');
    expect(boundedRefusalSlug(undefined)).toBe('');
    expect(boundedRefusalSlug('')).toBe('');
  });
});

describe('wire redaction contract', () => {
  const UUID = '550e8400-e29b-41d4-a716-446655440000';
  const EMAIL = 'jane.doe@example.com';
  const TOKEN = 'tok_9f8e7d6c5b4a3210fedcba98';

  it('no detector finding carries a raw UUID, email, or opaque token', () => {
    const zeroRoute = `/api/users/${UUID}/sessions`;
    const zero = detectZeroSuccess(
      rowsForActors(['a', 'b', 'c', 'd', 'e'], { route: zeroRoute, status: 500 }, 2),
      {
        workedPrior7d: new Set([servedKey('POST', normalizeRoute(zeroRoute))]),
        windowMinutes: 15,
        surface: 'api',
      }
    );
    const refusalByEvent = detectNewRefusalReason(
      rowsForActors(['a', 'b', 'c'], {
        route: `/invite/${EMAIL}/accept`,
        status: 403,
        event: EMAIL,
        reason: TOKEN,
      }),
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    const refusalByCode = detectNewRefusalReason(
      rowsForActors(['a', 'b', 'c'], {
        route: `/api/chat/${TOKEN}/messages`,
        status: 401,
        code: UUID,
      }),
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    const loopRoute = `/api/chat/${TOKEN}/messages`;
    const loopRows = ['a', 'b', 'c'].flatMap(actorId =>
      Array.from({ length: 35 }, (_, i) =>
        row({ actorId, route: loopRoute, status: 401, timestampMs: T0 + i * 1000 })
      )
    );
    const loop = detectRepetitionLoop(loopRows, { windowMinutes: 10, surface: 'api' });
    const release = evaluateReleaseDelta({
      surface: 'api',
      route: `/api/invites/${EMAIL}/checkout`,
      method: 'POST',
      minutesSinceDeploy: 10,
      windowMinutes: 60,
      prior: { okCount: 980, failCount: 20, distinctActors: 100 },
      current: { okCount: 800, failCount: 200, distinctActors: 50 },
    });

    const findings = [
      ...zero,
      ...refusalByEvent,
      ...refusalByCode,
      ...loop,
      ...(release === null ? [] : [release]),
    ];
    expect(findings.map(finding => finding.detectorId).sort()).toEqual([
      'new_refusal_reason',
      'new_refusal_reason',
      'release_delta',
      'repetition_loop',
      'zero_success',
    ]);
    const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const finding of findings) {
      const wireStrings = [
        finding.mechanism,
        finding.evidence.route ?? '',
        ...(finding.evidence.sampleRoutes ?? []),
      ];
      for (const wireString of wireStrings) {
        expect(wireString, finding.detectorId).not.toContain(UUID);
        expect(wireString, finding.detectorId).not.toContain(EMAIL);
        expect(wireString, finding.detectorId).not.toContain(TOKEN);
        expect(wireString, finding.detectorId).not.toMatch(uuidPattern);
        expect(wireString, finding.detectorId).not.toContain('@');
      }
    }
    expect(zero[0]?.evidence.route).toBe('/api/users/[id]/sessions');
    expect(loop[0]?.evidence.route).toBe('/api/chat/[param]/messages');
    expect(refusalByEvent[0]?.mechanism).toContain('other');
  });
});
