import { describe, expect, it } from 'vitest';

import {
  detectNewRefusalReason,
  detectRepetitionLoop,
  detectZeroSuccess,
  DETECTOR_APL_TEMPLATES,
  evaluateReleaseDelta,
  refusalKey,
} from './detectors';
import {
  classifyNoise,
  expandTrpcBatch,
  filterSignalRows,
  normalizeRoute,
  servedKey,
  type SignalEventRow,
} from './noise-filters';

const T0 = 1_700_000_000_000;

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

  it('keeps a real 500 from a human actor', () => {
    expect(filterSignalRows([row()])).toHaveLength(1);
  });
});

describe('detectZeroSuccess', () => {
  const worked = new Set([servedKey('POST', '/github/link')]);

  it('fires for /github/link failing for every actor after working in the prior 7d', () => {
    const rows = rowsForActors(['a', 'b', 'c'], { route: '/github/link?next=/home' }, 2);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: worked,
      windowMinutes: 15,
      surface: 'web',
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.detectorId).toBe('zero_success');
    expect(findings[0]?.signalClass).toBe('A');
    expect(findings[0]?.evidence).toMatchObject({ distinctActors: 3, okCount: 0, failCount: 6 });
  });

  it('fires for a surface first seen in the current deployment', () => {
    const rows = rowsForActors(['a', 'b', 'c']);
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set(),
      firstSeenInDeployment: worked,
      currentDeploymentId: 'deploy-2',
      windowMinutes: 15,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence.deploymentId).toBe('deploy-2');
  });

  it('does not fire when any actor succeeds', () => {
    const rows = [...rowsForActors(['a', 'b', 'c']), row({ status: 200, actorId: 'd' })];
    expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
  });

  it('does not fire for a single failing actor (bad-BYOK control shape)', () => {
    const rows = rowsForActors(['only-one'], {}, 20);
    expect(detectZeroSuccess(rows, { workedPrior7d: worked, windowMinutes: 15 })).toEqual([]);
  });

  it('does not fire for a never-worked, not-new surface', () => {
    const rows = rowsForActors(['a', 'b', 'c']);
    expect(detectZeroSuccess(rows, { workedPrior7d: new Set(), windowMinutes: 15 })).toEqual([]);
  });

  it('does not fire on WAF, 404, or synthetic evidence', () => {
    for (const overrides of [
      { wafAction: 'block' },
      { status: 404 },
      { status: 405 },
      { synthetic: true },
    ]) {
      const rows = rowsForActors(['a', 'b', 'c'], overrides);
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
    expect(refusalKey(sample)).toBe('route:/github/link|status:401|code:TOKEN_REVOKED_V3');
  });

  it('does not fire for a refusal seen in the prior 14d', () => {
    const rows = rowsForActors(['a', 'b', 'c'], {
      status: 403,
      event: 'sign_in_settled',
      reason: 'known',
    });
    const prior = new Set([refusalKey(rows[0] as SignalEventRow)]);
    expect(detectNewRefusalReason(rows, { priorRefusalKeys: prior, windowMinutes: 60 })).toEqual(
      []
    );
  });

  it('does not fire when the 3 actors are spread beyond the 1h window', () => {
    const rows = ['a', 'b', 'c'].map((actorId, i) =>
      row({
        actorId,
        status: 403,
        event: 'sign_in_settled',
        reason: 'new',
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

  it('does not fire below 3 distinct actors', () => {
    expect(
      evaluateReleaseDelta({ ...base, current: { okCount: 0, failCount: 10, distinctActors: 2 } })
    ).toBeNull();
  });
});

describe('DETECTOR_APL_TEMPLATES', () => {
  it('provides a replayable template per row detector with no baked-in dataset', () => {
    for (const template of Object.values(DETECTOR_APL_TEMPLATES)) {
      expect(template.apl).toContain('{dataset}');
      expect(template.windowMinutes).toBeGreaterThan(0);
    }
    expect(Object.keys(DETECTOR_APL_TEMPLATES).sort()).toEqual([
      'new_refusal_reason',
      'release_delta',
      'repetition_loop',
      'zero_success',
    ]);
  });
});
