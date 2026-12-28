import { describe, expect, it } from 'vitest';

import { resolvePushLocale, translatePush } from './i18n';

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
