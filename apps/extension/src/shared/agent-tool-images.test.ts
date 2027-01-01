/* eslint-disable jest/no-hooks, vitest/max-expects -- beforeEach resets the module-level image store and lifecycle tests assert each tracked transition */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  areToolImagesCurrent,
  clearToolImages,
  getToolImage,
  getToolImagesRevision,
  MAX_TOOL_IMAGE_CHANGES,
  MAX_TOOL_IMAGES,
  rememberToolImage,
  TOOL_IMAGE_CHANGE_TTL_MS,
} from './agent-tool-images';

describe('agent tool images', () => {
  beforeEach(() => {
    clearToolImages();
  });

  it('drops non-image mime types', () => {
    rememberToolImage('part-1', { dataUrl: 'data:text/plain;base64,SGVsbG8=', mime: 'text/plain' });
    expect(getToolImage('part-1')).toBeUndefined();
  });

  it('drops blank data URLs', () => {
    rememberToolImage('part-2', { dataUrl: '', mime: 'image/png' });
    expect(getToolImage('part-2')).toBeUndefined();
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

  it('tracks only accepted part ids as stale and ignores unrelated parts', () => {
    const asOf = getToolImagesRevision();
    rememberToolImage('part-a', {
      dataUrl: 'data:image/png;base64,AAA=',
      mime: 'image/png',
    });
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-a')).toBe(false);
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-b')).toBe(true);

    const afterRemember = getToolImagesRevision();
    rememberToolImage('part-rejected', {
      dataUrl: 'https://example.com/screenshot.png',
      mime: 'image/png',
    });
    expect(areToolImagesCurrent(afterRemember, partId => partId === 'part-rejected')).toBe(true);
  });

  it('tracks replacement, eviction of a different part, and clear', () => {
    rememberToolImage('part-replaced', {
      dataUrl: 'data:image/png;base64,OLD',
      mime: 'image/png',
    });
    const beforeReplacement = getToolImagesRevision();
    rememberToolImage('part-replaced', {
      dataUrl: 'data:image/png;base64,NEW',
      mime: 'image/png',
    });
    expect(getToolImage('part-replaced')).toBe('data:image/png;base64,NEW');
    expect(areToolImagesCurrent(beforeReplacement, partId => partId === 'part-replaced')).toBe(
      false
    );

    const beforeEviction = getToolImagesRevision();
    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`part-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    expect(getToolImage('part-replaced')).toBeUndefined();
    expect(areToolImagesCurrent(beforeEviction, partId => partId === 'part-replaced')).toBe(false);
    expect(areToolImagesCurrent(beforeEviction, partId => partId === 'part-unrelated')).toBe(true);

    rememberToolImage('part-cleared', {
      dataUrl: 'data:image/png;base64,CLEAR',
      mime: 'image/png',
    });
    const beforeClear = getToolImagesRevision();
    clearToolImages();
    expect(areToolImagesCurrent(beforeClear, partId => partId === 'part-cleared')).toBe(false);
    expect(areToolImagesCurrent(beforeClear, partId => partId === 'part-never-stored')).toBe(true);
  });

  it('tracks multiple changes between reads', () => {
    const asOf = getToolImagesRevision();
    rememberToolImage('part-multi-1', {
      dataUrl: 'data:image/png;base64,1',
      mime: 'image/png',
    });
    rememberToolImage('part-multi-2', {
      dataUrl: 'data:image/png;base64,2',
      mime: 'image/png',
    });
    rememberToolImage('part-multi-1', {
      dataUrl: 'data:image/png;base64,3',
      mime: 'image/png',
    });
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-multi-1')).toBe(false);
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-multi-2')).toBe(false);
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-multi-3')).toBe(true);
  });

  it('requires fallback once retained changes expire', () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      const baseline = Date.now();
      nowSpy.mockReturnValue(baseline);
      clearToolImages();
      const beforeChange = getToolImagesRevision();
      rememberToolImage('part-expired', {
        dataUrl: 'data:image/png;base64,TTL',
        mime: 'image/png',
      });
      const afterChange = getToolImagesRevision();
      expect(areToolImagesCurrent(beforeChange, partId => partId === 'part-expired')).toBe(false);
      expect(areToolImagesCurrent(afterChange, partId => partId === 'part-expired')).toBe(true);

      nowSpy.mockReturnValue(baseline + TOOL_IMAGE_CHANGE_TTL_MS + 1);
      expect(areToolImagesCurrent(beforeChange, partId => partId === 'part-unrelated')).toBe(false);
      expect(areToolImagesCurrent(afterChange, partId => partId === 'part-expired')).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('requires fallback once retained changes overflow their bound', () => {
    const asOf = getToolImagesRevision();
    rememberToolImage('part-overflow', {
      dataUrl: 'data:image/png;base64,START',
      mime: 'image/png',
    });
    for (let index = 0; index < MAX_TOOL_IMAGE_CHANGES + 1; index += 1) {
      rememberToolImage('part-churn', {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-overflow')).toBe(false);
    expect(areToolImagesCurrent(asOf, partId => partId === 'part-unrelated')).toBe(false);

    const current = getToolImagesRevision();
    expect(areToolImagesCurrent(current, partId => partId === 'part-churn')).toBe(true);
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
});
