// Execute only in an authorized preinstalled checkout with its own Vitest config.
import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { boundedVariants, fixtureAtBytes } from './savings-wire-fixture.mjs';
import { createMcpHandler } from './index';
import { serializeWithCap, MAX_RESULT_BYTES } from './call';

const catalog = JSON.parse(await readFile(new URL('../catalog.json', import.meta.url), 'utf8'));
const path = 'autoRoutingAnalytics.getSavings';
if (!catalog[path]) throw new Error('getSavings is absent from this checkout');
const auth = {
  authorization: 'Bearer synthetic',
  organizationId: '1e7c5d3a-4b2f-4c1d-9e8f-7a6b5c4d3e2f',
  kiloUserId: 'synthetic',
  clientId: 'synthetic',
};
const input = {
  organizationId: auth.organizationId,
  router: 'efficient',
  startDate: '2026-11-01T01:00:00.000Z',
  endDate: '2026-12-01T01:00:00.000Z',
};
const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

async function actualWire(data: unknown, selectedInput = input) {
  let calls = 0;
  const handler = createMcpHandler({
    catalog,
    webBaseUrl: 'https://invalid.example',
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ result: { data } }), {
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const response = await handler(
    new Request('https://kilo-mcp.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 73,
        method: 'tools/call',
        params: { name: 'call', arguments: { path, input: selectedInput } },
      }),
    }),
    auth
  );
  const wire = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  const json = JSON.parse(wire.toString('utf8'));
  return { wire, json, calls };
}

describe('getSavings production MCP transport', () => {
  it('retains the 16 KiB result.data text cap', () => expect(MAX_RESULT_BYTES).toBe(16384));
  for (const [name, data] of Object.entries(boundedVariants())) {
    it(`serializes ${name} through tools/call`, async () => {
      const { wire, json, calls } = await actualWire(data);
      const expected = serializeWithCap(data);
      expect(calls).toBe(1);
      expect(expected.truncated).toBe(false);
      expect(json.jsonrpc).toBe('2.0');
      expect(json.id).toBe(73);
      expect(json.result.content).toEqual([{ type: 'text', text: expected.text }]);
      expect(JSON.parse(json.result.content[0].text)).toEqual(data);
      if (name === 'nullWindow') expect(data.usageWindow).toBeNull();
      if (name === 'clippedWindow')
        expect(data.usageWindow).toEqual({
          startDate: '2026-11-01T02:00:00.000Z',
          endDate: '2026-12-01T01:00:00.000Z',
        });
      expect(byteLength(expected.text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
      console.info(
        JSON.stringify({
          name,
          textBytes: byteLength(expected.text),
          fullWireBytes: wire.byteLength,
        })
      );
    });
  }
  for (const size of [16383, 16384, 16385]) {
    it(`uses the actual serializer at ${size} input bytes`, async () => {
      const data = fixtureAtBytes(size);
      expect(byteLength(JSON.stringify(data))).toBe(size);
      const expected = serializeWithCap(data);
      expect(expected.truncated).toBe(size > 16384);
      const { wire, json, calls } = await actualWire(data);
      expect(calls).toBe(1);
      expect(json.result.content).toEqual([{ type: 'text', text: expected.text }]);
      expect(byteLength(expected.text)).toBeLessThanOrEqual(16384);
      expect(json.result.truncated).toBeUndefined();
      expect(json.result._meta?.['ai.kilo/truncated']).toBe(size > 16384 ? true : undefined);
      console.info(
        JSON.stringify({
          originalTextBytes: size,
          returnedTextBytes: byteLength(expected.text),
          fullWireBytes: wire.byteLength,
          truncated: expected.truncated,
        })
      );
    });
  }
  for (const field of ['startDate', 'endDate'] as const) {
    for (const length of [39, 40, 41]) {
      it(`${field} length ${length}`, async () => {
        const stamp = `2026-11-${field === 'startDate' ? '01' : '02'}T01:00:00.${'0'.repeat(length - 21)}Z`;
        expect(stamp.length).toBe(length);
        const { json, calls } = await actualWire(boundedVariants().empty, {
          ...input,
          [field]: stamp,
        });
        expect(calls).toBe(length <= 40 ? 1 : 0);
        if (length <= 40)
          expect(json.result.content[0].text).toBe(JSON.stringify(boundedVariants().empty));
        else expect(json.error || json.result?.isError).toBeTruthy();
      });
    }
  }
});
