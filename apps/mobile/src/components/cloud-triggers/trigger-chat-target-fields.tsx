/**
 * The existing-chat block of the trigger form: the recent-chat picker, the
 * manual Cloud Agent chat ID field on create, and the locked ID on edit.
 *
 * The picker row shows the selected chat's human-readable name rather than the
 * raw identifier the field below already carries; the ID itself keeps its
 * left-to-right order and single-line behavior on compact screens.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { FieldSelect } from '@/components/ui/field-select';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { Text } from '@/components/ui/text';
import {
  isolateInlineLtrRuns,
  triggerProblemText,
} from '@/lib/cloud-triggers/trigger-problem-copy';
import { TRIGGER_FIELD_EXAMPLES } from '@/lib/cloud-triggers/trigger-field-examples';
import { type TriggerDraft, type TriggerDraftProblems } from '@/lib/cloud-triggers/trigger-draft';
import { useTouchedProblems } from '@/lib/cloud-triggers/use-touched-problems';
import { useTriggerChatTargets } from '@/lib/cloud-triggers/use-trigger-options';
import { ltrValueTextStyle } from '@/lib/rtl-text';

import { TriggerChatPickerSheet } from './trigger-chat-picker-sheet';

type TriggerChatTargetFieldsProps = Readonly<{
  mode: 'create' | 'edit';
  organizationId?: string;
  draft: TriggerDraft;
  problems: TriggerDraftProblems;
  onDraftChange: (next: TriggerDraft) => void;
  chatPickerOpen: boolean;
  onChatPickerOpenChange: (open: boolean) => void;
}>;

export function TriggerChatTargetFields({
  mode,
  organizationId,
  draft,
  problems,
  onDraftChange,
  chatPickerOpen,
  onChatPickerOpenChange,
}: TriggerChatTargetFieldsProps) {
  const { t } = useTranslation();
  const [chatFieldResetKey, setChatFieldResetKey] = useState(0);
  const { markTouched, shownProblem } = useTouchedProblems(problems);
  const chatTargets = useTriggerChatTargets(organizationId, mode === 'create');
  const chatIdProblem = triggerProblemText(shownProblem('chatId'));
  const selectedChat = chatTargets.chats.find(chat => chat.id === draft.cloudAgentSessionId);
  const selectedChatLabel =
    [selectedChat?.title?.trim(), selectedChat?.workspaceName].find(Boolean) ??
    selectedChat?.id ??
    draft.cloudAgentSessionId;
  const hasChatId = draft.cloudAgentSessionId.length > 0;

  if (mode === 'edit') {
    return (
      <View className="gap-1">
        <FormFieldLabel label={t('cloudAgent.triggers.chatIdLabel')} />
        <Text
          variant="mono"
          className="min-w-0 text-xs"
          numberOfLines={1}
          ellipsizeMode="middle"
          style={ltrValueTextStyle()}
        >
          {draft.cloudAgentSessionId}
        </Text>
        <Text variant="caption">{t('cloudAgent.triggers.chatIdLocked')}</Text>
      </View>
    );
  }

  return (
    <>
      <FieldSelect
        label={t('cloudAgent.triggers.recentChats')}
        value={hasChatId ? selectedChatLabel : t('cloudAgent.triggers.selectChat')}
        placeholder={!hasChatId}
        onPress={() => {
          markTouched('chatId');
          onChatPickerOpenChange(true);
        }}
      />
      <FormField
        key={`trigger-chat-id-${chatFieldResetKey}`}
        label={t('cloudAgent.triggers.chatIdLabel')}
        required
        defaultValue={draft.cloudAgentSessionId}
        onChangeText={cloudAgentSessionId => {
          onDraftChange({ ...draft, cloudAgentSessionId });
        }}
        error={
          chatIdProblem === undefined
            ? undefined
            : isolateInlineLtrRuns(chatIdProblem, ['workspace_'])
        }
        onBlur={() => {
          markTouched('chatId');
        }}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        placeholder={TRIGGER_FIELD_EXAMPLES.chatId}
        style={ltrValueTextStyle()}
        className="font-mono text-xs"
      />
      <Text variant="caption">
        {isolateInlineLtrRuns(t('cloudAgent.triggers.chatIdHelp'), ['workspace_'])}
      </Text>
      {chatPickerOpen ? (
        <TriggerChatPickerSheet
          organizationId={organizationId}
          selectedId={draft.cloudAgentSessionId}
          onSelect={chat => {
            setChatFieldResetKey(key => key + 1);
            onChatPickerOpenChange(false);
            onDraftChange({ ...draft, cloudAgentSessionId: chat.id });
          }}
          onClose={() => {
            onChatPickerOpenChange(false);
          }}
        />
      ) : null}
    </>
  );
}
