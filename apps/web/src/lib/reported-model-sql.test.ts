import { expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { reportedModelId } from '@kilocode/web-shared/lib/ai-gateway/reported-model';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { usageModelSql } from './reported-model-sql';

test('Usage SQL and the gateway agree on routed IDs, snapshots, variants and fallbacks', async () => {
  const pairs = [
    ['~deepseek/deepseek-flash-latest', 'deepseek-v4-1-flash-1017'],
    ['~deepseek/deepseek-flash-latest:tee', 'deepseek-ai/DeepSeek-V4.1-Flash-1214:tee'],
    ['~openai/gpt-sol-latest', 'global.openai.gpt-6.2-sol'],
    ['~x-ai/grok-latest', 'spacexai/grok-4.7'],
    ['~z-ai/glm-latest:free', 'zai-org/GLM-5.3'],
    ['~z-ai/glm-flash-latest', 'zai-glm-5-3-flash'],
    ['~google/gemini-latest', 'gemini-4-argon'],
    ['~typesafe/jev-latest', 'typesafe/jev-1.14-20261014'],
    ['~typesafe/jev-latest', 'typesafe-ai/jev-1.16.0'],
    ['openrouter/free', 'nvidia/nemotron-3.5-super-vl-20261015:free'],
    ['openrouter/auto', 'gpt-5.4-mini-2026-03-17'],
    ['vercel/future', 'openai/gpt-6.2-sol'],
    ['typesafe/jev-router', 'claude-opus-5-5'],
    ['nvidia/switchyard', 'anthropic/claude-haiku-5-20260101'],
    ['openrouter/auto', 'vendor/Custom-ID-20260101'],
    ['openrouter/auto', 'unknown'],
    ['openrouter/auto', '\tunknown\n'],
    ['~vendor/latest', '~vendor/other'],
    ['~vendor/latest', '  '],
    ['~vendor/latest', null],
    ['vendor/direct', 'openai/gpt-6.2-sol-20261117'],
  ] as const;
  const inputs = pairs.map(([requested, served]) => sql`(${requested}::text, ${served}::text)`);
  const { rows } = await db.execute<{
    requested: string;
    served: string | null;
    label: string;
  }>(sql`
    SELECT requested, served, ${usageModelSql(sql`requested`, sql`served`)} AS label
    FROM (VALUES ${sql.join(inputs, sql`, `)}) AS models(requested, served)
  `);
  for (const row of rows) {
    expect(row.label).toBe(reportedModelId(row.requested, row.served));
  }
});
