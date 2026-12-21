import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { recordOrganizationConsumption } from './organization-consumption';
import { mutateOrganizationUsage, type OrganizationTransaction } from './organization-usage';
import type * as OrganizationUsageModule from './organization-usage';

vi.mock('./organization-usage', async importOriginal => {
  const actual = await importOriginal<typeof OrganizationUsageModule>();
  return {
    ...actual,
    mutateOrganizationUsage: vi.fn(async () => ({
      crossedMinimumBalance: false,
      recipients: [],
      minimumBalanceMicrodollars: null,
    })),
  };
});

describe('recordOrganizationConsumption', () => {
  it('checks parent agreements and child allocation containers in one SELECT', async () => {
    const execute = vi.fn(async (_query: SQL) => ({
      rows: [{ has_kilo_pass_agreement: false }],
    }));
    const tx = { execute } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, {
      organizationId: '11111111-1111-4111-8111-111111111111',
      kiloUserId: '22222222-2222-4222-8222-222222222222',
      amountMicrodollars: 100,
      occurredAt: '2027-07-15T12:00:00.000Z',
      source: 'ai-gateway',
      sourceId: 'single-probe',
    });

    expect(result.recorded).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const compiled = new PgDialect().sqlToQuery(execute.mock.calls[0][0] as SQL);
    expect(compiled.sql.match(/EXISTS/g)).toHaveLength(2);
    expect(vi.mocked(mutateOrganizationUsage)).toHaveBeenCalledTimes(1);
  });
});
