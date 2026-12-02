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

describe('PasskeysScreen', () => {
  it('shows that passkey management is unavailable when opened directly', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let screen: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      screen = TestRenderer.create(createElement(PasskeysScreen));
    });
    expect(screen?.root.findByProps({ title: 'Passkeys' })).toBeDefined();
    const notice = screen?.root.findAll(
      node => typeof node.type === 'string' && node.type === 'Text'
    );
    expect(notice?.flatMap(node => node.children)).toEqual(['Unavailable']);
    act(() => {
      screen?.unmount();
    });
  });
});
