import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  API_METRICS_STREAM_SCHEMA,
  METRICS_STREAM_SCHEMAS,
  SESSION_METRICS_STREAM_SCHEMA,
  type MetricsStreamFieldContract,
} from './metrics-stream-schemas';

interface DeployedSchema {
  fields: { name: string; type: string; required: boolean }[];
}

function readDeployedSchema(fileName: string): DeployedSchema {
  const path = fileURLToPath(new URL(`../pipelines/${fileName}`, import.meta.url).href);
  return JSON.parse(readFileSync(path, 'utf8')) as DeployedSchema;
}

function toDeployedFields(schema: Record<string, MetricsStreamFieldContract>) {
  return Object.entries(schema).map(([name, field]) => ({
    name,
    type: field.type,
    required: field.required,
  }));
}

describe('metrics stream schema contracts', () => {
  it('matches the deployed api metrics pipeline schema', () => {
    expect(toDeployedFields(API_METRICS_STREAM_SCHEMA)).toEqual(
      readDeployedSchema('api-metrics-schema.json').fields
    );
  });

  it('matches the deployed session metrics pipeline schema', () => {
    expect(toDeployedFields(SESSION_METRICS_STREAM_SCHEMA)).toEqual(
      readDeployedSchema('session-metrics-schema.json').fields
    );
  });

  it('exposes one schema per stream name', () => {
    expect(Object.keys(METRICS_STREAM_SCHEMAS)).toEqual(['api_metrics', 'session_metrics']);
    expect(METRICS_STREAM_SCHEMAS.api_metrics).toBe(API_METRICS_STREAM_SCHEMA);
    expect(METRICS_STREAM_SCHEMAS.session_metrics).toBe(SESSION_METRICS_STREAM_SCHEMA);
  });
});
