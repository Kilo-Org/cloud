import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

import { UsageScopeIndicator, UsageScopePicker } from './usage-scope-picker';

vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ Building2: 'Building2' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));
vi.mock('@/lib/utils', () => ({ cn: (...values: unknown[]) => values.join(' ') }));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 800 }),
}));

const OPTIONS = [
  { value: 'personal-only', label: 'Personal' },
  { value: 'org-1', label: 'Acme' },
  { value: 'all-usage', label: 'All Usage' },
] as const;

describe('UsageScopePicker', () => {
  it('shows the selected scope and opens the choice sheet from its trigger row', async () => {
    const onChange = vi.fn<(value: string) => void>();
    const ui = await renderWithProviders(
      createElement(UsageScopePicker, {
        value: 'personal-only',
        options: OPTIONS,
        onChange,
      })
    );

    const trigger = ui.renderer.root.findByType('ConfigureRow');
    expect(trigger.props.title).toBe(i18n.t('usage.scope.title'));
    expect(trigger.props.subtitle).toBe('Personal');
    expect(ui.renderer.root.findAllByType('ChoiceRow')).toHaveLength(0);

    act(() => {
      (trigger.props.onPress as () => void)();
    });

    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(true);

    const choices = ui.renderer.root.findAllByType('ChoiceRow');
    expect(choices.map(choice => choice.props.label)).toEqual(['Personal', 'Acme', 'All Usage']);
    expect(choices[0]?.props.selected).toBe(true);
    expect(choices[1]?.props.selected).toBe(false);
    expect(choices[1]?.props.testID).toBe('usage-scope-picker-option-org-1');

    const secondChoice = choices[1];
    if (secondChoice === undefined) {
      throw new Error('missing organization choice');
    }
    act(() => {
      (secondChoice.props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenCalledWith('org-1');
    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(false);
    ui.unmount();
  });

  it('can open the sheet directly for a fixture state', async () => {
    const ui = await renderWithProviders(
      createElement(UsageScopePicker, {
        value: 'org-1',
        options: OPTIONS,
        onChange: vi.fn<(value: string) => void>(),
        defaultOpen: true,
      })
    );

    const choices = ui.renderer.root.findAllByType('ChoiceRow');
    expect(choices).toHaveLength(3);
    expect(choices[1]?.props.selected).toBe(true);
    expect(ui.renderer.root.findByType('SheetHeader').props.title).toBe(
      i18n.t('usage.scope.title')
    );
    ui.unmount();
  });

  it('keeps a long scope list scrollable inside the content-sized sheet', async () => {
    const manyOptions = Array.from({ length: 40 }, (_, index) => ({
      value: `org-${index}`,
      label: `Organization ${index}`,
    }));
    const ui = await renderWithProviders(
      createElement(UsageScopePicker, {
        value: 'org-0',
        options: manyOptions,
        onChange: vi.fn<(value: string) => void>(),
        defaultOpen: true,
      })
    );

    const scroller = ui.renderer.root.findByType('ScrollView');
    expect(scroller.props.style).toEqual({ maxHeight: 400 });
    expect(scroller.props.showsVerticalScrollIndicator).toBe(false);
    expect(scroller.findAllByType('ChoiceRow')).toHaveLength(manyOptions.length);
    expect(ui.renderer.root.findByType('Sheet').props.dismissGestures).toBe(false);
    ui.unmount();
  });
});

describe('UsageScopeIndicator', () => {
  it('offers the organization-wide action to admins viewing their own usage', async () => {
    const onSwitch = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(UsageScopeIndicator, {
        organizationName: 'Acme',
        canSwitchToOrganization: true,
        onSwitchToOrganization: onSwitch,
      })
    );

    const text = ui.renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).toContain(i18n.t('usage.scope.myUsageNotice', { organization: 'Acme' }));
    const button = ui.renderer.root.find(
      node => Object.is(node.type, 'Button') && node.props.testID === 'usage-scope-switch-org'
    );
    act(() => {
      (button.props.onPress as () => void)();
    });
    expect(onSwitch).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('stays read-only for members and names no organization when missing', async () => {
    const ui = await renderWithProviders(
      createElement(UsageScopeIndicator, { organizationName: null })
    );

    const text = ui.renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).toContain(
      i18n.t('usage.scope.myUsageNotice', {
        organization: i18n.t('usage.scope.thisOrganization'),
      })
    );
    expect(
      ui.renderer.root.findAll(
        node => Object.is(node.type, 'Button') && node.props.testID === 'usage-scope-switch-org'
      )
    ).toHaveLength(0);
    ui.unmount();
  });
});
