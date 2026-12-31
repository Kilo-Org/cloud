import { CsvParseError, parseCsvRecords, type CsvRecord } from '@/lib/admin-csv';
import { isValidEmail } from '@/lib/email-validation';
import {
  MAX_OSS_CSV_ROWS,
  MAX_OSS_MONTHLY_CREDITS_DOLLARS,
  OSS_TIERS,
  extractOssRepoNameFromUrl,
  ossCsvRowSchema,
  type OssCsvRow,
} from '@/lib/oss-sponsorship/constants';

export type CsvRow = OssCsvRow;

export type SkippedRow = {
  lineNumber: number;
  rawLine: string;
  reason: string;
};

const CREDITS_PATTERN = /^\d+(?:\.\d+)?$/;
const TIER_LIST_FORMAT = new Intl.ListFormat('en-US', { type: 'disjunction' });

const GITHUB_HEADER_PATTERN =
  /^(?:git ?hub(?: ?(?:repository|repo))?(?: ?url)?|(?:repository|repo)(?: ?url)?|url)$/;
const EMAIL_HEADER_PATTERN = /^(?:[a-z0-9]+ )*email(?: (?:address|id))?$/;
const CREDITS_HEADER_PATTERN =
  /^(?:monthly )?(?:(?:credits? )?amount|credits?)(?: (?:dollars?|usd))?$/;
const TIER_HEADER_PATTERN = /^(?:oss |sponsorship )?tier(?: (?:[0-9]+|or|to))*$/;
const EMAIL_HEADER_STOPWORDS = new Set([
  'a',
  'an',
  'are',
  'be',
  'been',
  'being',
  'is',
  'it',
  'its',
  'no',
  'not',
  'that',
  'the',
  'these',
  'this',
  'those',
  'was',
  'were',
]);

function normalizeHeader(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\be mail\b/g, 'email');
}

function isEmailHeader(header: string): boolean {
  if (!EMAIL_HEADER_PATTERN.test(header)) return false;
  return header.split(' ').every(token => !EMAIL_HEADER_STOPWORDS.has(token));
}

function isHeaderRecord(fields: string[]): boolean {
  if (fields.length !== 4) return false;
  if (fields.some(field => field.includes('@'))) return false;
  if (extractRepoName(fields[0]) !== null) return false;
  const [github, email, credits, tier] = fields.map(normalizeHeader);
  return (
    GITHUB_HEADER_PATTERN.test(github) &&
    isEmailHeader(email) &&
    CREDITS_HEADER_PATTERN.test(credits) &&
    TIER_HEADER_PATTERN.test(tier)
  );
}

/**
 * Normalize a GitHub repository URL for OSS sponsorship submission.
 * Upgrades `http://github.com/...` and `http://www.github.com/...` (or bare
 * `github.com/...`) to `https://...`, and rejects non-http(s) schemes and
 * non-GitHub hosts so invalid rows are skipped during CSV preview instead of
 * rejecting the entire batch on submission.
 */
export function normalizeGithubUrl(githubUrl: string): string | null {
  const trimmed = githubUrl.trim();
  if (!trimmed) return null;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  let candidate: string;
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return null;
    }
    candidate = scheme === 'http' ? `https:${trimmed.slice(schemeMatch[0].length)}` : trimmed;
  } else {
    candidate = `https://${trimmed}`;
  }

  let normalized: string;
  try {
    normalized = new URL(candidate).toString();
  } catch {
    return null;
  }
  return extractOssRepoNameFromUrl(normalized) ? normalized : null;
}

/**
 * Extract repository name from a GitHub URL.
 * Examples:
 * - https://github.com/owner/repo -> repo
 * - https://github.com/owner/repo.git -> repo
 * - http://github.com/owner/repo -> repo
 * - github.com/owner/repo -> repo
 */
export function extractRepoName(githubUrl: string): string | null {
  const normalized = normalizeGithubUrl(githubUrl);
  return normalized ? extractOssRepoNameFromUrl(normalized) : null;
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

    if (i === 0 && isHeaderRecord(record.fields)) {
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

    const normalizedGithubUrl = normalizeGithubUrl(githubUrl);
    const repoName = normalizedGithubUrl ? extractOssRepoNameFromUrl(normalizedGithubUrl) : null;
    if (!normalizedGithubUrl || !repoName) {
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

    if (!isValidEmail(email)) {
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

    const tier = OSS_TIERS.find(candidate => String(candidate) === tierStr);
    if (tier === undefined) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Tier must be ${TIER_LIST_FORMAT.format(OSS_TIERS.map(String))}, got "${tierStr}"`,
      });
      continue;
    }
    const validatedRow = ossCsvRowSchema.safeParse({
      githubUrl: normalizedGithubUrl,
      email,
      creditsDollars,
      tier,
    });
    if (!validatedRow.success) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `Invalid row: ${validatedRow.error.issues[0]?.message ?? 'Invalid row'}`,
      });
      continue;
    }

    if (rows.length >= MAX_OSS_CSV_ROWS) {
      skippedRows.push({
        lineNumber: record.lineNumber,
        rawLine,
        reason: `At most ${MAX_OSS_CSV_ROWS.toLocaleString('en-US')} rows can be imported at once`,
      });
      continue;
    }

    seenRepos.add(repoNameLower);
    rows.push(validatedRow.data);
  }

  return { rows, skippedRows };
}
