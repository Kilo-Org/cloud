import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pickDocuments, pickPhotos } from './uploads';

const picker = vi.hoisted(() => ({
  getDocumentAsync: vi.fn(),
  launchImageLibraryAsync: vi.fn(),
}));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: picker.getDocumentAsync }));
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: picker.launchImageLibraryAsync }));

beforeEach(() => {
  picker.getDocumentAsync.mockReset();
  picker.launchImageLibraryAsync.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pickDocuments', () => {
  it('returns null when the picker is cancelled', async () => {
    picker.getDocumentAsync.mockResolvedValue({ canceled: true, assets: null });

    await expect(pickDocuments()).resolves.toBeNull();
  });

  it('returns picked files unchanged for the uploader to sanitize', async () => {
    picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: 'file:///a', name: '../../.ssh/authorized_keys' },
        { uri: 'file:///b', name: 'notes.txt' },
      ],
    });

    await expect(pickDocuments()).resolves.toEqual([
      { uri: 'file:///a', name: '../../.ssh/authorized_keys' },
      { uri: 'file:///b', name: 'notes.txt' },
    ]);
  });
});

describe('pickPhotos', () => {
  it('sanitizes photo names and falls back to a generated name when none is usable', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(123);
    picker.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: 'file:///a', fileName: '../escape.jpg' },
        { uri: 'file:///b', fileName: '..' },
        { uri: 'file:///c' },
        { uri: 'file:///d', fileName: 'photo.png' },
      ],
    });

    await expect(pickPhotos()).resolves.toEqual([
      { uri: 'file:///a', name: 'escape.jpg' },
      { uri: 'file:///b', name: 'photo-123-1.jpg' },
      { uri: 'file:///c', name: 'photo-123-2.jpg' },
      { uri: 'file:///d', name: 'photo.png' },
    ]);
  });

  it('returns null when the picker is cancelled', async () => {
    picker.launchImageLibraryAsync.mockResolvedValue({ canceled: true, assets: null });

    await expect(pickPhotos()).resolves.toBeNull();
  });
});
