/* eslint-disable max-lines -- the add/edit skill sheet keeps its custom and skills.sh forms, validation, and dismissal guard together */
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import {
  skillContentErrorKey,
  skillErrorField,
  skillErrorKey,
  skillNameErrorShown,
  SKILLS_SH_SOURCE_MAX_LENGTH,
  skillsShErrorKey,
  type SkillsShSourceError,
  validateSkillsShSource,
} from '@/components/profiles/skill-markdown';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { type SheetHeaderTopInset } from '@/lib/form-sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  SKILL_NAME_MAX_LENGTH,
  type SkillInputError,
  skillNameFromMarkdown,
  validateSkillInput,
} from '@/lib/agent-profile-forms';
import { codeFieldTextStyle } from '@/lib/rtl-text';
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

type SkillSourceKind = 'custom' | 'skills-sh';

type SkillFormError =
  | { readonly kind: 'custom'; readonly code: SkillInputError }
  | { readonly kind: 'skills-sh'; readonly code: SkillsShSourceError };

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
  /**
   * Persist a skills.sh reference in add mode. Omitting it keeps the sheet to
   * custom skills only; edit mode never offers the source choice.
   */
  onSaveSkillsSh?: (source: string) => Promise<void>;
  /** A refused save, shown inside the sheet instead of only a toast it covers. */
  saveFailure?: string | null;
  /**
   * Whether that failure is an error or an expected limit. A limit is a
   * warning, not a failure, so the two read differently on screen.
   */
  saveFailureTone?: 'error' | 'warn';
}>;

type SkillFormSheetViewProps = SkillFormSheetProps &
  Readonly<{
    /** Seed for the source choice when its draft is empty. */
    initialSourceKind?: SkillSourceKind;
    /** Seed for the skills.sh reference when its draft is empty. */
    initialSkillsShSource?: string;
    /** Seed a skills.sh reference error for the design fixture's invalid state. */
    initialSkillsShError?: SkillsShSourceError;
    /**
     * Whether the view presents the native page sheet or paints as a route
     * surface (the development design-gate fixture).
     */
    surface?: 'sheet' | 'screen';
    /** Header clearance mode; defaults to the page-sheet mode. */
    headerTopInset?: SheetHeaderTopInset;
  }>;

/**
 * The add/edit skill sheet view. Mounted only while open, so every open seeds
 * fresh fields from the skill it edits. Fields are uncontrolled (refs), per the
 * app's iOS text-input rule; the name field remounts via `prefill` when
 * frontmatter in the content fills it in, and never overwrites a name the user
 * typed. A filled name is reduced to the server's name rule first, so the field
 * never holds a value Save would refuse.
 *
 * In add mode a caller that passes `onSaveSkillsSh` gets a Custom / skills.sh
 * choice. Custom save validates through `validateSkillInput`; a skills.sh
 * reference validates through `validateSkillsShSource`, matching the server
 * before the request. A refused input shows the matching `profiles.*` message
 * under the field at fault and persists nothing. A save the server refused
 * arrives as `saveFailure` and renders one line at the top of the form, scrolled
 * into view, so the open sheet never swallows the reason.
 */
export function SkillFormSheetView({
  draftScope,
  skill,
  isSaving,
  onClose,
  onSave,
  onSaveSkillsSh,
  saveFailure = null,
  saveFailureTone = 'error',
  initialSourceKind = 'custom',
  initialSkillsShSource = '',
  initialSkillsShError,
  surface = 'sheet',
  headerTopInset = 'ios-page-sheet',
}: Readonly<SkillFormSheetViewProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const scope = draftScope;
  const [defaultSourceKind] = useState<SkillSourceKind>(initialSourceKind);
  const [defaultSkillsShSource] = useState(initialSkillsShSource);
  const nameRef = useFormDraftRef(scope, 'name', skill?.name ?? '');
  const contentRef = useFormDraftRef(scope, 'content', skill?.rawMarkdown ?? '');
  const skillsShSourceRef = useFormDraftRef(scope, 'skillsShSource', defaultSkillsShSource);
  const [sourceKind, setSourceKind] = useFormDraftState<SkillSourceKind>(
    scope,
    'sourceKind',
    defaultSourceKind
  );
  const nameEditedRef = useFormDraftRef(scope, 'nameEdited', false);
  const [prefill, setPrefill] = useFormDraftState(scope, 'prefill', skill?.name ?? '');
  const [error, setError] = useState<SkillFormError | null>(
    initialSkillsShError === undefined ? null : { kind: 'skills-sh', code: initialSkillsShError }
  );
  const showSourceChoice = skill === null && onSaveSkillsSh !== undefined;
  const isSkillsSh = showSourceChoice && sourceKind === 'skills-sh';
  const customError = error?.kind === 'custom' ? error.code : null;
  const skillsShError = error?.kind === 'skills-sh' ? error.code : null;
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<
    'status' | 'name' | 'content' | 'source'
  >();

  const nameError = skillNameErrorShown(customError)
    ? t(skillErrorKey(customError as SkillInputError), { max: SKILL_NAME_MAX_LENGTH })
    : undefined;
  const contentErrorKey = skillContentErrorKey(customError);
  const contentError = contentErrorKey === null ? undefined : t(contentErrorKey);
  const skillsShErrorText =
    skillsShError === null
      ? undefined
      : t(skillsShErrorKey(skillsShError), { max: SKILLS_SH_SOURCE_MAX_LENGTH });

  // One save per Save press burst; see `instruction-form-sheet.tsx`. Its
  // pending admission closes the burst window the lagging `isSaving` leaves
  // open, so the dismissal guard reads it too.
  const { feedback, begin } = useSurfaceFeedback<never>();

  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () => {
      if (showSourceChoice && sourceKind !== defaultSourceKind) {
        return true;
      }
      if (isSkillsSh) {
        return skillsShSourceRef.current !== defaultSkillsShSource;
      }
      return (
        nameRef.current !== (skill?.name ?? '') || contentRef.current !== (skill?.rawMarkdown ?? '')
      );
    },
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
    if (isSkillsSh) {
      const source = skillsShSourceRef.current;
      const validationError = validateSkillsShSource(source);
      if (validationError !== null) {
        attempt.abandon();
        setError({ kind: 'skills-sh', code: validationError });
        scrollToField('source');
        return;
      }
      setError(null);
      // A refusal that is already on screen stays mounted, so its layout does
      // not fire again; scroll it back into view for this attempt.
      if (saveFailure !== null) {
        scrollToField('status');
      }
      await settleSaveAttempt(attempt, () => onSaveSkillsSh(source.trim()));
      return;
    }
    const result = validateSkillInput({ name: nameRef.current, content: contentRef.current });
    if (result.error !== null) {
      attempt.abandon();
      setError({ kind: 'custom', code: result.error });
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

  const sourceOptions = [
    { value: 'custom' as const, label: t('profiles.skillSourceCustom') },
    { value: 'skills-sh' as const, label: t('profiles.skillSourceSkillsSh') },
  ];

  const content = (
    <>
      <SheetHeader
        title={skill ? t('profiles.skillEditTitle') : t('profiles.addSkill')}
        onDone={submit}
        onCancel={requestClose}
        doneLabel={t('common.save')}
        doneDisabled={isSaving}
        topInset={headerTopInset}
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
        {showSourceChoice ? (
          <View className="gap-1.5">
            <FormFieldLabel label={t('profiles.skillSourceLabel')} />
            <SegmentedControl
              options={sourceOptions}
              value={sourceKind}
              onChange={next => {
                setSourceKind(next);
                setError(null);
              }}
              accessibilityLabel={t('profiles.skillSourceLabel')}
              semantics="tabs"
              disabled={isSaving}
            />
          </View>
        ) : null}
        {isSkillsSh ? (
          <Fragment key="skills-sh">
            <FormField
              label={t('profiles.skillsShSourceLabel')}
              defaultValue={skillsShSourceRef.current}
              error={skillsShErrorText}
              disabled={isSaving}
              required
              autoCapitalize="none"
              autoCorrect={false}
              style={codeFieldTextStyle()}
              placeholder={t('profiles.skillsShSourcePlaceholder')}
              containerOnLayout={fieldLayout('source')}
              onChangeText={value => {
                skillsShSourceRef.current = value;
                if (skillsShError !== null) {
                  setError(null);
                }
              }}
            />
            <Text variant="caption">{t('profiles.skillsShSourceHint')}</Text>
          </Fragment>
        ) : (
          <Fragment key="custom">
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
                if (skillNameErrorShown(customError)) {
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
                if (skillNameErrorShown(customError)) {
                  setError(null);
                }
              }}
            />
          </Fragment>
        )}
        <View className="h-3" />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </>
  );

  if (surface === 'screen') {
    return <View className="flex-1 bg-background">{content}</View>;
  }

  return (
    <SessionPageSheet visible onClose={onClose} onRequestDismiss={requestDismiss}>
      {content}
    </SessionPageSheet>
  );
}

/**
 * The add/edit skill sheet. Mounted only while open, so every open seeds fresh
 * fields from the skill it edits.
 */
export function SkillFormSheet(props: Readonly<SkillFormSheetProps>) {
  return <SkillFormSheetView {...props} />;
}
