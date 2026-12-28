import { describe, expect, it } from 'vitest';
import { getFooterControlDisplay } from './agent-chat-placeholder';

describe('agent chat placeholder state', () => {
  it('provides compact footer labels for the sidebar controls', () => {
    expect(getFooterControlDisplay({ mode: 'safe' })).toStrictEqual({
      modeDescription: 'Read only',
      modeIcon: 'shield',
      modeIconTone: 'safe',
      modeLabel: 'Safe',
    });

    expect(getFooterControlDisplay({ mode: 'dangerous' })).toStrictEqual({
      modeDescription: 'Arbitrary webpage control',
      modeIcon: 'alert',
      modeIconTone: 'danger',
      modeLabel: 'Danger',
    });
  });
});
