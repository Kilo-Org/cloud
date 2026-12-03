import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { PasskeysScreen } from './passkeys-screen';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      switch (key) {
        case 'profile.passkeysTitle': {
          return 'Passkeys';
        }
        case 'agentChat.modelSelector.unavailable': {
          return 'Unavailable';
        }
        default: {
          return key;
        }
      }
    },
  }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

afterEach(() => {
  vi.unstubAllGlobals();
});

type MountedScreen = { screen?: TestRenderer.ReactTestRenderer };

describe('PasskeysScreen', () => {
  it('shows that passkey management is unavailable when opened directly', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const mounted: MountedScreen = {};
    act(() => {
      mounted.screen = TestRenderer.create(createElement(PasskeysScreen));
    });
    const { screen } = mounted;
    expect(screen?.root.findByProps({ title: 'Passkeys' })).toBeDefined();
    const notice = screen?.root.findAll(node => String(node.type) === 'Text');
    expect(notice?.flatMap(node => node.children)).toEqual(['Unavailable']);
    act(() => {
      screen?.unmount();
    });
  });
});
