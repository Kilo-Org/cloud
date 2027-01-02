import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';

import {
  buildUsageCsvFilename,
  buildUsageTableCsv,
  escapeCsvField,
  exportUsageTableCsv,
} from './usage-csv-export';

type FakeWriter = {
  aborted: boolean;
  closed: boolean;
  write: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
};

type FakeFileRecord = {
  uri: string;
  content: string;
  chunks: string[];
  order: string[];
  created: boolean;
  create: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  writableStream: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  writers: FakeWriter[];
};

const fsState = vi.hoisted(() => ({
  files: [] as FakeFileRecord[],
  failWrite: false,
  failStreamWriteAt: 0,
  onWriterWrite: null as ((record: FakeFileRecord, writeCount: number) => void) | null,
  failDelete: false,
}));

vi.mock('expo-file-system', () => {
  class FakeFile {
    uri: string;
    private readonly record: FakeFileRecord;
    create = vi.fn(() => {
      this.record.created = true;
      this.record.order.push('create');
    });
    write = vi.fn((content: string): Promise<void> => {
      this.record.order.push('file.write');
      if (fsState.failWrite) {
        return Promise.reject(new Error('write failed'));
      }
      this.record.content = content;
      this.record.chunks = [content];
      return Promise.resolve();
    });
    writableStream = vi.fn(() => {
      this.record.order.push('writableStream');
      if (!this.record.created) {
        throw new Error('writableStream requires create first');
      }
      const record = this.record;
      let writeCount = 0;
      const writer: FakeWriter = {
        aborted: false,
        closed: false,
        write: vi.fn((chunk: Uint8Array | string): Promise<void> => {
          record.order.push('stream.write');
          writeCount += 1;
          const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          if (fsState.failWrite || writeCount === fsState.failStreamWriteAt) {
            return Promise.reject(new Error('write failed'));
          }
          record.content += text;
          record.chunks.push(text);
          fsState.onWriterWrite?.(record, writeCount);
          return Promise.resolve();
        }),
        close: vi.fn((): Promise<void> => {
          record.order.push('close');
          writer.closed = true;
          return Promise.resolve();
        }),
        abort: vi.fn((): Promise<void> => {
          record.order.push('abort');
          writer.aborted = true;
          return Promise.resolve();
        }),
      };
      record.writers.push(writer);
      return { getWriter: () => writer };
    });
    delete = vi.fn(() => {
      this.record.order.push('delete');
      if (fsState.failDelete) {
        throw new Error('delete failed');
      }
    });

    constructor(_directory: unknown, name: string) {
      this.uri = `file:///cache/${name}`;
      this.record = {
        uri: this.uri,
        content: '',
        chunks: [],
        order: [],
        created: false,
        create: this.create,
        write: this.write,
        writableStream: this.writableStream,
        delete: this.delete,
        writers: [],
      };
      fsState.files.push(this.record);
    }
  }
  return { File: FakeFile, Paths: { cache: { uri: 'file:///cache/' } } };
});

const shareState = vi.hoisted(() => ({
  shareLocalFile: vi.fn((_uri: string, _options?: unknown): Promise<'cancelled' | undefined> =>
    Promise.resolve(undefined)
  ),
}));
vi.mock('@/lib/share-remote-file', () => ({
  shareLocalFile: shareState.shareLocalFile,
}));

const tempState = vi.hoisted(() => ({ registerTempFile: vi.fn() }));
vi.mock('@/lib/temp-file-registry', () => ({
  registerTempFile: tempState.registerTempFile,
}));

const ROWS: [UsageTableRow, UsageTableRow] = [
  {
    datetime: '2026-12-18T12:00:00.000Z',
    dimensions: { model: '=SUM(A1)' },
    costMicrodollars: 1_500_000,
    requestCount: 2,
    inputTokens: 3,
    outputTokens: 4,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
  {
    datetime: '2026-12-17T00:00:00.000Z',
    dimensions: { model: 'a,"b"' },
    costMicrodollars: 10,
    requestCount: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
];

const labelForDimensionValue = (_dimension: string, value: string) => value;

const exportCsv = (
  overrides: Partial<Parameters<typeof exportUsageTableCsv>[0]> = {}
): ReturnType<typeof exportUsageTableCsv> =>
  exportUsageTableCsv({
    rows: ROWS,
    groupBy: ['model'],
    granularity: 'day',
    range: '7d',
    filename: 'usage-test.csv',
    labelForDimensionValue,
    ...overrides,
  });
const buildCsv = (
  overrides: Partial<Parameters<typeof buildUsageTableCsv>[0]> = {}
): ReturnType<typeof buildUsageTableCsv> =>
  buildUsageTableCsv({
    rows: ROWS,
    groupBy: [],
    granularity: 'day',
    labelForDimensionValue,
    ...overrides,
  });
beforeEach(() => {
  fsState.files = [];
  fsState.failWrite = false;
  fsState.failStreamWriteAt = 0;
  fsState.onWriterWrite = null;
  fsState.failDelete = false;
  setSignOutActive(false);
  shareState.shareLocalFile.mockReset();
  shareState.shareLocalFile.mockResolvedValue(undefined);
  tempState.registerTempFile.mockReset();
});

afterEach(() => {
  setSignOutActive(false);
});
describe('escapeCsvField', () => {
  it.each(['=1+1', '+cmd', '-2', '@SUM', '\tfoo', '\rfoo', ' =1+1', '  +cmd', '\n@SUM'])(
    'neutralizes the spreadsheet formula prefix in %j',
    value => {
      const escaped = escapeCsvField(value);
      expect(escaped).toContain(`'${value}`);
      expect(escaped.startsWith("'") || escaped.startsWith('"\'')).toBe(true);
    }
  );

  it.each([
    'proj;=SUM(A1)',
    'proj; =SUM(A1)',
    'proj;+cmd',
    'proj;-2',
    'proj;@SUM',
    'proj;\tfoo',
    'proj;\rfoo',
    'a;=1;=2',
    '=1;=2',
    'proj;;=1+1',
  ])('neutralizes formula triggers after semicolons in %j', value => {
    const escaped = escapeCsvField(value);
    expect(escaped.startsWith('"')).toBe(true);
    expect(escaped).not.toMatch(/(^|;)\s*[=+\-@\t\r]/);
    expect(escaped).not.toContain('""');
  });

  it('quotes benign semicolon values without adding a quote', () => {
    expect(escapeCsvField('proj;bar')).toBe('"proj;bar"');
  });

  it('keeps semicolon formula triggers neutralized in semicolon-split CSV rows', () => {
    const csv = buildCsv({
      rows: [{ ...ROWS[0], dimensions: { model: 'proj;=SUM(A1);end' } }],
      groupBy: ['model'],
    });
    const row = csv.split('\n')[1] ?? '';
    const afterSemicolon = row.split(';').slice(1);
    for (const segment of afterSemicolon) {
      expect(segment).not.toMatch(/^\s*[=+\-@\t\r]/);
    }
  });

  it('quotes fields with commas, quotes and line breaks per RFC 4180', () => {
    expect(escapeCsvField('plain')).toBe('plain');
    expect(escapeCsvField('a,b')).toBe('"a,b"');
    expect(escapeCsvField('a"b')).toBe('"a""b"');
    expect(escapeCsvField('a\nb')).toBe('"a\nb"');
    expect(escapeCsvField('\rfoo')).toBe('"\'\rfoo"');
  });
});

describe('buildUsageTableCsv', () => {
  it('emits headers, decimal USD cost, raw counts and formula-safe cells', () => {
    const csv = buildCsv({ groupBy: ['model'] });
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Date,Model,Cost (USD),Requests,Input Tokens,Output Tokens');
    expect(lines[1]).toBe("2026-12-18,'=SUM(A1),1.5,2,3,4");
    expect(lines[2]).toBe('2026-12-17,"a,""b""",0.00001,1,0,0');
  });
  it('keeps sub-cent costs as decimal USD without exponent notation', () => {
    const csv = buildCsv({ rows: [ROWS[1]] });
    expect(csv.split('\n')[1]).toBe('2026-12-17,0.00001,1,0,0');
  });

  it.each([
    ['hour', 'Hour', '2026-12-18T12:00:00.000Z'],
    ['week', 'Week', '2026-12-18'],
    ['month', 'Month', '2026-12'],
  ] as const)('formats %s granularity', (granularity, header, stamp) => {
    const csv = buildCsv({ rows: [ROWS[0]], granularity });
    expect(csv).toBe(
      `${header},Cost (USD),Requests,Input Tokens,Output Tokens\n${stamp},1.5,2,3,4`
    );
  });

  it('skips labels for missing or empty dimensions', () => {
    const label = vi.fn((_dimension: string, value: string) => value);
    const rows: UsageTableRow[] = [
      { ...ROWS[0], dimensions: { model: 'gpt-5' } },
      { ...ROWS[0], dimensions: { model: '', user: 'alice' } },
    ];
    const csv = buildCsv({ rows, groupBy: ['model', 'user'], labelForDimensionValue: label });
    expect(csv).toBe(
      'Date,Model,User,Cost (USD),Requests,Input Tokens,Output Tokens\n2026-12-18,gpt-5,,1.5,2,3,4\n2026-12-18,,alice,1.5,2,3,4'
    );
    expect(label.mock.calls).toEqual([
      ['model', 'gpt-5'],
      ['user', 'alice'],
    ]);
  });

  it('escapes custom header labels', () => {
    const labels = {
      datetime: () => 'Time,Stamp',
      dimension: () => 'Mod"el',
      cost: '=Cost',
      requests: 'Req\nCount',
      inputTokens: '+Input',
      outputTokens: '@Output',
    };
    const csv = buildCsv({ rows: [], groupBy: ['model'], labels });
    expect(csv).toBe('"Time,Stamp","Mod""el",\'=Cost,"Req\nCount",\'+Input,\'@Output');
  });
});

describe('buildUsageCsvFilename', () => {
  it('names the range, grouping and UTC day', () => {
    expect(
      buildUsageCsvFilename({
        range: '30d',
        groupBy: ['model', 'user'],
        date: new Date('2026-12-23T08:00:00.000Z'),
      })
    ).toBe('usage-30d-by-model-user-2026-12-23.csv');
    expect(
      buildUsageCsvFilename({
        range: '7d',
        groupBy: [],
        date: new Date('2026-12-23T08:00:00.000Z'),
      })
    ).toBe('usage-7d-2026-12-23.csv');
  });
});

describe('exportUsageTableCsv', () => {
  const makeRows = (count: number): UsageTableRow[] =>
    Array.from({ length: count }, (_, index) => ({
      ...ROWS[0],
      datetime: `2026-12-18T12:00:${String(index % 60).padStart(2, '0')}.000Z`,
      dimensions: { model: `model-${index}` },
    }));

  it('writes to a unique cache file, shares the CSV, registers it and keeps it on success', async () => {
    await exportCsv();
    expect(fsState.files).toHaveLength(1);
    const record = fsState.files[0];
    const uri = record?.uri;
    expect(uri).toMatch(/^file:\/\/\/cache\/usage-test-[a-z0-9]+\.csv$/);
    expect(record?.create).toHaveBeenCalledWith({ intermediates: true, overwrite: true });
    expect(record?.order.indexOf('create')).toBeLessThan(
      record?.order.indexOf('writableStream') ?? -1
    );
    expect(record?.content).toContain('Date,Model,Cost (USD)');
    expect(record?.writers[0]?.closed).toBe(true);
    expect(shareState.shareLocalFile).toHaveBeenCalledWith(uri, { mimeType: 'text/csv' });
    expect(tempState.registerTempFile).toHaveBeenCalledWith(uri);
    expect(record?.delete).not.toHaveBeenCalled();
  });

  it('produces byte-for-byte identical output to buildUsageTableCsv for empty and multi-batch rows', async () => {
    const tableArgs = {
      groupBy: ['model'] as const,
      granularity: 'day' as const,
      labelForDimensionValue,
    };
    const emptyRows: UsageTableRow[] = [];
    await exportCsv({ ...tableArgs, rows: emptyRows, filename: 'usage-empty.csv' });
    expect(fsState.files[0]?.content).toBe(buildUsageTableCsv({ ...tableArgs, rows: emptyRows }));
    expect(fsState.files[0]?.content.endsWith('\n')).toBe(false);
    expect(fsState.files[0]?.chunks).toHaveLength(1);

    const rows = makeRows(600);
    await exportCsv({ ...tableArgs, rows, filename: 'usage-multi.csv' });
    const record = fsState.files[1];
    expect(record?.content).toBe(buildUsageTableCsv({ ...tableArgs, rows }));
    expect(record?.content.endsWith('\n')).toBe(false);
    expect(record?.chunks).toHaveLength(4);
    expect(record?.chunks[1]?.slice(1).split('\n')).toHaveLength(250);
    expect(record?.chunks[2]?.slice(1).split('\n')).toHaveLength(250);
    expect(record?.chunks[3]?.slice(1).split('\n')).toHaveLength(100);
  });

  it('writes batches of at most 250 rows and yields only between batches', async () => {
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      await exportCsv({ rows: makeRows(250), filename: 'usage-250.csv' });
      const atBoundary = fsState.files[0];
      expect(atBoundary?.chunks).toHaveLength(2);
      expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 0)).toHaveLength(0);

      timeoutSpy.mockClear();
      await exportCsv({ rows: makeRows(251), filename: 'usage-251.csv' });
      const overBoundary = fsState.files[1];
      expect(overBoundary?.chunks).toHaveLength(3);
      expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 0)).toHaveLength(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('cancels, aborts the writer and deletes the partial file when sign-out starts mid-export', async () => {
    fsState.onWriterWrite = (_record, writeCount) => {
      if (writeCount === 2) {
        setSignOutActive(true);
      }
    };
    await expect(
      exportCsv({ rows: makeRows(600), filename: 'usage-mid-signout.csv' })
    ).resolves.toBe('cancelled');
    const record = fsState.files[0];
    expect(record?.writers[0]?.aborted).toBe(true);
    expect(record?.writers[0]?.closed).toBe(false);
    expect(record?.chunks).toHaveLength(2);
    expect(record?.delete).toHaveBeenCalledTimes(1);
    expect(record?.order.indexOf('abort')).toBeLessThan(record?.order.indexOf('delete') ?? -1);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('aborts the writer and deletes the partial file when an inter-batch write fails', async () => {
    fsState.failStreamWriteAt = 2;
    await expect(
      exportCsv({ rows: makeRows(600), filename: 'usage-mid-write-fail.csv' })
    ).rejects.toThrow('write failed');
    const record = fsState.files[0];
    expect(record?.writers[0]?.aborted).toBe(true);
    expect(record?.delete).toHaveBeenCalledTimes(1);
    expect(record?.order.indexOf('abort')).toBeLessThan(record?.order.indexOf('delete') ?? -1);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('gives each export attempt a distinct file so a failure cannot remove an earlier share', async () => {
    await exportCsv();
    const first = fsState.files[0];
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    await expect(exportCsv()).rejects.toThrow('share failed');
    const second = fsState.files[1];
    expect(second?.uri).not.toBe(first?.uri);
    expect(first?.delete).not.toHaveBeenCalled();
    expect(second?.delete).toHaveBeenCalledTimes(1);
  });

  it('deletes the file and rethrows when sharing fails', async () => {
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    await expect(exportCsv({ groupBy: [], filename: 'usage-fail.csv' })).rejects.toThrow(
      'share failed'
    );
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('deletes the file and rethrows when writing fails', async () => {
    fsState.failWrite = true;
    await expect(exportCsv({ groupBy: [], filename: 'usage-write-fail.csv' })).rejects.toThrow(
      'write failed'
    );
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(fsState.files[0]?.writers[0]?.aborted).toBe(true);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
  });

  it('suppresses a delete failure and rethrows the write error when cleaning up', async () => {
    fsState.failWrite = true;
    fsState.failDelete = true;
    await expect(
      exportCsv({ groupBy: [], filename: 'usage-write-delete-fail.csv' })
    ).rejects.toThrow('write failed');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('suppresses a delete failure and rethrows the share error when cleaning up', async () => {
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    fsState.failDelete = true;
    await expect(
      exportCsv({ groupBy: [], filename: 'usage-share-delete-fail.csv' })
    ).rejects.toThrow('share failed');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('suppresses a delete failure and resolves cancelled when sharing is cancelled', async () => {
    shareState.shareLocalFile.mockResolvedValueOnce('cancelled');
    fsState.failDelete = true;
    await expect(
      exportCsv({ groupBy: [], filename: 'usage-cancel-delete-fail.csv' })
    ).resolves.toBe('cancelled');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('deletes the file and does not register it when sharing is cancelled by an account change', async () => {
    shareState.shareLocalFile.mockResolvedValueOnce('cancelled');
    await expect(exportCsv({ groupBy: [], filename: 'usage-cancel.csv' })).resolves.toBe(
      'cancelled'
    );
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('keeps the shared file and registers it when auth changes while the sheet is open', async () => {
    shareState.shareLocalFile.mockImplementationOnce(() => {
      setSignOutActive(true);
      return Promise.resolve(undefined);
    });
    await expect(exportCsv({ groupBy: [], filename: 'usage-open.csv' })).resolves.toBeUndefined();
    expect(fsState.files[0]?.delete).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).toHaveBeenCalledWith(fsState.files[0]?.uri);
  });

  it('stops before writing when a sign-out is already pending', async () => {
    setSignOutActive(true);
    await expect(exportCsv({ groupBy: [], filename: 'usage-signing-out.csv' })).resolves.toBe(
      'cancelled'
    );
    expect(fsState.files).toHaveLength(0);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });
});
