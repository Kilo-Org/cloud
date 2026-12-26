import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ConnectedAppsCard as ConnectedAppsCardComponent } from './ConnectedAppsCard';
import { installDom } from './profile-test-helpers';

let ConnectedAppsCard!: typeof ConnectedAppsCardComponent;

function mountCard(appsUrl: string): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(ConnectedAppsCard, { appsUrl }));
  });
  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

let mounted: { container: HTMLElement; root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  ({ ConnectedAppsCard } = await import('./ConnectedAppsCard'));
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('ConnectedAppsCard', () => {
  it('renders the title and a new-tab link to the apps page', () => {
    const appsUrl = 'https://uts.kiloapps.io/signin/apps';
    mounted = mountCard(appsUrl);

    expect(mounted.container.textContent).toContain('Connected Apps');
    expect(mounted.container.textContent).toContain(
      'Review third-party apps that can access your Kilo account and withdraw access at any time.'
    );

    const link = mounted.container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe(appsUrl);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.textContent).toContain('Manage connected apps');
  });
});
