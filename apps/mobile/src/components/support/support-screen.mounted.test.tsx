import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { SupportScreen } from './support-screen';

const openExternalUrl = vi.hoisted(() => vi.fn());
const openAppShellHandoff = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  Globe: 'Globe',
  Mail: 'Mail',
  MessageCircle: 'MessageCircle',
  Monitor: 'Monitor',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/app-shell-handoff', () => ({ openAppShellHandoff }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));

let renderer: ReactTestRenderer | undefined = undefined;

async function mount() {
  const view = await renderWithProviders(createElement(SupportScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

function rowByTitle(root: ReactTestRenderer['root'], title: string) {
  const rows = root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'ConfigureRow' &&
      (node.props as { title?: string }).title === title
  );
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) {
    throw new Error(`missing row: ${title}`);
  }
  return row;
}

async function pressRow(root: ReactTestRenderer['root'], title: string) {
  const row = rowByTitle(root, title);
  const { onPress } = row.props as { onPress: () => void };
  await act(async () => {
    onPress();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openAppShellHandoff.mockReset();
  openExternalUrl.mockReset();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('SupportScreen', () => {
  it('opens live support chat through the app shell handoff', async () => {
    const root = await mount();
    await pressRow(root, 'Live support chat');

    expect(openAppShellHandoff).toHaveBeenCalledExactlyOnceWith(
      { page: 'support-chat' },
      { label: 'Live support chat', retryOnError: true }
    );
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('opens the support email with the shared support address', async () => {
    const root = await mount();
    await pressRow(root, 'Email support');

    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(`mailto:${SUPPORT_EMAIL}`, {
      label: SUPPORT_EMAIL,
    });
  });

  it('opens every desktop, editor, and CLI install link', async () => {
    const root = await mount();
    const expected = [
      ['Download Kilo Desktop', 'https://kilo.ai/install#desktop-downloads'],
      [
        'VS Code extension',
        'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
      ],
      ['JetBrains IDEs', 'https://plugins.jetbrains.com/plugin/28350-kilo-code'],
      ['CLI', 'https://kilo.ai/install#cli'],
      ['View all install options', 'https://kilo.ai/install'],
    ] as const;

    await pressRow(root, 'Download Kilo Desktop');
    await pressRow(root, 'VS Code extension');
    await pressRow(root, 'JetBrains IDEs');
    await pressRow(root, 'CLI');
    await pressRow(root, 'View all install options');

    expect(openExternalUrl).toHaveBeenCalledTimes(expected.length);
    for (const [index, [title, url]] of expected.entries()) {
      expect(openExternalUrl).toHaveBeenNthCalledWith(index + 1, url, { label: title });
    }
    const urls = openExternalUrl.mock.calls.map(call => String(call[0]));
    expect(urls.some(url => /billing|checkout|credits\/buy/i.test(url))).toBe(false);
  });
});
