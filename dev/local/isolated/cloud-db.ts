import { execFileSync } from 'node:child_process';
import type { IsolatedEnvironmentPlan } from './plan';

export function queryIsolatedCloudJson<T>(plan: IsolatedEnvironmentPlan, query: string): T[] {
  const wrapped = `SELECT COALESCE(json_agg(row_to_json(result_row)), '[]'::json)::text FROM (${query}) result_row`;
  const output = execFileSync(
    'docker',
    [
      'exec',
      plan.names.containers.postgres,
      'psql',
      '-U',
      'postgres',
      '-d',
      plan.names.database,
      '-X',
      '-q',
      '-tA',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      wrapped,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
  const text = output.trim();
  if (text === '') return [];
  return JSON.parse(text) as T[];
}

export function sqlLiteral(value: string): string {
  if (value.includes('\u0000')) throw new Error('SQL literal contains NUL');
  return `'${value.replaceAll("'", "''")}'`;
}
