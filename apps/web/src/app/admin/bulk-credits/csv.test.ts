import { describe, expect, it } from '@jest/globals';
import { parseCsvEmails } from '@/app/admin/bulk-credits/csv';

describe('parseCsvEmails', () => {
  it('parses a headerless single-column email list with trimming, lowercasing, and deduplication', () => {
    const result = parseCsvEmails(' Alice@Example.com \n\nbob@example.com\nalice@example.com\n');
    expect(result.emails).toEqual(['alice@example.com', 'bob@example.com']);
    expect(result.skippedLines).toEqual(['Line 4: Duplicate email "alice@example.com"']);
  });

  it('resolves only the email header column and ignores @ values in earlier columns', () => {
    const csv = [
      'name,email,notes',
      'first@example.org,alice@example.com,ok',
      'second@example.org,bob@example.com,yes',
    ].join('\n');

    const result = parseCsvEmails(csv);
    expect(result.emails).toEqual(['alice@example.com', 'bob@example.com']);
    expect(result.skippedLines).toEqual([]);
  });

  it('skips emails rejected by the mutation input validation rule', () => {
    const csv = [
      'email',
      '"alice@example.com,bob@example.com"',
      'foo@bar',
      'alice@example.com',
    ].join('\n');

    const result = parseCsvEmails(csv);
    expect(result.emails).toEqual(['alice@example.com']);
    expect(result.skippedLines).toHaveLength(2);
    expect(result.skippedLines.every(line => /Invalid email/.test(line))).toBe(true);
  });

  it('rejects a long malformed email without excessive backtracking', () => {
    const malformed = `a@${'a.'.repeat(5000)} `;
    const result = parseCsvEmails(`email\n${malformed}\n`);
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Invalid email/);
  });

  it('fails closed when a headerless row has an email-like value in a domain name', () => {
    const result = parseCsvEmails('alice@myemail.example.com,100\nbob@example.com,200\n');
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Missing email column/);
  });

  it('fails closed when a headerless row contains a header keyword alongside an email', () => {
    const result = parseCsvEmails('alice@example.com,email\nbob@example.com,notes\n');
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Missing email column/);
  });

  it('fails closed when a headerless row has a value resembling an email header', () => {
    for (const csv of [
      'not an email,100\nbob@example.com,200\n',
      'not an email,active\nbob@example.com,active\n',
      'not an email,$100\nbob@example.com,$200\n',
    ]) {
      const result = parseCsvEmails(csv);
      expect(result.emails).toEqual([]);
      expect(result.skippedLines).toHaveLength(1);
      expect(result.skippedLines[0]).toMatch(/Missing email column/);
    }
  });

  it('accepts header rows with empty and numeric cells around the email column', () => {
    const cases: Array<[string, string]> = [
      ['name,email,\nAlice,alice@example.com,\n', 'alice@example.com'],
      [',name,email\n1,Alice,alice@example.com\n', 'alice@example.com'],
      ['email,,notes\nalice@example.com,,ok\n', 'alice@example.com'],
      ['email,2025,2026\nalice@example.com,10,20\n', 'alice@example.com'],
    ];

    for (const [csv, expected] of cases) {
      const result = parseCsvEmails(csv);
      expect(result.emails).toEqual([expected]);
      expect(result.skippedLines).toEqual([]);
    }
  });

  it('selects an email column over columns whose names contain email', () => {
    const cases: Array<[string, string]> = [
      ['email_verified,user_email\nfalse,alice@example.com\n', 'alice@example.com'],
      ['email_opt_in,contact_email\ntrue,bob@example.com\n', 'bob@example.com'],
    ];

    for (const [csv, expected] of cases) {
      const result = parseCsvEmails(csv);
      expect(result.emails).toEqual([expected]);
      expect(result.skippedLines).toEqual([]);
    }
  });

  it('reports a missing email column when no header cell names an email column', () => {
    const result = parseCsvEmails('email_opt_in,name\ntrue,Alice\n');
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Missing email column/);
  });

  it('recognizes camelCase email headers', () => {
    const result = parseCsvEmails('emailAddress,notes\nalice@example.com,ok\n');
    expect(result.emails).toEqual(['alice@example.com']);
    expect(result.skippedLines).toEqual([]);
  });

  it('recognizes a single-column Email Address header', () => {
    const result = parseCsvEmails('Email Address\nalice@example.com\n');
    expect(result.emails).toEqual(['alice@example.com']);
    expect(result.skippedLines).toEqual([]);
  });

  it('prefers an explicit email header over a looser matching column', () => {
    const csv = 'secondary_email,email_address\nfirst@example.com,second@example.com\n';
    const result = parseCsvEmails(csv);
    expect(result.emails).toEqual(['second@example.com']);
    expect(result.skippedLines).toEqual([]);
  });

  it('rejects quoted-newline fields instead of emitting extra rows', () => {
    const csv = 'email,notes\n"first@example.org\nsecond@example.com",ok\n';
    const result = parseCsvEmails(csv);
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/^Line 2: Invalid email/);
  });

  it('fails closed on headerless multi-column CSVs without an email header', () => {
    const csv = 'alice@example.com,100\nbob@example.com,200\n';
    const result = parseCsvEmails(csv);
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Missing email column/);
  });

  it('fails closed on malformed quoting and reports a parse error', () => {
    const result = parseCsvEmails('email,notes\n"unterminated,value\n');
    expect(result.emails).toEqual([]);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/CSV parse error on line 2/);
  });

  it('skips rows with the wrong column count in single-column CSVs', () => {
    const result = parseCsvEmails('alice@example.com\nbob@example.com,extra\nbob@example.com\n');
    expect(result.emails).toEqual(['alice@example.com', 'bob@example.com']);
    expect(result.skippedLines).toHaveLength(1);
    expect(result.skippedLines[0]).toMatch(/Expected 1 column/);
  });
});
