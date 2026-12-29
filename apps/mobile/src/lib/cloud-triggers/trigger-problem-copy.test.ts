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
});
