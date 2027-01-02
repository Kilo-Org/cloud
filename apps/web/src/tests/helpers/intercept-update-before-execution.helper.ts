import { jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';

export function interceptUpdateBeforeExecution(runBeforeUpdate: () => Promise<void>) {
  // oxlint-disable-next-line drizzle/enforce-update-with-where -- test spy on db.update
  const originalUpdate = db.update.bind(db);
  const updateSpy = jest.spyOn(db, 'update').mockImplementation(((table: unknown) => {
    const query = (originalUpdate as unknown as (table: unknown) => unknown)(table) as {
      set: (...args: unknown[]) => unknown;
    };
    return new Proxy(query, {
      get(target, property) {
        if (property === 'set') {
          return (...args: unknown[]) => {
            const setQuery = target.set(...args) as { where: (...wargs: unknown[]) => unknown };
            return new Proxy(setQuery, {
              get(setTarget, setProperty) {
                if (setProperty === 'where') {
                  return (...wargs: unknown[]) => {
                    const whereQuery = setTarget.where(...wargs) as {
                      [key: string]: unknown;
                    };
                    return new Proxy(whereQuery, {
                      get(whereTarget, whereProperty) {
                        if (whereProperty === 'returning') {
                          return async (...rargs: unknown[]) => {
                            await runBeforeUpdate();
                            const returning = whereTarget.returning as (
                              ...args: unknown[]
                            ) => unknown;
                            return returning.apply(whereTarget, rargs);
                          };
                        }
                        const value = Reflect.get(whereTarget, whereProperty, whereTarget);
                        return typeof value === 'function' ? value.bind(whereTarget) : value;
                      },
                    });
                  };
                }
                const value = Reflect.get(setTarget, setProperty, setTarget);
                return typeof value === 'function' ? value.bind(setTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as unknown as typeof db.update);
  return { originalUpdate, updateSpy };
}
