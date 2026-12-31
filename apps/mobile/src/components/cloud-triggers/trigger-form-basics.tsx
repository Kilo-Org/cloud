/**
 * The first block of the trigger form: what the trigger is called, what fires
 * it, when it fires on a schedule, and where it runs.
 *
 * A created trigger's name, repository and activation never change, so the edit
 * form shows them as saved values with the reason they are fixed, exactly as the
 * web form does.
 */

import { TRIGGER_ID_MAX_LENGTH } from '@kilocode/app-shared/utils';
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
  withRunAsCreator,
} from '@/lib/cloud-triggers/trigger-draft';
import { useTouchedProblems } from '@/lib/cloud-triggers/use-touched-problems';
import { useTriggerRepositories } from '@/lib/cloud-triggers/use-trigger-options';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { ltrValueTextStyle } from '@/lib/rtl-text';
import { TriggerChatTargetFields } from './trigger-chat-target-fields';

const ACTIVATION_OPTIONS = [
  { value: 'webhook' as const, labelKey: 'cloudAgent.triggers.activationWebhook' },
  { value: 'scheduled' as const, labelKey: 'common.scheduled' },
];

const TARGET_OPTIONS = [
  { value: 'cloud_agent' as const, labelKey: 'cloudAgent.triggers.targetNewWorkspace' },
  { value: 'cloud_agent_chat' as const, labelKey: 'cloudAgent.triggers.targetExistingChat' },
];

type TriggerFormBasicsProps = Readonly<{
  mode: 'create' | 'edit';
  organizationId?: string;
  draft: TriggerDraft;
  problems: TriggerDraftProblems;
  onDraftChange: (next: TriggerDraft) => void;
  repositoryPickerOpen: boolean;
  onRepositoryPickerOpenChange: (open: boolean) => void;
  chatPickerOpen?: boolean;
  onChatPickerOpenChange?: (open: boolean) => void;
}>;

const noop = () => undefined;

export function TriggerFormBasics({
  mode,
  organizationId,
  draft,
  problems,
  onDraftChange,
  repositoryPickerOpen,
  onRepositoryPickerOpenChange,
  chatPickerOpen = false,
  onChatPickerOpenChange = noop,
}: TriggerFormBasicsProps) {
  const { t } = useTranslation();
  const repositories = useTriggerRepositories(organizationId, repositoryPickerOpen);
  const isScheduled = draft.activation === 'scheduled';
  const isExistingChat = draft.targetType === 'cloud_agent_chat';
  const { markTouched, shownProblem } = useTouchedProblems(problems);
  const selectTarget = (targetType: TriggerTargetType) => {
    if (targetType === draft.targetType) {
      return;
    }
    let next: TriggerDraft = {
      ...draft,
      targetType,
      cloudAgentSessionId: targetType === 'cloud_agent_chat' ? draft.cloudAgentSessionId : '',
    };
    if (targetType === 'cloud_agent_chat' && organizationId !== undefined) {
      next = withRunAsCreator(next, true);
    } else if (draft.targetType === 'cloud_agent_chat' && isScheduled) {
      // A scheduled new-workspace trigger hides the switch that would let the
      // person undo a creator run forced by the existing-chat target.
      next = withRunAsCreator(next, false);
    }
    onDraftChange(next);
  };
  const repositoryError = triggerProblemText(shownProblem('repository'));
  const repositoryValue =
    draft.repository.length === 0 ? t('common.notSelected') : draft.repository;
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

      {mode === 'create' ? (
        <View className="gap-2">
          <FormFieldLabel label={t('cloudAgent.triggers.fieldTarget')} />
          <SegmentedControl
            options={TARGET_OPTIONS.map(option => ({
              value: option.value,
              label: t(option.labelKey),
            }))}
            value={draft.targetType}
            onChange={selectTarget}
            accessibilityLabel={t('cloudAgent.triggers.fieldTarget')}
          />
        </View>
      ) : null}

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

      {isExistingChat ? (
        <TriggerChatTargetFields
          mode={mode}
          organizationId={organizationId}
          draft={draft}
          problems={problems}
          onDraftChange={onDraftChange}
          chatPickerOpen={chatPickerOpen}
          onChatPickerOpenChange={onChatPickerOpenChange}
        />
      ) : (
        <>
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
        </>
      )}
    </View>
  );
}
