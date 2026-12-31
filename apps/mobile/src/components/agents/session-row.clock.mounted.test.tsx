import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { formatClockTime } from '@/lib/format';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import type * as IntlCache from '@/lib/intl-cache';

import { StoredSessionRow } from './session-row';

const rowProbe = vi.hoisted(() => ({ renders: 0 }));
const deviceClock = vi.hoisted(() => ({ uses24hour: null as boolean | null }));

vi.mock('@/lib/intl-cache', async importOriginal => {
  const actual = (await importOriginal()) as typeof IntlCache;
  return {
    ...actual,
    deviceUses24hourClock: () => deviceClock.uses24hour,
  };
});

vi.mock('@/components/ui/session-row', () => ({
  SessionRow: (props: Record<string, unknown>) => {
    rowProbe.renders += 1;
    return createElement('SessionRowProbe', props);
  },
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Platform: { OS: 'ios' },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedSoft: '#999999', mutedForeground: '#999999' }),
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: vi.fn().mockResolvedValue(null),
  setItem: vi.fn().mockResolvedValue(undefined),
  listEntryValues: vi.fn().mockResolvedValue([]),
  setItems: vi.fn().mockResolvedValue(undefined),
  removeItems: vi.fn().mockResolvedValue(undefined),
  clearScope: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/a11y/announce', () => ({ requestA11yFocus: vi.fn() }));
vi.mock('@/lib/agent-session-cache', () => ({ prefetchSessionTranscript: vi.fn() }));
vi.mock('@/lib/session-attention', () => ({
  attentionRaiseId: (
    statusUpdatedAt: string | null | undefined,
    status: string | null | undefined
  ) => statusUpdatedAt ?? status ?? null,
  isAttentionAcked: () => false,
  reconcileSessionAttention: vi.fn(),
  shouldShowNeedsInput: () => false,
  useSessionAttentionHydration: () => 'ready',
  useSessionAttentionRevision: () => 0,
}));
vi.mock('./session-platform-icon', () => ({
  selectRowPlatformPresentation: () => ({ iconKind: null, spokenPlatform: null }),
  SessionPlatformIcon: () => null,
}));

const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z');
const FIVE_MINUTES = 5 * 60_000;
const anchor = new Date(BASE_TIME - FIVE_MINUTES).toISOString();

const session = {
  session_id: 'stored-clock-1',
  title: 'Fix login bug',
  git_url: null,
  cloud_agent_session_id: null,
  created_on_platform: 'cli',
  created_at: anchor,
  updated_at: anchor,
  git_branch: null,
  status: null,
  status_updated_at: null,
  total_cost_microdollars: null,
};

const queryClient = new QueryClient();
const mounted: TestRenderer.ReactTestRenderer[] = [];

function mountRow(
  overrides: Partial<Parameters<typeof StoredSessionRow>[0]> = {}
): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(StoredSessionRow, {
          session,
          sortBy: 'updated_at',
          onPress: () => undefined,
          ...overrides,
        })
      )
    );
  });
  const mountedRenderer = renderer as unknown as TestRenderer.ReactTestRenderer;
  mounted.push(mountedRenderer);
  return mountedRenderer;
}

function hostProps(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): Record<string, unknown> | undefined {
  return renderer.root.findAll(node => node.type === type)[0]?.props;
}

function rowMeta(renderer: TestRenderer.ReactTestRenderer): string | undefined {
  return hostProps(renderer, 'SessionRowProbe')?.meta as string | undefined;
}

function accessibilityLabel(renderer: TestRenderer.ReactTestRenderer): string | undefined {
  return hostProps(renderer, 'Pressable')?.accessibilityLabel as string | undefined;
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('StoredSessionRow quantized relative-time clock', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    rowProbe.renders = 0;
    deviceClock.uses24hour = null;
  });

  afterEach(async () => {
    act(() => {
      for (const renderer of mounted.splice(0)) {
        renderer.unmount();
      }
    });
    resetNowTickersForTests();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
    deviceClock.uses24hour = null;
    await i18n.changeLanguage('en');
  });

  it('does not repaint on sub-minute ticks and updates visible and spoken meta on the bucket boundary', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const renderer = mountRow();

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(rowMeta(renderer)).toBe('5 MINUTES AGO');
    expect(accessibilityLabel(renderer)).toContain('5 minutes ago');
    const rendersAtMount = rowProbe.renders;

    await advance(10_000);
    await advance(10_000);
    await advance(10_000);
    await advance(10_000);
    await advance(10_000);
    expect(rowProbe.renders).toBe(rendersAtMount);
    expect(rowMeta(renderer)).toBe('5 MINUTES AGO');

    await advance(10_000);
    expect(rowProbe.renders).toBeGreaterThan(rendersAtMount);
    expect(rowMeta(renderer)).toBe('6 MINUTES AGO');
    expect(accessibilityLabel(renderer)).toContain('6 minutes ago');
  });

  it('does not subscribe or tick for a missing or unparsable timestamp', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const renderer = mountRow({
      session: { ...session, created_at: 'not-a-timestamp', updated_at: 'not-a-timestamp' },
    });

    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 10_000);
    const rendersAtMount = rowProbe.renders;
    await advance(60_000);
    expect(rowProbe.renders).toBe(rendersAtMount);
    expect(rowMeta(renderer)).toBe('');
  });

  it('quantizes a sectioned row against its local calendar day, not its timestamp time of day', () => {
    const sectionAnchor = new Date('2026-01-01T20:00:00.000Z').toISOString();
    vi.setSystemTime(Date.parse('2026-01-03T01:00:00.000Z'));
    const renderer = mountRow({
      session: { ...session, created_at: sectionAnchor, updated_at: sectionAnchor },
      sectionTitle: 'Thursday',
      timeZone: 'UTC',
    });

    expect(rowMeta(renderer)).toBe('2 DAYS AGO');
    expect(accessibilityLabel(renderer)).toContain('2 days ago');
  });

  it('refreshes a section-aware clock when the device 12/24-hour setting changes', async () => {
    const yesterdayAnchor = new Date(BASE_TIME - 24 * 60 * 60_000).toISOString();
    const date = new Date(yesterdayAnchor);
    deviceClock.uses24hour = false;
    const renderer = mountRow({
      session: { ...session, created_at: yesterdayAnchor, updated_at: yesterdayAnchor },
      sectionTitle: 'Yesterday',
      timeZone: 'UTC',
    });
    const spokenBefore = accessibilityLabel(renderer);
    const before = formatClockTime(date, 'en', 'UTC').toLocaleUpperCase('en');

    expect(rowMeta(renderer)).toBe(before);
    expect(rowMeta(renderer)).not.toBe('YESTERDAY');

    deviceClock.uses24hour = true;
    await advance(10_000);
    const after = formatClockTime(date, 'en', 'UTC').toLocaleUpperCase('en');
    expect(after).not.toBe(before);
    expect(rowMeta(renderer)).toBe(after);
    expect(accessibilityLabel(renderer)).not.toBe(spokenBefore);
    expect(accessibilityLabel(renderer)).toContain(formatClockTime(date, 'en', 'UTC'));
  });

  it('refreshes a scheduled row with a wake time on every tick', async () => {
    const scheduledAt = new Date(BASE_TIME + 60 * 60_000).toISOString();
    const expectedWake = new Intl.DateTimeFormat('en', {
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(scheduledAt));
    const renderer = mountRow({
      session: { ...session, status: 'scheduled', scheduledAt },
    });

    expect(rowMeta(renderer)).toBe('5 MINUTES AGO');
    expect(hostProps(renderer, 'SessionRowProbe')?.scheduledWake).toBe(expectedWake);
    const rendersAtMount = rowProbe.renders;

    await advance(10_000);
    expect(rowProbe.renders).toBeGreaterThan(rendersAtMount);
    expect(hostProps(renderer, 'SessionRowProbe')?.scheduledWake).toBe(expectedWake);
  });

  it('does not refresh a scheduled row that carries no wake time on sub-minute ticks', async () => {
    mountRow({ session: { ...session, status: 'scheduled' } });
    const rendersAtMount = rowProbe.renders;

    await advance(10_000);
    expect(rowProbe.renders).toBe(rendersAtMount);
  });
});
