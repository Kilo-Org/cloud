import { describe, expect, it } from 'vitest';

import { isolateInlineLtrRuns } from './trigger-problem-copy';

describe('isolateInlineLtrRuns', () => {
  it('wraps a plain inline identifier in left-to-right isolates', () => {
    expect(isolateInlineLtrRuns('اختر محادثة أو الصق معرّفها workspace_.', ['workspace_'])).toBe(
      'اختر محادثة أو الصق معرّفها \u2066workspace_\u2069.'
    );
  });

  it('leaves copy that already isolates the run untouched', () => {
    const value = 'وكيل في دليل \u2066.kilo/agent\u2069 الخاص بالمستودع.';
    expect(isolateInlineLtrRuns(value, ['.kilo/agent'])).toBe(value);
  });

  it('isolates plain occurrences alongside already-isolated ones', () => {
    expect(isolateInlineLtrRuns('\u2066workspace_\u2069 و workspace_', ['workspace_'])).toBe(
      '\u2066workspace_\u2069 و \u2066workspace_\u2069'
    );
  });

  it('does not nest isolates around a run inside a larger isolate', () => {
    const value = 'Prefix \u2066workspace_abc/def\u2069 suffix';
    expect(isolateInlineLtrRuns(value, ['workspace_'])).toBe(value);
  });

  it('treats a nested right-to-left isolate as its own isolate', () => {
    // The inner PDI closes the RLI, not the enclosing LRI, so the run after it
    // is still inside the outer isolate.
    const value = 'Prefix \u2066outer \u2067nested\u2069 workspace_\u2069 suffix';
    expect(isolateInlineLtrRuns(value, ['workspace_'])).toBe(value);
  });

  it('leaves runs inside right-to-left and first-strong isolates untouched', () => {
    const rli = 'Prefix \u2067workspace_abc\u2069 suffix';
    const fsi = 'Prefix \u2068workspace_abc\u2069 suffix';
    expect(isolateInlineLtrRuns(rli, ['workspace_'])).toBe(rli);
    expect(isolateInlineLtrRuns(fsi, ['workspace_'])).toBe(fsi);
  });
});
