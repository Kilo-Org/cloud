import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { UNMEASURED_VALUE } from '@/lib/format';

import {
  resolveSandboxComputeRateValue,
  sandboxComputeInstance,
  sandboxComputeInstanceLabel,
  type SandboxComputePolicyStatus,
  type SandboxComputeRate,
} from './sandbox-status-copy';

function perHour(rate: string): string {
  return i18n.t('cloudAgent.compute.perHour', { rate: isolateLtrBidiText(rate) });
}

const paidRate: SandboxComputeRate = { hourlyUsd: 0.18, available: true };

function snapshot(provider: string, sandboxType?: string): unknown {
  return { provider, runtime: sandboxType === undefined ? undefined : { sandboxType } };
}

describe('sandboxComputeInstance', () => {
  it('maps the Cloudflare Containers standard sizes to their compute instances', () => {
    expect(sandboxComputeInstance(snapshot('Cloudflare Containers', 'containers-standard-3'))).toBe(
      'standard-3'
    );
    expect(sandboxComputeInstance(snapshot('Cloudflare Containers', 'containers-standard-4'))).toBe(
      'standard-4'
    );
  });

  it('ignores other providers, other sandbox types, and malformed snapshots', () => {
    expect(sandboxComputeInstance(snapshot('Cloudflare', 'containers-standard-3'))).toBeNull();
    expect(sandboxComputeInstance(snapshot('Cloudflare Containers', 'shared'))).toBeNull();
    expect(sandboxComputeInstance(snapshot('Cloudflare Containers'))).toBeNull();
    expect(sandboxComputeInstance(null)).toBeNull();
    expect(sandboxComputeInstance('unknown')).toBeNull();
  });
});

describe('sandboxComputeInstanceLabel', () => {
  it('names the sandbox size with the existing compute labels', () => {
    expect(sandboxComputeInstanceLabel('standard-3')).toBe(
      i18n.t('cloudAgent.compute.mediumSandbox')
    );
    expect(sandboxComputeInstanceLabel('standard-4')).toBe(
      i18n.t('cloudAgent.compute.largeSandbox')
    );
  });
});

describe('resolveSandboxComputeRateValue', () => {
  const charged: SandboxComputePolicyStatus = {
    policy: 'charged',
    admitted: true,
    billingMode: 'paid',
  };

  it('shows the unmeasured placeholder while the policy or rate is unresolved', () => {
    expect(resolveSandboxComputeRateValue(undefined, paidRate)).toBe(UNMEASURED_VALUE);
    expect(resolveSandboxComputeRateValue({ policy: 'charged' }, paidRate)).toBe(UNMEASURED_VALUE);
    expect(resolveSandboxComputeRateValue(charged, undefined)).toBe(UNMEASURED_VALUE);
  });

  it('keeps policy labels ahead of unresolved and unavailable rates', () => {
    const shadow = { policy: 'shadow', admitted: true, billingMode: 'shadow' } as const;
    const exempt = { policy: 'exempt', admitted: true, billingMode: 'paid' } as const;
    const unavailable = { hourlyUsd: 0.18, available: false };
    const rollout = i18n.t('agentChat.environment.computeNoChargeRollout');
    const included = i18n.t('agentChat.environment.computeIncluded');
    expect(resolveSandboxComputeRateValue(shadow, undefined)).toBe(rollout);
    expect(resolveSandboxComputeRateValue(shadow, unavailable)).toBe(rollout);
    expect(resolveSandboxComputeRateValue(exempt, undefined)).toBe(included);
    expect(resolveSandboxComputeRateValue(exempt, unavailable)).toBe(included);
    expect(
      resolveSandboxComputeRateValue(
        { policy: 'shadow', admitted: false, billingMode: 'shadow' },
        paidRate
      )
    ).toBe(i18n.t('agentChat.modelSelector.unavailable'));
  });

  it('reports unavailable pricing for unusable rates', () => {
    const unavailable = i18n.t('credits.priceUnavailable');
    const rates: readonly SandboxComputeRate[] = [
      { hourlyUsd: 0.18, available: false },
      { hourlyUsd: null, available: true },
      { hourlyUsd: Number.NaN, available: true },
      { hourlyUsd: Number.POSITIVE_INFINITY, available: true },
      { hourlyUsd: 0, available: true },
      { hourlyUsd: -1, available: true },
    ];
    for (const rate of rates) {
      expect(resolveSandboxComputeRateValue(charged, rate)).toBe(unavailable);
    }
  });

  it('renders a paid rate without the upcoming label', () => {
    const value = resolveSandboxComputeRateValue(charged, paidRate);
    expect(value).toBe(perHour('~$0.18'));
    expect(value).not.toContain(i18n.t('agentChat.environment.computeUpcoming'));
  });

  it('labels an omitted-policy shadow-mode rate as an upcoming compute price', () => {
    expect(resolveSandboxComputeRateValue({ billingMode: 'shadow' }, paidRate)).toBe(
      `${i18n.t('agentChat.environment.computeUpcoming')}: ${perHour('~$0.18')}`
    );
  });

  it('renders a positive sub-cent rate with the less-than prefix and LTR isolation', () => {
    expect(resolveSandboxComputeRateValue(charged, { hourlyUsd: 0.001, available: true })).toBe(
      perHour('<$0.01')
    );
  });
});
