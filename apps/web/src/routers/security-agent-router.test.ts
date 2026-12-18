import type { User } from '@kilocode/db/schema';
import type * as ZodModule from 'zod';
import { securityAgentRouter } from './security-agent-router';

const mockHandlerCalls: string[] = [];

jest.mock('@/lib/security-agent/router/shared-handlers', () => {
  const { z } = jest.requireActual<typeof ZodModule>('zod');
  const cache = new Map<string, unknown>();
  return {
    createSecurityAgentHandlers: () =>
      new Proxy(
        {},
        {
          get(_target, property) {
            if (typeof property !== 'string') return undefined;
            const existing = cache.get(property);
            if (existing !== undefined) return existing;
            const record = () => {
              mockHandlerCalls.push(property);
              return Promise.resolve({ ok: true });
            };
            const fn = Object.assign(jest.fn(record), {
              inputSchema: z.unknown(),
              handler: jest.fn(record),
            });
            cache.set(property, fn);
            return fn;
          },
        }
      ),
  };
});

const user = { id: 'security-agent-personal-scope-user' } as User;

const procedures = securityAgentRouter._def.procedures as Record<
  string,
  { _def?: { type?: string } }
>;

describe('securityAgentRouter personal tenant scope', () => {
  it.each([
    ['legacy signed organization credential', { signedOrganizationId: crypto.randomUUID() }],
    ['UTS organization credential', { utsSignedOrganizationId: crypto.randomUUID() }],
  ])('refuses every procedure for a %s before running handlers', async (_label, scope) => {
    const names = Object.keys(procedures);
    expect(names.length).toBeGreaterThan(0);

    for (const name of names) {
      const caller = securityAgentRouter.createCaller({ user, ...scope }) as unknown as Record<
        string,
        (input?: unknown) => Promise<unknown>
      >;
      mockHandlerCalls.length = 0;
      await expect(caller[name]!(undefined)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      expect(mockHandlerCalls).toEqual([]);
    }
  });

  it.each([
    ['unbound personal credential', {}],
    ['personal-scope-only UTS credential', { utsPersonalScopeOnly: true as const }],
  ])('admits every procedure for a %s', async (_label, scope) => {
    for (const name of Object.keys(procedures)) {
      const caller = securityAgentRouter.createCaller({ user, ...scope }) as unknown as Record<
        string,
        (input?: unknown) => Promise<unknown>
      >;
      mockHandlerCalls.length = 0;
      await expect(caller[name]!(undefined)).resolves.toEqual({ ok: true });
      expect(mockHandlerCalls).toHaveLength(1);
    }
  });
});
