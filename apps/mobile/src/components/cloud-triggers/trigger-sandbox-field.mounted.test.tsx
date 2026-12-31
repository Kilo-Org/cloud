/**
 * The Sandbox field's four states: Automatic with the default destination,
 * a chosen allocation, an unavailable saved allocation, and capability failure
 * with a retry while Automatic stays selectable.
 */

import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type TriggerSandboxSelection } from '@/lib/cloud-triggers/trigger-sandbox';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggerSandboxField } from './trigger-sandbox-field';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./trigger-form-rows', () => ({ TriggerSelectRow: 'TriggerSelectRow' }));
vi.mock('./trigger-choice-sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    TriggerChoiceSheet: (props: Record<string, unknown>) => h('TriggerChoiceSheet', props),
  };
});

const SELECTION: TriggerSandboxSelection = {
  enabled: true,
  defaultDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  effectiveDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  options: [
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-4',
      },
    },
  ],
};

function mount(props: Partial<Parameters<typeof TriggerSandboxField>[0]> = {}) {
  return renderWithProviders(
    createElement(TriggerSandboxField, {
      canSetSandboxAllocation: true,
      sandboxSelection: SELECTION,
      onSandboxAllocationChange: () => undefined,
      ...props,
    })
  );
}

describe('TriggerSandboxField', () => {
  it('shows Automatic with the default destination and opens the sheet', async () => {
    const openChange = vi.fn<(open: boolean) => void>();
    const view = await mount({ sandboxAllocation: null, onOpenChange: openChange });
    try {
      const { root } = view.renderer;
      const row = root.findByType('TriggerSelectRow');
      expect(row.props.label).toBe(i18n.t('agentChat.environment.sandbox'));
      expect(row.props.value).toBe(
        `${i18n.t('voiceLanguage.automatic')} · Cloudflare Containers · 2 vCPU / 8 GiB`
      );
      expect(row.props.caption).toBe(i18n.t('cloudAgent.triggers.sandboxHelp'));
      act(() => {
        (row.props.onPress as () => void)();
      });
      expect(openChange).toHaveBeenCalledWith(true);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('keeps cached choices disabled on capability errors while offering a retry', async () => {
    const refetch = vi.fn<() => void>();
    const view = await mount({
      sandboxAllocation: null,
      canSetSandboxAllocation: false,
      hasCapabilitiesError: true,
      onRetryCapabilities: refetch,
    });
    try {
      const { root } = view.renderer;
      const row = root.findByType('TriggerSelectRow');
      expect(row.props.caption).toBe(i18n.t('cloudAgent.triggers.sandboxLoadFailed'));
      const sheet = root.findByType('TriggerChoiceSheet');
      const groups = sheet.props.groups as { title: string; options: { disabled: boolean }[] }[];
      expect(groups.map(group => group.title)).toEqual(['Cloudflare Containers']);
      expect(groups[0]?.options.every(option => option.disabled)).toBe(true);
      expect(sheet.props.options).toEqual([
        { value: null, label: i18n.t('voiceLanguage.automatic') },
      ]);
      const [retry] = root.findAllByType('Button');
      if (!retry) {
        throw new Error('expected a retry button');
      }
      act(() => {
        (retry.props.onPress as () => void)();
      });
      expect(refetch).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('shows an unchanged saved legacy allocation as unavailable without blocking', async () => {
    const view = await mount({
      mode: 'edit',
      sandboxAllocation: 'isolated-standard',
      initialSandboxAllocation: 'isolated-standard',
    });
    try {
      const { root } = view.renderer;
      const row = root.findByType('TriggerSelectRow');
      expect(row.props.caption).toBe(i18n.t('cloudAgent.triggers.sandboxUnavailableSaved'));
      const sheet = root.findByType('TriggerChoiceSheet');
      const trailing = sheet.props.trailingOptions as { label: string; disabled: boolean }[];
      expect(trailing).toEqual([
        {
          value: 'isolated-standard',
          label: `${i18n.t('cloudAgent.triggers.sandboxDedicatedLegacy')} ${i18n.t('cloudAgent.triggers.sandboxUnavailableSuffix')}`,
          disabled: true,
        },
      ]);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('marks a changed unavailable allocation as an error', async () => {
    const view = await mount({
      mode: 'create',
      sandboxAllocation: 'aws-ec2-8g',
      onSandboxAllocationChange: () => undefined,
    });
    try {
      const { root } = view.renderer;
      const row = root.findByType('TriggerSelectRow');
      expect(row.props.error).toBe(i18n.t('cloudAgent.triggers.sandboxUnavailableSelected'));
      expect(row.props.caption).toBeUndefined();
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('does not render provider groups from missing capabilities as selectable choices', async () => {
    const view = await mount({ sandboxAllocation: null, sandboxSelection: undefined });
    try {
      const { root } = view.renderer;
      const sheet = root.findByType('TriggerChoiceSheet');
      expect(sheet.props.groups).toEqual([]);
      expect(sheet.props.trailingOptions).toEqual([]);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });
});
