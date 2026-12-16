import { describe, expect, it, vi } from 'vitest';

import type * as ReactI18next from 'react-i18next';

import '@/i18n';
import { PersonalCloudComputeNotice } from './personal-cloud-compute-notice';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const instance = actual.getI18n();
      return { t: instance.t.bind(instance), i18n: instance };
    },
  };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/organization/external-billing-link', () => ({
  ExternalBillingLink: 'ExternalBillingLink',
}));

const state = vi.hoisted(() => ({
  canLink: false,
  billingMode: undefined as 'shadow' | 'paid' | null | undefined,
}));
vi.mock('@/lib/billing/external-purchase-link', () => ({
  useCanLinkExternalPurchase: () => state.canLink,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    computeBilling: {
      personalLaunchBillingMode: { queryOptions: (input: unknown) => ({ input }) },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: state.billingMode === undefined ? undefined : { billingMode: state.billingMode },
  }),
}));

type Node = { type?: unknown; props?: { children?: unknown; url?: string } } | string | null;

function collect(node: unknown, texts: string[], links: (string | undefined)[]) {
  if (typeof node === 'string') {
    texts.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      collect(child, texts, links);
    }
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  const element = node as Exclude<Node, string | null>;
  if (element.type === 'ExternalBillingLink') {
    links.push(element.props?.url);
  }
  collect(element.props?.children, texts, links);
}

function render() {
  const texts: string[] = [];
  const links: (string | undefined)[] = [];
  const renderNotice = PersonalCloudComputeNotice;
  const element = renderNotice({
    sandbox: {
      repositoryType: 'github',
      repositoryFullName: 'acme/repo',
      environmentAllocation: null,
    },
  });
  collect(element, texts, links);
  return { element, text: texts.join(' '), links };
}

describe('PersonalCloudComputeNotice', () => {
  it.each([undefined, null])('draws nothing when the billing mode is %s', billingMode => {
    state.billingMode = billingMode;
    expect(render().element).toBeNull();
  });

  it('announces the rollout to an account that is not charged yet', () => {
    state.billingMode = 'shadow';
    const { text } = render();
    expect(text).toContain('rolling out in January 2027');
    expect(text).toContain('billed separately from model inference');
  });

  it('tells a charged account it is billed, with no rollout wording', () => {
    state.billingMode = 'paid';
    const { text } = render();
    expect(text).toContain('Kilo bills this account');
    expect(text).not.toContain('rolling out');
  });

  it.each([false, true])('links to pricing only where the storefront allows=%s', canLink => {
    state.billingMode = 'shadow';
    state.canLink = canLink;
    expect(render().links).toEqual(
      canLink ? ['https://kilo.ai/pricing#cloud-compute-pricing'] : []
    );
  });
});
