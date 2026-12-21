import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { describe, expect, it } from 'vitest';

import { SUPPORT_INSTALL_LINKS, SUPPORT_MAILTO_URL } from './support-links';

describe('support links', () => {
  it('mails the shared support address', () => {
    expect(SUPPORT_MAILTO_URL).toBe(`mailto:${SUPPORT_EMAIL}`);
  });

  it('offers every native install destination over HTTPS', () => {
    expect(SUPPORT_INSTALL_LINKS.map(link => link.id)).toEqual([
      'desktop',
      'vscode',
      'jetbrains',
      'cli',
      'all',
    ]);
    for (const link of SUPPORT_INSTALL_LINKS) {
      expect(link.url).toMatch(/^https:\/\//);
      expect(link.url).not.toMatch(/billing|checkout|credits|pay/i);
    }
  });
});
