import { describe, expect, it, vi } from 'vitest';

import { loadSavedModels } from './gguf-model-index';
import {
  ggufModelName,
  type GgufModelRecord,
  ggufProjectorName,
  type GgufStorage,
  keepStoredModelsFromIndex,
  parseModelIndex,
} from './gguf-records';

const saved = {
  fileId: 'here',
  name: 'Here',
  url: 'https://example.com/h.gguf',
  sizeBytes: 10,
  contextWindow: 4096,
  tools: false,
};

function storageWith(text: string | null, files: readonly string[]) {
  let current = text;
  const remaining = new Set(files);
  const removed: string[] = [];
  const written: string[] = [];
  const storage: GgufStorage = {
    freeBytes: () => 0,
    list: () => [...remaining],
    size: () => 0,
    sha256: async () => {
      await Promise.resolve();
      return '';
    },
    remove: name => {
      removed.push(name);
      remaining.delete(name);
    },
    move: () => undefined,
    path: name => name,
    readIndex: () => current,
    writeIndex: next => {
      written.push(next);
      current = next;
    },
    createDownload: () => {
      throw new Error('unused');
    },
  };
  return { storage, removed, written, remaining };
}

const parsedSaved: GgufModelRecord = { ...saved, vision: false, thinking: false };

describe('the saved model list', () => {
  it('keeps the entries it can read and drops only the ones it cannot', () => {
    const records = parseModelIndex(
      JSON.stringify([saved, { fileId: 'other', name: 'Other' }])
    ).records;

    expect(records.map(record => record.fileId)).toEqual(['here']);
  });

  it('reads an entry saved before projectors existed as text-only', () => {
    expect(parseModelIndex(JSON.stringify([saved])).records).toEqual([
      { ...saved, vision: false, thinking: false },
    ]);
    expect(parseModelIndex(JSON.stringify([{ ...saved, vision: true }])).records[0]?.vision).toBe(
      true
    );
  });

  it('reads nothing out of text that is not a list', () => {
    expect(parseModelIndex('{ not json').records).toEqual([]);
    expect(parseModelIndex('{"fileId":"one"}').records).toEqual([]);
    expect(parseModelIndex('{ not json').readable).toBe(false);
    expect(parseModelIndex('[]').readable).toBe(true);
  });

  it('names every file the list mentions, whatever shape its entries have', () => {
    const names = parseModelIndex(
      JSON.stringify([saved, { fileId: 'other', name: 'Other' }, { name: 'Nameless' }])
    ).mentionedNames;

    expect([...names].toSorted()).toEqual([
      ggufModelName('here'),
      ggufProjectorName('here'),
      ggufModelName('other'),
      ggufProjectorName('other'),
    ]);
  });

  it('deletes only files the list never names', () => {
    const names = ['here.gguf', 'other.gguf', 'orphan.gguf', 'partial.gguf.part'];
    const index = JSON.stringify([saved, { fileId: 'other', name: 'Other' }]);
    const device = storageWith(index, names);

    const kept = keepStoredModelsFromIndex({
      storage: device.storage,
      parsed: parseModelIndex(index),
      partialNames: ['partial.gguf.part'],
    });

    expect(kept.map(record => record.fileId)).toEqual(['here']);
    expect(device.removed).toEqual(['orphan.gguf']);
  });

  it('keeps a vision model and its projector, and deletes a projector no entry names', () => {
    const vision = { ...saved, fileId: 'eyes', vision: true };
    const names = [
      'eyes.gguf',
      'eyes.mmproj.gguf',
      'orphan.mmproj.gguf',
      'next.gguf.part',
      'next.mmproj.gguf.part',
    ];
    const index = JSON.stringify([vision]);
    const device = storageWith(index, names);

    const kept = keepStoredModelsFromIndex({
      storage: device.storage,
      parsed: parseModelIndex(index),
      partialNames: ['next.gguf.part', 'next.mmproj.gguf.part'],
    });

    expect(kept.map(record => record.fileId)).toEqual(['eyes']);
    expect(device.removed).toEqual(['orphan.mmproj.gguf']);
  });

  it('reports a list as fully parsed only when every entry parsed', () => {
    expect(parseModelIndex(JSON.stringify([saved])).fullyParsed).toBe(true);
    expect(parseModelIndex('{ not json').fullyParsed).toBe(false);
    expect(parseModelIndex('{"fileId":"one"}').fullyParsed).toBe(false);
    expect(parseModelIndex(JSON.stringify([saved, { fileId: 'other' }])).fullyParsed).toBe(false);
  });

  it('deletes nothing when the list cannot be read', () => {
    // A shape change or a truncated write must not destroy every download.
    const device = storageWith('{ not json', ['here.gguf']);

    const kept = keepStoredModelsFromIndex({
      storage: device.storage,
      parsed: parseModelIndex('{ not json'),
      partialNames: [],
    });

    expect(kept).toEqual([]);
    expect(device.removed).toEqual([]);
  });
});

describe('loading the saved model list', () => {
  it('fails without deleting or writing when the index is unreadable or not a list', () => {
    for (const text of ['{ not json', '{"fileId":"here"}']) {
      const device = storageWith(text, ['here.gguf', 'orphan.gguf']);
      expect(loadSavedModels({ storage: device.storage, partialNames: [] })).toEqual({
        models: [],
        failed: true,
      });
      expect(device.removed).toEqual([]);
      expect(device.written).toEqual([]);
    }
  });

  it('keeps valid records, protects invalid entries, and never rewrites a partial index', () => {
    const index = JSON.stringify([saved, { fileId: 'other', name: 'Other' }]);
    const device = storageWith(index, ['here.gguf', 'other.gguf', 'orphan.gguf']);

    const result = loadSavedModels({ storage: device.storage, partialNames: [] });

    expect(result).toEqual({ models: [parsedSaved], failed: false });
    expect(device.removed).toEqual(['orphan.gguf']);
    expect(device.written).toEqual([]);
  });

  it('parses and validates the index once while deleting orphans', () => {
    const entries = Array.from({ length: 5 }, (_, index) => ({
      ...saved,
      fileId: `model-${index}`,
    }));
    const device = storageWith(JSON.stringify(entries), [
      ...entries.map(entry => ggufModelName(entry.fileId)),
      'orphan.gguf',
    ]);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const result = loadSavedModels({ storage: device.storage, partialNames: [] });
      expect(result.failed).toBe(false);
      expect(result.models).toHaveLength(5);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(device.removed).toEqual(['orphan.gguf']);
      expect(device.written).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it('writes nothing when a fully parsed index is unchanged', () => {
    const device = storageWith(JSON.stringify([saved]), ['here.gguf']);

    const result = loadSavedModels({ storage: device.storage, partialNames: [] });

    expect(result).toEqual({ models: [parsedSaved], failed: false });
    expect(device.written).toEqual([]);
  });

  it('writes back a fully parsed list only after pruning an entry', () => {
    const vision: GgufModelRecord = { ...parsedSaved, fileId: 'eyes', vision: true };
    const device = storageWith(JSON.stringify([vision]), [ggufModelName('eyes')]);

    const first = loadSavedModels({ storage: device.storage, partialNames: [] });
    expect(first).toEqual({ models: [], failed: false });
    expect(device.written).toEqual(['[]']);
    expect(device.removed).toEqual([]);

    const second = loadSavedModels({ storage: device.storage, partialNames: [] });
    expect(second).toEqual({ models: [], failed: false });
    expect(device.removed).toEqual([ggufModelName('eyes')]);
  });

  it('reports a refused best-effort rewrite as a successful load', () => {
    const vision: GgufModelRecord = { ...parsedSaved, fileId: 'eyes', vision: true };
    const device = storageWith(JSON.stringify([vision]), [ggufModelName('eyes')]);
    const storage: GgufStorage = {
      ...device.storage,
      writeIndex: () => {
        throw new Error('storage unavailable');
      },
    };

    expect(loadSavedModels({ storage, partialNames: [] })).toEqual({
      models: [],
      failed: false,
    });
  });
});
