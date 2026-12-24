import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';

import {
  buildUsageCsvFilename,
  buildUsageTableCsv,
  escapeCsvField,
  exportUsageTableCsv,
} from './usage-csv-export';

const fsState = vi.hoisted(() => ({
  files: [] as {
    uri: string;
    content: string;
    write: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  }[],
  failWrite: false,
  failDelete: false,
  onWrite: undefined as (() => void) | undefined,
}));

vi.mock('expo-file-system', () => {
  class FakeFile {
    uri: string;
    write = vi.fn((content: string): Promise<void> => {
      fsState.onWrite?.();
      fsState.onWrite = undefined;
      if (fsState.failWrite) {
        return Promise.reject(new Error('write failed'));
      }
      const record = fsState.files.find(entry => entry.uri === this.uri);
      if (record !== undefined) {
        record.content = content;
      }
      return Promise.resolve();
    });
    delete = vi.fn(() => {
      if (fsState.failDelete) {
        throw new Error('delete failed');
      }
    });

    constructor(_directory: unknown, name: string) {
      this.uri = `file:///cache/${name}`;
      fsState.files.push({
        uri: this.uri,
        content: '',
        write: this.write,
        delete: this.delete,
      });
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

const ROWS: UsageTableRow[] = [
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

function exportCsv(overrides: Partial<Parameters<typeof exportUsageTableCsv>[0]> = {}) {
  return exportUsageTableCsv({
    rows: ROWS,
    groupBy: [],
    granularity: 'day',
    range: '7d',
    labelForDimensionValue,
    ...overrides,
  });
}

async function expectCancelledAfterCleanup(filename: string): Promise<void> {
  await expect(exportCsv({ filename })).resolves.toBe('cancelled');
  expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
  expect(tempState.registerTempFile).not.toHaveBeenCalled();
}

beforeEach(() => {
  fsState.files = [];
  fsState.failWrite = false;
  fsState.failDelete = false;
  fsState.onWrite = undefined;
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
    const csv = buildUsageTableCsv({
      rows: ROWS,
      groupBy: ['model'],
      granularity: 'day',
      labelForDimensionValue,
    });
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Date,Model,Cost (USD),Requests,Input Tokens,Output Tokens');
    expect(lines[1]).toBe("2026-12-18,'=SUM(A1),1.5,2,3,4");
    expect(lines[2]).toBe('2026-12-17,"a,""b""",0.00001,1,0,0');
  });

  it('keeps sub-cent costs as decimal USD without exponent notation', () => {
    const subCent = ROWS[1];
    if (subCent === undefined) {
      throw new Error('fixture row missing');
    }
    const csv = buildUsageTableCsv({
      rows: [subCent],
      groupBy: [],
      granularity: 'day',
      labelForDimensionValue,
    });
    expect(csv.split('\n')[1]).toBe('2026-12-17,0.00001,1,0,0');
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
  it('writes to a unique cache file, shares the CSV, registers it and keeps it on success', async () => {
    await exportCsv({ groupBy: ['model'], filename: 'usage-test.csv' });
    expect(fsState.files).toHaveLength(1);
    const uri = fsState.files[0]?.uri;
    expect(uri).toMatch(/^file:\/\/\/cache\/usage-test-[a-z0-9]+\.csv$/);
    expect(fsState.files[0]?.content).toContain('Date,Model,Cost (USD)');
    expect(shareState.shareLocalFile).toHaveBeenCalledWith(uri, { mimeType: 'text/csv' });
    expect(tempState.registerTempFile).toHaveBeenCalledWith(uri);
    expect(fsState.files[0]?.delete).not.toHaveBeenCalled();
  });

  it('gives each export attempt a distinct file so a failure cannot remove an earlier share', async () => {
    await exportCsv({ groupBy: ['model'], filename: 'usage-test.csv' });
    const first = fsState.files[0];
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    await expect(exportCsv({ groupBy: ['model'], filename: 'usage-test.csv' })).rejects.toThrow(
      'share failed'
    );
    const second = fsState.files[1];
    expect(second?.uri).not.toBe(first?.uri);
    expect(first?.delete).not.toHaveBeenCalled();
    expect(second?.delete).toHaveBeenCalledTimes(1);
  });

  it('deletes the file and rethrows when sharing fails', async () => {
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    await expect(exportCsv({ filename: 'usage-fail.csv' })).rejects.toThrow('share failed');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('deletes the file and rethrows when writing fails', async () => {
    fsState.failWrite = true;
    await expect(exportCsv({ filename: 'usage-write-fail.csv' })).rejects.toThrow('write failed');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
  });

  it('deletes the file and does not register it when sharing is cancelled by an account change', async () => {
    shareState.shareLocalFile.mockResolvedValueOnce('cancelled');
    await expect(exportCsv({ filename: 'usage-cancel.csv' })).resolves.toBe('cancelled');
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('keeps the shared file and registers it when auth changes while the sheet is open', async () => {
    shareState.shareLocalFile.mockImplementationOnce(() => {
      setSignOutActive(true);
      return Promise.resolve(undefined);
    });
    await expect(exportCsv({ filename: 'usage-open.csv' })).resolves.toBeUndefined();
    expect(fsState.files[0]?.delete).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).toHaveBeenCalledWith(fsState.files[0]?.uri);
  });

  it('suppresses cleanup delete errors and rethrows the write failure', async () => {
    fsState.failWrite = true;
    fsState.failDelete = true;
    await expect(exportCsv({ filename: 'usage-write-delete-fail.csv' })).rejects.toThrow(
      'write failed'
    );
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('suppresses cleanup delete errors and rethrows the share failure', async () => {
    shareState.shareLocalFile.mockRejectedValueOnce(new Error('share failed'));
    fsState.failDelete = true;
    await expect(exportCsv({ filename: 'usage-share-delete-fail.csv' })).rejects.toThrow(
      'share failed'
    );
    expect(fsState.files[0]?.delete).toHaveBeenCalledTimes(1);
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });

  it('suppresses cleanup delete errors and resolves cancelled when sharing is cancelled', async () => {
    shareState.shareLocalFile.mockResolvedValueOnce('cancelled');
    fsState.failDelete = true;
    await expectCancelledAfterCleanup('usage-cancel-delete-fail.csv');
  });

  it('suppresses delete errors and resolves cancelled on sign-out during write', async () => {
    fsState.failDelete = true;
    fsState.onWrite = () => {
      setSignOutActive(true);
    };
    await expectCancelledAfterCleanup('usage-signout-write-delete-fail.csv');
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
  });

  it('suppresses cleanup delete errors and resolves cancelled when a share failure coincides with sign-out', async () => {
    fsState.failDelete = true;
    shareState.shareLocalFile.mockImplementationOnce(() => {
      setSignOutActive(true);
      return Promise.reject(new Error('share failed'));
    });
    await expectCancelledAfterCleanup('usage-share-signout-delete-fail.csv');
  });

  it('suppresses delete errors and resolves cancelled when the auth epoch bumps during write', async () => {
    fsState.failDelete = true;
    fsState.onWrite = bumpAuthEpoch;
    await expectCancelledAfterCleanup('usage-epoch-write.csv');
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
  });

  it('suppresses delete errors and resolves cancelled when a share failure coincides with an auth epoch bump', async () => {
    fsState.failDelete = true;
    shareState.shareLocalFile.mockImplementationOnce(() => {
      bumpAuthEpoch();
      return Promise.reject(new Error('share failed'));
    });
    await expectCancelledAfterCleanup('usage-epoch-share.csv');
  });

  it('stops before writing when a sign-out is already pending', async () => {
    setSignOutActive(true);
    await expect(exportCsv({ filename: 'usage-signing-out.csv' })).resolves.toBe('cancelled');
    expect(fsState.files).toHaveLength(0);
    expect(shareState.shareLocalFile).not.toHaveBeenCalled();
    expect(tempState.registerTempFile).not.toHaveBeenCalled();
  });
});
