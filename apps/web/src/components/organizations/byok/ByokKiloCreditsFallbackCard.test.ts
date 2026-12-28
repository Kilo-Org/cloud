import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  ByokKiloCreditsFallbackCardView,
  KILO_CREDITS_FALLBACK_READ_ONLY_NOTE,
  KILO_CREDITS_FALLBACK_SCOPE_NOTE,
  KILO_CREDITS_FALLBACK_TITLE,
  kiloCreditsFallbackDescription,
  type ByokKiloCreditsFallbackCardViewProps,
} from './ByokKiloCreditsFallbackCard';

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
beforeAll(() => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
});
afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

function render(props: Partial<ByokKiloCreditsFallbackCardViewProps> = {}) {
  const html = renderToStaticMarkup(
    React.createElement(ByokKiloCreditsFallbackCardView, {
      enabled: true,
      canEdit: true,
      isOrganization: false,
      ...props,
    })
  );
  const { document } = parseHTML(html);
  return {
    text: document.documentElement.textContent ?? '',
    switchControl: document.querySelector('[role="switch"]'),
  };
}

describe('ByokKiloCreditsFallbackCardView', () => {
  it('shows a personal setting that is on, as the person billed', () => {
    const { text, switchControl } = render({ enabled: true });
    expect(text).toContain(KILO_CREDITS_FALLBACK_TITLE);
    expect(text).toContain(
      "Requests that your BYOK keys, ChatGPT connection or Claude link cannot serve (rate limited, out of quota, or failing) continue on Kilo's own providers and are charged to your Kilo credits."
    );
    expect(switchControl?.getAttribute('aria-checked')).toBe('true');
    expect(switchControl?.hasAttribute('disabled')).toBe(false);
  });

  it('shows a personal setting that is off, with Kilo credits never used', () => {
    const { text, switchControl } = render({ enabled: false });
    expect(text).toContain(
      'fail with an error instead. Your Kilo credits are never used for them.'
    );
    expect(text).not.toContain('charged to');
    expect(switchControl?.getAttribute('aria-checked')).toBe('false');
  });

  it('does not claim disconnected routes fail when fallback is off', () => {
    const personalOff = kiloCreditsFallbackDescription(false, false);
    expect(personalOff).toContain(
      'Requests that your BYOK keys, ChatGPT connection or Claude link cannot serve (rate limited, out of quota, or failing) fail with an error instead.'
    );
    expect(personalOff).not.toContain('disconnected');
    expect(kiloCreditsFallbackDescription(false, true)).not.toContain('disconnected');
  });

  it('names the organization and its members for an organization setting', () => {
    const on = render({ enabled: true, isOrganization: true });
    expect(on.text).toContain("the organization's BYOK keys, members' ChatGPT connections");
    expect(on.text).toContain("charged to the organization's Kilo credits");
    const off = render({ enabled: false, isOrganization: true });
    expect(off.text).toContain("The organization's Kilo credits are never used for them.");
  });

  it('notes that models with no BYOK route, or disconnected or turned-off ones, always use Kilo credits', () => {
    expect(KILO_CREDITS_FALLBACK_SCOPE_NOTE).toBe(
      'Requests for models with no BYOK route, or whose keys and connections are disconnected or all turned off, always use Kilo credits. Auto models always fall back to Kilo credits.'
    );
    expect(render().text).toContain(KILO_CREDITS_FALLBACK_SCOPE_NOTE);
  });

  it('is read-only for members who cannot edit, and says who can', () => {
    const { text, switchControl } = render({ isOrganization: true, canEdit: false });
    expect(switchControl?.hasAttribute('disabled')).toBe(true);
    expect(text).toContain(KILO_CREDITS_FALLBACK_READ_ONLY_NOTE);
  });

  it('does not show the read-only note to those who can edit', () => {
    expect(render({ isOrganization: true }).text).not.toContain(
      KILO_CREDITS_FALLBACK_READ_ONLY_NOTE
    );
  });

  it('disables the switch while a change is saving', () => {
    expect(render({ isPending: true }).switchControl?.hasAttribute('disabled')).toBe(true);
  });

  it('shows no switch while loading, and a message when loading failed', () => {
    const loading = render({ enabled: undefined });
    expect(loading.switchControl).toBeNull();
    expect(loading.text).not.toContain('could not be loaded');
    const failed = render({ enabled: undefined, loadFailed: true });
    expect(failed.switchControl).toBeNull();
    expect(failed.text).toContain('This setting could not be loaded.');
  });
});
