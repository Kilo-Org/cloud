import {
  advanceOrganizationAuthorityVersion,
  canonicalOrganizationUuid,
  readAuthoritySourceVersion,
} from './web-authority-outbox';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

const canonical = 'abcdef01-2345-4678-9abc-def012345678';
const hyphenless = canonical.replace(/-/g, '');

const spellings = [
  canonical,
  canonical.toUpperCase(),
  `  ${canonical.toUpperCase()}  `,
  hyphenless,
  hyphenless.toUpperCase(),
  `{${canonical}}`,
  `{${hyphenless.toUpperCase()}}`,
  `  {${canonical.toUpperCase()}}  `,
];

/** Collects the string parameters a drizzle `where` clause carries, at any depth. */
function sqlStrings(value: unknown, seen = new Set<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap(entry => sqlStrings(entry, seen));
}

function fakeTx() {
  let whereArg: unknown;
  const tx = {
    execute: jest.fn(async (_query?: unknown) => ({ rows: [{ source_version: 7 }] })),
    select: jest.fn(() => ({
      from: () => ({
        where: (arg: unknown) => {
          whereArg = arg;
          return Promise.resolve([{ source_version: 42 }]);
        },
      }),
    })),
  };
  return { tx: tx as unknown as DrizzleTransaction, execute: tx.execute, where: () => whereArg };
}

describe('canonicalOrganizationUuid', () => {
  it.each(spellings)('normalizes %s to the canonical lowercase hyphenated form', spelling => {
    expect(canonicalOrganizationUuid(spelling)).toBe(canonical);
  });

  it.each(['', '   ', 'not-a-uuid', `${canonical}00`, canonical.slice(0, -1), `{${canonical}`])(
    'throws on %j',
    spelling => {
      expect(() => canonicalOrganizationUuid(spelling)).toThrow(
        'advanceOrganizationAuthorityVersion requires a canonical organization UUID'
      );
    }
  );
});

describe('advanceOrganizationAuthorityVersion', () => {
  it.each(spellings)('advances the canonical row for %s', async spelling => {
    const { tx, execute } = fakeTx();

    await expect(advanceOrganizationAuthorityVersion(tx, spelling)).resolves.toBe(7);

    expect(sqlStrings(execute.mock.calls[0][0])).toContain(canonical);
    if (spelling !== canonical) {
      expect(sqlStrings(execute.mock.calls[0][0])).not.toContain(spelling);
    }
  });

  it('throws on a non-UUID without touching the transaction', async () => {
    const { tx, execute } = fakeTx();

    await expect(advanceOrganizationAuthorityVersion(tx, 'not-a-uuid')).rejects.toThrow(
      'canonical organization UUID'
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('readAuthoritySourceVersion', () => {
  it.each(spellings)(
    'reads the stored version for the organization spelling %s',
    async spelling => {
      const { tx, where } = fakeTx();

      await expect(readAuthoritySourceVersion(tx, 'organization', spelling)).resolves.toBe(42);

      expect(sqlStrings(where())).toContain(canonical);
      if (spelling !== canonical) {
        expect(sqlStrings(where())).not.toContain(spelling);
      }
    }
  );

  it('leaves user-stream subjects untouched', async () => {
    const { tx, where } = fakeTx();

    await expect(readAuthoritySourceVersion(tx, 'user', 'bot-internal-x')).resolves.toBe(42);

    expect(sqlStrings(where())).toContain('bot-internal-x');
  });

  it('throws on a non-UUID organization subject', async () => {
    const { tx } = fakeTx();

    await expect(readAuthoritySourceVersion(tx, 'organization', 'not-a-uuid')).rejects.toThrow(
      'canonical organization UUID'
    );
  });
});
