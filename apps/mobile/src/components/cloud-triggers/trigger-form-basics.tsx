/* eslint-disable max-lines -- the first form block owns both target flows and the existing-chat picker state. */
/**
 * The first block of the trigger form: what the trigger is called, what fires
 * it, when it fires on a schedule, and where it runs.
 *
 * A created trigger's name, repository and activation never change, so the edit
 * form shows them as saved values with the reason they are fixed, exactly as the
 * web form does.
 */

import { TRIGGER_ID_MAX_LENGTH } from '@kilocode/app-shared/utils';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { RepoPickerSheet } from '@/components/profiles/repo-picker-sheet';
import { FieldSelect } from '@/components/ui/field-select';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { triggerProblemText } from '@/lib/cloud-triggers/trigger-problem-copy';
import { TRIGGER_FIELD_EXAMPLES } from '@/lib/cloud-triggers/trigger-field-examples';
import {
  defaultPrompt,
  type TriggerActivation,
  type TriggerDraft,
  type TriggerDraftProblems,
  type TriggerTargetType,
  withTriggerTargetType,
} from '@/lib/cloud-triggers/trigger-draft';
import { useTouchedProblems } from '@/lib/cloud-triggers/use-touched-problems';
import {
  type TriggerChatTarget,
  useTriggerChatTargets,
  useTriggerRepositories,
} from '@/lib/cloud-triggers/use-trigger-options';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { ltrValueTextStyle } from '@/lib/rtl-text';

import { TriggerChatPickerSheet } from './trigger-chat-picker-sheet';

const ACTIVATION_OPTIONS = [
  { value: 'webhook' as const, labelKey: 'cloudAgent.triggers.activationWebhook' },
  { value: 'scheduled' as const, labelKey: 'common.scheduled' },
];

const TARGET_OPTIONS = [
  { value: 'cloud_agent', labelKey: 'cloudAgent.triggers.targetNewWorkspace' },
  { value: 'cloud_agent_chat', labelKey: 'cloudAgent.triggers.targetExistingChat' },
] as const satisfies readonly { value: TriggerTargetType; labelKey: string }[];

type TriggerFormBasicsProps = Readonly<{
  mode: 'create' | 'edit';
  organizationId?: string;
  draft: TriggerDraft;
  problems: TriggerDraftProblems;
  onDraftChange: (next: TriggerDraft) => void;
  repositoryPickerOpen: boolean;
  onRepositoryPickerOpenChange: (open: boolean) => void;
  /** The existing-chat picker state; local when a caller does not pass it. */
  chatPickerOpen?: boolean;
  onChatPickerOpenChange?: (open: boolean) => void;
}>;

function selectedChatLabel(chat: TriggerChatTarget): string {
  const title = chat.title?.trim() ?? '';
  if (title.length > 0) {
    return title;
  }
  const workspaceName = chat.workspaceName?.trim() ?? '';
  return workspaceName.length > 0 ? workspaceName : chat.id;
}

type ExistingChatTargetFieldsProps = Readonly<{
  organizationId?: string;
  draft: TriggerDraft;
  chatError: string | undefined;
  onChatBlur: () => void;
  chatPickerOpen: boolean;
  onChatPickerOpenChange: (open: boolean) => void;
  onDraftChange: (next: TriggerDraft) => void;
}>;

function ExistingChatTargetFields({
  organizationId,
  draft,
  chatError,
  onChatBlur,
  chatPickerOpen,
  onChatPickerOpenChange,
  onDraftChange,
}: ExistingChatTargetFieldsProps) {
  const { t } = useTranslation();
  const chatTargets = useTriggerChatTargets(organizationId, chatPickerOpen);
  const [chatFieldKey, setChatFieldKey] = useState(0);
  const selectedChat = chatTargets.chats.find(chat => chat.id === draft.chatId);
  let selectedChatValue = '';
  if (selectedChat === undefined) {
    selectedChatValue =
      draft.chatId.length === 0 ? t('cloudAgent.triggers.selectChat') : draft.chatId;
  } else {
    selectedChatValue = selectedChatLabel(selectedChat);
  }
  return (
    <View className="gap-4">
      <FieldSelect
        label={t('cloudAgent.triggers.recentChats')}
        value={selectedChatValue}
        placeholder={selectedChat === undefined && draft.chatId.length === 0}
        onPress={() => {
          onChatPickerOpenChange(true);
        }}
      />
      <View className="gap-1">
        <FormField
          // The native input is uncontrolled, so a chat picked from the sheet
          // must remount the field on the id the draft now carries.
          key={`chat-id-${chatFieldKey}`}
          label={t('cloudAgent.triggers.chatIdLabel')}
          required
          defaultValue={draft.chatId}
          onChangeText={chatId => {
            onDraftChange({ ...draft, chatId });
          }}
          error={chatError}
          onBlur={onChatBlur}
          placeholder={t('cloudAgent.triggers.chatIdPlaceholder')}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          className="pl-2 pr-2 font-mono text-xs"
          style={ltrValueTextStyle()}
        />
        <Text variant="caption">{t('cloudAgent.triggers.existingChatHelp')}</Text>
      </View>
      {chatPickerOpen ? (
        <TriggerChatPickerSheet
          visible
          chats={chatTargets.chats}
          isLoading={chatTargets.isLoading}
          isError={chatTargets.isError}
          onRetry={() => {
            chatTargets.refetch();
          }}
          selectedId={draft.chatId.length === 0 ? null : draft.chatId}
          onSelect={chat => {
            setChatFieldKey(key => key + 1);
            onDraftChange({ ...draft, chatId: chat.id });
            onChatPickerOpenChange(false);
          }}
          onClose={() => {
            onChatPickerOpenChange(false);
          }}
        />
      ) : null}
    </View>
  );
}

export function TriggerFormBasics({
  mode,
  organizationId,
  draft,
  problems,
  onDraftChange,
  repositoryPickerOpen,
  onRepositoryPickerOpenChange,
  chatPickerOpen: controlledChatPickerOpen,
  onChatPickerOpenChange,
}: TriggerFormBasicsProps) {
  const { t } = useTranslation();
  const [ownChatPickerOpen, setOwnChatPickerOpen] = useState(false);
  const chatPickerOpen = controlledChatPickerOpen ?? ownChatPickerOpen;
  const setChatPickerOpen = onChatPickerOpenChange ?? setOwnChatPickerOpen;
  const repositories = useTriggerRepositories(organizationId, repositoryPickerOpen);
  const isScheduled = draft.activation === 'scheduled';
  const isExistingChat = draft.targetType === 'cloud_agent_chat';
  const { markTouched, shownProblem } = useTouchedProblems(problems);
  const repositoryError = triggerProblemText(shownProblem('repository'));
  const chatError = triggerProblemText(shownProblem('chatId'));
  const repositoryValue =
    draft.repository.length === 0 ? t('common.notSelected') : draft.repository;
  let targetFields: ReactNode = null;
  if (isExistingChat) {
    targetFields =
      mode === 'create' ? (
        <ExistingChatTargetFields
          organizationId={organizationId}
          draft={draft}
          chatError={chatError}
          onChatBlur={() => {
            markTouched('chatId');
          }}
          chatPickerOpen={chatPickerOpen}
          onChatPickerOpenChange={setChatPickerOpen}
          onDraftChange={onDraftChange}
        />
      ) : (
        <View className="gap-1">
          <FormFieldLabel label={t('cloudAgent.triggers.chatIdLabel')} />
          <Text variant="mono">{draft.chatId}</Text>
          <Text variant="caption">{t('cloudAgent.triggers.chatIdLocked')}</Text>
        </View>
      );
  } else {
    targetFields = (
      <View className="gap-2">
        {mode === 'create' ? (
          <FieldSelect
            label={t('common.repository')}
            value={repositoryValue}
            placeholder={draft.repository.length === 0}
            onPress={() => {
              markTouched('repository');
              onRepositoryPickerOpenChange(true);
            }}
            error={repositoryError}
            caption={t('cloudAgent.triggers.repositoryLocked')}
          />
        ) : (
          <>
            <FormFieldLabel label={t('common.repository')} />
            <Text variant="mono">{draft.repository}</Text>
            <Text variant="caption">{t('cloudAgent.triggers.repositoryLocked')}</Text>
          </>
        )}
      </View>
    );
  }
  const activate = (activation: TriggerActivation) => {
    // A prompt still on the other activation's default follows the choice, so a
    // scheduled trigger does not start out describing a webhook body.
    onDraftChange({
      ...draft,
      activation,
      prompt:
        draft.prompt === defaultPrompt(draft.activation) ? defaultPrompt(activation) : draft.prompt,
    });
  };
  return (
    <View className="gap-4">
      {mode === 'create' ? (
        <FormField
          label={t('cloudAgent.triggers.fieldName')}
          required
          defaultValue={draft.name}
          onChangeText={name => {
            onDraftChange({ ...draft, name });
          }}
          error={triggerProblemText(shownProblem('name'))}
          onBlur={() => {
            markTouched('name');
          }}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          maxLength={TRIGGER_ID_MAX_LENGTH}
        />
      ) : (
        <View className="gap-1">
          <FormFieldLabel label={t('cloudAgent.triggers.fieldName')} />
          <Text variant="mono">{draft.name}</Text>
          <Text variant="caption">{t('cloudAgent.triggers.nameLocked')}</Text>
        </View>
      )}

      {mode === 'create' ? (
        <View className="gap-2">
          <FormFieldLabel label={t('cloudAgent.triggers.fieldActivation')} />
          <SegmentedControl
            options={ACTIVATION_OPTIONS.map(option => ({
              value: option.value,
              label: t(option.labelKey),
            }))}
            value={draft.activation}
            onChange={activate}
            accessibilityLabel={t('cloudAgent.triggers.fieldActivation')}
          />
        </View>
      ) : (
        <View className="gap-1">
          <FormFieldLabel label={t('cloudAgent.triggers.fieldActivation')} />
          <Text>
            {isScheduled ? t('common.scheduled') : t('cloudAgent.triggers.activationWebhook')}
          </Text>
        </View>
      )}

      {isScheduled && (
        <View className="gap-4">
          {/* A cron expression is a value that reads left to right, so the
              field pins its own base direction; without it the bidi algorithm
              reorders `0 3 * * *` under a right-to-left interface. */}
          <FormField
            label={t('cloudAgent.triggers.fieldCron')}
            required
            defaultValue={draft.cron}
            onChangeText={cron => {
              onDraftChange({ ...draft, cron });
            }}
            error={triggerProblemText(shownProblem('cron'))}
            onBlur={() => {
              markTouched('cron');
            }}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            placeholder={TRIGGER_FIELD_EXAMPLES.cron}
            style={ltrValueTextStyle()}
          />
          <Text variant="caption">{t('cloudAgent.triggers.fieldCronHelp')}</Text>
          <FormField
            label={t('cloudAgent.triggers.fieldTimezone')}
            defaultValue={draft.timezone}
            onChangeText={timezone => {
              onDraftChange({ ...draft, timezone });
            }}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            placeholder={TRIGGER_FIELD_EXAMPLES.timeZone}
          />
        </View>
      )}

      {mode === 'create' ? (
        <View className="gap-2">
          <FormFieldLabel label={t('cloudAgent.triggers.fieldTarget')} />
          <SegmentedControl
            options={TARGET_OPTIONS.map(option => ({
              value: option.value,
              label: t(option.labelKey),
            }))}
            value={draft.targetType}
            onChange={targetType => {
              setChatPickerOpen(false);
              onDraftChange(withTriggerTargetType(draft, targetType, organizationId));
            }}
            accessibilityLabel={t('cloudAgent.triggers.fieldTarget')}
          />
        </View>
      ) : null}

      {targetFields}

      {repositoryPickerOpen ? (
        <RepoPickerSheet
          repositories={repositories.repositories}
          isLoading={repositories.isLoading}
          isError={repositories.isError}
          error={repositories.error}
          onRetry={() => {
            repositories.refetch();
          }}
          selectedKey={draft.repository.length === 0 ? null : `github:${draft.repository}`}
          onSelect={repository => {
            onRepositoryPickerOpenChange(false);
            onDraftChange({
              ...draft,
              repository: repository.fullName,
              environmentId: null,
            });
          }}
          onClose={() => {
            onRepositoryPickerOpenChange(false);
          }}
          connectedServicesHref={connectedServicesHref(organizationId)}
        />
      ) : null}
    </View>
  );
}
