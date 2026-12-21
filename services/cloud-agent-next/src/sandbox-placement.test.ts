import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  isEgressEligibleSandbox,
  isIsolatedSandboxPlacement,
  resolveSandboxIdClass,
  selectControlPlaneSandbox,
  type SandboxKind,
} from './sandbox-placement.js';
import {
  assertSandboxBillingAllocation,
  SANDBOX_USAGE_SKUS,
  type SandboxClassName,
} from './container-usage-context.js';
import type { SandboxId } from './types.js';

const SESSION_ID = 'workspace_420ae020-e3c4-4e67-878b-66672c3d997e';
const PLACED_ID = `sbx-${'a'.repeat(48)}` as SandboxId;

/** The legacy prefixed key that encoded each kind before the stored kind existed. */
const LEGACY_KEY: Record<SandboxKind, SandboxId> = {
  isolated: `ses-${'a'.repeat(48)}`,
  'isolated-standard': `istd-${'a'.repeat(48)}`,
  'code-review': `crv-${'a'.repeat(48)}`,
  shared: `usr-${'a'.repeat(48)}`,
};

function sha256Key(input: string): string {
  return `sbx-${createHash('sha256').update(input).digest('hex').slice(0, 48)}`;
}

function billingInput(sandboxKind: SandboxKind) {
  return {
    sandboxId: PLACED_ID,
    subject: { type: 'user', id: 'user-1' },
    actor: { type: 'user', id: 'user-1' },
    ...(sandboxKind === 'shared'
      ? {}
      : { sessionId: SESSION_ID, metadata: { origin: 'cloud-agent' } }),
  } as const;
}

const KINDS = ['isolated', 'isolated-standard', 'code-review', 'shared'] as const;

describe('placed key billing parity with the legacy prefix table', () => {
  it.each(KINDS)('bills %s in exactly the pools its legacy key bills in', kind => {
    for (const className of Object.keys(SANDBOX_USAGE_SKUS) as SandboxClassName[]) {
      const legacy = () =>
        assertSandboxBillingAllocation(className, {
          ...billingInput(kind),
          sandboxId: LEGACY_KEY[kind],
        });
      const placed = () =>
        assertSandboxBillingAllocation(className, { ...billingInput(kind), sandboxKind: kind });
      let legacyAccepted = true;
      try {
        legacy();
      } catch {
        legacyAccepted = false;
      }
      if (legacyAccepted) expect(placed).not.toThrow();
      else expect(placed).toThrow();
    }
  });
});

describe('selectControlPlaneSandbox', () => {
  it('isolates a session by default', async () => {
    const envCases = [{}];
    for (const env of envCases) {
      const decision = await selectControlPlaneSandbox({
        env,
        sessionId: SESSION_ID,
        userId: 'user-1',
        orgId: 'org-2',
        codeReview: false,
      });

      expect(decision).toEqual({
        sandboxId: sha256Key(`control-isolated-v1:${SESSION_ID}`),
        provider: 'cloudflare-containers',
        sandboxKind: 'isolated',
      });
    }
  });

  it('rejects the retired shared allocation', async () => {
    await expect(
      selectControlPlaneSandbox({
        env: {},
        sessionId: SESSION_ID,
        userId: 'user-1',
        orgId: 'org-1',
        codeReview: false,
        sandboxAllocation: 'cloudflare-shared',
      })
    ).rejects.toThrow('Shared sandboxes are retired');
  });

  it('defaults code review to Cloudflare Containers', async () => {
    const decision = await selectControlPlaneSandbox({
      env: {},
      sessionId: SESSION_ID,
      userId: 'user-1',
      orgId: 'org-1',
      codeReview: true,
    });

    expect(decision).toEqual({
      sandboxId: sha256Key(`control-isolated-v1:${SESSION_ID}`),
      provider: 'cloudflare-containers',
      sandboxKind: 'code-review',
    });
  });

  it.each([
    ['cloudflare-single', 'cloudflare', 'isolated'],
    ['isolated-standard', 'cloudflare', 'isolated-standard'],
    ['vercel-small', 'vercel', 'isolated'],
    ['cloudflare-containers-standard-3', 'cloudflare-containers', 'isolated'],
  ] as const)('places an explicit %s allocation', async (allocation, provider, sandboxKind) => {
    const decision = await selectControlPlaneSandbox({
      env: {},
      sessionId: SESSION_ID,
      userId: 'user-1',
      orgId: 'org-1',
      codeReview: false,
      sandboxAllocation: allocation,
    });

    expect(decision.provider).toBe(provider);
    expect(decision.sandboxKind).toBe(sandboxKind);
  });

  it('defaults an isolated session to Cloudflare Containers', async () => {
    const decision = await selectControlPlaneSandbox({
      env: {},
      sessionId: SESSION_ID,
      userId: 'user-1',
      codeReview: false,
    });

    expect(decision.provider).toBe('cloudflare-containers');
    expect(decision.sandboxKind).toBe('isolated');
  });

  it.each([
    ['aws-ec2-16g', 'aws-ec2', 'isolated-small'],
    ['vercel-large', 'vercel', 'isolated-small'],
  ] as const)(
    'places a code review on its chosen %s allocation as a normal placed sandbox',
    async (allocation, provider, idClass) => {
      const decision = await selectControlPlaneSandbox({
        env: {},
        sessionId: SESSION_ID,
        userId: 'user-1',
        codeReview: true,
        sandboxAllocation: allocation,
        requestedAllocation: allocation,
      });

      expect(decision.provider).toBe(provider);
      expect(decision.sandboxKind).toBe('isolated');
      expect(
        resolveSandboxIdClass({ sandboxId: decision.sandboxId, sandboxKind: decision.sandboxKind })
      ).toBe(idClass);
    }
  );
});

describe('placed key fail-closed routing', () => {
  it('rejects a placed key without its kind and a legacy key with one', () => {
    expect(() => resolveSandboxIdClass({ sandboxId: PLACED_ID })).toThrow(
      'Sandbox key and kind do not match'
    );
    expect(() =>
      resolveSandboxIdClass({ sandboxId: LEGACY_KEY.isolated, sandboxKind: 'isolated' })
    ).toThrow('Sandbox key and kind do not match');
  });

  it('keeps historical legacy keys decodable by prefix', () => {
    expect(resolveSandboxIdClass({ sandboxId: LEGACY_KEY.isolated })).toBe('isolated-small');
    expect(resolveSandboxIdClass({ sandboxId: LEGACY_KEY['code-review'] })).toBe('code-review');
    expect(resolveSandboxIdClass({ sandboxId: LEGACY_KEY.shared })).toBe('shared');
  });
});

describe('sandbox egress eligibility', () => {
  const egress = { egressMode: 'allowlist', egressAudit: true } as const;

  it.each(KINDS)('treats only the isolated kind as isolated: %s', kind => {
    expect(isIsolatedSandboxPlacement({ sandboxId: PLACED_ID, sandboxKind: kind })).toBe(
      kind === 'isolated'
    );
  });

  it('keeps the legacy ses- fallback when no kind is stored', () => {
    expect(isIsolatedSandboxPlacement({ sandboxId: LEGACY_KEY.isolated })).toBe(true);
    expect(isIsolatedSandboxPlacement({ sandboxId: LEGACY_KEY.shared })).toBe(false);
    expect(isIsolatedSandboxPlacement({ sandboxId: PLACED_ID })).toBe(false);
  });

  it.each([
    {
      provider: 'cloudflare-containers' as const,
      sandboxId: LEGACY_KEY.isolated,
      sandboxKind: undefined,
    },
    {
      provider: 'cloudflare-containers' as const,
      sandboxId: PLACED_ID,
      sandboxKind: 'isolated' as const,
    },
  ])('allows an egress request on an isolated placement: %j', placement => {
    expect(isEgressEligibleSandbox({ ...placement, ...egress })).toBe(true);
  });

  it.each([
    { provider: 'cloudflare' as const, sandboxId: LEGACY_KEY.isolated },
    { provider: 'cloudflare-containers' as const, sandboxId: LEGACY_KEY.shared },
    {
      provider: 'cloudflare-containers' as const,
      sandboxId: PLACED_ID,
      sandboxKind: 'isolated-standard' as const,
    },
    {
      provider: 'cloudflare-containers' as const,
      sandboxId: LEGACY_KEY.isolated,
      sandboxRoute: { kind: 'shared' },
    },
  ])('rejects an egress request on an ineligible placement: %j', placement => {
    expect(isEgressEligibleSandbox({ ...placement, ...egress })).toBe(false);
  });

  it('accepts a key-agnostic selection without a kind but rejects non-isolated kinds', () => {
    expect(
      isEgressEligibleSandbox({
        provider: 'cloudflare-containers',
        ...egress,
        keyAgnostic: true,
      })
    ).toBe(true);
    expect(
      isEgressEligibleSandbox({
        provider: 'cloudflare-containers',
        ...egress,
        sandboxKind: 'shared',
        keyAgnostic: true,
      })
    ).toBe(false);
  });
});
