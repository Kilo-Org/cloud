import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';
import {
  isExpectedMcpAnswer,
  withMcpSseProbeMarking,
  withRemoteMcpFetchMarking,
} from '@/lib/telemetry/mcp-sse-probe';
import { createNetworkErrorFetch, resetNetworkErrorReports } from '@/lib/telemetry/network-errors';

let events: TelemetryEvent[] = [];
let breadcrumbs: TelemetryBreadcrumb[] = [];

beforeEach(() => {
  events = [];
  breadcrumbs = [];
  resetNetworkErrorReports();
  setTelemetrySink(event => {
    events.push(event);
  });
  setBreadcrumbSink(breadcrumb => {
    breadcrumbs.push(breadcrumb);
  });
});

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
  resetNetworkErrorReports();
});

function answeringFetch(status: number): typeof fetch {
  const mock = vi.fn();
  mock.mockResolvedValue(new Response('', { status }));
  return mock as unknown as typeof fetch;
}

const SERVER_URL = 'https://mcp.example.com/mcp';

function reportingFetch(status: number): typeof fetch {
  return createNetworkErrorFetch(answeringFetch(status), {
    source: 'fetch',
    isExpectedAnswer: isExpectedMcpAnswer,
  });
}

describe('remote MCP fetch marking', () => {
  // A user-configured third-party MCP server answers in its own protocol
  // terms: any 4xx from a marked remote-MCP invocation is that server's
  // answer about the connection the person configured, not an app defect.
  it.each([400, 405, 422])(
    'leaves a marked third-party remote MCP POST %i as a breadcrumb and files no issue',
    async status => {
      const clientFetch = withRemoteMcpFetchMarking(reportingFetch(status), SERVER_URL);

      const response = await clientFetch(SERVER_URL, { method: 'POST' });

      expect(response.status).toBe(status);
      expect(events).toEqual([]);
      expect(breadcrumbs).toHaveLength(1);
      expect(breadcrumbs[0]).toMatchObject({ category: 'network' });
    }
  );

  it('still reports a marked third-party remote MCP 500', async () => {
    const clientFetch = withRemoteMcpFetchMarking(reportingFetch(500), SERVER_URL);

    await clientFetch(SERVER_URL, { method: 'POST' });

    expect(events).toHaveLength(1);
    expect(breadcrumbs).toEqual([]);
  });

  it.each([400, 422])(
    'still reports an unmarked POST %i to the same third-party URL',
    async status => {
      await reportingFetch(status)(SERVER_URL, { method: 'POST' });

      expect(events).toHaveLength(1);
    }
  );
});

describe('remote MCP fetch marking scope', () => {
  // The same wrapped fetch also serves the server's OAuth endpoints. Those
  // answers name the authorization server, not the MCP protocol endpoint,
  // so a 400 from either scope still reports.
  it.each(['https://auth.example.com/oauth/token', 'https://mcp.example.com/oauth/token'])(
    'still reports a 400 to %s through the remote-marked fetch',
    async url => {
      const clientFetch = withRemoteMcpFetchMarking(reportingFetch(400), SERVER_URL);

      await clientFetch(url, { method: 'POST' });

      expect(events).toHaveLength(1);
      expect(breadcrumbs).toEqual([]);
    }
  );
});

describe('Kilo MCP SSE-probe marking', () => {
  it('leaves a marked SSE probe GET 405 as a breadcrumb and files no issue', async () => {
    const clientFetch = withMcpSseProbeMarking(reportingFetch(405));

    const response = await clientFetch('https://mcp.kiloapps.io/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });

    expect(response.status).toBe(405);
    expect(events).toEqual([]);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({ category: 'network' });
  });

  // Kilo's own MCP server keeps only the SSE-probe mark: a POST answer from
  // it — 405 included — names app code and still reports.
  it.each([400, 405])('still reports a Kilo MCP probe-marked POST %i', async status => {
    const clientFetch = withMcpSseProbeMarking(reportingFetch(status));

    await clientFetch('https://mcp.kiloapps.io/mcp', { method: 'POST' });

    expect(events).toHaveLength(1);
  });
});
