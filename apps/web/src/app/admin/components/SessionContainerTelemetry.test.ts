import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { describe, expect, it, jest } from '@jest/globals';

import {
  containerMetricSeriesLabel,
  deriveContainerTelemetry,
  deriveMemoryCapacity,
  SessionContainerTelemetryContent,
  type ContainerTelemetryRow,
  type SessionContainerInfo,
} from './SessionContainerTelemetry';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    React,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

const info: SessionContainerInfo = {
  cloudAgentSessionId: 'agent_1',
  sandboxId: 'ses-1',
  scope: 'isolated',
  windowStartAt: '2026-07-31T08:43:00.000Z',
  windowEndAt: '2026-07-31T08:51:00.000Z',
  runs: [],
  intervals: [
    {
      id: 'interval-1',
      service: 'cloud-agent-next-sandbox-small-containment',
      sandboxId: 'ses-1',
      cloudflareInstanceId: 'durable-object-id',
      containerClass: 'SandboxSmallContainment',
      startedAt: '2026-07-31T08:43:00.000Z',
      lastSeenAt: '2026-07-31T08:51:00.000Z',
      stoppedAt: '2026-07-31T08:51:00.000Z',
      status: 'closed',
      closeReason: 'exit',
      exitCode: 0,
      sku: { id: 'cloud-agent-small-2026-07', name: 'Cloud Agent Small', description: null },
      capacity: { vcpu: 2, memoryBytes: 6 * 1024 ** 3, diskBytes: 10_000_000_000 },
      capacitySource: 'recorded',
    },
  ],
};

function metricRow(
  overrides: {
    windowKey?: string;
    placementId?: string;
    timestamp?: string;
    memoryMax?: number | null;
    memoryP95?: number | null;
    cpuAverage?: number | null;
    cpuP95?: number | null;
  } = {}
): ContainerTelemetryRow {
  return {
    windowKey: overrides.windowKey ?? 'interval-1',
    timestamp: overrides.timestamp ?? '2026-07-31T08:49:00.000Z',
    applicationId: 'app-1',
    instanceId: 'durable-object-id',
    placementId: overrides.placementId ?? 'placement-1',
    location: 'ord02',
    region: 'WNAM',
    avg: {
      cpuUtilization: overrides.cpuAverage ?? 0.72,
      memory: 4 * 1024 ** 3,
      rxBandwidthBps: 10,
      txBandwidthBps: 20,
      containerUptime: 300,
    },
    max: {
      memory: overrides.memoryMax === undefined ? 5 * 1024 ** 3 : overrides.memoryMax,
      diskUsage: 100,
      diskUsagePercentage: 1,
    },
    quantiles: {
      cpuUtilizationP95: overrides.cpuP95 === undefined ? 0.9 : overrides.cpuP95,
      memoryP95: overrides.memoryP95 === undefined ? 4.8 * 1024 ** 3 : overrides.memoryP95,
    },
    sum: { cpuTimeSec: 30, rxBytes: 100, txBytes: 200 },
  };
}

describe('SessionContainerTelemetry', () => {
  it('renders workload summaries with normalized CPU utilization', () => {
    const metricsQuery = {
      isLoading: false,
      isError: false,
      data: {
        available: true as const,
        partial: false,
        issues: [],
        rows: [metricRow()],
      },
    };

    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const html = renderToStaticMarkup(
      React.createElement(SessionContainerTelemetryContent, { info, metricsQuery })
    );
    consoleWarn.mockRestore();

    expect(html).toContain('Peak memory');
    expect(html).toContain('5.0 GiB / 6.0 GiB');
    expect(html).toContain('90.0%');
    expect(containerMetricSeriesLabel('interval-1', 'placement-1')).toBe(
      'placement-1 · interval-1'
    );
    expect(html).toContain('<figure class="space-y-2"><h3');
    expect(html).toContain('class="h-64 w-full" role="img"');
    expect(html).not.toContain('CPU capacity');
  });

  it('does not report an unknown sandbox identity as shared', () => {
    const metricsQuery = {
      isLoading: false,
      isError: false,
      data: { available: false as const, reason: 'no_container_intervals' as const },
    };
    const html = renderToStaticMarkup(
      React.createElement(SessionContainerTelemetryContent, {
        info: { ...info, sandboxId: null, scope: 'unknown' },
        metricsQuery,
      })
    );

    expect(html).toContain('Unknown container scope');
    expect(html).not.toContain('This container is shared');
  });

  it('parses each unique timestamp once and preserves series order and peak null handling', () => {
    const rows: ContainerTelemetryRow[] = [
      metricRow({
        windowKey: 'interval-2',
        placementId: 'placement-b',
        timestamp: '2026-07-31T08:45:00.000Z',
        memoryMax: 2 * 1024 ** 3,
        cpuP95: 0.25,
      }),
      metricRow({
        windowKey: 'interval-1',
        placementId: 'placement-a',
        timestamp: '2026-07-31T08:47:00.000Z',
        memoryMax: 8 * 1024 ** 3,
        cpuP95: 0.95,
      }),
      metricRow({
        windowKey: 'interval-2',
        placementId: 'placement-a',
        timestamp: '2026-07-31T08:43:00.000Z',
        memoryMax: null,
        cpuP95: null,
      }),
      metricRow({
        windowKey: 'interval-2',
        placementId: 'placement-b',
        timestamp: '2026-07-31T08:43:00.000Z',
        memoryMax: 4 * 1024 ** 3,
        cpuP95: 0.5,
      }),
      metricRow({
        windowKey: 'interval-1',
        placementId: 'placement-c',
        timestamp: '2026-07-31T08:45:00.000Z',
        memoryMax: null,
        cpuP95: null,
      }),
      metricRow({
        windowKey: 'interval-1',
        placementId: 'placement-a',
        timestamp: '2026-07-31T08:43:00.000Z',
        memoryMax: 1 * 1024 ** 3,
        cpuP95: 0.1,
      }),
    ];

    const parseSpy = jest.spyOn(Date, 'parse');
    const derived = deriveContainerTelemetry(rows);
    const parseCalls = parseSpy.mock.calls.length;
    parseSpy.mockRestore();

    expect(parseCalls).toBe(3);
    expect(
      derived.series.map(item => [item.windowKey, item.placementId, item.color, item.memoryMaxKey])
    ).toEqual([
      ['interval-2', 'placement-b', 'var(--chart-1)', 'memoryMax0'],
      ['interval-2', 'placement-a', 'var(--chart-2)', 'memoryMax1'],
      ['interval-1', 'placement-a', 'var(--chart-3)', 'memoryMax2'],
      ['interval-1', 'placement-c', 'var(--chart-4)', 'memoryMax3'],
    ]);
    expect(derived.series[0]?.label).toBe('placement-b · interval-2');
    expect(derived.chartData.map(point => point.timestamp)).toEqual([
      '2026-07-31T08:43:00.000Z',
      '2026-07-31T08:45:00.000Z',
      '2026-07-31T08:47:00.000Z',
    ]);
    expect(derived.chartData[0]).toMatchObject({
      memoryMax0: 4,
      memoryMax1: null,
      memoryMax2: 1,
      cpuP950: 50,
    });
    expect(derived.chartData[1]).toMatchObject({
      memoryMax0: 2,
      memoryMax3: null,
      cpuP950: 25,
    });
    expect(derived.chartData[2]).toMatchObject({
      memoryMax2: 8,
      cpuP952: 95,
    });
    expect(derived.peakMemory).toBe(8 * 1024 ** 3);
    expect(derived.peakCpuP95).toBe(0.95);
    expect(derived.placementCount).toBe(3);

    const emptyPeaks = deriveContainerTelemetry([
      metricRow({ memoryMax: null, memoryP95: null, cpuAverage: null, cpuP95: null }),
    ]);
    expect(emptyPeaks.peakMemory).toBeNull();
    expect(emptyPeaks.peakCpuP95).toBeNull();
  });

  it('derives a shared memory capacity only when every interval agrees', () => {
    const interval = info.intervals[0]!;
    expect(deriveMemoryCapacity([])).toBeNull();
    expect(deriveMemoryCapacity(info.intervals)).toBe(6 * 1024 ** 3);
    expect(deriveMemoryCapacity([interval, { ...interval, capacity: null }])).toBeNull();
    expect(
      deriveMemoryCapacity([
        interval,
        { ...interval, capacity: { ...interval.capacity!, memoryBytes: 8 * 1024 ** 3 } },
      ])
    ).toBeNull();
    expect(deriveMemoryCapacity([interval, interval])).toBe(6 * 1024 ** 3);
  });

  it('skips re-derivation on unrelated rerenders and updates when rows or intervals change', async () => {
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(dom.container);
    const rows: ContainerTelemetryRow[] = [
      metricRow({ timestamp: '2026-07-31T08:47:00.000Z', memoryMax: 5 * 1024 ** 3 }),
      metricRow({ timestamp: '2026-07-31T08:43:00.000Z', memoryMax: 2 * 1024 ** 3 }),
      metricRow({ timestamp: '2026-07-31T08:45:00.000Z', memoryMax: 3 * 1024 ** 3 }),
      metricRow({ timestamp: '2026-07-31T08:43:00.000Z', memoryMax: 4 * 1024 ** 3 }),
    ];
    const metrics = {
      available: true as const,
      partial: false,
      issues: [],
      rows,
    };
    const metricsQuery = { isLoading: false, isError: false, data: metrics };
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const parseSpy = jest.spyOn(Date, 'parse');
    const renderElement = async (element: React.ReactElement) => {
      await act(async () => {
        root.render(element);
        await Promise.resolve();
      });
    };

    try {
      await renderElement(
        React.createElement(SessionContainerTelemetryContent, { info, metricsQuery })
      );
      expect(parseSpy).toHaveBeenCalledTimes(3);

      await renderElement(
        React.createElement(SessionContainerTelemetryContent, { info, metricsQuery })
      );
      expect(parseSpy).toHaveBeenCalledTimes(3);

      await renderElement(
        React.createElement(SessionContainerTelemetryContent, {
          info,
          metricsQuery: { ...metricsQuery },
        })
      );
      expect(parseSpy).toHaveBeenCalledTimes(3);

      const nextRows = [...rows];
      const nextQuery = {
        isLoading: false,
        isError: false,
        data: { ...metrics, rows: nextRows },
      };
      await renderElement(
        React.createElement(SessionContainerTelemetryContent, { info, metricsQuery: nextQuery })
      );
      expect(parseSpy).toHaveBeenCalledTimes(6);

      const expandedInfo: SessionContainerInfo = {
        ...info,
        intervals: [
          {
            ...info.intervals[0]!,
            capacity: { ...info.intervals[0]!.capacity!, memoryBytes: 8 * 1024 ** 3 },
          },
        ],
      };
      await renderElement(
        React.createElement(SessionContainerTelemetryContent, {
          info: expandedInfo,
          metricsQuery: nextQuery,
        })
      );
      expect(dom.container.textContent).toContain('5.0 GiB / 8.0 GiB');
      expect(dom.container.textContent).not.toContain('6.0 GiB');
      expect(parseSpy).toHaveBeenCalledTimes(6);
    } finally {
      parseSpy.mockRestore();
      consoleWarn.mockRestore();
      await act(async () => {
        root.unmount();
      });
    }
  });
});
