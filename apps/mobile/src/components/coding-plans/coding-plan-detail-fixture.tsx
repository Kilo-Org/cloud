/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/dialog';
import {
  type CodingPlanDetailState,
  type CodingPlanSubscription,
} from '@/lib/billing/coding-plans';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

import { codingPlanCancelConfirmRequest, CodingPlanDetailView } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState =
  | 'happy'
  | 'confirm'
  | 'canceling'
  | 'loading'
  | 'error'
  | 'empty';

const FIXTURE_STATES = [
  'happy',
  'confirm',
  'canceling',
  'loading',
  'error',
  'empty',
] as const satisfies readonly CodingPlanDetailFixtureState[];

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const ACTIVE_SUBSCRIPTION: CodingPlanSubscription = {
  id: 'coding-plan-detail-fixture-active',
  planId: 'minimax-token-plan-plus',
  planName: 'Token Plan Plus',
  providerName: 'MiniMax',
  providerId: 'minimax',
  routeLabel: 'MiniMax via Kilo Gateway',
  features: [],
  canQueryUsage: true,
  hasInstalledByokKey: true,
  status: 'active',
  billingPeriodDays: 30,
  currentPeriodStart: '2026-01-01T00:00:00.000Z',
  currentPeriodEnd: '2026-01-31T00:00:00.000Z',
  creditRenewalAt: '2026-02-01T12:00:00.000Z',
  cancelAtPeriodEnd: false,
  paymentGraceExpiresAt: null,
  canceledAt: null,
  cancellationReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  costKiloCredits: 20,
};

function detailState(state: CodingPlanDetailFixtureState): CodingPlanDetailState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  if (state === 'empty') {
    return { kind: 'empty' };
  }
  return { kind: 'ready', subscription: ACTIVE_SUBSCRIPTION };
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plan detail screen. The design gate
 * opens `happy`, `confirm`, `canceling`, `loading`, `error`, and `empty` states
 * through `kiloapp:///dev/coding-plan-detail-fixture/<state>`, so every state
 * can be measured without a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const { confirm, dialog } = useConfirmDialog();

  useEffect(() => {
    if (state !== 'confirm') {
      return;
    }
    confirm(
      codingPlanCancelConfirmRequest({
        t,
        subscription: ACTIVE_SUBSCRIPTION,
        locale,
        onConfirm: noop,
      })
    );
  }, [confirm, locale, state, t]);

  return (
    <TabBarLabelContext value={null}>
      <CodingPlanDetailView
        state={detailState(state)}
        canceling={state === 'canceling'}
        onCancel={noop}
        onRetry={noop}
        onRefresh={noop}
      />
      {state === 'confirm' ? dialog : null}
    </TabBarLabelContext>
  );
}
