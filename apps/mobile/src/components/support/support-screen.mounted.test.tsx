import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { SUPPORT_INSTALL_LINKS, SUPPORT_MAILTO_URL } from '@/lib/support-links';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { SupportScreen } from './support-screen';

const openExternalUrl = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  Download: 'Download',
  Mail: 'Mail',
  Monitor: 'Monitor',
  Terminal: 'Terminal',
  Wrench: 'Wrench',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'ChevronRight',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));

let renderer: ReactTestRenderer | undefined = undefined;

async function mount() {
  const view = await renderWithProviders(createElement(SupportScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

function pressRow(root: ReactTestRenderer['root'], title: string) {
  const row = root.findAll(
    node =>
      Object.is(node.type, 'Pressable') &&
      node.findAll(child => child.props.children === title).length > 0
  )[0];
  if (!row) {
    throw new Error(`missing row: ${title}`);
  }
  const onPress = row.props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error(`row has no onPress: ${title}`);
  }
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openExternalUrl.mockReset();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('SupportScreen', () => {
  it('renders the support contact and every install option', async () => {
    const root = await mount();

    const header = root.findAll(node => Object.is(node.type, 'ScreenHeader'))[0];
    expect(header?.props.title).toBe(i18n.t('support.title'));
    expect(header?.props.backFallback).toBe('/(app)/(tabs)/(3_profile)');

    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toEqual(
      expect.arrayContaining([
        i18n.t('support.intro'),
        i18n.t('support.email'),
        i18n.t('support.desktopSubtitle'),
        ...SUPPORT_INSTALL_LINKS.map(link => i18n.t(link.labelKey)),
      ])
    );
  });

  it('opens the mailto link with retry feedback from the contact row', async () => {
    const root = await mount();

    pressRow(root, i18n.t('support.email'));

    expect(openExternalUrl).toHaveBeenCalledWith(
      SUPPORT_MAILTO_URL,
      expect.objectContaining({ label: i18n.t('support.email'), retryOnError: true })
    );
  });

  it('opens every install option with retry feedback', async () => {
    const root = await mount();

    for (const link of SUPPORT_INSTALL_LINKS) {
      openExternalUrl.mockReset();
      pressRow(root, i18n.t(link.labelKey));
      expect(openExternalUrl).toHaveBeenCalledWith(
        link.url,
        expect.objectContaining({ label: i18n.t(link.labelKey), retryOnError: true })
      );
    }
  });
});
