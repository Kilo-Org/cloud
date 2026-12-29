/**
 * The trigger form's Sandbox field: an Automatic (organization default) choice
 * plus the eligible allocations the organization's capabilities offer, grouped
 * by provider. A saved allocation that is no longer offered stays visible as a
 * disabled row, and capability failures leave Automatic selectable and offer a
 * retry.
 */

import { type SandboxAllocation, sandboxAllocationSchema } from '@kilocode/app-shared/cloud-agent';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { type TriggerDraft } from '@/lib/cloud-triggers/trigger-draft';
import {
  describeDefaultSandbox,
  formatSandboxDestinationForAllocation,
  getEligibleAllocationChoices,
  groupChoicesByProvider,
  isSandboxAllocationUnchanged,
  type SandboxAllocationState,
  showUnavailableSandbox,
  type TriggerSandboxSelection,
} from '@/lib/cloud-triggers/trigger-sandbox';

import { type TriggerChoiceGroup, TriggerChoiceSheet } from './trigger-choice-sheet';
import { TriggerSelectRow } from './trigger-form-rows';

type TriggerSandboxFieldProps = Readonly<{
  mode?: 'create' | 'edit';
  sandboxAllocation?: SandboxAllocation | null;
  initialSandboxAllocation?: SandboxAllocation | null;
  draft?: TriggerDraft;
  onDraftChange?: (next: TriggerDraft) => void;
  canSetSandboxAllocation?: boolean;
  sandboxSelection?: TriggerSandboxSelection;
  isLoadingCapabilities?: boolean;
  hasCapabilitiesError?: boolean;
  onRetryCapabilities?: () => void;
  onSandboxAllocationChange?: (allocation: SandboxAllocation | null) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}>;

export function TriggerSandboxField({
  mode = 'create',
  sandboxAllocation,
  initialSandboxAllocation = null,
  draft,
  onDraftChange,
  canSetSandboxAllocation = false,
  sandboxSelection,
  isLoadingCapabilities = false,
  hasCapabilitiesError = false,
  onRetryCapabilities,
  onSandboxAllocationChange,
  open: openProp,
  onOpenChange,
}: TriggerSandboxFieldProps) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = openProp ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChange) {
      onOpenChange(next);
    }
    if (openProp === undefined) {
      setUncontrolledOpen(next);
    }
  };
  const allocation =
    sandboxAllocation !== undefined ? sandboxAllocation : (draft?.sandboxAllocation ?? null);
  const state: SandboxAllocationState = {
    mode,
    sandboxAllocation: allocation,
    initialSandboxAllocation,
    canSetSandboxAllocation,
    sandboxSelection,
    isLoadingCapabilities,
    hasCapabilitiesError,
  };
  const changeAllocation = (next: SandboxAllocation | null) => {
    onSandboxAllocationChange?.(next);
    if (draft && onDraftChange) {
      onDraftChange({ ...draft, sandboxAllocation: next });
    }
  };
  const unchanged = isSandboxAllocationUnchanged(state);
  const unavailable = showUnavailableSandbox(state);
  const defaultSandbox = describeDefaultSandbox(
    sandboxSelection?.effectiveDestination ?? sandboxSelection?.defaultDestination
  );
  const automaticLabel = defaultSandbox
    ? `${t('voiceLanguage.automatic')} · ${defaultSandbox.summary}`
    : t('voiceLanguage.automatic');
  const value =
    allocation === null ? automaticLabel : formatSandboxDestinationForAllocation(allocation);
  let helpText = t('cloudAgent.triggers.sandboxHelp');
  if (isLoadingCapabilities) {
    helpText = t('cloudAgent.triggers.sandboxLoading');
  } else if (hasCapabilitiesError) {
    helpText = t('cloudAgent.triggers.sandboxLoadFailed');
  } else if (unavailable) {
    helpText = unchanged
      ? t('cloudAgent.triggers.sandboxUnavailableSaved')
      : t('cloudAgent.triggers.sandboxUnavailableSelected');
  }
  const errorText =
    unavailable && !unchanged ? t('cloudAgent.triggers.sandboxUnavailableSelected') : undefined;
  const choices = getEligibleAllocationChoices(sandboxSelection);
  const groups: TriggerChoiceGroup[] = groupChoicesByProvider(choices).map(group => ({
    title: group.provider,
    options: group.choices.map(choice => ({
      value: choice.allocation,
      label: choice.instance,
      disabled: hasCapabilitiesError || isLoadingCapabilities,
    })),
  }));
  const trailingOptions =
    unavailable && allocation !== null
      ? [
          {
            value: allocation,
            label: `${allocation === 'isolated-standard' ? t('cloudAgent.triggers.sandboxDedicatedLegacy') : formatSandboxDestinationForAllocation(allocation)} ${t('cloudAgent.triggers.sandboxUnavailableSuffix')}`,
            disabled: true,
          },
        ]
      : [];
  return (
    <View className="gap-2">
      <TriggerSelectRow
        label={t('agentChat.environment.sandbox')}
        value={value}
        disabled={isLoadingCapabilities}
        onPress={() => {
          setOpen(true);
        }}
        error={errorText}
        caption={errorText === undefined ? helpText : undefined}
        accessibilityLabel={t('agentChat.environment.sandbox')}
      />
      {hasCapabilitiesError && onRetryCapabilities ? (
        <View className="flex-row">
          <Button variant="outline" size="sm" onPress={onRetryCapabilities}>
            <Text>{t('cloudAgent.triggers.sandboxRetry')}</Text>
          </Button>
        </View>
      ) : null}
      <TriggerChoiceSheet
        visible={open}
        title={t('agentChat.environment.sandbox')}
        options={[{ value: null, label: t('voiceLanguage.automatic') }]}
        groups={groups}
        trailingOptions={trailingOptions}
        selected={allocation}
        onSelect={next => {
          if (next === null) {
            changeAllocation(null);
            return;
          }
          const parsed = sandboxAllocationSchema.safeParse(next);
          if (parsed.success) {
            changeAllocation(parsed.data);
          }
        }}
        onClose={() => {
          setOpen(false);
        }}
      />
    </View>
  );
}
