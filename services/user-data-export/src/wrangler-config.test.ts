import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const config = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf-8');

describe('wrangler config', () => {
  /**
   * Every warehouse-backed source routes through EXPORT_WAREHOUSE_DB, so a placeholder
   * id reaching production fails every export at its first warehouse read. Deploy
   * validation is not a reliable backstop, so fail here instead.
   */
  it('carries no placeholder binding ids', () => {
    const placeholders = config
      .split('\n')
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(entry => /REPLACE_WITH_/.test(entry.line));

    expect(placeholders).toEqual([]);
  });

  // The warehouse is the only database an export source reads. A binding to the primary
  // would let one back in, and with it a file whose fields are as of different moments.
  it('binds the export warehouse and no replica of the primary', () => {
    expect(config).toContain('"EXPORT_WAREHOUSE_DB"');
    expect(config).not.toContain('"EXPORT_REPLICA_DB"');
  });

  it('binds the session-ingest Durable Object namespace for transcripts', () => {
    expect(config).toContain('"name": "SESSION_INGEST_DO"');
    expect(config).not.toContain('"binding": "SESSION_INGEST_DO"');
    expect(config).toContain('"class_name": "SessionIngestDO"');
    expect(config).toContain('"script_name": "session-ingest"');
  });

  /**
   * A Worker that binds STS records no traces: a trace keeps outbound URLs, and the STS repo test
   * rejects the binding otherwise (services/sts/test/repo/worker-configs.ts). The Axiom traces
   * destination carried only spans, so it went with them; logs stay on.
   */
  it('keeps traces off while logs stay on', () => {
    const observability = config.slice(config.indexOf('"observability"'));
    const traces = observability.slice(observability.indexOf('"traces"'));

    expect(traces).toMatch(/"enabled":\s*false/);
    expect(config).not.toContain('"axiom-traces"');
    expect(config).toContain('"logs"');
  });

  it('points local development at the warehouse database, not the primary', () => {
    const warehouseSection = config.slice(config.indexOf('"EXPORT_WAREHOUSE_DB"'));
    const localConnection = /"localConnectionString":\s*"([^"]+)"/.exec(warehouseSection)?.[1];

    expect(localConnection).toBeDefined();
    expect(localConnection).toMatch(/\/data_export$/);
  });

  it('declares every configured binding and var in the generated env types', () => {
    const declarations = fs.readFileSync(
      path.join(__dirname, '..', 'worker-configuration.d.ts'),
      'utf-8'
    );
    const durableObjectsStart = config.indexOf('"durable_objects"');
    const durableObjects = config.slice(
      durableObjectsStart,
      config.indexOf('"hyperdrive"', durableObjectsStart)
    );
    const bindings = [
      ...[...config.matchAll(/"binding":\s*"([^"]+)"/g)].map(match => match[1]),
      ...[...durableObjects.matchAll(/"name":\s*"([^"]+)"/g)].map(match => match[1]),
    ];
    const varsStart = config.indexOf('"vars": {');
    const vars = [
      ...config
        .slice(varsStart, config.indexOf('\n  },', varsStart))
        .matchAll(/^\s*"([A-Z0-9_]+)":/gm),
    ].map(match => match[1]);

    expect(bindings.length).toBeGreaterThan(0);
    expect(vars.length).toBeGreaterThan(0);
    for (const key of [...bindings, ...vars]) {
      expect(declarations).toMatch(new RegExp(`\\b${key}:`));
    }
  });
});
