import { describe, expect, it } from 'vitest';
import {
  PERSISTENT_PTY_INPUT_PROTOCOL,
  persistentPtySizeSchema,
  persistentPtySnapshotSchema,
} from './persistent-pty-protocol.js';

describe('persistent PTY protocol contract', () => {
  it('keeps the input protocol version numeric', () => {
    expect(PERSISTENT_PTY_INPUT_PROTOCOL).toBe(1);
  });

  it('requires positive integer terminal dimensions', () => {
    expect(persistentPtySizeSchema.safeParse({ cols: 80, rows: 24 }).success).toBe(true);
    expect(persistentPtySizeSchema.safeParse({ cols: 0, rows: 24 }).success).toBe(false);
    expect(persistentPtySizeSchema.safeParse({ cols: 80, rows: 1.5 }).success).toBe(false);
  });

  it('accepts the browser snapshot greeting shape', () => {
    const parsed = persistentPtySnapshotSchema.safeParse({
      type: 'snapshot',
      size: { cols: 80, rows: 24 },
      checkpoint: 'c2NyZWVu',
    });
    expect(parsed.success).toBe(true);
    expect(
      persistentPtySnapshotSchema.safeParse({
        type: 'snapshot',
        size: { cols: 80 },
        checkpoint: 'c2NyZWVu',
      }).success
    ).toBe(false);
  });
});
