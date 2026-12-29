import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import {
  skillContentErrorKey,
  skillErrorField,
  skillErrorKey,
  skillNameErrorShown,
  skillsShErrorKey,
} from '@/components/profiles/skill-markdown';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { FormField } from '@/components/ui/form-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  SKILL_NAME_MAX_LENGTH,
  type SkillInputError,
  skillNameFromMarkdown,
  type SkillsShSourceError,
  validateSkillInput,
  validateSkillsShSource,
} from '@/lib/agent-profile-forms';
import { useFormFieldScroll } from '@/lib/hooks/use-form-field-scroll';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { settleSaveAttempt } from '@/lib/surface-feedback';

type SkillFormMode = 'custom' | 'skills-sh';

/** The validated fields a saved skill is built from. */
export type SkillFormSubmission =
  | {
      mode: 'custom';
      name: string;
      rawMarkdown: string;
      description?: string;
    }
  | {
      mode: 'skills-sh';
      source: string;
    };

type SkillFormSheetProps = Readonly<{
  /**
   * The form draft the fields belong to (see `lib/form-draft`). The screen
   * passes a scope scoped to its profile, so a remount reopens the sheet on
   * what was typed; a caller without one gets fresh fields every mount.
   */
  draftScope?: string;
  /** The skill being edited, or `null` when adding a new one. */
  skill: { name: string; rawMarkdown: string } | null;
  /** Which add mode the sheet opens on; ignored while editing, and defaults to custom. */
  initialMode?: SkillFormMode;
  isSaving: boolean;
  onClose: () => void;
  /**
   * Persist the validated fields. The caller owns create-vs-update and closes
   * the sheet on success; on failure it returns with the sheet still open.
   */
  onSave: (submission: SkillFormSubmission) => Promise<void>;
  /** A refused save, shown inside the sheet instead of only a toast it covers. */
  saveFailure?: string | null;
  /**
   * Whether that failure is an error or an expected limit. A limit is a
   * warning, not a failure, so the two read differently on screen.
   */
  saveFailureTone?: 'error' | 'warn';
}>;

/**
 * The add/edit skill sheet. Mounted only while open, so every open seeds fresh
 * fields from the skill it edits. Fields are uncontrolled (refs), per the app's
 * iOS text-input rule; the name field remounts via `prefill` when frontmatter
 * in the content fills it in, and never overwrites a name the user typed. A
 * filled name is reduced to the server's name rule first, so the field never
 * holds a value Save would refuse.
 *
 * Save validates through `validateSkillInput`; a refused input shows the
 * matching `profiles.skill*` message under the field at fault and persists
 * nothing. A save the server refused arrives as `saveFailure` and renders one
 * line at the top of the form, scrolled into view, so the open sheet never
 * swallows the reason.
 */
export function SkillFormSheet({
  draftScope,
  skill,
  initialMode,
  isSaving,
  onClose,
  onSave,
  saveFailure = null,
  saveFailureTone = 'error',
}: Readonly<SkillFormSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const scope = draftScope;
  const [mode, setMode] = useFormDraftState<SkillFormMode>(scope, 'mode', initialMode ?? 'custom');
  const activeMode: SkillFormMode = skill === null ? mode : 'custom';
  const nameRef = useFormDraftRef(scope, 'name', skill?.name ?? '');
  const contentRef = useFormDraftRef(scope, 'content', skill?.rawMarkdown ?? '');
  const sourceRef = useFormDraftRef(scope, 'skillsShSource', '');
  const nameEditedRef = useFormDraftRef(scope, 'nameEdited', false);
  const [prefill, setPrefill] = useFormDraftState(scope, 'prefill', skill?.name ?? '');
  const [error, setError] = useState<SkillInputError | null>(null);
  const [sourceError, setSourceError] = useState<SkillsShSourceError | null>(null);
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<
    'status' | 'name' | 'content' | 'source'
  >();

  const nameError = skillNameErrorShown(error)
    ? t(skillErrorKey(error as SkillInputError), { max: SKILL_NAME_MAX_LENGTH })
    : undefined;
  const contentErrorKey = skillContentErrorKey(error);
  const contentError = contentErrorKey === null ? undefined : t(contentErrorKey);
  const sourceErrorKey = sourceError === null ? null : skillsShErrorKey(sourceError);
  const sourceErrorMessage = sourceErrorKey === null ? undefined : t(sourceErrorKey);

  // One save per Save press burst; see `instruction-form-sheet.tsx`. Its
  // pending admission closes the burst window the lagging `isSaving` leaves
  // open, so the dismissal guard reads it too.
  const { feedback, begin } = useSurfaceFeedback<never>();

  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () =>
      nameRef.current !== (skill?.name ?? '') ||
      contentRef.current !== (skill?.rawMarkdown ?? '') ||
      sourceRef.current !== '',
    isRunning: () => isSaving || feedback.status === 'pending',
    onDiscard: onClose,
  });

  const changeMode = (next: SkillFormMode) => {
    setMode(next);
    setError(null);
    setSourceError(null);
  };

  const submit = () => {
    void runSubmit();
  };

  const runSubmit = async () => {
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    if (activeMode === 'skills-sh') {
      const result = validateSkillsShSource(sourceRef.current);
      if (result.error !== null) {
        attempt.abandon();
        setSourceError(result.error);
        scrollToField('source');
        return;
      }
      setSourceError(null);
      if (saveFailure !== null) {
        scrollToField('status');
      }
      await settleSaveAttempt(attempt, () => onSave({ mode: 'skills-sh', source: result.source }));
      return;
    }
    const result = validateSkillInput({ name: nameRef.current, content: contentRef.current });
    if (result.error !== null) {
      attempt.abandon();
      setError(result.error);
      scrollToField(skillErrorField(result.error));
      return;
    }
    setError(null);
    // A refusal that is already on screen stays mounted, so its layout does not
    // fire again; scroll it back into view for this attempt.
    if (saveFailure !== null) {
      scrollToField('status');
    }
    // The admission rides the save; see `instruction-form-sheet.tsx`.
    await settleSaveAttempt(attempt, () =>
      onSave({
        mode: 'custom',
        name: nameRef.current.trim(),
        rawMarkdown: contentRef.current,
        ...(result.description === undefined ? {} : { description: result.description }),
      })
    );
  };

  return (
    <SessionPageSheet visible onClose={onClose} onRequestDismiss={requestDismiss}>
      <SheetHeader
        title={skill ? t('profiles.skillEditTitle') : t('profiles.addSkill')}
        onDone={submit}
        onCancel={requestClose}
        doneLabel={t('common.save')}
        doneDisabled={isSaving}
        doneBusy={isSaving}
        topInset="ios-page-sheet"
      />
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        {saveFailure === null ? null : (
          <View
            onLayout={event => {
              fieldLayout('status')(event);
              scrollToField('status');
            }}
          >
            <AccessibleStatus message={saveFailure} tone={saveFailureTone} className="text-sm" />
          </View>
        )}
        {skill === null ? (
          <SegmentedControl<SkillFormMode>
            options={[
              { value: 'custom', label: t('profiles.skillSourceCustom') },
              { value: 'skills-sh', label: t('profiles.skillSourceSkillsSh') },
            ]}
            value={activeMode}
            onChange={changeMode}
            accessibilityLabel={t('profiles.skillSourceModeLabel')}
            disabled={isSaving}
          />
        ) : null}
        {activeMode === 'skills-sh' ? (
          <>
            <Text variant="muted">{t('profiles.skillSourceHint')}</Text>
            <FormField
              label={t('profiles.skillSourceLabel')}
              defaultValue={sourceRef.current}
              error={sourceErrorMessage}
              disabled={isSaving}
              required
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              returnKeyType="done"
              className="font-mono leading-[normal]"
              containerOnLayout={fieldLayout('source')}
              onChangeText={value => {
                sourceRef.current = value;
                if (sourceError !== null) {
                  setSourceError(null);
                }
              }}
            />
          </>
        ) : (
          <>
            <Text variant="muted">{t('profiles.skillsHint')}</Text>
            <FormField
              key={`skill-name-${prefill}`}
              label={t('profiles.skillNameLabel')}
              defaultValue={nameRef.current}
              error={nameError}
              disabled={isSaving}
              required
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="next"
              containerOnLayout={fieldLayout('name')}
              onChangeText={value => {
                nameEditedRef.current = true;
                nameRef.current = value;
                if (skillNameErrorShown(error)) {
                  setError(null);
                }
              }}
            />
            <FormField
              label={t('profiles.skillMarkdownLabel')}
              defaultValue={contentRef.current}
              error={contentError}
              disabled={isSaving}
              required
              multiline
              textAlignVertical="top"
              className="min-h-40 max-h-52 leading-[1.25rem]"
              autoCapitalize="none"
              autoCorrect={false}
              containerOnLayout={fieldLayout('content')}
              onChangeText={value => {
                contentRef.current = value;
                if (contentErrorKey !== null && value.trim().length > 0) {
                  setError(null);
                }
                if (nameEditedRef.current) {
                  return;
                }
                const derived = skillNameFromMarkdown(value);
                if (derived === undefined || derived === prefill) {
                  return;
                }
                nameRef.current = derived;
                setPrefill(derived);
                // The field now holds a name the validator accepts, so an error the
                // last save left on the empty field no longer describes it.
                if (skillNameErrorShown(error)) {
                  setError(null);
                }
              }}
            />
          </>
        )}
        <View className="h-3" />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </SessionPageSheet>
  );
}
