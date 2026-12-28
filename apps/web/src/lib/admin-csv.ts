/** Leading characters that call for a literal-text prefix. */
const LITERAL_LEADING_CHARACTER = /^\s*[=+\-@\t\r]/;

/** Prefix the value with a single quote when its first visible character calls for it. */
export function csvLiteral(value: string): string {
  return LITERAL_LEADING_CHARACTER.test(value) ? `'${value}` : value;
}

/**
 * Format a value as one CSV field: prefix it for literal text when its leading
 * character needs it, then quote it if it contains a comma, quote, or line break.
 */
export function csvField(value: string): string {
  const field = csvLiteral(value);
  if (field.includes('"') || field.includes(',') || /[\r\n]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

export class CsvParseError extends Error {
  readonly lineNumber: number;

  constructor(message: string, lineNumber: number) {
    super(message);
    this.name = 'CsvParseError';
    this.lineNumber = lineNumber;
  }
}

export type CsvRecord = {
  /** 1-based line number where the record starts. */
  lineNumber: number;
  /** The raw record text without its trailing line break. */
  rawLine: string;
  /** Unescaped field values in column order. */
  fields: string[];
};

/**
 * Parse RFC 4180 CSV text into records. Quoted fields may contain commas,
 * escaped quotes ("") and line breaks; malformed quoting throws CsvParseError.
 * Blank lines are skipped. Optional UTF-8 BOM is stripped.
 */
export function parseCsvRecords(text: string): CsvRecord[] {
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let i = 0;
  let lineNumber = 1;

  while (i < input.length) {
    const recordStartLine = lineNumber;
    const recordStartIndex = i;
    const fields: string[] = [];
    let field = '';
    let inQuotes = false;
    let closedQuote = false;
    let atFieldStart = true;
    let recordEnded = false;

    while (i < input.length && !recordEnded) {
      const ch = input[i];

      if (inQuotes) {
        if (ch === '"') {
          if (input[i + 1] === '"') {
            field += '"';
            i += 2;
          } else {
            inQuotes = false;
            closedQuote = true;
            i++;
          }
        } else if (ch === '\r') {
          if (input[i + 1] === '\n') {
            field += '\r\n';
            i += 2;
          } else {
            field += '\r';
            i++;
          }
          lineNumber++;
        } else if (ch === '\n') {
          field += '\n';
          i++;
          lineNumber++;
        } else {
          field += ch;
          i++;
        }
        continue;
      }

      if (closedQuote) {
        if (ch === ',') {
          fields.push(field);
          field = '';
          closedQuote = false;
          atFieldStart = true;
          i++;
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          if (ch === '\r' && input[i + 1] === '\n') i += 2;
          else i++;
          lineNumber++;
          fields.push(field);
          recordEnded = true;
          continue;
        }
        throw new CsvParseError('Unexpected character after closing quote', lineNumber);
      }

      if (ch === '"') {
        if (atFieldStart) {
          inQuotes = true;
          atFieldStart = false;
          i++;
          continue;
        }
        throw new CsvParseError('Unexpected quote in unquoted field', lineNumber);
      }

      if (ch === ',') {
        fields.push(field);
        field = '';
        atFieldStart = true;
        i++;
        continue;
      }

      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && input[i + 1] === '\n') i += 2;
        else i++;
        lineNumber++;
        fields.push(field);
        recordEnded = true;
        continue;
      }

      field += ch;
      atFieldStart = false;
      i++;
    }

    if (inQuotes) {
      throw new CsvParseError('Unclosed quoted field', recordStartLine);
    }

    if (!recordEnded) {
      fields.push(field);
    }

    const rawLine = input.slice(recordStartIndex, i).replace(/(\r\n|\r|\n)$/, '');
    const isBlank = fields.length === 1 && fields[0].trim() === '' && rawLine.trim() === '';
    if (!isBlank) {
      records.push({ lineNumber: recordStartLine, rawLine, fields });
    }
  }

  return records;
}

export type CsvTableData = {
  headers: string[];
  rows: Record<string, string>[];
};

/** Parse a CSV string into a table structure with headers and rows. */
export function parseCsvToTable(text: string): CsvTableData {
  const records = parseCsvRecords(text);
  if (records.length === 0) return { headers: [], rows: [] };

  const headers = records[0].fields.map(field => field.trim());
  const rows: Record<string, string>[] = [];

  for (const record of records.slice(1)) {
    const values = record.fields.map(field => field.trim());
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = values[idx] ?? '';
    });
    rows.push(row);
  }

  return { headers, rows };
}

/** Extract unique, lowercase emails from a specific column of parsed CSV rows. */
export function extractEmailsFromColumn(rows: Record<string, string>[], column: string): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const row of rows) {
    const val = (row[column] ?? '').toLowerCase().trim();
    if (val && val.includes('@') && val.includes('.') && !seen.has(val)) {
      seen.add(val);
      emails.push(val);
    }
  }
  return emails;
}

/** Guess which CSV column contains email addresses. */
export function guessEmailColumn(headers: string[], rows: Record<string, string>[]): string | null {
  const emailHeader = headers.find(h => h.toLowerCase().trim() === 'email');
  if (emailHeader) return emailHeader;

  let bestCol: string | null = null;
  let bestCount = 0;
  for (const h of headers) {
    let count = 0;
    for (const row of rows) {
      const val = (row[h] ?? '').trim();
      if (val.includes('@') && val.includes('.')) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      bestCol = h;
    }
  }
  return bestCount > 0 ? bestCol : null;
}

/**
 * Parse a free-form string of emails (newlines, commas, semicolons, spaces)
 * into a deduplicated list of lowercase emails.
 */
export function parseEmailList(text: string): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  const parts = text.split(/[\n,;\s]+/);
  for (const part of parts) {
    const val = part
      .replace(/^[<"'\s]+|[>"'\s]+$/g, '')
      .toLowerCase()
      .trim();
    if (val && val.includes('@') && val.includes('.') && !seen.has(val)) {
      seen.add(val);
      emails.push(val);
    }
  }
  return emails;
}

/** Trigger a browser CSV download. Must only be called from client-side code. */
export function downloadCsv(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
