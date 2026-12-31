/* eslint-disable max-lines -- the agent form keeps its validation, dirty check, and every field group in one sheet, so Save and the fields it saves stay together */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { agentErrorText, slugFieldError } from '@/components/profiles/agent-form-errors';
import { AgentVariantPicker } from '@/components/profiles/agent-variant-picker';
import { type ProfileSaveRefusal } from '@/components/profiles/profile-save-failure';
import {
  AGENT_VISIBILITY_OPTIONS,
  type AgentFormError,
  type AgentFormState,
  type AgentSource,
  type AgentVisibility,
  buildAgentPayload,
  initialAgentFormState,
  PERMISSION_TOOLS,
  readToolRules,
  readWholeToolAction,
  validateAgentForm,
} from '@/components/profiles/profile-agents-model';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { MAX_PROFILE_AGENTS } from '@/lib/agent-profile-forms';
import { useAvailableModels } from '@/lib/hooks/use-available-models';
import { useFormFieldScroll } from '@/lib/hooks/use-form-field-scroll';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { settleSaveAttempt } from '@/lib/surface-feedback';

const NO_VARIANTS: readonly string[] = [];

function sameVariants(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((variant, index) => variant === right[index]);
}

const ERROR_FIELDS = {
  'slug-required': 'slug',
  'slug-invalid': 'slug',
  'slug-conflict': 'slug',
  'name-required': 'name',
  'name-too-long': 'name',
  'description-too-long': 'description',
} as const satisfies Record<AgentFormError, string>;

/**
 * The save's refusal: the per-profile agent cap, a slug the server already
 * has, or any other refusal.
 */
export type AgentSaveFailure = ProfileSaveRefusal<'slug-conflict'>;

type AgentFormSheetProps = Readonly<{
  /**
   * The form draft the fields belong to (see `lib/form-draft`). The screen
   * passes a scope scoped to its profile, so a remount reopens the sheet on
   * what was typed; a caller without one gets fresh fields every mount.
   */
  draftScope?: string;
  agent: AgentSource | null;
  /** Slugs of the profile's other agents, so a duplicate fails validation inline. */
  existingSlugs: readonly string[];
  organizationId?: string;
  isSaving: boolean;
  onClose: () => void;
  onSave: (payload: {
    slug: string;
    name: string;
    config: Record<string, unknown>;
  }) => Promise<void>;
  /** The last save refusal, each arm rendered where it belongs in the sheet. */
  saveFailure?: AgentSaveFailure | null;
  /** A field changed, so the refusal it corrects no longer applies. */
  onFieldEdited: () => void;
}>;

/**
 * The add/edit agent sheet. Mounted only while open, so every open seeds fresh
 * fields from the agent it edits. Text fields are uncontrolled (refs), per the
 * app's iOS text-input rule; visibility and the tool toggles are state.
 *
 * Save validates through `validateAgentForm`; a refused input shows the
 * matching `profiles.agents.*` message — or, for an over-long name or
 * description, the `profiles.tooLong` bound — under the field at fault, and the
 * typed values stay in the sheet. Every tool is
 * allowed unless its switch is off, which writes `deny` for that tool only.
 * A create the profile's cap refuses arrives as `limit` and renders the cap
 * copy as a warning; any other refused save arrives as `refused` and renders
 * one line inside the sheet, because a toast behind the open sheet is
 * invisible. A slug only the server can detect arrives as `slug-conflict` and
 * shows under the slug field.
 *
 * Sampling (max steps, temperature, top_p) mirrors the web editor. The effort
 * variant control appears only when the typed model's catalogue entry lists
 * variants — the same `availableVariants` gate web uses — and never blocks a
 * save: an unavailable model list only hides the control.
 */
export function AgentFormSheet({
  draftScope,
  agent,
  existingSlugs,
  organizationId,
  isSaving,
  onClose,
  onSave,
  saveFailure = null,
  onFieldEdited,
}: Readonly<AgentFormSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  // A slug the server already has shows on the slug field like a validation error.
  const slugConflictFromServer = saveFailure?.kind === 'slug-conflict';
  // The fields are seeded once at mount while the inputs stay uncontrolled, so
  // the edit source and baseline belong to the open sheet, not the live query:
  // a background refetch must not rewrite the title, permission notes, dirty
  // baseline, or config merged into Save.
  const [source] = useState(agent);
  const [initial] = useState(() => initialAgentFormState(source ?? undefined));
  const scope = draftScope;
  const slugRef = useFormDraftRef(scope, 'slug', initial.slug);
  const nameRef = useFormDraftRef(scope, 'name', initial.name);
  const descriptionRef = useFormDraftRef(scope, 'description', initial.description);
  const promptRef = useFormDraftRef(scope, 'prompt', initial.prompt);
  const modelRef = useFormDraftRef(scope, 'model', initial.model);
  const stepsRef = useFormDraftRef(scope, 'steps', initial.steps);
  const temperatureRef = useFormDraftRef(scope, 'temperature', initial.temperature);
  const topPRef = useFormDraftRef(scope, 'topP', initial.topP);
  const [visibility, setVisibility] = useFormDraftState<AgentVisibility>(
    scope,
    'visibility',
    initial.visibility
  );
  const [variant, setVariant] = useFormDraftState(scope, 'variant', initial.variant);
  const [disabledTools, setDisabledTools] = useFormDraftState<readonly string[]>(
    scope,
    'disabledTools',
    initial.disabledTools
  );
  const [error, setError] = useState<AgentFormError | null>(null);
  // A whole-agent rule applies to every tool at once, so the per-tool switches
  // below cannot express a change to it; they render the loaded state instead.
  const wholeToolAction = readWholeToolAction(source?.config.permission);
  // A switch can only say "off", so a stored per-tool `ask` or per-pattern map is
  // the only rule the row cannot show through its switch; the note names it.
  const toolRules = readToolRules(source?.config.permission);
  const { models } = useAvailableModels(organizationId);
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<
    'slug' | 'name' | 'description'
  >();

  const variantsByModel = useMemo(() => {
    const byModel = new Map<string, readonly string[]>();
    for (const option of models) {
      byModel.set(option.id, option.variants);
    }
    return byModel;
  }, [models]);
  const lookupVariants = (model: string): readonly string[] =>
    variantsByModel.get(model.trim()) ?? NO_VARIANTS;
  const [variants, setVariants] = useState<readonly string[]>(() =>
    lookupVariants(modelRef.current)
  );
  // The typed model lives only in `modelRef`, so re-derive its options on render
  // for catalogue refreshes and `draftScope` rebinding, updating state only when
  // the resolved variant content actually changes.
  const knownModelVariants = variantsByModel.get(modelRef.current.trim());
  const resolvedVariants = knownModelVariants ?? NO_VARIANTS;
  if (!sameVariants(resolvedVariants, variants)) {
    setVariants(resolvedVariants);
  }
  // A mount, catalogue refresh, or draft rebind can leave a variant the model
  // does not offer without the model input's handler running. Only a catalogue
  // entry for the model proves the selection stale — including an empty
  // variant list — while a missing entry means the catalogue is unavailable or
  // has not answered, so keep the selection until the model appears.
  if (variant !== '' && knownModelVariants !== undefined && !knownModelVariants.includes(variant)) {
    setVariant('');
  }

  // An auto-cleared stale variant is not a user edit, so the dirty baseline
  // treats it as already empty instead of prompting Discard on an untouched form.
  const initialModelVariants = variantsByModel.get(initial.model.trim());
  const baselineVariant =
    initial.variant !== '' &&
    initialModelVariants !== undefined &&
    !initialModelVariants.includes(initial.variant)
      ? ''
      : initial.variant;

  const hasUnsavedEdits = () =>
    slugRef.current !== initial.slug ||
    nameRef.current !== initial.name ||
    descriptionRef.current !== initial.description ||
    promptRef.current !== initial.prompt ||
    modelRef.current !== initial.model ||
    stepsRef.current !== initial.steps ||
    temperatureRef.current !== initial.temperature ||
    topPRef.current !== initial.topP ||
    visibility !== initial.visibility ||
    variant !== baselineVariant ||
    disabledTools.length !== initial.disabledTools.length ||
    disabledTools.some(tool => !initial.disabledTools.includes(tool));
  // One save per Save press burst; see `instruction-form-sheet.tsx`. Its
  // pending admission closes the burst window the lagging `isSaving` leaves
  // open, so the dismissal guard reads it too.
  const { feedback, begin } = useSurfaceFeedback<never>();

  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: hasUnsavedEdits,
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
    const state: AgentFormState = {
      slug: slugRef.current,
      name: nameRef.current,
      description: descriptionRef.current,
      prompt: promptRef.current,
      visibility,
      model: modelRef.current,
      steps: stepsRef.current,
      temperature: temperatureRef.current,
      topP: topPRef.current,
      variant,
      disabledTools,
    };
    const problem = validateAgentForm(state, existingSlugs);
    if (problem !== null) {
      attempt.abandon();
      setError(problem);
      scrollToField(ERROR_FIELDS[problem]);
      return;
    }
    setError(null);
    // The admission rides the save; see `instruction-form-sheet.tsx`.
    await settleSaveAttempt(attempt, () => onSave(buildAgentPayload(state, source?.config)));
  };

  // The one refusal line: a create past the cap names the cap as a warning, and
  // any other refusal keeps the error tone.
  let refusalMessage: string | null = null;
  let refusalTone: 'warn' | 'error' = 'error';
  if (saveFailure?.kind === 'limit') {
    refusalMessage = t('profiles.agents.limitReached', { max: MAX_PROFILE_AGENTS });
    refusalTone = 'warn';
  } else if (saveFailure?.kind === 'refused') {
    refusalMessage = t('profiles.agents.saveFailed');
  }

  return (
    <SessionPageSheet visible onClose={onClose} onRequestDismiss={requestDismiss}>
      <SheetHeader
        title={source === null ? t('profiles.agents.add') : source.name}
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
        <AccessibleStatus message={refusalMessage} tone={refusalTone} className="text-sm" />
        <FormField
          label={t('profiles.agents.slug')}
          defaultValue={slugRef.current}
          error={slugFieldError(t, error, slugConflictFromServer)}
          disabled={isSaving}
          required
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('profiles.agents.slugPlaceholder')}
          containerOnLayout={fieldLayout('slug')}
          onChangeText={value => {
            // Kept exactly as typed: a silent rewrite would save a slug the
            // reader never entered, and an invalid one is refused with the rule.
            slugRef.current = value;
            setError(null);
            onFieldEdited();
          }}
        />
        <FormField
          label={t('profiles.agents.name')}
          defaultValue={nameRef.current}
          error={
            error === 'name-required' || error === 'name-too-long'
              ? agentErrorText(t, error)
              : undefined
          }
          disabled={isSaving}
          required
          placeholder={t('profiles.agents.namePlaceholder')}
          containerOnLayout={fieldLayout('name')}
          onChangeText={value => {
            nameRef.current = value;
            setError(null);
          }}
        />
        <FormField
          label={t('profiles.agents.description')}
          defaultValue={descriptionRef.current}
          error={error === 'description-too-long' ? agentErrorText(t, error) : undefined}
          disabled={isSaving}
          placeholder={t('profiles.descriptionPlaceholder')}
          containerOnLayout={fieldLayout('description')}
          onChangeText={value => {
            descriptionRef.current = value;
            setError(null);
          }}
        />
        <FormField
          label={t('profiles.agents.prompt')}
          defaultValue={promptRef.current}
          disabled={isSaving}
          multiline
          textAlignVertical="top"
          className="min-h-28 max-h-52 leading-[1.25rem]"
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('profiles.agents.promptPlaceholder')}
          onChangeText={value => {
            promptRef.current = value;
          }}
        />
        <FormField
          label={t('profiles.agents.model')}
          defaultValue={modelRef.current}
          disabled={isSaving}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('profiles.agents.modelPlaceholder')}
          onChangeText={value => {
            modelRef.current = value;
            const next = lookupVariants(value);
            if (!sameVariants(next, variants)) {
              setVariants(next);
            }
            // Drop a stale effort value whenever the new model does not offer it.
            if (variant !== '' && !next.includes(variant)) {
              setVariant('');
            }
          }}
        />

        {variants.length > 0 ? (
          <AgentVariantPicker
            variants={variants}
            value={variant}
            disabled={isSaving}
            onChange={setVariant}
          />
        ) : null}

        <FormField
          label={t('profiles.agents.steps')}
          defaultValue={stepsRef.current}
          disabled={isSaving}
          keyboardType="number-pad"
          placeholder={t('profiles.agents.stepsPlaceholder')}
          onChangeText={value => {
            stepsRef.current = value;
          }}
        />
        <FormField
          label={t('profiles.agents.temperature')}
          defaultValue={temperatureRef.current}
          disabled={isSaving}
          keyboardType="decimal-pad"
          placeholder={t('profiles.agents.temperaturePlaceholder')}
          onChangeText={value => {
            temperatureRef.current = value;
          }}
        />
        <FormField
          label={t('profiles.agents.topP')}
          defaultValue={topPRef.current}
          disabled={isSaving}
          keyboardType="decimal-pad"
          placeholder={t('profiles.agents.topPPlaceholder')}
          onChangeText={value => {
            topPRef.current = value;
          }}
        />

        <View className="gap-1.5">
          <FormFieldLabel label={t('profiles.agents.visibility')} />
          <RowGroup>
            {AGENT_VISIBILITY_OPTIONS.map(option => (
              <ChoiceRow
                key={option.value}
                label={t(option.labelKey)}
                selected={visibility === option.value}
                onPress={() => {
                  setVisibility(option.value);
                }}
              />
            ))}
          </RowGroup>
        </View>

        <View className="gap-1.5">
          <FormFieldLabel label={t('profiles.agents.tools')} />
          <RowGroup>
            {PERMISSION_TOOLS.map(tool => {
              const enabled = !disabledTools.includes(tool);
              const rule = toolRules.get(tool);
              const noteText =
                rule === undefined ? undefined : t('profiles.agents.toolRule', { rule });
              return (
                <RowFrame
                  key={tool}
                  trailing={{
                    kind: 'switch',
                    value: enabled,
                    disabled: isSaving || wholeToolAction !== undefined,
                    accessibilityLabel: tool,
                    accessibilityHint: noteText,
                    onValueChange: next => {
                      setDisabledTools(current =>
                        next ? current.filter(item => item !== tool) : [...current, tool]
                      );
                    },
                  }}
                >
                  <Text
                    variant="mono"
                    {...HIDDEN_LABEL_PROPS}
                    className="min-w-0 flex-1 text-sm text-foreground"
                  >
                    {tool}
                  </Text>
                  {noteText === undefined ? null : (
                    // The painted note repeats the switch's hint, so the text
                    // stays out of the accessibility tree: the switch names it.
                    <Text
                      variant="mono"
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      {...HIDDEN_LABEL_PROPS}
                      className="mt-0.5 text-xs text-muted-foreground"
                    >
                      {noteText}
                    </Text>
                  )}
                </RowFrame>
              );
            })}
          </RowGroup>
          {wholeToolAction !== undefined ? (
            <Text variant="muted">
              {t('profiles.agents.wholeToolRule', { rule: wholeToolAction })}
            </Text>
          ) : null}
        </View>
        <View className="h-3" />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </SessionPageSheet>
  );
}
