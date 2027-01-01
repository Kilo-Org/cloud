import { SANDBOX_DESCRIPTOR_BY_COMPUTE_INSTANCE } from '@kilocode/app-shared/cloud-agent';
import { createElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate, formatDuration } from '@/lib/format';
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
const RATE = isolateLtrBidiText(
  i18n.t('cloudAgent.compute.perHour', { rate: '$7.20' }).replaceAll('/', '/\u200E')
);

function chargesFor(seconds: number, hasUnchargedUsage?: boolean): SessionComputeCharges {
  return {
    ...(hasUnchargedUsage === undefined ? {} : { hasUnchargedUsage }),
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

function emptyCharges(hasUnchargedUsage?: boolean): SessionComputeCharges {
  return {
    ...(hasUnchargedUsage === undefined ? {} : { hasUnchargedUsage }),
    amountMicrodollars: 0,
    seconds: 0,
    scope: 'session',
    earlierRuns: null,
    runs: [],
  };
}

function renderCharges(charges: SessionComputeCharges): TestRenderer.ReactTestRenderer {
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

function renderSection(
  seconds: number,
  hasUnchargedUsage?: boolean
): TestRenderer.ReactTestRenderer {
  return renderCharges(chargesFor(seconds, hasUnchargedUsage));
}

function measureLine(renderer: TestRenderer.ReactTestRenderer): string {
  const line = renderer.root
    .findAll(node => node.type === Text)
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string')
    .find(value => value === RATE || value.includes('×'));
  if (line === undefined) {
    throw new Error('the run row painted no measure line');
  }
  return line;
}

function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => node.type === Text)
    .flatMap(node => {
      const children: unknown = node.props.children;
      if (typeof children === 'string') {
        return [children];
      }
      if (Array.isArray(children)) {
        return [children.filter((value): value is string => typeof value === 'string').join('')];
      }
      return [];
    });
}

beforeEach(() => {
  holder.rates = [];
});

describe('SessionComputeSection run rows', () => {
  it('omits the duration of a run that has recorded no time, so no bare separator is painted', () => {
    const renderer = renderSection(0);

    expect(measureLine(renderer)).toBe(RATE);
    expect(measureLine(renderer)).not.toContain('×');

    renderer.unmount();
  });

  it('paints the measured time beside the rate once the run has recorded one', () => {
    const renderer = renderSection(120);

    expect(measureLine(renderer)).toBe(`${formatDuration(120, i18n.language)} × ${RATE}`);

    renderer.unmount();
  });

  it('paints the recorded end time for a closed run even when the legacy flag is true', () => {
    const stoppedAt = '2026-11-12T10:30:00.000Z';
    const charges = chargesFor(120);
    const run = charges.runs[0];
    if (run === undefined) {
      throw new Error('expected a charged run');
    }
    Object.assign(run, { stoppedAt, running: true });
    const renderer = renderCharges(charges);

    const start = new Date('2026-11-12T10:00:00.000Z');
    const startDay = formatDate(start, i18n.language, { month: 'short', day: 'numeric' });
    const startLabel = `${startDay} ${formatClockTime(start, i18n.language)}`;
    const endLabel = formatClockTime(new Date(stoppedAt), i18n.language);
    expect(texts(renderer)).toContain(`${startLabel} – ${endLabel}`);
    expect(texts(renderer).some(line => line.includes(i18n.t('cloudAgent.compute.now')))).toBe(
      false
    );

    renderer.unmount();
  });
});

describe('SessionComputeSection uncharged usage', () => {
  it('shows no charge when charged runs are empty but uncharged usage ran', () => {
    const renderer = renderCharges(emptyCharges(true));

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.noCharge'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noUsage'));

    renderer.unmount();
  });

  it('keeps no usage yet when charged runs are empty and uncharged usage is absent', () => {
    const renderer = renderCharges(emptyCharges());

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.noUsage'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));

    renderer.unmount();
  });

  it('keeps no usage yet when charged runs are empty and uncharged usage is false', () => {
    const renderer = renderCharges(emptyCharges(false));

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.noUsage'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.noCharge'));

    renderer.unmount();
  });

  it('shows the additional uncharged compute note beside charged runs', () => {
    const renderer = renderSection(120, true);

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.additionalUncharged'));

    renderer.unmount();
  });

  it('omits the additional uncharged compute note when only charged runs exist', () => {
    const renderer = renderSection(120);

    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.additionalUncharged'));

    renderer.unmount();
  });
});

describe('SessionComputeSection current rates', () => {
  it('renders the full per-hour rate without single-line truncation', () => {
    holder.rates = [
      {
        instance: 'standard-3',
        skuId: 'cloud-agent-containers-standard-3-2026-09',
        hourlyUsd: 7.2,
        available: true,
      },
    ];
    const renderer = renderSection(60);
    const rateNode = renderer.root
      .findAll(node => node.type === Text)
      .find(node => node.props.children === RATE);

    expect(rateNode).toBeDefined();
    expect(rateNode?.props.numberOfLines).toBeUndefined();

    renderer.unmount();
  });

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
    const renderer = renderSection(60);

    expect(texts(renderer)).toContain(i18n.t('cloudAgent.compute.largeSandbox'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.mediumSandbox'));

    renderer.unmount();
  });

  it('follows a shared sandbox descriptor label when no localized copy matches it', () => {
    const descriptor = SANDBOX_DESCRIPTOR_BY_COMPUTE_INSTANCE['standard-3'];
    const originalLabel = descriptor.label;
    descriptor.label = 'Extra large';
    holder.rates = [
      {
        instance: 'standard-3',
        skuId: 'cloud-agent-containers-standard-3-2026-09',
        hourlyUsd: 7.2,
        available: true,
      },
    ];
    const renderer = renderSection(60);
    try {
      expect(texts(renderer)).toContain('Extra large');
      expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.mediumSandbox'));
    } finally {
      descriptor.label = originalLabel;
      renderer.unmount();
    }
  });

  it('omits rows and the current rates heading for a rate without a shared SKU mapping', () => {
    holder.rates = [
      {
        instance: 'standard-3',
        skuId: 'cloud-agent-containers-unknown-2026-09' as SessionComputeRate['skuId'],
        hourlyUsd: 7.2,
        available: true,
      },
    ];
    const renderer = renderSection(60);

    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.currentRates'));
    expect(texts(renderer)).not.toContain(i18n.t('cloudAgent.compute.mediumSandbox'));

    renderer.unmount();
  });
});
