import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maintenanceStackPorts } from './context.js';

const services = [
  'nextjs',
  'cloud-agent-next',
  'ai-gateway',
  'fake-llm',
  'postgres',
  'container-usage-meter',
  'cloudflare-session-ingest',
].map((name, index) => ({ name, port: 4000 + index, status: 'up' }));

void test('accepts a portless service outside the required stack', () => {
  assert.deepEqual(
    maintenanceStackPorts({ services: [...services, { name: 'stripe', port: 0, status: 'down' }] }),
    {
      web: 4000,
      worker: 4001,
      gateway: 4002,
      fake: 4003,
      postgres: 4004,
      sessionIngest: 4006,
    }
  );
});

void test('rejects a required service without a positive port', () => {
  assert.throws(
    () =>
      maintenanceStackPorts({
        services: services.map(service =>
          service.name === 'cloudflare-session-ingest' ? { ...service, port: 0 } : service
        ),
      }),
    /Local service is not ready: cloudflare-session-ingest/
  );
});
