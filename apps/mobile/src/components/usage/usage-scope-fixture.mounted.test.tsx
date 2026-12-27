import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ORG_SCOPE_SELF } from './usage-scope';
import { UsageScopeFixture } from './usage-scope-fixture';

vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/usage/usage-scope-picker', () => ({
  UsageScopePicker: 'UsageScopePicker',
  UsageScopeIndicator: 'UsageScopeIndicator',
}));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));
vi.mock('react-native', () => ({ View: 'View' }));

function indicators(renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']) {
  return renderer.root.findAll(node => Object.is(node.type, 'UsageScopeIndicator'));
}

describe('UsageScopeFixture', () => {
  it('shows the self-usage indicator only while My Usage is selected', async () => {
    const ui = await renderWithProviders(createElement(UsageScopeFixture, { state: 'org-self' }));
    expect(indicators(ui.renderer)).toHaveLength(1);
    expect(indicators(ui.renderer)[0]?.props.canSwitchToOrganization).toBe(true);
    const picker = () => ui.renderer.root.findByType('UsageScopePicker');

    act(() => {
      (picker().props.onChange as (value: string) => void)('org-fixture');
    });
    expect(indicators(ui.renderer)).toHaveLength(0);

    act(() => {
      (picker().props.onChange as (value: string) => void)(ORG_SCOPE_SELF);
    });
    const indicator = indicators(ui.renderer)[0];
    if (indicator === undefined) {
      throw new Error('expected the self-usage indicator');
    }
    act(() => {
      (indicator.props.onSwitchToOrganization as () => void)();
    });
    expect(indicators(ui.renderer)).toHaveLength(0);
    ui.unmount();
  });

  it('keeps the member indicator read-only', async () => {
    const ui = await renderWithProviders(
      createElement(UsageScopeFixture, { state: 'member-self' })
    );
    const indicator = indicators(ui.renderer)[0];
    expect(indicator?.props.canSwitchToOrganization).toBe(false);
    expect(indicator?.props.onSwitchToOrganization).toBeUndefined();
    ui.unmount();
  });
});
