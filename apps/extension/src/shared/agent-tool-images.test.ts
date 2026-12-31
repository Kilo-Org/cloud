/* eslint-disable jest/no-hooks, max-lines -- beforeEach resets the module-level image store */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearToolImages,
  getToolImage,
  getToolImageChangesSince,
  getToolImagesCursor,
  getToolImagesRevision,
  MAX_TOOL_IMAGES,
  rememberToolImage,
  TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES,
  TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS,
} from './agent-tool-images';

describe('agent tool images', () => {
  beforeEach(() => {
    clearToolImages();
  });

  it('drops non-image mime types', () => {
    rememberToolImage('part-1', { dataUrl: 'data:text/plain;base64,SGVsbG8=', mime: 'text/plain' });
    expect(getToolImage('part-1')).toBeUndefined();
    const cursor = getToolImagesCursor();
    expect(getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(),
      cursor,
      stale: false,
    });
  });

  it('drops blank data URLs', () => {
    rememberToolImage('part-2', { dataUrl: '', mime: 'image/png' });
    expect(getToolImage('part-2')).toBeUndefined();
  });

  it('drops malformed image data URLs without a subtype or payload', () => {
    const cursor = getToolImagesCursor();
    const revision = getToolImagesRevision();
    for (const dataUrl of ['data:image/;base64,AAA=', 'data:image/png;base64,', 'data:image/png']) {
      rememberToolImage('part-malformed', { dataUrl, mime: 'image/png' });
    }
    expect(getToolImage('part-malformed')).toBeUndefined();
    expect(getToolImagesRevision()).toBe(revision);
    expect(getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(),
      cursor,
      stale: false,
    });
  });

  it('drops an external image URL', () => {
    rememberToolImage('part-ext', {
      dataUrl: 'https://example.com/screenshot.png',
      mime: 'image/png',
    });
    expect(getToolImage('part-ext')).toBeUndefined();
  });

  it('reads back a stored image', () => {
    rememberToolImage('part-3', { dataUrl: 'data:image/png;base64,AAA=', mime: 'image/png' });
    expect(getToolImage('part-3')).toBe('data:image/png;base64,AAA=');
  });

  it('evicts the oldest image beyond MAX_TOOL_IMAGES', () => {
    for (let index = 0; index < MAX_TOOL_IMAGES + 1; index += 1) {
      rememberToolImage(`part-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    expect(getToolImage('part-0')).toBeUndefined();
    for (let index = 1; index <= MAX_TOOL_IMAGES; index += 1) {
      expect(getToolImage(`part-${index}`)).toBe(`data:image/png;base64,${index}`);
    }
  });

  it('moves a re-stored image to the newest position', () => {
    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`part-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    rememberToolImage('part-0', {
      dataUrl: 'data:image/png;base64,renewed',
      mime: 'image/png',
    });
    rememberToolImage('part-extra', {
      dataUrl: 'data:image/png;base64,extra',
      mime: 'image/png',
    });
    expect(getToolImage('part-0')).toBe('data:image/png;base64,renewed');
    expect(getToolImage('part-1')).toBeUndefined();
  });

  it('increments the revision on accepted remember, eviction, and clear', () => {
    const start = getToolImagesRevision();
    rememberToolImage('part-rev-1', {
      dataUrl: 'data:image/png;base64,AAA=',
      mime: 'image/png',
    });
    expect(getToolImagesRevision()).toBe(start + 1);

    rememberToolImage('part-rev-rejected', {
      dataUrl: 'https://example.com/screenshot.png',
      mime: 'image/png',
    });
    expect(getToolImagesRevision()).toBe(start + 1);

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`part-rev-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    expect(getToolImagesRevision()).toBe(start + 1 + MAX_TOOL_IMAGES);

    clearToolImages();
    expect(getToolImagesRevision()).toBe(start + 2 + MAX_TOOL_IMAGES);
  });

  it('records changed part ids in the journal without recording rejected attachments', () => {
    const cursor = getToolImagesCursor();

    rememberToolImage('part-invalid', {
      dataUrl: 'https://example.com/shot.png',
      mime: 'image/png',
    });
    expect(getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(),
      cursor,
      stale: false,
    });

    rememberToolImage('part-journal', {
      dataUrl: 'data:image/png;base64,JOURNAL',
      mime: 'image/png',
    });
    const changes = getToolImageChangesSince(cursor);
    expect(changes.stale).toBe(false);
    expect(changes.changedPartIds).toStrictEqual(new Set(['part-journal']));
    expect(changes.cursor).toBeGreaterThan(cursor);
    expect(getToolImageChangesSince(changes.cursor).changedPartIds.size).toBe(0);
  });

  it('deduplicates repeated changes to the same part between reads', () => {
    const cursor = getToolImagesCursor();
    rememberToolImage('part-repeat', {
      dataUrl: 'data:image/png;base64,FIRST',
      mime: 'image/png',
    });
    rememberToolImage('part-repeat', {
      dataUrl: 'data:image/png;base64,SECOND',
      mime: 'image/png',
    });
    rememberToolImage('part-other', {
      dataUrl: 'data:image/png;base64,OTHER',
      mime: 'image/png',
    });
    const changes = getToolImageChangesSince(cursor);
    expect(changes.stale).toBe(false);
    expect(changes.changedPartIds).toStrictEqual(new Set(['part-repeat', 'part-other']));
  });

  it('records every stored part on clear and the evicted part on eviction', () => {
    rememberToolImage('part-clear-a', {
      dataUrl: 'data:image/png;base64,A',
      mime: 'image/png',
    });
    rememberToolImage('part-clear-b', {
      dataUrl: 'data:image/png;base64,B',
      mime: 'image/png',
    });
    const beforeClear = getToolImagesCursor();
    clearToolImages();
    expect(getToolImageChangesSince(beforeClear).changedPartIds).toStrictEqual(
      new Set(['part-clear-a', 'part-clear-b'])
    );

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`part-evict-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const beforeEviction = getToolImagesCursor();
    rememberToolImage('part-evict-extra', {
      dataUrl: 'data:image/png;base64,extra',
      mime: 'image/png',
    });
    expect(getToolImageChangesSince(beforeEviction).changedPartIds).toStrictEqual(
      new Set(['part-evict-extra', 'part-evict-0'])
    );
  });

  it('renews recency for an identical image without recording a change for it', () => {
    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`part-same-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const revision = getToolImagesRevision();
    const cursor = getToolImagesCursor();
    rememberToolImage('part-same-0', {
      dataUrl: 'data:image/png;base64,0',
      mime: 'image/png',
    });
    expect(getToolImagesRevision()).toBe(revision + 1);
    expect(getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(),
      cursor,
      stale: false,
    });

    rememberToolImage('part-same-extra', {
      dataUrl: 'data:image/png;base64,extra',
      mime: 'image/png',
    });
    expect(getToolImage('part-same-0')).toBe('data:image/png;base64,0');
    expect(getToolImage('part-same-1')).toBeUndefined();
    expect(getToolImageChangesSince(cursor).changedPartIds).toStrictEqual(
      new Set(['part-same-extra', 'part-same-1'])
    );
  });

  it('marks change history stale after overflowing the journal', () => {
    const cursor = getToolImagesCursor();
    for (let index = 0; index < TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES + 1; index += 1) {
      rememberToolImage(`part-overflow-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const changes = getToolImageChangesSince(cursor);
    expect(changes.stale).toBe(true);
    expect(changes.cursor).toBeGreaterThan(cursor);
  });

  it('marks change history stale after its TTL expires', () => {
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const cursor = getToolImagesCursor();
      rememberToolImage('part-expired', {
        dataUrl: 'data:image/png;base64,EXPIRED',
        mime: 'image/png',
      });
      nowSpy.mockReturnValue(base + TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS + 1);
      const changes = getToolImageChangesSince(cursor);
      expect(changes.stale).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns only changes recorded after the supplied cursor', () => {
    const initial = getToolImagesCursor();
    expect(getToolImageChangesSince(initial)).toStrictEqual({
      changedPartIds: new Set(),
      cursor: initial,
      stale: false,
    });

    rememberToolImage('part-cursor-a', {
      dataUrl: 'data:image/png;base64,CURSOR-A',
      mime: 'image/png',
    });
    const afterA = getToolImagesCursor();
    rememberToolImage('part-cursor-b', {
      dataUrl: 'data:image/png;base64,CURSOR-B',
      mime: 'image/png',
    });
    const afterB = getToolImagesCursor();

    expect(getToolImageChangesSince(initial).changedPartIds).toStrictEqual(
      new Set(['part-cursor-a', 'part-cursor-b'])
    );
    expect(getToolImageChangesSince(afterA)).toStrictEqual({
      changedPartIds: new Set(['part-cursor-b']),
      cursor: afterB,
      stale: false,
    });
  });

  it('marks invalid cursors stale', () => {
    rememberToolImage('part-invalid-cursor', {
      dataUrl: 'data:image/png;base64,INVALID',
      mime: 'image/png',
    });
    const current = getToolImagesCursor();
    for (const cursor of [-1, 0.5, current - 0.5, current + 1]) {
      expect(getToolImageChangesSince(cursor)).toStrictEqual({
        changedPartIds: new Set(),
        cursor: current,
        stale: true,
      });
    }
  });

  it('keeps the oldest retained journal entry available and marks older cursors stale', () => {
    const initial = getToolImagesCursor();
    for (let index = 0; index < TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES + 1; index += 1) {
      rememberToolImage('part-boundary', {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const boundary = getToolImageChangesSince(initial + 1);
    expect(boundary.stale).toBe(false);
    expect(boundary.changedPartIds).toStrictEqual(new Set(['part-boundary']));
    expect(getToolImageChangesSince(initial).stale).toBe(true);
  });

  it('expires the journal at exactly the TTL boundary', () => {
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const cursor = getToolImagesCursor();
      rememberToolImage('part-ttl-boundary', {
        dataUrl: 'data:image/png;base64,TTL',
        mime: 'image/png',
      });
      nowSpy.mockReturnValue(base + TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS - 1);
      expect(getToolImageChangesSince(cursor).stale).toBe(false);
      nowSpy.mockReturnValue(base + TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS);
      expect(getToolImageChangesSince(cursor).stale).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('requires both an image mime type and an image data URL', () => {
    const cursor = getToolImagesCursor();
    const revision = getToolImagesRevision();

    rememberToolImage('part-mime-only', {
      dataUrl: 'data:image/png;base64,AAA=',
      mime: 'text/plain',
    });
    rememberToolImage('part-mime-prefix', {
      dataUrl: 'data:image/png;base64,AAA=',
      mime: 'image',
    });
    rememberToolImage('part-data-url-only', {
      dataUrl: 'data:text/plain;base64,AAA=',
      mime: 'image/png',
    });

    expect(getToolImage('part-mime-only')).toBeUndefined();
    expect(getToolImage('part-mime-prefix')).toBeUndefined();
    expect(getToolImage('part-data-url-only')).toBeUndefined();
    expect(getToolImagesRevision()).toBe(revision);
    expect(getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(),
      cursor,
      stale: false,
    });
  });

  it('treats the initial journal cursor as valid after the first change', async () => {
    vi.resetModules();
    const fresh = await import('./agent-tool-images');
    const cursor = fresh.getToolImagesCursor();
    expect(cursor).toBe(0);

    fresh.rememberToolImage('part-fresh', {
      dataUrl: 'data:image/png;base64,FRESH',
      mime: 'image/png',
    });

    expect(fresh.getToolImageChangesSince(cursor)).toStrictEqual({
      changedPartIds: new Set(['part-fresh']),
      cursor: cursor + 1,
      stale: false,
    });
    fresh.clearToolImages();
  });
});
