import { describe, it, expect, vi } from 'vitest';

vi.mock('../util/ingest-limits', () => ({
  MAX_SINGLE_ITEM_BYTES: 256 * 1024,
}));

import { createItemExtractor } from './item-extractor';

const encoder = new TextEncoder();

describe('createItemExtractor string buffering', () => {
  it('parses a normal item whose string spans multiple buffer flushes', () => {
    const ext = createItemExtractor('test-key', { logOversizedItems: false });
    const content = `${'a'.repeat(150_000)}π🚀é\n"quoted"`;
    const payload = JSON.stringify({
      data: [{ type: 'message', data: { id: 'msg_1', content } }],
    });

    ext.tokenizer.write(encoder.encode(payload));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(0);
    expect(ext.pending).toEqual([{ type: 'message', data: { id: 'msg_1', content } }]);
  });

  it('skips an oversized item and keeps parsing following items', () => {
    const ext = createItemExtractor('test-key', { logOversizedItems: false });
    const bigContent = 'x'.repeat(300_000);
    const payload = JSON.stringify({
      data: [
        { type: 'big', data: { content: bigContent } },
        { type: 'small', data: { ok: true } },
      ],
    });

    ext.tokenizer.write(encoder.encode(payload));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
  });
});
