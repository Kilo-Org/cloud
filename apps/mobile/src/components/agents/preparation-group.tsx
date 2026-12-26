import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { useTranslation } from 'react-i18next';
import { type TFunction } from 'i18next';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Square,
  Terminal,
} from '@/components/ui/icons';
import {
  isPreparationCancellation,
  PREPARATION_STEP_KEYS,
  type PreparationAttempt,
  type PreparationStepSnapshot,
} from '@kilocode/cloud-agent-sdk';

import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useTransitionAnnouncement } from '@/lib/a11y/status-announcement';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import {
  preparationErrorText,
  preparationStepLabel,
  splitFailureSentence,
} from './preparation-copy';
import {
  failedStageStep,
  findRestoreIncompleteStep,
  hasReportedCommandFailure,
  incompleteRestoreText,
  preparationGroupExpandedByDefault,
  workspaceResetText,
} from './preparation-group-state';
import { hasStepDetails, PreparationStepDetails } from './preparation-step-details';

/** Reaches the 44 dp touch floor on a header and a child row without growing either. */
const ROW_TOUCH_SLOP = { top: 5, bottom: 5 } as const;
/** The caret column of a child row, shared by the caret and its empty slot. */
const STEP_CARET_SIZE = 14;
/** The status column of a child row: every drawn mark fits this box. */
const STEP_STATUS_SIZE = 16;

export function PreparationGroup({ attempt }: { attempt: PreparationAttempt }) {
  const { t } = useTranslation();
  const incompleteText = incompleteRestoreText(attempt);
  const incompleteReport =
    incompleteText === undefined ? undefined : preparationErrorText(incompleteText, t);
  const [expanded, setExpanded] = useState(() => preparationGroupExpandedByDefault(attempt));
  const colors = useThemeColors();
  const reportedFailure = hasReportedCommandFailure(attempt);
  useEffect(() => {
    setExpanded(
      attempt.status !== 'completed' || incompleteReport !== undefined || reportedFailure
    );
  }, [attempt.id, attempt.status, incompleteReport, reportedFailure]);
  const copy = groupCopy(attempt, incompleteReport, t);
  // Retained completed/failed rows and recycled cells stay silent; only a
  // title change on an attempt that mounted running is a transition to state.
  useTransitionAnnouncement(copy.title, {
    active: attempt.status === 'running',
    resetKey: attempt.id,
  });
  // The header names one step — the restore report, or the stage that failed —
  // so the body does not list that step under the same words again. It keeps
  // that step's own evidence instead, which the row would otherwise be the only
  // place to show.
  const steps =
    copy.namedStep === undefined
      ? attempt.steps
      : attempt.steps.filter(step => step.id !== copy.namedStep?.id);
  const phaseKeys = new Map(
    attempt.steps.filter(step => step.kind === 'phase').map(step => [step.id, step.key])
  );
  return (
    <RowGroup className="mx-4 my-2">
      <Pressable
        onPress={() => {
          setExpanded(value => !value);
        }}
        accessibilityRole="button"
        accessibilityLabel={copy.title}
        accessibilityState={{ expanded }}
        hitSlop={ROW_TOUCH_SLOP}
        className={cn(ROW_TARGET_CLASS, 'flex-row items-center gap-3 px-4 py-3 active:opacity-70')}
      >
        {/* A disclosure caret, not a navigation chevron: it names the state of
            the run under it. */}
        {expanded ? (
          <ChevronUp size={16} color={colors.mutedForeground} />
        ) : (
          <ChevronDown size={16} color={colors.mutedForeground} />
        )}
        <AttemptIcon
          status={attempt.status}
          incomplete={incompleteReport !== undefined}
          stopped={copy.stopped}
        />
        <Text numberOfLines={1} className="min-w-0 flex-1 text-sm font-medium">
          {copy.title}
        </Text>
      </Pressable>
      {expanded && (
        <View className="gap-3 px-4 pb-3">
          {copy.detail !== undefined ? (
            <Text selectable className="text-sm text-muted-foreground">
              {copy.detail}
            </Text>
          ) : null}
          {/* A failed group's header names the failed stage, so that stage's
              last progress line would contradict it. Running and completed
              groups keep their progress lines. */}
          {copy.namedStep === undefined ? null : (
            <PreparationStepDetails
              step={copy.namedStep}
              showProgress={attempt.status !== 'failed'}
            />
          )}
          <View className="gap-2">
            {steps.map(step => (
              <PreparationStepRow
                key={step.id}
                step={step}
                phaseKey={
                  step.parentStepId === undefined ? undefined : phaseKeys.get(step.parentStepId)
                }
              />
            ))}
          </View>
        </View>
      )}
    </RowGroup>
  );
}

function AttemptIcon({
  status,
  incomplete,
  stopped = false,
  spinnerSize = 20,
}: {
  status: PreparationAttempt['status'];
  incomplete: boolean;
  stopped?: boolean;
  spinnerSize?: number;
}) {
  const colors = useThemeColors();
  if (incomplete) {
    return <AlertCircle size={16} color={colors.destructive} />;
  }
  if (stopped) {
    return <Square size={16} color={colors.mutedForeground} />;
  }
  if (status === 'running') {
    return <ActivityIndicator size={spinnerSize} color={colors.mutedForeground} />;
  }
  if (status === 'completed') {
    return <Check size={16} color={colors.good} />;
  }
  return <AlertCircle size={16} color={colors.destructive} />;
}

/**
 * A group's header line, the body line under it, the step it has named, and
 * whether the header reports a stop.
 */
type GroupCopy = {
  title: string;
  detail: string | undefined;
  namedStep: PreparationStepSnapshot | undefined;
  stopped: boolean;
};

function plainCopy(title: string): GroupCopy {
  return { title, detail: undefined, namedStep: undefined, stopped: false };
}

/**
 * What a group's header says, and the step it has thereby already named. The
 * restore status owns both when the attempt carries it. Otherwise the header
 * states the attempt's own state: a user stop is a neutral outcome, so it takes
 * its own title and never names the stage it interrupted; a failed attempt
 * names the stage that failed; and an attempt that failed before any stage ran
 * takes the failure's own first sentence as its title, which is what tells two
 * of them apart, leaving the rest of that sentence in the body.
 *
 * A named step's evidence is shown in the body instead of a repeated row, so
 * the body carries no separate cause line: the step's own error is that cause.
 */
function groupCopy(
  attempt: PreparationAttempt,
  incompleteReport: string | undefined,
  t: TFunction
): GroupCopy {
  if (incompleteReport !== undefined) {
    return {
      title: t('agentChat.preparation.stepRestoreIncomplete'),
      detail: undefined,
      namedStep: findRestoreIncompleteStep(attempt),
      stopped: false,
    };
  }
  const resetText = workspaceResetText(attempt);
  if (resetText !== undefined) {
    return { title: resetText, detail: undefined, namedStep: undefined, stopped: false };
  }
  if (attempt.status === 'running') {
    return plainCopy(t('agentChat.preparation.preparingEnvironment'));
  }
  if (attempt.status === 'completed') {
    return plainCopy(t('agentChat.preparation.preparationComplete'));
  }
  const cancelled =
    isPreparationCancellation(attempt.safeError) ||
    attempt.steps.some(
      step => step.status === 'failed' && isPreparationCancellation(step.safeError)
    );
  if (cancelled) {
    return { ...plainCopy(t('agentChat.session.stopped')), stopped: true };
  }
  const stage = failedStageStep(attempt);
  if (stage !== undefined) {
    return {
      title: t('agentChat.preparation.preparationStageFailed', {
        stage: setupCommandLabel(stage, t) ?? preparationStepLabel(stage, t),
      }),
      detail: undefined,
      namedStep: stage,
      stopped: false,
    };
  }
  if (attempt.safeError === undefined || attempt.safeError === '') {
    return plainCopy(t('agentChat.preparation.preparationFailed'));
  }
  const sentence = splitFailureSentence(preparationErrorText(attempt.safeError, t));
  return { title: sentence.title, detail: sentence.detail, namedStep: undefined, stopped: false };
}

function setupCommandLabel(step: PreparationStepSnapshot, t: TFunction): string | null {
  if (step.kind !== 'setup_command' || step.commandIndex === undefined) {
    return null;
  }
  if (step.commandCount) {
    return t('agentChat.preparation.setupCommandOf', {
      index: formatNumber(step.commandIndex + 1, i18n.language),
      count: step.commandCount,
      displayCount: formatNumber(step.commandCount, i18n.language),
    });
  }
  return t('agentChat.preparation.setupCommand', {
    index: formatNumber(step.commandIndex + 1, i18n.language),
  });
}

function PreparationStepRow({
  step,
  phaseKey,
}: {
  step: PreparationStepSnapshot;
  phaseKey?: string;
}) {
  const [expanded, setExpanded] = useState(step.status !== 'completed');
  const colors = useThemeColors();
  const { t } = useTranslation();
  useEffect(() => {
    setExpanded(step.status !== 'completed');
  }, [step.id, step.status]);
  const hasDetails = hasStepDetails(step, true);
  const cancelled = isPreparationCancellation(step.safeError);
  const label =
    step.kind === 'setup_command' && phaseKey === PREPARATION_STEP_KEYS.startCommands
      ? (step.command ?? preparationStepLabel(step, t))
      : (setupCommandLabel(step, t) ?? preparationStepLabel(step, t));
  const DetailsIcon = expanded ? ChevronUp : ChevronDown;
  return (
    <View>
      <Pressable
        disabled={!hasDetails}
        // A row with nothing to expand is a static line: without this the
        // `Pressable` default keeps a native click listener, and Android exposed
        // the row as a clickable node with no role and nothing to activate.
        focusable={hasDetails}
        onPress={() => {
          setExpanded(value => !value);
        }}
        accessibilityRole={hasDetails ? 'button' : undefined}
        accessibilityLabel={label}
        accessibilityState={hasDetails ? { expanded } : undefined}
        hitSlop={ROW_TOUCH_SLOP}
        className={cn(ROW_TARGET_CLASS, 'flex-row items-center gap-2 py-1 active:opacity-70')}
      >
        {hasDetails ? (
          <DetailsIcon size={STEP_CARET_SIZE} color={colors.mutedForeground} />
        ) : (
          // The caret column stays reserved at the caret's own width on a row
          // that cannot expand, so the status marks and labels of sibling rows
          // start at one inset.
          // eslint-disable-next-line react-native/no-inline-styles -- the slot must equal the caret's numeric size
          <View style={{ width: STEP_CARET_SIZE }} />
        )}
        {step.kind === 'setup_command' ? (
          // A command's own glyph fills the status column too, so a command row
          // and a phase row start their labels at the same inset.
          <Terminal size={STEP_STATUS_SIZE} color={colors.mutedForeground} />
        ) : (
          // A running step draws a spinner at the settled glyphs' own size, so
          // the status column keeps one width across rows.
          <AttemptIcon
            status={step.status}
            incomplete={!cancelled && step.safeError !== undefined && step.safeError !== ''}
            stopped={cancelled}
            spinnerSize={STEP_STATUS_SIZE}
          />
        )}
        <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
          {label}
        </Text>
      </Pressable>
      {expanded && hasDetails ? (
        // The details start under the row's label, past the caret and status
        // columns and the row's own gaps, so a step's evidence reads as that
        // step's and never starts left of its title.
        <View className="flex-row gap-2">
          {/* eslint-disable-next-line react-native/no-inline-styles -- the slots equal the caret's and the status mark's numeric sizes */}
          <View style={{ width: STEP_CARET_SIZE }} />
          {/* eslint-disable-next-line react-native/no-inline-styles -- the slots equal the caret's and the status mark's numeric sizes */}
          <View style={{ width: STEP_STATUS_SIZE }} />
          <View className="min-w-0 flex-1">
            <PreparationStepDetails step={step} divided />
          </View>
        </View>
      ) : null}
    </View>
  );
}
