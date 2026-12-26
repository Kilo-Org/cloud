import type * as EntitlementModule from '@kilocode/organization-entitlement';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

async function captureUpdateExpression(entitlementDays?: number) {
  let captured: SQL | undefined;
  let loadedRun: (() => Promise<void>) | undefined;
  let selectCall = 0;

  const fakeDb = {
    select: () => ({
      from: () => ({
        where: async () => [{ count: selectCall++ === 0 ? 1 : 0 }],
      }),
    }),
    update: () => ({
      set: (values: { free_trial_end_at?: SQL }) => ({
        where: async () => {
          captured = values.free_trial_end_at;
          return { rowCount: 1 };
        },
      }),
    }),
  };

  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    jest.isolateModules(() => {
      jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db: fakeDb }));
      if (entitlementDays !== undefined) {
        const actualEntitlement = jest.requireActual<typeof EntitlementModule>(
          '@kilocode/organization-entitlement'
        );
        jest.doMock('@kilocode/organization-entitlement', () => ({
          ...actualEntitlement,
          ORGANIZATION_TRIAL_DURATION_DAYS: entitlementDays,
        }));
      }
      ({ run: loadedRun } = jest.requireActual<{
        run: () => Promise<void>;
      }>('@/scripts/db/backfill-free-trial-end-at'));
    });
  } finally {
    jest.dontMock('@kilocode/web-shared/lib/drizzle');
    jest.dontMock('@kilocode/organization-entitlement');
  }

  if (!loadedRun) throw new Error('Expected the script to export run');

  try {
    await loadedRun();
  } finally {
    log.mockRestore();
  }

  return captured;
}

function compile(expression: SQL | undefined) {
  if (!expression) throw new Error('Expected the update to set free_trial_end_at');
  return new PgDialect().sqlToQuery(expression);
}

describe('backfill-free-trial-end-at script', () => {
  it('binds the shared trial duration in the UPDATE', async () => {
    const captured = await captureUpdateExpression();
    const compiled = compile(captured);

    expect(compiled.sql).toContain("INTERVAL '1 day'");
    expect(compiled.sql).not.toContain("INTERVAL '14 days'");
    expect(compiled.params).toContain(14);
  });

  it('tracks ORGANIZATION_TRIAL_DURATION_DAYS instead of a hardcoded interval', async () => {
    const captured = await captureUpdateExpression(21);
    const compiled = compile(captured);

    expect(compiled.params).toContain(21);
    expect(compiled.params).not.toContain(14);
  });

  it('rejects on failure without calling process.exit', async () => {
    const failure = new Error('query failed');
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => {
            throw failure;
          },
        }),
      }),
    };

    let loadedRun: (() => Promise<void>) | undefined;
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit should not be called');
    }) as never);
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      jest.isolateModules(() => {
        jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db: fakeDb }));
        ({ run: loadedRun } = jest.requireActual<{
          run: () => Promise<void>;
        }>('@/scripts/db/backfill-free-trial-end-at'));
      });
    } finally {
      jest.dontMock('@kilocode/web-shared/lib/drizzle');
    }

    if (!loadedRun) throw new Error('Expected the script to export run');

    try {
      await expect(loadedRun()).rejects.toThrow(failure);
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
      errorLog.mockRestore();
    }
  });
});
