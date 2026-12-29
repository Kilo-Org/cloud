import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';

import {
  Brain,
  FileSliders,
  FolderGit2,
  Gauge,
  type LucideIcon,
  MessageSquareText,
  ScrollText,
  Server,
  ShieldCheck,
  Users,
} from '@/components/ui/icons';

import { i18n } from '@/i18n';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import { formatList, formatNumber } from '@/lib/format';
import { type PLATFORM_CAPABILITIES, type ReviewConfigData } from '@/lib/code-reviewer-config';
import { focusAreaLabel, GATE_LABEL_KEYS, STYLE_LABEL_KEYS } from '@/lib/code-reviewer-labels';
import {
  type ReviewComputeCapabilities,
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from '@/lib/code-reviewer-compute';
import { type ModelOption } from '@/lib/hooks/use-available-models';

type OverviewRow = {
  field: string;
  icon: LucideIcon;
  title: string;
  subtitle: string;
  onPress?: () => void;
  // A row members may open read-only even when they cannot edit config.
  readOnlyAccessible?: boolean;
};

/**
 * Config-derived rows shown on a connected provider's overview screen.
 * Pulled out of platform-overview-screen.tsx purely to keep that file under
 * the repo's max-lines limit — no behavior change.
 *
 * Every row names its destination screen with that screen's own title key
 * (`codeReviewer.style.title`, `codeReviewer.gate.title`, …), so the list
 * keeps one case convention and the entry point and the header it opens
 * cannot drift apart in wording or case.
 */
export function buildOverviewRows({
  data,
  capabilities,
  models,
  modelsLoading,
  onOpenModelPicker,
  onOpenReviewMemory,
  onOpenCouncil,
  compute,
}: {
  data: ReviewConfigData;
  capabilities: (typeof PLATFORM_CAPABILITIES)[keyof typeof PLATFORM_CAPABILITIES];
  models: ModelOption[];
  modelsLoading: boolean;
  onOpenModelPicker: () => void;
  onOpenReviewMemory?: () => void;
  /**
   * Wired whenever the build supports council for this scope (the rollout flag
   * on an organization); the plan check is not the caller's question, because
   * the council route paints the refusal that explains it.
   */
  onOpenCouncil?: () => void;
  /**
   * Organization-only compute settings. The row stays hidden on personal
   * scopes, and for an organization with no review-eligible offers and no
   * saved allocation to clear.
   */
  compute?: {
    personal: boolean;
    savedAllocation: SandboxAllocation | null;
    capabilities: ReviewComputeCapabilities | undefined;
  };
}): OverviewRow[] {
  const computeRows: OverviewRow[] = [];
  if (compute !== undefined && !compute.personal) {
    const choices = reviewComputeChoices(compute.capabilities);
    const savedAllocation = compute.savedAllocation;
    if (
      savedAllocation !== null &&
      !choices.some(choice => choice.allocation === savedAllocation)
    ) {
      choices.push(
        savedReviewComputeChoice(
          compute.capabilities,
          savedAllocation,
          savedReviewComputeReason(compute.capabilities, savedAllocation)
        )
      );
    }
    if (
      savedAllocation !== null ||
      choices.some(choice => choice.unavailableReason === undefined)
    ) {
      const savedChoice =
        savedAllocation === null
          ? undefined
          : choices.find(choice => choice.allocation === savedAllocation);
      computeRows.push({
        field: 'compute',
        icon: Server,
        title: i18n.t('cloudAgent.compute.title'),
        subtitle:
          savedAllocation === null
            ? i18n.t('organization.auditLog.detail.dataCollection.followSetting')
            : (savedChoice?.label ?? savedAllocation),
      });
    }
  }

  return [
    {
      field: 'style',
      icon: MessageSquareText,
      title: i18n.t('codeReviewer.style.title'),
      subtitle: i18n.t(STYLE_LABEL_KEYS[data.reviewStyle]),
    },
    {
      field: 'focus-areas',
      icon: ShieldCheck,
      title: i18n.t('codeReviewer.focusAreas.title'),
      subtitle:
        data.focusAreas.length > 0
          ? formatList(
              // Known and unknown stored areas both resolve through the shared
              // label helper so the overview and the picker cannot drift apart.
              data.focusAreas.map(focusAreaLabel),
              i18n.language
            )
          : i18n.t('codeReviewer.overview.allAreas'),
    },
    // Custom instructions is deprecated in favour of REVIEW.md, but the row
    // stays on the overview for every config: it is the only way into the
    // editor, so hiding it while nothing is stored would leave a reader who
    // cleared the field with no way back to it. The row names the screen with
    // the screen's own title, so the entry point and the header cannot drift
    // apart in wording or case.
    {
      field: 'instructions',
      icon: ScrollText,
      title: i18n.t('codeReviewer.instructions.title'),
      subtitle: data.customInstructions?.trim()
        ? i18n.t('codeReviewer.overview.set')
        : i18n.t('codeReviewer.overview.notSet'),
    },
    {
      field: 'model',
      icon: FileSliders,
      title: i18n.t('common.model'),
      subtitle: modelLabelFromCatalogue(models, data.modelSlug),
      onPress: modelsLoading || models.length === 0 ? undefined : onOpenModelPicker,
    },
    ...(capabilities.gateRow
      ? [
          {
            field: 'gate',
            icon: Gauge,
            title: i18n.t('codeReviewer.gate.title'),
            subtitle: i18n.t(GATE_LABEL_KEYS[data.gateThreshold]),
          },
        ]
      : []),
    {
      field: 'repos',
      icon: FolderGit2,
      title: i18n.t('common.repositories'),
      subtitle:
        capabilities.selectionModePicker && data.repositorySelectionMode === 'all'
          ? i18n.t('common.allRepositories')
          : i18n.t('codeReviewer.overview.nSelected', {
              count: data.selectedRepositoryIds.length,
              displayCount: formatNumber(data.selectedRepositoryIds.length, i18n.language),
            }),
    },
    // Council review is an organization entitlement behind a rollout flag. The
    // row is wired on the build gate alone, so the entitlement refusal still
    // has an entry that reaches it and explains the plan. It reports only
    // whether any repository opted in, because that opt-in — not the specialist
    // list — is what makes a run a council run.
    ...(onOpenCouncil
      ? [
          {
            field: 'council',
            icon: Users,
            title: i18n.t('codeReviewer.council.title'),
            subtitle:
              data.council != null && data.councilEnabledRepositoryIds.length > 0
                ? i18n.t('codeReviewer.overview.set')
                : i18n.t('codeReviewer.overview.notSet'),
            onPress: onOpenCouncil,
          },
        ]
      : []),
    // Review memory is GitHub-only and only offered when the caller wires the
    // navigation callback (the overview screen pushes the scope-level route,
    // not a per-platform settings field). Members may open it read-only: the
    // server allows member reads and the screen ships a member off-state.
    ...(onOpenReviewMemory
      ? [
          {
            field: 'review-memory',
            icon: Brain,
            title: i18n.t('codeReviewer.reviewMemory.title'),
            subtitle: i18n.t('codeReviewer.overview.proposedReviewMdGuidance'),
            onPress: onOpenReviewMemory,
            readOnlyAccessible: true,
          },
        ]
      : []),
    ...computeRows,
  ];
}

/** Shared onPress resolution for an overview row: no-op when read-only unless
 * the row is marked read-only-accessible, the row's own handler (e.g. the
 * model picker or review memory) when it has one, otherwise a push to its
 * settings field. */
export function resolveRowOnPress(
  row: OverviewRow,
  canEdit: boolean,
  pushField: (field: string) => void
): (() => void) | undefined {
  if (!canEdit && !row.readOnlyAccessible) {
    return undefined;
  }
  if ('onPress' in row) {
    return row.onPress;
  }
  return () => {
    pushField(row.field);
  };
}
