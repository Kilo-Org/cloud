import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import {
  skillContentErrorKey,
  skillErrorField,
  skillErrorKey,
  skillErrorMaxLength,
  skillNameErrorShown,
} from '@/components/profiles/skill-markdown';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  SKILL_NAME_MAX_LENGTH,
  type SkillInputError,
  type SkillNameAutofillCandidate,
  skillNameCandidateFromMarkdown,
  validateSkillInput,
} from '@/lib/agent-profile-forms';
import { useFormFieldScroll } from '@/lib/hooks/use-form-field-scroll';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { settleSaveAttempt } from '@/lib/surface-feedback';

/** The validated fields a saved skill is built from. */
export type SkillFormSubmission = {
  name: string;
  rawMarkdown: string;
  description?: string;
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
  isSaving,
  onClose,
  onSave,
  saveFailure = null,
  saveFailureTone = 'error',
}: Readonly<SkillFormSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const scope = draftScope;
  const nameRef = useFormDraftRef(scope, 'name', skill?.name ?? '');
  const contentRef = useFormDraftRef(scope, 'content', skill?.rawMarkdown ?? '');
  const nameEditedRef = useFormDraftRef(scope, 'nameEdited', false);
  const [prefill, setPrefill] = useFormDraftState(scope, 'prefill', skill?.name ?? '');
  const [error, setError] = useState<SkillInputError | null>(null);
  const nameCandidateRef = useRef<SkillNameAutofillCandidate | null>(null);
  useEffect(
    () => () => {
      nameCandidateRef.current = null;
    },
    []
  );
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<
    'status' | 'name' | 'content'
  >();

  const nameError = skillNameErrorShown(error)
    ? t(skillErrorKey(error as SkillInputError), { max: SKILL_NAME_MAX_LENGTH })
    : undefined;
  const contentErrorKey = skillContentErrorKey(error);
  const contentErrorMax = skillErrorMaxLength(error);
  let contentError: string | undefined = undefined;
  if (contentErrorKey !== null) {
    contentError =
      contentErrorMax === undefined
        ? t(contentErrorKey)
        : t(contentErrorKey, { max: contentErrorMax });
  }

  // One save per Save press burst; see `instruction-form-sheet.tsx`. Its
  // pending admission closes the burst window the lagging `isSaving` leaves
  // open, so the dismissal guard reads it too.
  const { feedback, begin } = useSurfaceFeedback<never>();

  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () =>
      nameRef.current !== (skill?.name ?? '') || contentRef.current !== (skill?.rawMarkdown ?? ''),
    isRunning: () => isSaving || feedback.status === 'pending',
    onDiscard: onClose,
  });

  const submit = () => {
    void runSubmit();
  };

  const runSubmit = async () => {
    const attempt = begin();
    if (attempt === null) {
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
            const candidate = skillNameCandidateFromMarkdown(value, nameCandidateRef.current);
            nameCandidateRef.current = candidate.headerKey === null ? null : candidate;
            const derived = candidate.name;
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
        <View className="h-3" />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </SessionPageSheet>
  );
}
