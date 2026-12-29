/* eslint-disable max-lines -- profile-editor skills: section body, sheet and delete flow share one screen */
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { type Href } from 'expo-router';
import { Fragment, type ReactNode, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import { skillRowSubtitle } from '@/components/profiles/skill-markdown';
import { SkillFormSheet, type SkillFormSubmission } from '@/components/profiles/skill-form-sheet';
import {
  extractSkillZip,
  skillBaseName,
  SkillZipError,
  type SkillZipErrorCode,
  uniqueSkillName,
} from '@/components/profiles/skill-zip-archive';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { Archive, Plus, Sparkles, Trash2 } from '@/components/ui/icons';
import { IconTile } from '@/components/ui/icon-tile';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { renderRowTrailing, RowIconAction } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import {
  type AgentProfileDetail,
  useAgentProfileMutations,
  useAgentProfileSkills,
} from '@/lib/hooks/use-agent-profiles';
import { useCloseEditorOnDeniedPermission } from '@/lib/hooks/use-close-editor-on-denied-permission';
import { useOrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { NEUTRAL_TINT } from '@/lib/agent-color';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useProfileFormDraft } from '@/lib/hooks/use-profile-form-draft';
import { MAX_PROFILE_SKILLS } from '@/lib/agent-profile-forms';
import { isolateLtrBidiText } from '@/lib/bidi';
import { isSupportedLanguage } from '@/i18n/languages';
import { isRtlLanguage } from '@/i18n/rtl';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useSheetRowTapGuard } from '@/lib/hooks/use-sheet-row-tap-guard';
import { registerTempFile } from '@/lib/temp-file-registry';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { hasUsableMessage } from '@/lib/usable-error-message';

/** Stable empty fallback so the derived list is not a new array each render. */
const NO_SKILLS: AgentProfileDetail['skills'] = [];

/** File-like left-to-right runs (`.zip`, `SKILL.md`) that Arabic copy must not reorder. */
const LTR_FILE_TOKEN_PATTERN =
  /\.[A-Za-z][A-Za-z0-9_-]*|[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9][A-Za-z0-9._-]*/g;

/** Keep file extensions and names in their own left-to-right run inside RTL copy. */
function isolateFileTokens(copy: string): string {
  return copy.replaceAll(LTR_FILE_TOKEN_PATTERN, token => isolateLtrBidiText(token));
}

/** The skill the sheet edits; `null` opens the sheet in add mode. */
type SkillTarget = { id: string; name: string; rawMarkdown: string };

/** A refused save, and whether it is a failure or an expected limit. */
type SaveFailure = { message: string; tone: 'error' | 'warn' };

/** Why a zip import failed, kept as a code so the copy follows the active locale. */
type SkillImportFailure =
  | { readonly kind: 'zip'; readonly code: SkillZipErrorCode }
  | { readonly kind: 'save' };

const SKILL_ZIP_ERROR_KEYS = {
  'not-zip': 'profiles.skillImportErrors.notZip',
  'too-large': 'profiles.skillImportErrors.tooLarge',
  'invalid-archive': 'profiles.skillImportErrors.invalidArchive',
  'empty-archive': 'profiles.skillImportErrors.emptyArchive',
  'too-many-entries': 'profiles.skillImportErrors.tooManyEntries',
  'expansion-limit': 'profiles.skillImportErrors.expansionLimit',
  'duplicate-entry': 'profiles.skillImportErrors.duplicateEntry',
  'invalid-text': 'profiles.skillImportErrors.invalidText',
  'missing-skill-md': 'profiles.skillImportErrors.missingSkillMd',
  'duplicate-skill-md': 'profiles.skillImportErrors.duplicateSkillMd',
  'empty-skill-md': 'profiles.skillImportErrors.emptySkillMd',
  'skill-md-too-large': 'profiles.skillImportErrors.skillMdTooLarge',
  'description-too-long': 'profiles.skillImportErrors.descriptionTooLong',
  'invalid-companion-file': 'profiles.skillImportErrors.invalidCompanionFile',
} satisfies Record<SkillZipErrorCode, string>;

/** The fields a skill row renders; the screen's server rows satisfy it structurally. */
export type ProfileSkillViewRow = Readonly<{
  id: string;
  name: string;
  sourceType: string;
  enabled: boolean;
}>;

/** A rendered read failure for the view, already translated by the screen. */
type ProfileSkillsReadError = Readonly<{
  variant: QueryErrorVariant;
  title?: string;
  message?: string;
  onRetry?: () => void;
  isRetrying?: boolean;
}>;

type SkillRowProps = Readonly<{
  skill: ProfileSkillViewRow;
  /**
   * The list holds more than one source kind, so the source tells rows apart.
   * When every row has the same source it repeats what the whole list already
   * says, and the row leaves it out.
   */
  showSource: boolean;
  onToggle?: (enabled: boolean) => void;
  onEdit?: () => void;
  onDelete?: () => void;
}>;

/**
 * One skill row: the name in mono, its source when the list mixes sources, the
 * enabled switch and delete. The content is the edit action — the form sheet has
 * no delete of its own — so the row carries two trailing controls instead of
 * three; a skills.sh reference has no edit surface here, so its content is inert.
 * While the content opens the form, its press and the switch are what a reader
 * reaches: the press is one element, so the source painted under the name rides
 * its spoken name. A row with no content to open (a read-only profile, or a
 * skills.sh reference) renders the frame's static row instead, where the source
 * stays a text stop of its own rather than being hidden for a control that does
 * not exist.
 */
function SkillRow({ skill, showSource, onToggle, onEdit, onDelete }: Readonly<SkillRowProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const subtitleKey = skillRowSubtitle(skill);
  const subtitle = subtitleKey === null ? skill.sourceType : t(subtitleKey);
  const canEdit = skill.sourceType !== 'skills-sh';
  const edit = canEdit ? onEdit : undefined;
  const contentIsPress = edit !== undefined;
  // Only a row whose press names the source hides it; a static row keeps it.
  const factLineA11y = contentIsPress ? HIDDEN_LABEL_PROPS : {};
  // The source says what the name cannot (a rule the reader imported, a
  // skills.sh reference), so it rides the press's name the way the MCP row's
  // type and key count do.
  const contentAccessibilityLabel = contentIsPress
    ? [t('profiles.skillEdit', { name: skill.name }), showSource ? subtitle : null]
        .filter((fact): fact is string => fact !== null && fact.length > 0)
        .join(', ')
    : undefined;
  const trailing: ReactNode[] = [
    <Fragment key="enable">
      {renderRowTrailing({
        kind: 'switch',
        value: skill.enabled,
        accessibilityLabel: skill.name,
        disabled: onToggle === undefined,
        onValueChange: next => {
          onToggle?.(next);
        },
      })}
    </Fragment>,
  ];
  if (onDelete !== undefined) {
    trailing.push(
      <RowIconAction
        key="delete"
        label={t('profiles.skillDelete', { name: skill.name })}
        onPress={onDelete}
      >
        <Trash2 size={18} color={colors.mutedForeground} />
      </RowIconAction>
    );
  }
  return (
    <RowFrame
      leading={<IconTile icon={Sparkles} tint={NEUTRAL_TINT} />}
      pressTarget={contentIsPress ? 'content' : 'row'}
      onPress={edit}
      contentAccessibilityLabel={contentAccessibilityLabel}
      trailing={{ kind: 'nodes', nodes: trailing }}
    >
      <Text variant="mono" numberOfLines={1} {...HIDDEN_LABEL_PROPS}>
        {skill.name}
      </Text>
      {showSource ? (
        <Text variant="caption" className="mt-0.5" {...factLineA11y}>
          {subtitle}
        </Text>
      ) : null}
    </RowFrame>
  );
}

/** Content-shaped rows in the same slot and height as a loaded skill row. */
function SkillsSkeleton() {
  return (
    <RowGroup>
      {[0, 1, 2].map(index => (
        <RowSkeleton key={index} tile subtitle trailingControl />
      ))}
    </RowGroup>
  );
}

function ImportSkillButton({
  importing,
  disabled,
  onPress,
  compact = false,
}: Readonly<{
  importing: boolean;
  disabled: boolean;
  onPress: () => void;
  compact?: boolean;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <Button
      variant="outline"
      size={compact ? 'sm' : 'default'}
      className={compact ? STATE_ACTION_CLASS : undefined}
      disabled={disabled || importing}
      accessibilityState={{ busy: importing }}
      onPress={() => {
        if (importing) {
          return;
        }
        onPress();
      }}
    >
      {importing ? (
        <ActivityIndicator size={16} color={colors.foreground} accessible={false} />
      ) : (
        <Archive size={16} color={colors.foreground} />
      )}
      <Text>{t(importing ? 'common.loading' : 'profiles.skillImport')}</Text>
    </Button>
  );
}

type ProfileSkillsViewProps<Skill extends ProfileSkillViewRow> = Readonly<{
  skills: readonly Skill[];
  permission: 'resolving' | 'allowed' | 'read-only';
  isPending: boolean;
  readError?: ProfileSkillsReadError | null;
  atSkillCap: boolean;
  importing: boolean;
  importFailure?: string | null;
  onStartAdd: () => void;
  onImport: () => void;
  onToggle?: (skill: Skill, enabled: boolean) => void;
  onEdit?: (skill: Skill) => void;
  onDelete?: (skill: Skill) => void;
}>;

/**
 * The Profile Skills body, free of tRPC and auth hooks so the design-gate
 * fixture can render every list and action state from fixed props.
 */
export function ProfileSkillsView<Skill extends ProfileSkillViewRow>({
  skills,
  permission,
  isPending,
  readError = null,
  atSkillCap,
  importing,
  importFailure = null,
  onStartAdd,
  onImport,
  onToggle,
  onEdit,
  onDelete,
}: ProfileSkillsViewProps<Skill>) {
  const { t, i18n } = useTranslation();
  // The source only tells rows apart in a list that holds more than one kind; a
  // list of one kind says it once for the whole group instead of on every row.
  const mixedSources = skills.some(skill => skill.sourceType !== skills[0]?.sourceType);
  const displayedImportFailure =
    importFailure !== null && isSupportedLanguage(i18n.language) && isRtlLanguage(i18n.language)
      ? isolateFileTokens(importFailure)
      : importFailure;

  if (readError) {
    return (
      // The read owns the surface, so it centres in the band the header and
      // the bottom band leave instead of scrolling as a banner.
      <QueryError
        variant={readError.variant}
        placement="center"
        title={readError.title}
        message={readError.message}
        onRetry={readError.onRetry ? () => readError.onRetry?.() : undefined}
        isRetrying={readError.isRetrying}
      />
    );
  }

  let content: ReactNode = null;
  if (isPending) {
    content = <SkillsSkeleton />;
  } else if (skills.length === 0) {
    content = (
      <View className="gap-3">
        <EmptyState
          icon={Sparkles}
          title={t('profiles.skillsEmpty')}
          description={null}
          placement="top"
          action={
            <ProfileManageSlot permission={permission}>
              <StateAction label={t('profiles.addSkill')} icon={Plus} onPress={onStartAdd} />
            </ProfileManageSlot>
          }
        />
        {permission === 'allowed' ? (
          <View className="items-center gap-2">
            <ImportSkillButton
              compact
              importing={importing}
              disabled={atSkillCap || importing}
              onPress={onImport}
            />
            <AccessibleStatus
              message={displayedImportFailure}
              tone="error"
              className="text-center text-sm"
            />
          </View>
        ) : null}
      </View>
    );
  } else {
    content = (
      <View className="gap-3">
        <RowGroup leadingTile>
          {skills.map(skill => (
            <SkillRow
              key={skill.id}
              skill={skill}
              showSource={mixedSources}
              onToggle={
                onToggle === undefined
                  ? undefined
                  : enabled => {
                      onToggle(skill, enabled);
                    }
              }
              onEdit={
                onEdit === undefined
                  ? undefined
                  : () => {
                      onEdit(skill);
                    }
              }
              onDelete={
                onDelete === undefined
                  ? undefined
                  : () => {
                      onDelete(skill);
                    }
              }
            />
          ))}
        </RowGroup>
        <ProfileManageSlot permission={permission}>
          {atSkillCap ? (
            <AccessibleStatus
              message={t('profiles.skillLimitReached', { max: MAX_PROFILE_SKILLS })}
              tone="warn"
              className="text-sm"
            />
          ) : null}
          <AccessibleStatus message={displayedImportFailure} tone="error" className="text-sm" />
          <Button disabled={atSkillCap} onPress={onStartAdd}>
            <Text>{t('profiles.addSkill')}</Text>
          </Button>
          <ImportSkillButton
            importing={importing}
            disabled={atSkillCap || importing}
            onPress={onImport}
          />
        </ProfileManageSlot>
      </View>
    );
  }

  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false}
    >
      {content}
    </TabScreenScrollView>
  );
}

export function ProfileSkillsScreen({
  profileId,
  organizationId,
  backFallback,
}: Readonly<{ profileId: string; organizationId?: string; backFallback: Href }>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const profileQuery = useAgentProfileSkills(profileId, organizationId);
  const committedConnectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({
    error: profileQuery.error,
    connectivity: committedConnectivity,
  });
  const { createCustomSkill, updateSkill, deleteSkill, setSkillEnabled } =
    useAgentProfileMutations(organizationId);
  const permission = useOrganizationProfilePermission(organizationId);
  const canManage = permission === 'allowed';
  const importFeedback = useSurfaceFeedback<SkillImportFailure>();
  const importing = importFeedback.feedback.status === 'pending';
  let importFailure: string | null = null;
  if (importFeedback.feedback.status === 'failed') {
    const failure = importFeedback.feedback.failure;
    importFailure =
      failure.kind === 'zip'
        ? t(SKILL_ZIP_ERROR_KEYS[failure.code])
        : t('profiles.skillImportFailed');
  }

  const skills = profileQuery.data ?? NO_SKILLS;
  const skillsRef = useRef(skills);
  skillsRef.current = skills;
  const atSkillCap = skills.length >= MAX_PROFILE_SKILLS;
  // `null` = closed, the add form, or the skill being edited. The sheet and the
  // fields it holds are a draft (`lib/form-draft`), so a remount reopens it on
  // what was typed instead of dropping it. The sheet renders only while the
  // permission allows the write. A `read-only` permission closes it and clears
  // the draft, so a remount cannot reopen it.
  const draftScope = `profiles:skills:${profileId}`;
  // The message the open sheet shows for a refused save, and whether it is a
  // failure or an expected limit, is the form's note: the mutation hook's toast
  // sits behind the sheet, and opening or closing resets the note with the rest
  // of the draft.
  const form = useProfileFormDraft(draftScope, skills, { saveFailure: null as SaveFailure | null });
  // The list sits underneath the sheet, and a sheet dismisses natively, so the
  // second tap of a Save double tap would land on the row just saved.
  const { markClosed: markSheetClosed, guard: guardRowPress } = useSheetRowTapGuard();
  const { startAdd: handleStartAdd } = form;

  const handleClose = () => {
    markSheetClosed();
    form.close();
  };

  useCloseEditorOnDeniedPermission(permission, handleClose);

  const setSaveFailure = (next: SaveFailure | null) => {
    form.setNotes({ saveFailure: next });
  };
  const saveFailure = form.notes.saveFailure;

  const skillLimitFailure = (): SaveFailure => ({
    message: t('profiles.skillLimitReached', { max: MAX_PROFILE_SKILLS }),
    tone: 'warn',
  });

  const saveSkill = async (target: SkillTarget | null, submission: SkillFormSubmission) => {
    const generation = form.generation();
    setSaveFailure(null);
    // The server counts every skill row of the profile, so a full list cannot
    // take another create: name the cap here instead of round-tripping for it.
    if (target === null && atSkillCap) {
      setSaveFailure(skillLimitFailure());
      return;
    }
    try {
      await (target === null
        ? createCustomSkill.mutateAsync({ profileId, ...submission })
        : updateSkill.mutateAsync({
            profileId,
            skillId: target.id,
            ...submission,
            description: submission.description ?? null,
          }));
    } catch (error) {
      if (!form.isCurrent(generation)) {
        return;
      }
      // A create the server refused at the cap, e.g. the list was stale; an
      // update never hits the cap, so its PRECONDITION_FAILED (an unmodifiable
      // skills.sh reference) keeps the generic message.
      const limited =
        target === null && readTrpcErrorField(error, 'code') === 'PRECONDITION_FAILED';
      setSaveFailure(
        limited ? skillLimitFailure() : { message: t('profiles.skillSaveFailed'), tone: 'error' }
      );
      return;
    }
    if (form.isCurrent(generation)) {
      handleClose();
    }
  };

  const runImport = async () => {
    if (!canManage || atSkillCap) {
      return;
    }
    const attempt = importFeedback.begin();
    if (attempt === null) {
      return;
    }
    const epoch = currentAuthEpoch();
    const isStillCurrent = () => attempt.owns() && isCurrentAuthEpoch(epoch);
    let cachedFile: File | null = null;
    let cachedUri: string | null = null;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        type: '*/*',
      });
      if (result.canceled) {
        attempt.abandon();
        return;
      }
      const asset = result.assets[0];
      if (asset === undefined) {
        attempt.abandon();
        return;
      }
      cachedUri = asset.uri;
      const file = new File(asset.uri);
      cachedFile = file;
      if (!isStillCurrent()) {
        attempt.abandon();
        return;
      }
      const extracted = await extractSkillZip({ name: asset.name, size: asset.size, file });
      if (!isStillCurrent()) {
        attempt.abandon();
        return;
      }
      const existingNames = new Set(skillsRef.current.map(skill => skill.name));
      const name = uniqueSkillName(
        skillBaseName(extracted.frontmatterName, asset.name),
        existingNames
      );
      await createCustomSkill.mutateAsync({
        profileId,
        name,
        ...(extracted.frontmatterDescription === undefined
          ? {}
          : { description: extracted.frontmatterDescription }),
        rawMarkdown: extracted.rawMarkdown,
        ...(extracted.files === undefined ? {} : { files: extracted.files }),
      });
      if (!isStillCurrent()) {
        attempt.abandon();
        return;
      }
      toast.success(t('profiles.skillImportSuccess'));
      attempt.abandon();
    } catch (error) {
      if (!isStillCurrent()) {
        attempt.abandon();
        return;
      }
      if (error instanceof SkillZipError) {
        attempt.fail({ kind: 'zip', code: error.code });
      } else {
        attempt.fail({ kind: 'save' });
      }
    } finally {
      if (cachedFile !== null) {
        try {
          cachedFile.delete();
        } catch {
          if (cachedUri !== null) {
            registerTempFile(cachedUri);
          }
        }
      }
    }
  };

  const runDelete = async (skillId: string) => {
    try {
      await deleteSkill.mutateAsync({ profileId, skillId });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.skillDeleteFailed'));
      }
    }
  };

  const confirmDelete = (skill: SkillTarget) => {
    confirm({
      // An identifier reads position by position, so it keeps its left-to-right direction.
      title: t('profiles.skillDeleteTitle', { name: isolateLtrBidiText(skill.name) }),
      message: t('profiles.skillDeleteMessage'),
      confirmLabel: t('profiles.skillDeleteConfirm'),
      onConfirm: () => {
        void runDelete(skill.id);
      },
    });
  };

  const readErrorTitle =
    readError.titleKey === 'profiles.loadFailed'
      ? t('common.couldNotOpen', { label: t('profiles.skillsTitle') })
      : undefined;
  const readErrorView = profileQuery.isError
    ? {
        variant: readError.variant,
        title: readErrorTitle,
        message: readError.descriptionKey ? t(readError.descriptionKey) : undefined,
        onRetry: readError.showRetry ? () => void profileQuery.refetch() : undefined,
        isRetrying: profileQuery.isRefetching,
      }
    : null;

  return (
    <View className="flex-1 bg-background">
      <ProfileSectionHeader
        profileId={profileId}
        organizationId={organizationId}
        title={t('profiles.skillsTitle')}
        backFallback={backFallback}
      />
      <ProfileSkillsView
        skills={skills}
        permission={permission}
        isPending={profileQuery.isPending}
        readError={readErrorView}
        atSkillCap={atSkillCap}
        importing={importing}
        importFailure={importFailure}
        onStartAdd={handleStartAdd}
        onImport={() => {
          void runImport();
        }}
        onToggle={
          canManage
            ? guardRowPress((skill, enabled) => {
                setSkillEnabled.mutate(
                  { profileId, skillId: skill.id, enabled },
                  {
                    onError: error => {
                      if (!hasUsableMessage(error)) {
                        toast.error(t('profiles.skillToggleFailed'));
                      }
                    },
                  }
                );
              })
            : undefined
        }
        onEdit={
          canManage
            ? guardRowPress(skill => {
                form.startEdit(skill);
              })
            : undefined
        }
        onDelete={
          canManage
            ? guardRowPress(skill => {
                confirmDelete({
                  id: skill.id,
                  name: skill.name,
                  rawMarkdown: skill.rawMarkdown,
                });
              })
            : undefined
        }
      />

      {form.isOpen && canManage ? (
        <SkillFormSheet
          draftScope={draftScope}
          skill={form.editing}
          isSaving={createCustomSkill.isPending || updateSkill.isPending}
          saveFailure={saveFailure?.message ?? null}
          saveFailureTone={saveFailure?.tone}
          onClose={handleClose}
          onSave={submission => saveSkill(form.editing, submission)}
        />
      ) : null}

      {dialog}
    </View>
  );
}
