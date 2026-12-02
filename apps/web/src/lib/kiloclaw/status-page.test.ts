jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { captureMessage } from '@sentry/nextjs';
import { fetchKiloClawServiceDegraded } from './status-page';
import statusPageSummary from './__fixtures__/statuspage-summary.json';

const KILOCLAW_COMPONENT_ID = 'pv5q35z5f729';
const OTHER_COMPONENT_ID = 'rkvq7kvz2zlh';

function mockStatusPage(body: unknown, init?: ResponseInit) {
  return jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), init));
}

function summaryWithComponents(statuses: Record<string, string>): typeof statusPageSummary {
  return {
    ...statusPageSummary,
    components: statusPageSummary.components.map(component => ({
      ...component,
      status: statuses[component.id] ?? component.status,
    })),
  };
}

function affectedComponent(id: string, name: string) {
  return { id, name, status: 'partial_outage' };
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('returns false for the recorded operational summary', async () => {
  mockStatusPage(statusPageSummary);

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('requests the Statuspage summary with a 30 second revalidate window', async () => {
  const fetchSpy = mockStatusPage(statusPageSummary);

  await fetchKiloClawServiceDegraded();

  expect(fetchSpy).toHaveBeenCalledWith(
    'https://status.kilo.ai/api/v2/summary.json',
    expect.objectContaining({ next: { revalidate: 30 } })
  );
});

it.each(['degraded_performance', 'partial_outage', 'major_outage', 'under_maintenance'])(
  'returns true when the KiloClaw component is %s',
  async status => {
    mockStatusPage(summaryWithComponents({ [KILOCLAW_COMPONENT_ID]: status }));

    await expect(fetchKiloClawServiceDegraded()).resolves.toBe(true);
  }
);

it('returns false when only another component is not operational', async () => {
  mockStatusPage(summaryWithComponents({ [OTHER_COMPONENT_ID]: 'major_outage' }));

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns true for an active incident affecting KiloClaw', async () => {
  mockStatusPage({
    ...statusPageSummary,
    incidents: [
      {
        id: 'incident-kiloclaw',
        name: 'KiloClaw unavailable',
        status: 'investigating',
        impact: 'major',
        components: [affectedComponent(KILOCLAW_COMPONENT_ID, 'KiloClaw')],
      },
    ],
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(true);
});

it('returns false for an active incident affecting another component', async () => {
  mockStatusPage({
    ...statusPageSummary,
    incidents: [
      {
        id: 'incident-other',
        name: 'Kilo Cloud Platform unavailable',
        status: 'investigating',
        impact: 'major',
        components: [affectedComponent(OTHER_COMPONENT_ID, 'Kilo Cloud Platform (app.kilo.ai)')],
      },
    ],
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns false for a resolved incident affecting KiloClaw', async () => {
  mockStatusPage({
    ...statusPageSummary,
    incidents: [
      {
        id: 'incident-resolved',
        name: 'KiloClaw unavailable',
        status: 'resolved',
        impact: 'major',
        components: [affectedComponent(KILOCLAW_COMPONENT_ID, 'KiloClaw')],
      },
    ],
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns true for in-progress maintenance affecting KiloClaw', async () => {
  mockStatusPage({
    ...statusPageSummary,
    scheduled_maintenances: [
      {
        id: 'maintenance-kiloclaw',
        name: 'KiloClaw database maintenance',
        status: 'in_progress',
        components: [affectedComponent(KILOCLAW_COMPONENT_ID, 'KiloClaw')],
      },
    ],
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(true);
});

it('returns false for scheduled maintenance affecting KiloClaw', async () => {
  mockStatusPage({
    ...statusPageSummary,
    scheduled_maintenances: [
      {
        id: 'maintenance-kiloclaw',
        name: 'KiloClaw database maintenance',
        status: 'scheduled',
        components: [affectedComponent(KILOCLAW_COMPONENT_ID, 'KiloClaw')],
      },
    ],
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns false and logs a warning when the KiloClaw component is missing', async () => {
  mockStatusPage({
    ...statusPageSummary,
    components: statusPageSummary.components.filter(
      component => component.id !== KILOCLAW_COMPONENT_ID
    ),
  });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
  expect(captureMessage).toHaveBeenCalledWith(
    expect.stringContaining(KILOCLAW_COMPONENT_ID),
    expect.objectContaining({ level: 'warning', tags: { source: 'kiloclaw-status-page' } })
  );
});

it('returns false when the payload does not match the Statuspage schema', async () => {
  mockStatusPage({ components: 'not-an-array' });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns false on malformed JSON', async () => {
  mockStatusPage('not-json');

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns false on a non-ok response', async () => {
  mockStatusPage(statusPageSummary, { status: 503 });

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it('returns false when the request fails', async () => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network unavailable'));

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});
