import { CsvParseError, parseCsvRecords, type CsvRecord } from '@/lib/admin-csv';
import { isValidEmail } from '@/lib/email-validation';

function normalizeHeader(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\be mail\b/g, 'email');
}

const EMAIL_HEADER_PATTERN = /^(?:[a-z0-9]+ )*email(?: (?:address|id))?$/;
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
const EMAIL_HEADERS = ['email', 'email address', 'email id'];

function isEmailHeader(header: string): boolean {
  if (!EMAIL_HEADER_PATTERN.test(header)) return false;
  return header.split(' ').every(token => !EMAIL_HEADER_STOPWORDS.has(token));
}

function isHeaderRecord(fields: string[]): boolean {
  if (fields.some(field => field.includes('@'))) return false;
  return findEmailColumn(fields) !== -1;
}

function findEmailColumn(headers: string[]): number {
  const normalized = headers.map(normalizeHeader);
  for (const preferred of EMAIL_HEADERS) {
    const index = normalized.indexOf(preferred);
    if (index !== -1) return index;
  }
  return normalized.findIndex(header => isEmailHeader(header));
}

export function parseCsvEmails(text: string): { emails: string[]; skippedLines: string[] } {
  const emails: string[] = [];
  const skippedLines: string[] = [];
  const seenEmails = new Set<string>();

  let records: CsvRecord[];
  try {
    records = parseCsvRecords(text);
  } catch (error) {
    if (error instanceof CsvParseError) {
      return {
        emails: [],
        skippedLines: [`CSV parse error on line ${error.lineNumber}: ${error.message}`],
      };
    }
    throw error;
  }

  if (records.length === 0) return { emails, skippedLines };

  const firstRecord = records[0];

  const addEmail = (
    value: string,
    lineNumber: number,
    rawLine: string,
    emailForDuplicate: string
  ) => {
    if (!isValidEmail(value)) {
      skippedLines.push(`Line ${lineNumber}: Invalid email "${rawLine}"`);
      return;
    }

    const normalizedEmail = value.toLowerCase();
    if (seenEmails.has(normalizedEmail)) {
      skippedLines.push(`Line ${lineNumber}: Duplicate email "${emailForDuplicate}"`);
      return;
    }

    seenEmails.add(normalizedEmail);
    emails.push(normalizedEmail);
  };

  if (firstRecord.fields.length > 1) {
    const emailColumn = isHeaderRecord(firstRecord.fields)
      ? findEmailColumn(firstRecord.fields)
      : -1;
    if (emailColumn === -1) {
      return {
        emails: [],
        skippedLines: [
          `Line ${firstRecord.lineNumber}: Missing email column in header "${firstRecord.rawLine}"`,
        ],
      };
    }

    for (const record of records.slice(1)) {
      const email = (record.fields[emailColumn] ?? '').trim();
      addEmail(email, record.lineNumber, record.rawLine, email);
    }
  } else {
    const hasHeader = EMAIL_HEADERS.includes(normalizeHeader(firstRecord.fields[0]));
    for (const record of records.slice(hasHeader ? 1 : 0)) {
      if (record.fields.length !== 1) {
        skippedLines.push(
          `Line ${record.lineNumber}: Expected 1 column, got ${record.fields.length}`
        );
        continue;
      }
      const email = record.fields[0].trim();
      addEmail(email, record.lineNumber, record.rawLine, email);
    }
  }

  return { emails, skippedLines };
}
