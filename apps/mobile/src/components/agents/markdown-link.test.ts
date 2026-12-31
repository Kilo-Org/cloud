import { describe, expect, it, vi } from 'vitest';

import { getLinkAccessibilityActions, resolveLinkAccessibilityLabel } from './markdown-link';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  getTrustedHostsHasLoaded: vi.fn(() => true),
  isTrustedHost: vi.fn(() => false),
  trustHost: vi.fn(),
}));

describe('resolveLinkAccessibilityLabel', () => {
  it('prefers an explicit title', () => {
    expect(resolveLinkAccessibilityLabel('click here', 'https://example.com', 'Example site')).toBe(
      'Example site'
    );
  });

  it('falls back to the visible link text when there is no title', () => {
    expect(resolveLinkAccessibilityLabel('Kilo Code docs', 'https://kilo.ai/docs')).toBe(
      'Kilo Code docs'
    );
  });

  it('falls back to the URL host when the link text is not a plain string', () => {
    expect(resolveLinkAccessibilityLabel([], 'https://kilo.ai/docs/getting-started')).toBe(
      'kilo.ai'
    );
  });

  it('falls back to the raw href when no host can be parsed', () => {
    expect(resolveLinkAccessibilityLabel([], 'mailto:hello@kilo.ai')).toBe('mailto:hello@kilo.ai');
  });

  it('uses the canonical host for URLs with userinfo and mixed case and default ports', () => {
    const href = ['https://', 'alice', '@Example.COM:443/docs'].join('');
    expect(resolveLinkAccessibilityLabel([], href)).toBe('example.com');
  });
});

describe('link action accessibility', () => {
  it('exposes link actions only when the chat callback is enabled', () => {
    expect(getLinkAccessibilityActions(false)).toBeUndefined();
    expect(getLinkAccessibilityActions(true)).toEqual([
      { name: 'showLinkActions', label: 'Show link actions' },
    ]);
  });
});
