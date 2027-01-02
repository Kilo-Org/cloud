import { readdirSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { resolvePushLocale, translatePush } from './i18n';

const NON_ENGLISH_LOCALE_TAGS = readdirSync(fileURLToPath(new URL('./locales/', import.meta.url)))
  .filter(file => file.endsWith('.json'))
  .map(file => file.slice(0, -'.json'.length))
  .filter(tag => tag !== 'en');

type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleLoader = Module as unknown as { _load: LoadFn };

describe('translatePush', () => {
  it('translates a key into Spanish for the es locale', () => {
    expect(
      translatePush('es', 'generic.body.lowBalance', undefined, 'Your balance needs attention')
    ).toBe('Tu saldo necesita atención');
  });

  it('returns English for the en locale', () => {
    expect(
      translatePush('en', 'generic.body.lowBalance', undefined, 'Your balance needs attention')
    ).toBe('Your balance needs attention');
  });

  it('interpolates params into the translated string', () => {
    expect(
      translatePush(
        'en',
        'internal.securityFindingNew.title',
        { severity: 'high' },
        'New security finding ({{severity}})'
      )
    ).toBe('New security finding (high)');
  });

  it('falls back to English for an unknown locale', () => {
    expect(
      translatePush('xx', 'generic.body.lowBalance', undefined, 'Your balance needs attention')
    ).toBe('Your balance needs attention');
  });

  it('falls back to English for a null locale', () => {
    expect(
      translatePush(null, 'generic.body.lowBalance', undefined, 'Your balance needs attention')
    ).toBe('Your balance needs attention');
  });

  it('returns the given fallback when the key is unknown', () => {
    expect(translatePush('de', 'not.a.catalog.key', undefined, 'Something went wrong')).toBe(
      'Something went wrong'
    );
  });

  it('renders interpolation values containing placeholder syntax literally', () => {
    expect(
      translatePush(
        'en',
        'internal.accountSecurity.body.selfNamedDevice',
        { name: 'Claude {{name}}' },
        'fallback'
      )
    ).toBe(
      'From a device that named itself "Claude {{name}}". Not you? Review your account security now.'
    );
    expect(
      translatePush(
        'de',
        'not.a.catalog.key',
        { name: 'Claude {{name}}' },
        'Signed in as "{{name}}"'
      )
    ).toBe('Signed in as "{{name}}"');
  });

  it('renders interpolation values containing catalog references literally', () => {
    expect(
      translatePush(
        'en',
        'internal.accountSecurity.body.selfNamedDevice',
        { name: '$t(internal.lowBalance.title)' },
        'fallback'
      )
    ).toBe(
      'From a device that named itself "$t(internal.lowBalance.title)". Not you? Review your account security now.'
    );
    expect(
      translatePush('de', 'not.a.catalog.key', { name: 'ignored' }, 'See $t(generic.title)')
    ).toBe('See $t(generic.title)');
  });

  it('renders cross-placeholder values in a single pass', () => {
    expect(
      translatePush(
        'en',
        'internal.securityFinding.body',
        { findingTitle: '{{repoFullName}}', repoFullName: '{{findingTitle}}' },
        'fallback'
      )
    ).toBe('{{repoFullName}} in {{findingTitle}}');
    expect(
      translatePush(
        'de',
        'not.a.catalog.key',
        { findingTitle: '{{repoFullName}}', repoFullName: '{{findingTitle}}' },
        '{{findingTitle}} in {{repoFullName}}'
      )
    ).toBe('{{findingTitle}} in {{repoFullName}}');
  });

  it('renders replacement-pattern sequences in values literally', () => {
    expect(
      translatePush('en', 'internal.securityFindingNew.title', { severity: '$& $1 $$' }, 'fallback')
    ).toBe('New security finding ($& $1 $$)');
  });

  it('leaves missing and inherited placeholders intact', () => {
    expect(
      translatePush('en', 'internal.accountSecurity.body.selfNamedDevice', {}, 'fallback')
    ).toBe(
      'From a device that named itself "{{name}}". Not you? Review your account security now.'
    );

    const inherited = Object.create({ name: 'from prototype' }) as Record<string, string>;
    expect(
      translatePush('en', 'internal.accountSecurity.body.selfNamedDevice', inherited, 'fallback')
    ).toBe(
      'From a device that named itself "{{name}}". Not you? Review your account security now.'
    );
  });

  it('returns fallback verbatim when unknown and containing template syntax', () => {
    expect(
      translatePush(
        'de',
        'not.a.catalog.key',
        { name: 'value' },
        'Hello {{name}} $t(generic.title)'
      )
    ).toBe('Hello {{name}} $t(generic.title)');
  });

  it('ignores params that match lookup or formatting option names', () => {
    expect(
      translatePush(
        'en',
        'internal.accountSecurity.body.selfNamedDevice',
        {
          name: 'Claude',
          context: 'internal.lowBalance.title',
          count: '5',
          ns: 'other',
          replace: 'x',
        },
        'fallback'
      )
    ).toBe('From a device that named itself "Claude". Not you? Review your account security now.');
  });
});

describe('resolvePushLocale', () => {
  it('keeps a supported tag', () => {
    expect(resolvePushLocale('es')).toBe('es');
  });

  it('maps null and unsupported tags to en', () => {
    expect(resolvePushLocale(null)).toBe('en');
    expect(resolvePushLocale(undefined)).toBe('en');
    expect(resolvePushLocale('xx')).toBe('en');
  });

  it('maps Object.prototype property names to en', () => {
    // Membership must be an own-key check: inherited names like `constructor`
    // or `toString` are not catalog tags and must fall back to English.
    expect(resolvePushLocale('constructor')).toBe('en');
    expect(resolvePushLocale('toString')).toBe('en');
    expect(resolvePushLocale('valueOf')).toBe('en');
    expect(resolvePushLocale('__proto__')).toBe('en');
    expect(resolvePushLocale('hasOwnProperty')).toBe('en');
  });

  it('resolves supported tags to themselves', () => {
    expect(resolvePushLocale('fr')).toBe('fr');
    expect(resolvePushLocale('de')).toBe('de');
    expect(resolvePushLocale('zh-Hans')).toBe('zh-Hans');
  });
});

describe('lazy catalog loading', () => {
  it('ignores a global require installed by another module', async () => {
    const globalWithRequire = globalThis as { require?: unknown };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'require');
    globalWithRequire.require = () => ({ generic: { body: { lowBalance: 'Wrong catalog' } } });

    try {
      vi.resetModules();
      const loaded = await import('./i18n');

      expect(loaded.translatePush('es', 'generic.body.lowBalance', undefined, 'fallback')).toBe(
        'Tu saldo necesita atención'
      );
    } finally {
      if (previous) {
        Object.defineProperty(globalThis, 'require', previous);
      } else {
        delete globalWithRequire.require;
      }
      vi.resetModules();
    }
  });

  it('evaluates no non-English catalog when the module loads and only the resolved locale on translation', async () => {
    const staticallyEvaluated = new Set<string>();
    const required = new Set<string>();
    const originalModuleLoad = moduleLoader._load;

    for (const tag of NON_ENGLISH_LOCALE_TAGS) {
      vi.doMock(`./locales/${tag}.json`, () => {
        staticallyEvaluated.add(tag);
        return { default: {} };
      });
    }
    moduleLoader._load = function loadCatalog(request, parent, isMain) {
      const match = /^\.\/locales\/(.+)\.json$/.exec(request);
      if (match) required.add(match[1]);
      return originalModuleLoad.call(this, request, parent, isMain);
    };

    try {
      vi.resetModules();
      const lazy = await import('./i18n');

      expect([...staticallyEvaluated]).toEqual([]);
      expect([...required]).toEqual([]);

      expect(lazy.translatePush(null, 'generic.body.lowBalance', undefined, 'fallback')).toBe(
        'Your balance needs attention'
      );
      expect([...required]).toEqual([]);

      expect(
        lazy.translatePush(
          'es',
          'generic.body.lowBalance',
          undefined,
          'Your balance needs attention'
        )
      ).toBe('Tu saldo necesita atención');
      expect([...staticallyEvaluated]).toEqual([]);
      expect([...required]).toEqual(['es']);

      expect(
        lazy.translatePush(
          'fr',
          'generic.body.lowBalance',
          undefined,
          'Your balance needs attention'
        )
      ).not.toBe('Your balance needs attention');
      expect([...staticallyEvaluated]).toEqual([]);
      expect([...required].sort()).toEqual(['es', 'fr']);
    } finally {
      moduleLoader._load = originalModuleLoad;
      for (const tag of NON_ENGLISH_LOCALE_TAGS) {
        vi.doUnmock(`./locales/${tag}.json`);
      }
      vi.resetModules();
    }
  });
});
