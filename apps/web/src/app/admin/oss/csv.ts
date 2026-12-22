import { CsvParseError, parseCsvRecords, type CsvRecord } from '@/lib/admin-csv';
import { MAX_OSS_MONTHLY_CREDITS_DOLLARS } from '@/lib/oss-sponsorship/constants';

export type CsvRow = {
  githubUrl: string;
  email: string;
  creditsDollars: number;
  tier: 1 | 2 | 3;
};

export type SkippedRow = {
  lineNumber: number;
  rawLine: string;
  reason: string;
};

const CREDITS_PATTERN = /^\d+(?:\.\d+)?$/;
const TIER_PATTERN = /^[1-3]$/;

/**
 * Extract repository name from a GitHub URL.
 * Examples:
 * - https://github.com/owner/repo -> repo
 * - https://github.com/owner/repo.git -> repo
 * - github.com/owner/repo -> repo
 */
export function extractRepoName(githubUrl: string): string | null {
  try {
    let url = githubUrl.trim();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = 'https://' + url;
    }
    const parsed = new URL(url);
    if (!['github.com', 'www.github.com'].includes(parsed.hostname.toLowerCase())) {
      return null;
    }
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    if (pathParts.length < 2) {
      return null;
    }
    const repoName = pathParts[1].replace(/\.git$/, '');
    return repoName || null;
  } catch {
    return null;
  }
}

export function parseCsv(text: string): { rows: CsvRow[]; skippedRows: SkippedRow[] } {
  const rows: CsvRow[] = [];
  const skippedRows: SkippedRow[] = [];
  const seenRepos = new Set<string>();

  let records: CsvRecord[];
  try {
    records = parseCsvRecords(text);
  } catch (error) {
    if (error instanceof CsvParseError) {
      return {
        rows: [],
        skippedRows: [
          {
            lineNumber: error.lineNumber,
            rawLine: '',
            reason: `CSV parse error: ${error.message}`,
          },
        ],
      };
    }
    throw error;
  }

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const rawLine = record.rawLine;

    if (
      i === 0 &&
      (rawLine.toLowerCase().includes('github') || rawLine.toLowerCase().includes('email'))
    ) {
      continue;
    }

    const parts = record.fields.map(part => part.trim());

    if (parts.some(part => /[\r\n]/.test(part))) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: 'Fields must not contain embedded newlines',
      });
      continue;
    }

    if (parts.length !== 4) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Expected 4 columns (github, email, credits, tier), got ${parts.length}`,
      });
      continue;
    }

    const [githubUrl, email, creditsStr, tierStr] = parts;

    if (!githubUrl) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: 'Missing GitHub URL',
      });
      continue;
    }

    const repoName = extractRepoName(githubUrl);
    if (!repoName) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Invalid GitHub URL "${githubUrl}"`,
      });
      continue;
    }

    const repoNameLower = repoName.toLowerCase();
    if (seenRepos.has(repoNameLower)) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Duplicate repository "${repoName}" in this upload`,
      });
      continue;
    }
    seenRepos.add(repoNameLower);

    if (!email || !email.includes('@')) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Invalid email "${email}"`,
      });
      continue;
    }

    if (!CREDITS_PATTERN.test(creditsStr)) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Invalid credits value "${creditsStr}"`,
      });
      continue;
    }

    const creditsDollars = Number(creditsStr);
    if (!Number.isFinite(creditsDollars) || creditsDollars < 0) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Invalid credits value "${creditsStr}"`,
      });
      continue;
    }
    if (creditsDollars > MAX_OSS_MONTHLY_CREDITS_DOLLARS) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Credits must be at most $${MAX_OSS_MONTHLY_CREDITS_DOLLARS.toLocaleString('en-US')}, got "${creditsStr}"`,
      });
      continue;
    }

    if (!TIER_PATTERN.test(tierStr)) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Tier must be 1, 2, or 3, got "${tierStr}"`,
      });
      continue;
    }

    const tier = Number(tierStr) as 1 | 2 | 3;
    rows.push({ githubUrl, email, creditsDollars, tier });
  }

  return { rows, skippedRows };
}
