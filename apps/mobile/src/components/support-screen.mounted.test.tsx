import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SupportScreen } from '@/components/support-screen';
import { i18n } from '@/i18n';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

const openExternalUrlFn = vi.hoisted(() => vi.fn());
const headerProps = vi.hoisted(() => ({
  rendered: [] as { title?: string; backFallback?: string }[],
}));

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/detail-screen', () => ({
  DetailScreenScrollView: 'DetailScreenScrollView',
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; backFallback?: string }) => {
    headerProps.rendered.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  Download: 'Download',
  Mail: 'Mail',
  Monitor: 'Monitor',
  Plug: 'Plug',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/lib/external-link', () => ({
  openExternalUrl: openExternalUrlFn,
}));

function configureRows(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'ConfigureRow'
  );
}

function rowByTitle(renderer: ReactTestRenderer, title: string): ReactTestInstance {
  const row = configureRows(renderer).find(node => node.props.title === title);
  if (!row) {
    throw new Error(`ConfigureRow for ${title} not found`);
  }
  return row;
}

function pressRow(renderer: ReactTestRenderer, title: string) {
  const onPress = rowByTitle(renderer, title).props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error(`The ${title} row is not pressable`);
  }
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openExternalUrlFn.mockReset();
  headerProps.rendered = [];
});

describe('SupportScreen', () => {
  it('renders the support header, fallback, and body layout', async () => {
    const { renderer, unmount } = await renderWithProviders(<SupportScreen />);
    const root = renderer.root;

    expect(headerProps.rendered.at(-1)).toMatchObject({
      title: i18n.t('support.title'),
      backFallback: PROFILE_TAB_HREF,
    });
    const scroll = root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'DetailScreenScrollView'
    )[0];
    expect(scroll?.props.contentContainerClassName).toBe(SCREEN_BODY_CLASS);
    expect(configureRows(renderer).map(row => row.props.title)).toEqual([
      i18n.t('support.contactTitle'),
      i18n.t('support.desktopTitle'),
      i18n.t('support.vscodeTitle'),
      i18n.t('support.jetbrainsTitle'),
      i18n.t('support.cliTitle'),
      i18n.t('support.allTitle'),
    ]);
    expect(rowByTitle(renderer, i18n.t('support.contactTitle')).props.subtitle).toContain(
      SUPPORT_EMAIL
    );
    unmount();
  });

  it('opens the support mailto with retry handling', async () => {
    const { renderer, unmount } = await renderWithProviders(<SupportScreen />);

    pressRow(renderer, i18n.t('support.contactTitle'));

    expect(openExternalUrlFn).toHaveBeenCalledWith(`mailto:${SUPPORT_EMAIL}`, {
      label: i18n.t('support.contactTitle'),
      retryOnError: true,
    });
    unmount();
  });

  it('opens every install destination through the external link helper', async () => {
    const { renderer, unmount } = await renderWithProviders(<SupportScreen />);
    const destinations = [
      [i18n.t('support.desktopTitle'), 'https://kilo.ai/install#desktop-downloads'],
      [
        i18n.t('support.vscodeTitle'),
        'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
      ],
      [i18n.t('support.jetbrainsTitle'), 'https://plugins.jetbrains.com/plugin/28350-kilo-code'],
      [i18n.t('support.cliTitle'), 'https://kilo.ai/install#cli'],
      [i18n.t('support.allTitle'), 'https://kilo.ai/install'],
    ] as const;

    for (const [title, url] of destinations) {
      openExternalUrlFn.mockReset();
      pressRow(renderer, title);
      expect(openExternalUrlFn).toHaveBeenCalledWith(url, { label: title });
    }
    unmount();
  });
});
