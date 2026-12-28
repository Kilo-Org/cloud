import {
  backfillSearchableDisplayName,
  isEmailLocalPartFallback,
  isSearchableDisplayName,
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  preferredProfileDisplayName,
  syncSsoDisplayName,
  validateEditableDisplayName,
  validHttpsImageUrl,
} from './profile-image-url';

describe('validHttpsImageUrl', () => {
  test.each([
    [
      'a normal HTTPS URL',
      'https://lh3.googleusercontent.com/a/ada=s96-c',
      'https://lh3.googleusercontent.com/a/ada=s96-c',
    ],
    [
      'surrounding whitespace and uppercase host',
      '  https://Example.COM/avatars/ada.png?s=96  ',
      'https://example.com/avatars/ada.png?s=96',
    ],
    [
      'a URL of exactly 2048 characters',
      `https://example.com/${'a'.repeat(2028)}`,
      `https://example.com/${'a'.repeat(2028)}`,
    ],
    ['a public IPv4 literal', 'https://8.8.8.8/avatar.png', 'https://8.8.8.8/avatar.png'],
    [
      'boundary public IPv4 literals',
      'https://172.15.255.255/a.png',
      'https://172.15.255.255/a.png',
    ],
    ['upper boundary public IPv4 literal', 'https://172.32.0.1/a.png', 'https://172.32.0.1/a.png'],
    [
      'boundary outside CGNAT lower',
      'https://100.63.255.255/a.png',
      'https://100.63.255.255/a.png',
    ],
    ['boundary outside CGNAT upper', 'https://100.128.0.1/a.png', 'https://100.128.0.1/a.png'],
    [
      'a public IPv6 literal',
      'https://[2606:4700:4700::1111]/avatar.png',
      'https://[2606:4700:4700::1111]/avatar.png',
    ],
  ])('accepts %s', (_label, input, expected) => {
    expect(validHttpsImageUrl(input)).toBe(expected);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 12345],
    ['a boolean', true],
    ['an object', { url: 'https://example.com/a.png' }],
    ['an array', ['https://example.com/a.png']],
    ['an empty string', ''],
    ['whitespace only', '   '],
    ['an unparseable string', 'not a url'],
    ['http scheme', 'http://example.com/avatar.png'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:image/png;base64,iVBORw0KGgo='],
    ['file scheme', 'file:///etc/passwd'],
    ['embedded user and password', 'https://u:p@example.com/avatar.png'],
    ['embedded user only', 'https://u@example.com/avatar.png'],
    ['embedded password only', 'https://:p@example.com/avatar.png'],
    ['URL longer than 2048 characters', `https://example.com/${'a'.repeat(2029)}`],
    ['normalized URL longer than 2048 characters', `https://example.com/${' '.repeat(700)}a`],
  ])('rejects %s', (_label, input) => {
    expect(validHttpsImageUrl(input)).toBeNull();
  });

  test.each([
    ['localhost', 'https://localhost/avatar.png'],
    ['uppercase LOCALHOST', 'https://LOCALHOST:8443/avatar.png'],
    ['localhost with trailing dot', 'https://localhost./avatar.png'],
    ['subdomain of localhost', 'https://app.localhost/avatar.png'],
    ['subdomain of localhost with trailing dot', 'https://app.localhost./avatar.png'],
    ['.local hostname', 'https://printer.local/avatar.png'],
    ['.local hostname with trailing dot', 'https://printer.local./avatar.png'],
    ['.internal hostname', 'https://metadata.google.internal/avatar.png'],
    ['.internal hostname with trailing dot', 'https://service.internal./avatar.png'],
    ['0.0.0.0', 'https://0.0.0.0/avatar.png'],
    ['0.x.x.x', 'https://0.1.2.3/avatar.png'],
    ['10.0.0.1 private', 'https://10.0.0.1/avatar.png'],
    ['127.0.0.1 loopback', 'https://127.0.0.1/avatar.png'],
    ['127.1 shorthand loopback', 'https://127.1/avatar.png'],
    ['decimal loopback', 'https://2130706433/avatar.png'],
    ['hex loopback', 'https://0x7f000001/avatar.png'],
    ['169.254.169.254 link-local', 'https://169.254.169.254/latest/meta-data/'],
    ['172.16.0.1 private start', 'https://172.16.0.1/avatar.png'],
    ['172.31.255.255 private end', 'https://172.31.255.255/avatar.png'],
    ['192.168.1.1 private', 'https://192.168.1.1/avatar.png'],
    ['100.64.0.1 CGNAT start', 'https://100.64.0.1/avatar.png'],
    ['100.127.255.255 CGNAT end', 'https://100.127.255.255/avatar.png'],
    ['IPv6 loopback [::1]', 'https://[::1]/avatar.png'],
    ['expanded IPv6 loopback', 'https://[0:0:0:0:0:0:0:1]/avatar.png'],
    ['IPv6 unspecified [::]', 'https://[::]/avatar.png'],
    ['IPv6 link-local [fe80::1]', 'https://[fe80::1]/avatar.png'],
    ['IPv6 link-local upper [febf::1]', 'https://[febf::1]/avatar.png'],
    ['IPv6 ULA [fc00::1]', 'https://[fc00::1]/avatar.png'],
    ['IPv6 ULA [fd12:3456::1]', 'https://[fd12:3456::1]/avatar.png'],
    ['IPv4-mapped IPv6 loopback', 'https://[::ffff:127.0.0.1]/avatar.png'],
    ['IPv4-mapped IPv6 private', 'https://[::ffff:10.0.0.1]/avatar.png'],
    ['IPv4-mapped IPv6 hex form', 'https://[::ffff:7f00:1]/avatar.png'],
  ])('rejects local/private/link-local host: %s', (_label, input) => {
    expect(validHttpsImageUrl(input)).toBeNull();
  });
});

describe('isSearchableDisplayName', () => {
  test.each([
    'Ada Lovelace',
    '  Ada Lovelace  ',
    "O'Brien",
    'José García',
    'Nullsmith',
    'Undefined User',
    'a',
    'a'.repeat(200),
    `  ${'a'.repeat(200)}  `,
  ])('accepts valid display name %j', name => {
    expect(isSearchableDisplayName(name)).toBe(true);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['an object', { name: 'Ada' }],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['over 200 characters', 'a'.repeat(201)],
    ['ASCII email', 'ada@example.com'],
    ['full-width @ email', 'ada＠example.com'],
    ['NUL control char', 'Ada\u0000Lovelace'],
    ['newline control char', 'Ada\nLovelace'],
    ['tab control char', 'Ada\tLovelace'],
    ['DEL control char', 'Ada\u007fLovelace'],
    ['zero-width space format char', 'Ada\u200bLovelace'],
    ['bidi override format char', 'Ada\u202eLovelace'],
    ['BOM format char', 'Ada\ufeffLovelace'],
    ['leading Hangul filler', '\u3164Admin'],
    ['all invisible blank fillers', '\u3164\u2800'],
    ['trailing Braille blank', 'Ada\u2800'],
    ['embedded Hangul choseong filler', 'Ada\u115fLovelace'],
    ['embedded Hangul jungseong filler', 'Ada\u1160Lovelace'],
    ['trailing halfwidth Hangul filler', 'Ada\uffa0'],
    ['WorkOS placeholder "undefined"', 'undefined'],
    ['WorkOS placeholder "null"', 'null'],
    ['WorkOS placeholder "undefined undefined"', 'undefined undefined'],
    ['WorkOS placeholder "null null"', 'null null'],
    ['WorkOS placeholder "undefined null"', 'undefined null'],
    ['WorkOS placeholder "null undefined"', 'null undefined'],
    ['case-insensitive spaced placeholder', '  NULL   Undefined  '],
  ])('rejects %s', (_label, name) => {
    expect(isSearchableDisplayName(name)).toBe(false);
  });
});

describe('backfillSearchableDisplayName', () => {
  test('returns trimmed incoming name when existing name is blank, email, or placeholder', () => {
    expect(backfillSearchableDisplayName('', '  Ada Lovelace  ', 'ada@example.com')).toBe(
      'Ada Lovelace'
    );
    expect(
      backfillSearchableDisplayName('ada@example.com', 'Ada Lovelace', 'ada@example.com')
    ).toBe('Ada Lovelace');
    expect(
      backfillSearchableDisplayName('undefined undefined', 'Ada Lovelace', 'ada@example.com')
    ).toBe('Ada Lovelace');
    expect(backfillSearchableDisplayName('a'.repeat(201), 'Ada Lovelace', 'ada@example.com')).toBe(
      'Ada Lovelace'
    );
    expect(backfillSearchableDisplayName('\u3164\u2800', 'Ada Lovelace', 'ada@example.com')).toBe(
      'Ada Lovelace'
    );
  });

  test('never overwrites an already-searchable display name', () => {
    expect(
      backfillSearchableDisplayName('Ada Lovelace', 'Grace Hopper', 'ada@example.com')
    ).toBeNull();
  });

  test('rejects unsearchable incoming names', () => {
    expect(backfillSearchableDisplayName('', 'undefined undefined', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', 'null null', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', 'ada@example.com', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', 'Ada\u200bLovelace', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', '\u3164Admin', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', 'a'.repeat(201), 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', 123 as unknown, 'ada@example.com')).toBeNull();
  });

  test('rejects an incoming name that matches the email local-part fallback', () => {
    expect(backfillSearchableDisplayName('', 'ada', 'ada@example.com')).toBeNull();
    expect(backfillSearchableDisplayName('', '  ADA  ', '  Ada@Example.com  ')).toBeNull();
    expect(
      backfillSearchableDisplayName('ada@example.com', 'ada.lovelace', 'ada.lovelace@example.com')
    ).toBeNull();
  });

  test('allows incoming name when email is absent or has a different local part', () => {
    expect(backfillSearchableDisplayName('', 'ada')).toBe('ada');
    expect(backfillSearchableDisplayName('', 'Ada Lovelace', 'ada@example.com')).toBe(
      'Ada Lovelace'
    );
  });

  test('upgrades an existing email local-part fallback to a real full name', () => {
    expect(backfillSearchableDisplayName('wcoyote', 'Wile E. Coyote', 'wcoyote@example.com')).toBe(
      'Wile E. Coyote'
    );
    expect(
      backfillSearchableDisplayName('  RRUNNER  ', '  Road Runner  ', 'rrunner@example.com')
    ).toBe('Road Runner');
    expect(
      backfillSearchableDisplayName('ada.lovelace', 'Ada Lovelace', [
        'primary@example.com',
        'ada.lovelace@example.com',
      ])
    ).toBe('Ada Lovelace');
    expect(backfillSearchableDisplayName('wcoyote', 'wcoyote', ['wcoyote@example.com'])).toBeNull();
    expect(
      backfillSearchableDisplayName('wcoyote', 'linked.alias', [
        'wcoyote@example.com',
        'linked.alias@other.example',
      ])
    ).toBeNull();
    expect(
      backfillSearchableDisplayName('wcoyote', 'octo-dev', 'wcoyote@example.com', 'octo-dev')
    ).toBeNull();
    expect(
      backfillSearchableDisplayName('wcoyote', 'Wile E. Coyote', 'wcoyote@example.com', 'octo-dev')
    ).toBe('Wile E. Coyote');
  });
});

describe('isEmailLocalPartFallback', () => {
  test('matches single or multiple email local parts case-insensitively', () => {
    expect(isEmailLocalPartFallback('wcoyote', 'wcoyote@example.com')).toBe(true);
    expect(isEmailLocalPartFallback('  WCOYOTE  ', 'wcoyote@example.com')).toBe(true);
    expect(isEmailLocalPartFallback('rrunner', ['other@example.com', 'RRunner@example.com'])).toBe(
      true
    );
    expect(isEmailLocalPartFallback('Wile E. Coyote', 'wcoyote@example.com')).toBe(false);
    expect(isEmailLocalPartFallback('', 'wcoyote@example.com')).toBe(false);
    expect(isEmailLocalPartFallback('wcoyote', null)).toBe(false);
  });
});

describe('preferredProfileDisplayName', () => {
  test('prefers fullName over email or local-part name claims', () => {
    expect(preferredProfileDisplayName('wcoyote', 'Wile E. Coyote', 'wcoyote@example.com')).toBe(
      'Wile E. Coyote'
    );
    expect(
      preferredProfileDisplayName('wcoyote@example.com', 'Wile E. Coyote', 'wcoyote@example.com')
    ).toBe('Wile E. Coyote');
    expect(
      preferredProfileDisplayName('undefined undefined', 'Wile E. Coyote', 'wcoyote@example.com')
    ).toBe('Wile E. Coyote');
  });

  test('preserves a real searchable name claim over fullName', () => {
    expect(
      preferredProfileDisplayName('Ada Lovelace', 'Ada Augusta Lovelace', 'ada@example.com')
    ).toBe('Ada Lovelace');
  });

  test('falls back to local-part name when no better fullName is present', () => {
    expect(preferredProfileDisplayName('wcoyote', '', 'wcoyote@example.com')).toBe('wcoyote');
    expect(preferredProfileDisplayName('wcoyote@example.com', '', 'wcoyote@example.com')).toBe('');
  });
});

describe('syncSsoDisplayName', () => {
  test('syncs IdP renames and placeholder upgrades when the user has not customized their name', () => {
    expect(
      syncSsoDisplayName('Ada Byron', '  Ada Lovelace  ', 'ada@example.com', { userEdited: false })
    ).toBe('Ada Lovelace');
    expect(
      syncSsoDisplayName('ddupeyron', 'Denis Dupeyron', 'ddupeyron@anaconda.com', {
        userEdited: false,
      })
    ).toBe('Denis Dupeyron');
    expect(
      syncSsoDisplayName('Ada Lovelace', 'Ada Lovelace', 'ada@example.com', { userEdited: false })
    ).toBeNull();
  });

  test('never regresses to an email, placeholder, local-part, or handle during SSO sync', () => {
    expect(
      syncSsoDisplayName('Ada Lovelace', 'ada@example.com', 'ada@example.com', {
        userEdited: false,
      })
    ).toBeNull();
    expect(
      syncSsoDisplayName('Ada Lovelace', 'ada', 'ada@example.com', { userEdited: false })
    ).toBeNull();
    expect(
      syncSsoDisplayName('Ada Lovelace', 'octo-ada', 'ada@example.com', {
        userEdited: false,
        incomingHandle: 'octo-ada',
      })
    ).toBeNull();
    expect(
      syncSsoDisplayName('Ada Lovelace', 'undefined undefined', 'ada@example.com', {
        userEdited: false,
      })
    ).toBeNull();
  });

  test('preserves a user-edited display name across SSO renames (including local-part choices) while still repairing unsearchable names', () => {
    expect(
      syncSsoDisplayName('Ada Custom', 'Ada Lovelace', 'ada@example.com', { userEdited: true })
    ).toBeNull();
    expect(
      syncSsoDisplayName('ada', 'Ada Lovelace', 'ada@example.com', { userEdited: true })
    ).toBeNull();
    expect(
      syncSsoDisplayName('ada@example.com', 'Ada Lovelace', 'ada@example.com', {
        userEdited: true,
      })
    ).toBe('Ada Lovelace');
  });
});

describe('validateEditableDisplayName', () => {
  test('trims and accepts valid self-serve display names', () => {
    expect(validateEditableDisplayName('  Ada Lovelace  ')).toEqual({
      ok: true,
      value: 'Ada Lovelace',
    });
    expect(validateEditableDisplayName('홍길동')).toEqual({
      ok: true,
      value: '홍길동',
    });
    expect(validateEditableDisplayName('a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH))).toEqual({
      ok: true,
      value: 'a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH),
    });
  });

  test('rejects blank, invisible-blank, overlong, email-like, and placeholder names', () => {
    expect(validateEditableDisplayName('   ')).toEqual({
      ok: false,
      error: 'Display name is required',
    });
    expect(validateEditableDisplayName('\u3164\u2800')).toEqual({
      ok: false,
      error: 'Enter a valid display name',
    });
    expect(validateEditableDisplayName('!!!')).toEqual({
      ok: false,
      error: 'Enter a valid display name',
    });
    expect(validateEditableDisplayName('a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH + 1))).toEqual(
      {
        ok: false,
        error: `Display name must be ${MAX_SELF_SERVE_DISPLAY_NAME_LENGTH} characters or fewer`,
      }
    );
    expect(validateEditableDisplayName('ada@example.com')).toEqual({
      ok: false,
      error: 'Display name cannot contain @',
    });
    expect(validateEditableDisplayName('undefined undefined')).toEqual({
      ok: false,
      error: 'Enter a valid display name',
    });
  });

  test.each([
    ['leading Hangul filler', '\u3164Admin'],
    ['trailing Braille blank', 'Ada\u2800'],
    ['embedded Hangul choseong filler', 'Ada\u115fLovelace'],
    ['embedded Hangul jungseong filler', 'Ada\u1160Lovelace'],
    ['trailing halfwidth Hangul filler', 'Ada\uffa0'],
    ['all Hangul choseong/jungseong fillers', '\u115f\u1160'],
    ['all halfwidth Hangul filler', '\uffa0'],
  ])('rejects invisible blank filler characters (%s)', (_label, input) => {
    expect(validateEditableDisplayName(input)).toEqual({
      ok: false,
      error: 'Enter a valid display name',
    });
  });
});
