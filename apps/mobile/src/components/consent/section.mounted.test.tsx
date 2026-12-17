import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Section } from '@/components/consent/section';
import { mountTextTree, unmountTextTree } from '@/components/ui/text.mounted.test-helpers';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', async () => {
  const { flattenStyle: flatten } = await import('@/test/style-sheet-mock');
  return {
    I18nManager: i18nManager,
    StyleSheet: { create: (styles: unknown) => styles, flatten },
    Text: 'Text',
    View: 'View',
  };
});
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18nManager.isRTL = false;
});

afterEach(() => {
  unmountTextTree();
});

describe('Consent Section RTL direction', () => {
  it('pins Latin-only vendor values to LTR with right alignment in RTL so trailing periods stay on the word', () => {
    i18nManager.isRTL = true;
    const root = mountTextTree(
      createElement(Section, {
        title: 'الإبلاغ عن الأعطال',
        what: 'تقارير الأعطال والأخطاء.',
        why: 'تحديد الأعطال وإصلاحها.',
        who: 'Sentry.',
      })
    );

    const texts = root.findAllByType('Text' as never);
    const sentryNode = texts.find(n => n.props.children === 'Sentry.');
    const arabicNode = texts.find(n => n.props.children === 'تحديد الأعطال وإصلاحها.');

    expect(sentryNode).toBeDefined();
    expect(sentryNode?.props.style).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          direction: 'ltr',
          writingDirection: 'ltr',
          textAlign: 'right',
        }),
      ])
    );

    expect(arabicNode).toBeDefined();
    const arabicStyles = Array.isArray(arabicNode?.props.style)
      ? arabicNode.props.style
      : [arabicNode?.props.style];
    expect(arabicStyles).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ writingDirection: 'ltr' })])
    );
  });
});
