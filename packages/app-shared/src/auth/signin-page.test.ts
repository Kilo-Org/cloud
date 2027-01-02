import { describe, expect, it } from 'vitest';
import { SIGNIN_BASE_CSS, escapeHtml } from './signin-page';

describe('SIGNIN_BASE_CSS', () => {
  it('uses a flat background canvas without gradients', () => {
    expect(SIGNIN_BASE_CSS).not.toContain('radial-gradient(');
    expect(SIGNIN_BASE_CSS).toMatch(/body\s*\{[^}]*background:\s*var\(--background\);/);
  });

  it('aligns secondary outline buttons to the neutral surface ladder while keeping coarse touch targets', () => {
    expect(SIGNIN_BASE_CSS).toMatch(/\.button-outline\s*\{[^}]*background:\s*var\(--secondary\);/);
    expect(SIGNIN_BASE_CSS).not.toContain('#ffffff05');
    expect(SIGNIN_BASE_CSS).toContain('--control-size-touch: 2.75rem;');
  });

  it('escapes HTML control characters', () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;'
    );
  });
});
