/* oxlint-disable max-lines -- the agent block and its organization sandbox picker share allocation tables and availability helpers */
/**
 * The second block of the trigger form: the agent a run starts, its model and
 * reasoning effort, and the environment and profile the run uses.
 *
 * The agent is a built-in mode or a named agent from the repository (the web
 * form's "Custom agent"), so the sheet offers the built-in modes and one row
 * that reveals the slug field. The model control is the app's own
 * `ModelSelector`, which carries the reasoning effort in the same pick.
 */

import {
  BUILTIN_AGENT_MODES,
  isBuiltinAgentMode,
  normalizeLegacyAgentMode,
} from '@kilocode/app-shared/agent-profile';
import { type SandboxAllocation, sandboxAllocationSchema } from '@kilocode/app-shared/cloud-agent';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  getBuiltinModeDescriptionKey,
  getBuiltinModeLabelKey,
} from '@/components/agents/mode-options';
import { ModelSelector } from '@/components/agents/model-selector';
import { QueryError } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { triggerProblemText } from '@/lib/cloud-triggers/trigger-problem-copy';
import { type TriggerDraft, type TriggerDraftProblems } from '@/lib/cloud-triggers/trigger-draft';
import { TRIGGER_FIELD_EXAMPLES } from '@/lib/cloud-triggers/trigger-field-examples';
import { useTouchedProblems } from '@/lib/cloud-triggers/use-touched-problems';
import {
  type TriggerCapabilities,
  useTriggerCapabilities,
  useTriggerEnvironments,
  useTriggerProfiles,
} from '@/lib/cloud-triggers/use-trigger-options';
import { useAvailableModels } from '@/lib/hooks/use-available-models';

import {
  type TriggerChoice,
  type TriggerChoiceSection,
  TriggerChoiceSheet,
} from './trigger-choice-sheet';
import { TriggerSelectRow } from './trigger-form-rows';

/** The one picker sheet this block opens, or `null` when none is presented. */
export type TriggerAgentSheet = 'agent' | 'environment' | 'profile' | 'sandbox' | null;

type TriggerFormAgentProps = Readonly<{
  organizationId?: string;
  draft: TriggerDraft;
  problems: TriggerDraftProblems;
  onDraftChange: (next: TriggerDraft) => void;
  openSheet: TriggerAgentSheet;
  onOpenSheetChange: (sheet: TriggerAgentSheet) => void;
  initialSandboxAllocation?: SandboxAllocation | null;
}>;

type SandboxSelection = NonNullable<TriggerCapabilities['sandboxSelection']>;
type SandboxAppliance = Readonly<{
  providerId: string;
  account: string;
  instanceType: string;
  labelKey: string;
}>;

const SANDBOX_ALLOCATION_DETAILS = {
  'isolated-standard': {
    providerId: 'cloudflare',
    account: 'kilo',
    instanceType: 'isolated-standard',
    labelKey: 'cloudAgent.triggers.sandboxAllocationLegacyLarge',
  },
  'cloudflare-single': {
    providerId: 'cloudflare',
    account: 'kilo',
    instanceType: 'single',
    labelKey: 'cloudAgent.triggers.sandboxAllocationLegacySmall',
  },
  'cloudflare-shared': {
    providerId: 'cloudflare',
    account: 'kilo',
    instanceType: 'shared',
    labelKey: 'cloudAgent.triggers.sandboxAllocationLegacyShared',
  },
  'cloudflare-containers-standard-3': {
    providerId: 'cloudflare-containers',
    account: 'kilo',
    instanceType: 'standard-3',
    labelKey: 'cloudAgent.triggers.sandboxAllocationContainersMedium',
  },
  'cloudflare-containers-standard-4': {
    providerId: 'cloudflare-containers',
    account: 'kilo',
    instanceType: 'standard-4',
    labelKey: 'cloudAgent.triggers.sandboxAllocationContainersLarge',
  },
  'vercel-small': {
    providerId: 'vercel',
    account: 'byoc',
    instanceType: 'small',
    labelKey: 'cloudAgent.triggers.sandboxAllocationVercelSmall',
  },
  'vercel-large': {
    providerId: 'vercel',
    account: 'byoc',
    instanceType: 'large',
    labelKey: 'cloudAgent.triggers.sandboxAllocationVercelMedium',
  },
  'aws-ec2-4g': {
    providerId: 'aws-ec2',
    account: 'byoc',
    instanceType: 'c7i.large',
    labelKey: 'cloudAgent.triggers.sandboxAllocationAws4g',
  },
  'aws-ec2-8g': {
    providerId: 'aws-ec2',
    account: 'byoc',
    instanceType: 'm7i.large',
    labelKey: 'cloudAgent.triggers.sandboxAllocationAws8g',
  },
  'aws-ec2-8g-4vcpu': {
    providerId: 'aws-ec2',
    account: 'byoc',
    instanceType: 'c7i.xlarge',
    labelKey: 'cloudAgent.triggers.sandboxAllocationAws8g4vcpu',
  },
  'aws-ec2-16g': {
    providerId: 'aws-ec2',
    account: 'byoc',
    instanceType: 'm7i.xlarge',
    labelKey: 'cloudAgent.triggers.sandboxAllocationAws16g',
  },
} satisfies Record<SandboxAllocation, SandboxAppliance>;

function sandboxRequestKey(details: SandboxAppliance): string {
  return `${details.providerId}:${details.account}:${details.instanceType}`;
}

const SANDBOX_ALLOCATION_BY_REQUEST: ReadonlyMap<string, SandboxAllocation> = new Map(
  sandboxAllocationSchema.options.map(allocation => [
    sandboxRequestKey(SANDBOX_ALLOCATION_DETAILS[allocation]),
    allocation,
  ])
);

/**
 * A sandbox label mixes a translated provider or capacity phrase with
 * left-to-right tokens such as `AWS EC2`, `2 vCPU` and `4 GiB`. In a
 * right-to-left interface those tokens otherwise reorder or detach from their
 * words. Keep each dot- or comma-separated segment in its own bidi isolate and
 * pin every left-to-right run so `4 GiB` stays intact and `2` stays beside its
 * unit.
 */
const SANDBOX_LABEL_SEPARATOR = /(\s*·\s*|\s+[،,]\s+)/u;
const SANDBOX_LTR_RUN = /[A-Za-z0-9](?:[A-Za-z0-9 +#/._-]*[A-Za-z0-9+#])?/gu;

function isolateSandboxLabel(label: string): string {
  return label
    .split(SANDBOX_LABEL_SEPARATOR)
    .map((part, index) => {
      if (index % 2 === 1 || part.length === 0) {
        return part;
      }
      return isolateBidiText(part.replace(SANDBOX_LTR_RUN, run => isolateLtrBidiText(run)));
    })
    .join('');
}

function sandboxAllocationLabel(label: string, unavailableLabel?: string): string {
  return isolateSandboxLabel(
    unavailableLabel === undefined ? label : `${label} (${unavailableLabel})`
  );
}

function sandboxProviderLabelKey(providerId: string): string {
  switch (providerId) {
    case 'cloudflare': {
      return 'cloudAgent.triggers.sandboxProviderCloudflare';
    }
    case 'cloudflare-containers': {
      return 'cloudAgent.triggers.sandboxProviderCloudflareContainers';
    }
    case 'vercel': {
      return 'cloudAgent.triggers.sandboxProviderVercel';
    }
    case 'aws-ec2': {
      return 'cloudAgent.triggers.sandboxProviderAwsEc2';
    }
    default: {
      return 'cloudAgent.triggers.sandboxProviderOther';
    }
  }
}

function allocationForRequest(
  request: SandboxSelection['options'][number]['allocation']
): SandboxAllocation | undefined {
  return SANDBOX_ALLOCATION_BY_REQUEST.get(
    `${request.provider.id}:${request.provider.account}:${request.instanceType}`
  );
}

type SandboxGroup = Readonly<{
  providerId: string;
  allocations: readonly SandboxAllocation[];
}>;

function sandboxGroups(selection: SandboxSelection | undefined): SandboxGroup[] {
  if (selection?.enabled !== true) {
    return [];
  }
  const groups: { providerId: string; allocations: SandboxAllocation[] }[] = [];
  for (const option of selection.options) {
    if (
      option.unavailableReason === undefined &&
      option.repositoryUnavailableReason === undefined
    ) {
      const allocation = allocationForRequest(option.allocation);
      if (allocation !== undefined) {
        const group = groups.find(
          candidate => candidate.providerId === option.allocation.provider.id
        );
        if (group === undefined) {
          groups.push({ providerId: option.allocation.provider.id, allocations: [allocation] });
        } else if (!group.allocations.includes(allocation)) {
          group.allocations.push(allocation);
        }
      }
    }
  }
  return groups;
}

function isSandboxAvailable(
  selection: SandboxSelection | undefined,
  allocation: SandboxAllocation
): boolean {
  if (selection?.enabled !== true) {
    return false;
  }
  const requested =
    allocation === 'cloudflare-single' ? 'cloudflare-containers-standard-3' : allocation;
  return selection.options.some(
    option =>
      option.unavailableReason === undefined &&
      option.repositoryUnavailableReason === undefined &&
      allocationForRequest(option.allocation) === requested
  );
}

type TriggerSandboxSheetProps = Readonly<{
  visible: boolean;
  title: string;
  sandboxAllocation: SandboxAllocation | null;
  initialSandboxAllocation?: SandboxAllocation | null;
  selection: SandboxSelection | undefined;
  isLoading?: boolean;
  isError?: boolean;
  onSelect: (allocation: SandboxAllocation | null) => void;
  onRetry?: () => void;
  onClose: () => void;
}>;

/** The organization trigger sandbox picker, shared with the dev fixture route. */
export function TriggerSandboxSheet({
  visible,
  title,
  sandboxAllocation,
  initialSandboxAllocation = null,
  selection,
  isLoading = false,
  isError = false,
  onSelect,
  onRetry,
  onClose,
}: TriggerSandboxSheetProps) {
  const { t } = useTranslation();
  const groups = sandboxGroups(selection);
  const savedUnavailable =
    sandboxAllocation !== null &&
    !isLoading &&
    !isError &&
    selection !== undefined &&
    !isSandboxAvailable(selection, sandboxAllocation);
  const options: TriggerChoice[] = [
    { value: null, label: t('cloudAgent.triggers.sandboxAutomatic') },
    ...(savedUnavailable
      ? [
          {
            value: sandboxAllocation,
            label: sandboxAllocationLabel(
              t(SANDBOX_ALLOCATION_DETAILS[sandboxAllocation].labelKey),
              t('cloudAgent.triggers.sandboxUnavailable')
            ),
            description: t(
              sandboxAllocation === initialSandboxAllocation
                ? 'cloudAgent.triggers.sandboxUnavailableSavedHelp'
                : 'cloudAgent.triggers.sandboxUnavailableSelectedHelp'
            ),
          },
        ]
      : []),
  ];
  const sections: TriggerChoiceSection[] = groups.map(group => ({
    title: t(sandboxProviderLabelKey(group.providerId)),
    options: group.allocations.map(allocation => ({
      value: allocation,
      label: sandboxAllocationLabel(t(SANDBOX_ALLOCATION_DETAILS[allocation].labelKey)),
    })),
  }));
  const isEmpty = !isLoading && !isError && selection !== undefined && groups.length === 0;
  return (
    <TriggerChoiceSheet
      visible={visible}
      title={title}
      options={options}
      sections={sections}
      emptyMessage={isEmpty ? t('cloudAgent.triggers.sandboxEmpty') : undefined}
      selected={sandboxAllocation}
      onSelect={value => {
        if (value === null) {
          onSelect(null);
          return;
        }
        const parsed = sandboxAllocationSchema.safeParse(value);
        if (parsed.success) {
          onSelect(parsed.data);
        }
      }}
      onClose={onClose}
      isLoading={isLoading}
      isError={isError}
      onRetry={onRetry}
    />
  );
}

export function TriggerFormAgent({
  organizationId,
  draft,
  problems,
  onDraftChange,
  openSheet,
  onOpenSheetChange,
  initialSandboxAllocation = null,
}: TriggerFormAgentProps) {
  const { t } = useTranslation();
  const models = useAvailableModels(organizationId, 'shared_services');
  // Each list is only rendered inside its picker; the closed row needs it just
  // to resolve an already saved selection's name.
  const environments = useTriggerEnvironments(
    organizationId,
    draft.repository,
    draft.environmentId !== null || openSheet === 'environment'
  );
  // The server checks a profile against the run's owner: a trigger that runs as
  // its creator takes the caller's own profiles, never the organization's.
  const profiles = useTriggerProfiles(
    draft.runAsCreator ? undefined : organizationId,
    draft.profileId !== null || openSheet === 'profile'
  );
  const capabilities = useTriggerCapabilities(
    organizationId,
    draft.repository,
    openSheet === 'sandbox' || draft.sandboxAllocation !== null
  );
  const normalizedAgent = normalizeLegacyAgentMode(draft.agent);
  const isCustomAgent = !isBuiltinAgentMode(normalizedAgent);
  const { markTouched, shownProblem } = useTouchedProblems(problems);
  // TanStack Query v5 resets a no-data query to `pending` when it refetches,
  // clearing `error`, so `isError` alone would unmount the failure row (and its
  // retry) the moment the retry is pressed. Keeping the failed state through
  // the refetch leaves the row in place and lets the retry show its busy state
  // until the request settles. Same contract as the tool-summary settings
  // screen and `use-current-user-id`.
  const catalogueFailed =
    (models.isError || (models.isLoading && models.isFetched)) && models.models.length === 0;

  const agentOptions: TriggerChoice[] = [
    ...BUILTIN_AGENT_MODES.map(mode => ({
      value: mode,
      label: t(getBuiltinModeLabelKey(mode) ?? mode),
      description: t(getBuiltinModeDescriptionKey(mode) ?? ''),
    })),
    { value: null, label: t('cloudAgent.triggers.customAgent') },
  ];
  const agentValue = isCustomAgent
    ? t('cloudAgent.triggers.customAgent')
    : t(getBuiltinModeLabelKey(normalizedAgent) ?? normalizedAgent);
  const selectedEnvironment = environments.environments.find(
    environment => environment.id === draft.environmentId
  );
  const selectedProfile = profiles.profiles.find(profile => profile.id === draft.profileId);
  const modelProblemText = triggerProblemText(shownProblem('model'));
  const showSandboxAllocation = organizationId !== undefined;
  const savedSandboxUnavailable =
    showSandboxAllocation &&
    draft.sandboxAllocation !== null &&
    !capabilities.isLoading &&
    !capabilities.isError &&
    capabilities.sandboxSelection !== undefined &&
    !isSandboxAvailable(capabilities.sandboxSelection, draft.sandboxAllocation);
  const sandboxValue =
    draft.sandboxAllocation === null
      ? t('cloudAgent.triggers.sandboxAutomatic')
      : sandboxAllocationLabel(
          t(SANDBOX_ALLOCATION_DETAILS[draft.sandboxAllocation].labelKey),
          savedSandboxUnavailable ? t('cloudAgent.triggers.sandboxUnavailable') : undefined
        );
  let sandboxHelp = t('cloudAgent.triggers.sandboxHelp');
  if (capabilities.isLoading) {
    sandboxHelp = t('cloudAgent.triggers.sandboxLoading');
  } else if (capabilities.isError) {
    sandboxHelp = t('cloudAgent.triggers.sandboxLoadFailed');
  } else if (savedSandboxUnavailable) {
    sandboxHelp = t(
      draft.sandboxAllocation === initialSandboxAllocation
        ? 'cloudAgent.triggers.sandboxUnavailableSavedHelp'
        : 'cloudAgent.triggers.sandboxUnavailableSelectedHelp'
    );
  }

  return (
    <View className="gap-4">
      <View className="gap-1">
        <TriggerSelectRow
          label={t('common.agent')}
          value={draft.agent.length === 0 ? t('cloudAgent.triggers.customAgent') : agentValue}
          onPress={() => {
            markTouched('agent');
            onOpenSheetChange('agent');
          }}
          error={triggerProblemText(shownProblem('agent'))}
        />
        <Text variant="caption">{t('cloudAgent.triggers.agentHelp')}</Text>
      </View>
      {isCustomAgent && (
        <FormField
          label={t('profiles.agents.slug')}
          required
          defaultValue={draft.agent}
          onChangeText={agent => {
            onDraftChange({ ...draft, agent });
          }}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          placeholder={TRIGGER_FIELD_EXAMPLES.agent}
          maxLength={50}
        />
      )}

      <View className="gap-2">
        <ModelSelector
          value={draft.model}
          variant={draft.variant}
          options={models.models}
          acceptsVariant
          presentation="field"
          onSelect={(model, variant) => {
            onDraftChange({ ...draft, model, variant });
          }}
          onOpen={() => {
            markTouched('model');
          }}
          isLoading={models.isLoading}
          disabled={catalogueFailed}
        />
        {catalogueFailed ? (
          <QueryError
            placement="top"
            compact
            variant="server"
            title={t('common.couldNotLoadModels')}
            onRetry={() => void models.refetch()}
            isRetrying={models.isFetching}
          />
        ) : null}
        {modelProblemText === undefined ? null : (
          <AccessibleStatus message={modelProblemText} className="text-sm" />
        )}
      </View>

      <TriggerSelectRow
        label={t('agentChat.newSession.environment')}
        value={selectedEnvironment?.name ?? t('cloudAgent.triggers.environmentAutomatic')}
        disabled={draft.repository.length === 0}
        onPress={() => {
          onOpenSheetChange('environment');
        }}
      />
      <View className="gap-1">
        <TriggerSelectRow
          label={t('common.profile')}
          value={selectedProfile?.name ?? t('cloudAgent.triggers.profileDefaults')}
          onPress={() => {
            onOpenSheetChange('profile');
          }}
        />
        <Text variant="caption">{t('cloudAgent.triggers.profileHelp')}</Text>
      </View>
      {showSandboxAllocation ? (
        <View className="gap-1">
          <TriggerSelectRow
            label={t('cloudAgent.triggers.sandbox')}
            value={sandboxValue}
            onPress={() => {
              onOpenSheetChange('sandbox');
            }}
          />
          <Text variant="caption">{sandboxHelp}</Text>
        </View>
      ) : null}

      <TriggerChoiceSheet
        visible={openSheet === 'agent'}
        title={t('common.agent')}
        options={agentOptions}
        selected={isCustomAgent ? null : normalizedAgent}
        onSelect={value => {
          onDraftChange({ ...draft, agent: value ?? '' });
        }}
        onClose={() => {
          onOpenSheetChange(null);
        }}
      />
      <TriggerChoiceSheet
        visible={openSheet === 'environment'}
        title={t('agentChat.newSession.environment')}
        options={[
          { value: null, label: t('cloudAgent.triggers.environmentAutomatic') },
          ...environments.environments.map(environment => ({
            value: environment.id,
            label: environment.name,
          })),
        ]}
        selected={draft.environmentId}
        onSelect={value => {
          onDraftChange({ ...draft, environmentId: value });
        }}
        onClose={() => {
          onOpenSheetChange(null);
        }}
        isLoading={environments.isLoading}
        isError={environments.isError}
        onRetry={() => {
          environments.refetch();
        }}
      />
      <TriggerChoiceSheet
        visible={openSheet === 'profile'}
        title={t('common.profile')}
        options={[
          { value: null, label: t('cloudAgent.triggers.profileDefaults') },
          ...profiles.profiles.map(profile => ({
            value: profile.id,
            label: profile.name,
          })),
        ]}
        selected={draft.profileId}
        onSelect={value => {
          onDraftChange({ ...draft, profileId: value });
        }}
        onClose={() => {
          onOpenSheetChange(null);
        }}
        isLoading={profiles.isLoading}
        isError={profiles.isError}
        onRetry={() => {
          profiles.refetch();
        }}
      />
      <TriggerSandboxSheet
        visible={openSheet === 'sandbox'}
        title={t('cloudAgent.triggers.sandbox')}
        sandboxAllocation={draft.sandboxAllocation}
        initialSandboxAllocation={initialSandboxAllocation ?? null}
        selection={capabilities.sandboxSelection}
        isLoading={capabilities.isLoading}
        isError={capabilities.isError}
        onSelect={sandboxAllocation => {
          onDraftChange({ ...draft, sandboxAllocation });
        }}
        onRetry={() => {
          capabilities.refetch();
        }}
        onClose={() => {
          onOpenSheetChange(null);
        }}
      />
    </View>
  );
}
