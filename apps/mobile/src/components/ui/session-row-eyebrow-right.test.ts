/* eslint-disable max-lines -- cohesive unit-test suite for the session-row eyebrow decision */
import { describe, expect, it } from 'vitest';

import { selectSessionRowEyebrowRight } from './session-row-eyebrow-right';

describe('selectSessionRowEyebrowRight', () => {
  it('returns needs-input regardless of live/meta flags (highest priority)', () => {
    expect(
      selectSessionRowEyebrowRight({
        needsInput: true,
        live: true,
        hasMeta: true,
        metaWhileLive: true,
      })
    ).toEqual({ kind: 'needs-input', showPlatformIcon: false });
    expect(
      selectSessionRowEyebrowRight({
        needsInput: true,
        live: true,
        hasMeta: true,
        metaWhileLive: false,
      })
    ).toEqual({ kind: 'needs-input', showPlatformIcon: false });
    expect(
      selectSessionRowEyebrowRight({
        needsInput: true,
        live: false,
        hasMeta: false,
        metaWhileLive: false,
      })
    ).toEqual({ kind: 'needs-input', showPlatformIcon: false });
  });

  it('returns live-and-meta only when opted in', () => {
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: true,
        hasMeta: true,
        metaWhileLive: true,
      })
    ).toEqual({ kind: 'live-and-meta', showPlatformIcon: false });
  });

  it('returns live (not live-and-meta) when metaWhileLive is false even with meta and live', () => {
    // Preserves Home's byte-for-byte default behavior.
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: true,
        hasMeta: true,
        metaWhileLive: false,
      })
    ).toEqual({ kind: 'live', showPlatformIcon: false });
  });

  it('returns live when live is true and there is no meta', () => {
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: true,
        hasMeta: false,
        metaWhileLive: true,
      })
    ).toEqual({ kind: 'live', showPlatformIcon: false });
  });

  it('returns meta when not live and meta is present', () => {
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: false,
        hasMeta: true,
        metaWhileLive: false,
      })
    ).toEqual({ kind: 'meta', showPlatformIcon: false });
  });

  it('returns none when nothing is set', () => {
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: false,
        hasMeta: false,
        metaWhileLive: false,
      })
    ).toEqual({ kind: 'none', showPlatformIcon: false });
  });

  it('precedence summary: needsInput > live+meta(composition) > live > meta > none', () => {
    // needsInput beats everything
    expect(
      selectSessionRowEyebrowRight({
        needsInput: true,
        live: true,
        hasMeta: true,
        metaWhileLive: true,
      }).kind
    ).toBe('needs-input');
    // live+meta composition
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: true,
        hasMeta: true,
        metaWhileLive: true,
      }).kind
    ).toBe('live-and-meta');
    // live alone
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: true,
        hasMeta: true,
        metaWhileLive: false,
      }).kind
    ).toBe('live');
    // meta alone
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: false,
        hasMeta: true,
        metaWhileLive: false,
      }).kind
    ).toBe('meta');
    // none
    expect(
      selectSessionRowEyebrowRight({
        needsInput: false,
        live: false,
        hasMeta: false,
        metaWhileLive: false,
      }).kind
    ).toBe('none');
  });

  describe('scheduled kind', () => {
    it('returns scheduled below needs-input and above every live/meta kind', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          scheduled: true,
          live: true,
          hasMeta: true,
          metaWhileLive: true,
        })
      ).toEqual({ kind: 'scheduled', showPlatformIcon: false });
      // The scheduled branch keys off the status, not the live flag.
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          scheduled: true,
          live: false,
          hasMeta: true,
          metaWhileLive: false,
        })
      ).toEqual({ kind: 'scheduled', showPlatformIcon: false });
    });

    it('keeps needs-input above scheduled (highest priority)', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: true,
          scheduled: true,
          live: true,
          hasMeta: true,
          metaWhileLive: true,
        }).kind
      ).toBe('needs-input');
    });

    it('suppresses the platform icon on the scheduled branch', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          scheduled: true,
          live: false,
          hasMeta: true,
          metaWhileLive: false,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'scheduled', showPlatformIcon: false });
    });

    it('treats an omitted scheduled flag as false (existing callers unchanged)', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: true,
          hasMeta: true,
          metaWhileLive: true,
        })
      ).toEqual({ kind: 'live-and-meta', showPlatformIcon: false });
    });
  });

  describe('failure kind', () => {
    it.each(['failed', 'system_interrupted'] as const)(
      'returns failure for %s below live and above meta',
      failureKind => {
        expect(
          selectSessionRowEyebrowRight({
            needsInput: false,
            live: false,
            failureKind,
            hasMeta: true,
            metaWhileLive: false,
            hasPlatformIcon: true,
          })
        ).toEqual({ kind: 'failure', showPlatformIcon: false });
      }
    );

    it('keeps needs-input, scheduled, and live above failure', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: true,
          live: false,
          failureKind: 'failed',
          hasMeta: true,
          metaWhileLive: false,
        }).kind
      ).toBe('needs-input');
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          scheduled: true,
          live: false,
          failureKind: 'failed',
          hasMeta: true,
          metaWhileLive: false,
        })
      ).toEqual({ kind: 'scheduled', showPlatformIcon: false });
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: true,
          failureKind: 'failed',
          hasMeta: true,
          metaWhileLive: true,
        })
      ).toEqual({ kind: 'live-and-meta', showPlatformIcon: false });
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: true,
          failureKind: 'failed',
          hasMeta: true,
          metaWhileLive: false,
        })
      ).toEqual({ kind: 'live', showPlatformIcon: false });
    });

    it('treats an omitted failure kind as absent (existing callers unchanged)', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: false,
          hasMeta: true,
          metaWhileLive: false,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'meta', showPlatformIcon: true });
    });
  });

  describe('showPlatformIcon', () => {
    it('needs-input suppresses the icon even when hasPlatformIcon is true', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: true,
          live: true,
          hasMeta: true,
          metaWhileLive: true,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'needs-input', showPlatformIcon: false });
    });

    it('live-and-meta suppresses the icon: the status glyph owns the cluster', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: true,
          hasMeta: true,
          metaWhileLive: true,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'live-and-meta', showPlatformIcon: false });
    });

    it('live suppresses the icon: the status glyph owns the cluster', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: true,
          hasMeta: false,
          metaWhileLive: false,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'live', showPlatformIcon: false });
    });

    it('meta shows the icon iff hasPlatformIcon', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: false,
          hasMeta: true,
          metaWhileLive: false,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'meta', showPlatformIcon: true });
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: false,
          hasMeta: true,
          metaWhileLive: false,
          hasPlatformIcon: false,
        })
      ).toEqual({ kind: 'meta', showPlatformIcon: false });
    });

    it('none shows the icon iff hasPlatformIcon', () => {
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: false,
          hasMeta: false,
          metaWhileLive: false,
          hasPlatformIcon: true,
        })
      ).toEqual({ kind: 'none', showPlatformIcon: true });
      expect(
        selectSessionRowEyebrowRight({
          needsInput: false,
          live: false,
          hasMeta: false,
          metaWhileLive: false,
        })
      ).toEqual({ kind: 'none', showPlatformIcon: false });
    });

    it('undefined hasPlatformIcon is treated as false for all kinds', () => {
      // Behaviorally identical to today when no icon is provided.
      const base = {
        needsInput: false as const,
        live: false as const,
        hasMeta: true as const,
        metaWhileLive: false as const,
      };
      expect(selectSessionRowEyebrowRight(base)).toEqual({
        kind: 'meta',
        showPlatformIcon: false,
      });
      expect(selectSessionRowEyebrowRight({ ...base, hasPlatformIcon: undefined })).toEqual({
        kind: 'meta',
        showPlatformIcon: false,
      });
    });
  });
});
