import { createElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { formatDuration } from '@/lib/format';
import { type SessionComputeCharges, type SessionComputeRate } from '@/lib/session-compute-total';

import { SessionComputeSection } from './session-compute-section';

const holder = vi.hoisted(() => ({ rates: [] as SessionComputeRate[] }));

vi.mock('@/lib/hooks/use-session-compute', () => ({
  useSessionComputeCharges: () => ({ data: undefined, isError: false, refetch: vi.fn() }),
  useComputeRates: () => ({ data: holder.rates }),
}));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => i18n.t(key) }),
  };
});
vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});

const RATE_CENTS_PER_SECOND = 0.2;
const RATE = i18n.t('cloudAgent.compute.perHour', { rate: '$7.20' });
const ISOLATED_RATE = isolateBidiText(
  i18n.t('cloudAgent.compute.perHour', { rate: isolateLtrBidiText('$7.20') })
);
const BIDI_CONTROLS = /[\u2066-\u2069]/gu;

function chargesFor(seconds: number): SessionComputeCharges {
  return {
    amountMicrodollars: 720_000,
    seconds,
    scope: 'session',
    earlierRuns: null,
    runs: [
      {
        startedAt: '2026-11-12T10:00:00.000Z',
        stoppedAt: null,
        running: true,
        instance: 'standard-3',
        rateCentsPerSecond: RATE_CENTS_PER_SECOND,
        seconds,
        amountMicrodollars: 720_000,
      },
    ],
  };
}

function renderSection(charges: SessionComputeCharges): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SessionComputeSection, {
        charges,
        isError: false,
        onRetry: vi.fn<() => void>(),
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function measureLine(renderer: TestRenderer.ReactTestRenderer): string {
  const line = renderer.root
    .findAll(node => node.type === Text)
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string')
    .find(value => value.replaceAll(BIDI_CONTROLS, '') === RATE || value.includes('×'));
  if (line === undefined) {
    throw new Error('the run row painted no measure line');
  }
  return line;
}

function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => node.type === Text)
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

beforeEach(() => {
  holder.rates = [];
});

describe('SessionComputeSection run rows', () => {
  it('omits the duration of a run that has recorded no time, so no bare separator is painted', () => {
    const renderer = renderSection(chargesFor(0));

    expect(measureLine(renderer)).toBe(ISOLATED_RATE);
    expect(measureLine(renderer)).not.toContain('×');

    renderer.unmount();
  });

  it('paints the measured time beside the rate once the run has recorded one', () => {
    const renderer = renderSection(chargesFor(120));

    expect(measureLine(renderer)).toBe(
      `${isolateBidiText(formatDuration(120, i18n.language))} × ${ISOLATED_RATE}`
    );

    renderer.unmount();
  });
});

describe('SessionComputeSection current rates', () => {
  it('names only the sandbox sizes the catalogue still sells', () => {
    holder.rates = [
      {
        instance: 'standard-3',
        skuId: 'cloud-agent-containers-standard-3-2026-09',
        hourlyUsd: 7.2,
        available: false,
      },
      {
        instance: 'standard-4',
        skuId: 'cloud-agent-containers-standard-4-2026-09',
        hourlyUsd: 14.4,
        available: true,
      },
    ];
    const renderer = renderSection(chargesFor(60));

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.largeSandbox'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.mediumSandbox'));

    renderer.unmount();
  });
});

describe('SessionComputeSection uncharged compute history', () => {
  const NO_RUNS: SessionComputeCharges = {
    amountMicrodollars: 0,
    seconds: 0,
    scope: 'session',
    earlierRuns: null,
    runs: [],
  };

  it('shows no usage yet when there are no charged runs and no uncharged history', () => {
    const renderer = renderSection(NO_RUNS);

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.noUsage'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.additionalNoCharge'));

    renderer.unmount();
  });

  it('shows no charge when there are no charged runs but uncharged compute ran', () => {
    const renderer = renderSection({ ...NO_RUNS, hasUnchargedUsage: true });

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noUsage'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.additionalNoCharge'));

    renderer.unmount();
  });

  it('omits the uncharged note when charged runs have no uncharged history', () => {
    const renderer = renderSection(chargesFor(120));

    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.additionalNoCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noUsage'));

    renderer.unmount();
  });

  it('shows the uncharged note beside charged runs when uncharged compute also ran', () => {
    const renderer = renderSection({ ...chargesFor(120), hasUnchargedUsage: true });

    expect(measureLine(renderer)).toBe(
      `${isolateBidiText(formatDuration(120, i18n.language))} × ${ISOLATED_RATE}`
    );
    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.additionalNoCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noUsage'));

    renderer.unmount();
  });

  it('keeps earlier activity instead of empty-usage copy and notes uncharged compute', () => {
    const listedRuns = Array.from({ length: 10 }, (_, index) => ({
      startedAt: new Date(Date.UTC(2026, 10, 12, 10, index)).toISOString(),
      stoppedAt: new Date(Date.UTC(2026, 10, 12, 10, index, 2)).toISOString(),
      running: false,
      instance: 'standard-3' as const,
      rateCentsPerSecond: RATE_CENTS_PER_SECOND,
      seconds: 120,
      amountMicrodollars: 240_000,
    }));
    const renderer = renderSection({
      amountMicrodollars: 3_600_000,
      seconds: 1_800,
      scope: 'session',
      runs: listedRuns,
      earlierRuns: { count: 3, seconds: 600, amountMicrodollars: 1_200_000 },
      hasUnchargedUsage: true,
    });

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.earlierActivity'));
    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.additionalNoCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noUsage'));

    renderer.unmount();
  });
});
