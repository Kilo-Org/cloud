import { CsvParseError, parseCsvRecords, type CsvRecord } from '@/lib/admin-csv';
import { isValidEmail } from '@/lib/email-validation';

function normalizeHeader(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\be mail\b/g, 'email');
}

const EMAIL_HEADER_PATTERN = /^(?:[a-z0-9]+ )*email(?: (?:address|id))?$/;

function findEmailColumn(headers: string[]): number {
  const normalized = headers.map(normalizeHeader);
  for (const preferred of ['email', 'email address', 'email id']) {
    const index = normalized.indexOf(preferred);
    if (index !== -1) return index;
  }
  return normalized.findIndex(header => EMAIL_HEADER_PATTERN.test(header));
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
    const looksLikeHeader = !firstRecord.fields.some(field => field.includes('@'));
    const emailColumn = looksLikeHeader ? findEmailColumn(firstRecord.fields) : -1;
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
    const hasHeader = normalizeHeader(firstRecord.fields[0]) === 'email';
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
