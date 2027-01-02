import { describe, expect, it } from '@jest/globals';
import { extractRepoName, normalizeGithubUrl, parseCsv } from '@/app/admin/oss/csv';
import { MAX_OSS_CSV_ROWS } from '@/lib/oss-sponsorship/constants';

describe('parseCsv', () => {
  it('parses valid four-column sponsorship rows and deduplicates repos case-insensitively', () => {
    const csv = [
      'github,email,credits,tier',
      'https://github.com/Owner/Repo,alice@example.com,100,1',
      'https://github.com/owner/repo.git,bob@example.com,200.5,2',
      'github.com/other/project,carl@example.com,300,3',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/Owner/Repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
      {
        githubUrl: 'https://github.com/other/project',
        email: 'carl@example.com',
        creditsDollars: 300,
        tier: 3,
      },
    ]);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toMatch(/Duplicate repository/);
  });

  it('keeps the first row of a headerless CSV that starts with a GitHub URL', () => {
    const csv = [
      'https://github.com/owner/repo,alice@example.com,100,1',
      'https://github.com/other/project,bob@example.com,50,2',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
      {
        githubUrl: 'https://github.com/other/project',
        email: 'bob@example.com',
        creditsDollars: 50,
        tier: 2,
      },
    ]);
    expect(result.skippedRows).toEqual([]);
  });

  it('recognizes camelCase header labels', () => {
    const csv = [
      'githubUrl,emailAddress,creditsDollars,tier',
      'https://github.com/owner/repo,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toEqual([]);
  });

  it('does not treat a row with an email metadata header as a header', () => {
    const csv = [
      'github,email_verified,credits,tier',
      'https://github.com/owner/repo,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toMatch(/Invalid GitHub URL/);
  });

  it('recognizes legacy header labels', () => {
    const csv = [
      'GitHub Repository URL,Organization Email,Credit Amount,Tier (1-3)',
      'https://github.com/owner/repo,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toEqual([]);
  });

  it('recognizes header labels with punctuation and mixed case', () => {
    const csv = [
      'GitHub URL,Email Address,"Credits ($)",Tier',
      'https://github.com/owner/repo,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toEqual([]);
  });

  it('skips rows whose emails fail the input validation rule', () => {
    const csv = [
      'github,email,credits,tier',
      'https://github.com/a/b,"alice@example.com,bob@example.com",100,1',
      'https://github.com/c/d,foo@bar,100,1',
      'https://github.com/e/f,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/e/f',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toHaveLength(2);
    expect(result.skippedRows.every(row => /Invalid email/.test(row.reason))).toBe(true);
  });

  it('allows a later valid row when an earlier row for the same repository is skipped', () => {
    const csv = [
      'github,email,credits,tier',
      'https://github.com/owner/repo,not-an-email,100,1',
      'https://github.com/owner/repo,alice@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/repo',
        email: 'alice@example.com',
        creditsDollars: 100,
        tier: 1,
      },
    ]);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toMatch(/Invalid email/);
  });

  it('rejects quoted-newline fields instead of emitting extra rows', () => {
    const csv =
      'github,email,credits,tier\n' +
      '"https://github.com/a/b\nhttps://github.com/other/x,c@example.com,10000,3",x@example.com,1,1\n';

    const result = parseCsv(csv);
    expect(result.rows).toEqual([]);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toMatch(/embedded newlines/);
    expect(result.skippedRows[0].lineNumber).toBe(2);
  });

  it('rejects trailing garbage in credits and tier values', () => {
    const csv = [
      'github,email,credits,tier',
      'https://github.com/a/b,a@example.com,"10""",1',
      'https://github.com/c/d,c@example.com,10,"1"""',
      'https://github.com/e/f,e@example.com,10abc,2',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([]);
    expect(result.skippedRows).toHaveLength(3);
    expect(result.skippedRows[0].reason).toMatch(/Invalid credits value/);
    expect(result.skippedRows[1].reason).toMatch(/Tier must be 1, 2, or 3/);
    expect(result.skippedRows[2].reason).toMatch(/Invalid credits value/);
  });

  it('fails closed on malformed quoting', () => {
    const csv = 'github,email,credits,tier\nhttps://github.com/a/b,"a@example.com,10,1\n';
    const result = parseCsv(csv);
    expect(result.rows).toEqual([]);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toMatch(/CSV parse error/);
    expect(result.skippedRows[0].lineNumber).toBe(2);
  });

  it('caps parsed rows at the server import limit and skips excess rows', () => {
    const csv = [
      'github,email,credits,tier',
      ...Array.from(
        { length: MAX_OSS_CSV_ROWS },
        (_, index) => `https://github.com/owner/repo-${index},user-${index}@example.com,100,1`
      ),
      'https://github.com/owner/extra-valid,extra@example.com,100,1',
      'https://github.com/owner/repo-0,duplicate@example.com,100,1',
      'not-a-github-url,invalid@example.com,not-credits,9',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toHaveLength(MAX_OSS_CSV_ROWS);
    expect(result.skippedRows).toHaveLength(3);
    for (const skipped of result.skippedRows) {
      expect(skipped.reason).toBe(`CSV exceeds the maximum of ${MAX_OSS_CSV_ROWS} rows`);
    }
  });

  it('normalizes http:// GitHub URLs to https:// and skips unsafe schemes during CSV preview', () => {
    expect(normalizeGithubUrl('http://github.com/owner/repo')).toBe(
      'https://github.com/owner/repo'
    );
    expect(normalizeGithubUrl('http://www.github.com/owner/repo')).toBe(
      'https://www.github.com/owner/repo'
    );
    expect(normalizeGithubUrl('github.com/owner/repo')).toBe('https://github.com/owner/repo');
    expect(normalizeGithubUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeGithubUrl('ftp://github.com/owner/repo')).toBeNull();
    expect(normalizeGithubUrl('https://evil.example/owner/repo')).toBeNull();
    expect(extractRepoName('javascript:alert(1)')).toBeNull();
    expect(extractRepoName('ftp://github.com/owner/repo')).toBeNull();

    const csv = [
      'github,email,credits,tier',
      'http://github.com/owner/http-repo,a@example.com,100,1',
      'http://www.github.com/owner/www-http-repo,b@example.com,200,2',
      'javascript:alert(1),c@example.com,100,1',
      'ftp://github.com/owner/ftp-repo,d@example.com,100,1',
      'https://evil.example/owner/other-host,e@example.com,100,1',
    ].join('\n');

    const result = parseCsv(csv);
    expect(result.rows).toEqual([
      {
        githubUrl: 'https://github.com/owner/http-repo',
        email: 'a@example.com',
        creditsDollars: 100,
        tier: 1,
      },
      {
        githubUrl: 'https://www.github.com/owner/www-http-repo',
        email: 'b@example.com',
        creditsDollars: 200,
        tier: 2,
      },
    ]);
    expect(result.skippedRows).toHaveLength(3);
    for (const skipped of result.skippedRows) {
      expect(skipped.reason).toMatch(/Invalid GitHub URL/);
    }
  });
});
