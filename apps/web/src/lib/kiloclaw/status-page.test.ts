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
      status: statuses[component.name] ?? component.status,
    })),
  };
}

function affectedComponent(id: string, name: string) {
  return { id, name, status: 'partial_outage' };
}

afterEach(() => {
  jest.restoreAllMocks();
});

it('returns false for the recorded operational summary', async () => {
  mockStatusPage(statusPageSummary);

  await expect(fetchKiloClawServiceDegraded()).resolves.toBe(false);
});

it.each(['degraded_performance', 'partial_outage', 'major_outage', 'under_maintenance'])(
  'returns true when the KiloClaw component is %s',
  async status => {
    mockStatusPage(summaryWithComponents({ KiloClaw: status }));

    await expect(fetchKiloClawServiceDegraded()).resolves.toBe(true);
  }
);

it('returns false when only another component is not operational', async () => {
  mockStatusPage(
    summaryWithComponents({
      'Kilo Website (kilo.ai)': 'major_outage',
      'Kilo Cloud Platform (app.kilo.ai)': 'major_outage',
    })
  );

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

it('returns false when the KiloClaw component is missing', async () => {
  mockStatusPage({
    ...statusPageSummary,
    components: statusPageSummary.components.filter(component => component.name !== 'KiloClaw'),
  });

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
