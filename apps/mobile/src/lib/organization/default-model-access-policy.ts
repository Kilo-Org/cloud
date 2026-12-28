import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The one policy shape the default model-access settings row reads and writes. */
export type DefaultModelAccessPolicy =
  RouterOutputs['organizations']['groups']['getPolicySettings']['defaultPolicies'][number];

/** The modes the default model-access policy can hold, plus an unset default. */
export type DefaultModelAccessMode = 'default' | 'all' | 'none' | 'selected';

/** What the settings row and sheet show for the saved default policy. */
type DefaultModelAccessSummary =
  | { readonly kind: 'default' | 'all' | 'none' }
  | { readonly kind: 'selected'; readonly modelCount: number; readonly providerCount: number };

/** What a save of the default model-access policy does on the server. */
type DefaultModelAccessSaveAction =
  | { readonly kind: 'remove'; readonly policyType: 'model_access' }
  | { readonly kind: 'set'; readonly policy: DefaultModelAccessPolicy };

/** The saved default model-access policy, or undefined when none is set. */
export function resolveDefaultModelAccessPolicy(
  policies: readonly DefaultModelAccessPolicy[] | undefined
): DefaultModelAccessPolicy | undefined {
  return policies?.[0];
}

/** The saved policy's mode, with an absent policy reading as the unset default. */
export function resolveDefaultModelAccessMode(
  policy: DefaultModelAccessPolicy | undefined
): DefaultModelAccessMode {
  return policy?.data.mode ?? 'default';
}

/** A compact description of the policy for the row and the sheet's selected option. */
export function summarizeDefaultModelAccessPolicy(
  policy: DefaultModelAccessPolicy | undefined
): DefaultModelAccessSummary {
  if (policy === undefined) {
    return { kind: 'default' };
  }
  if (policy.data.mode === 'selected') {
    return {
      kind: 'selected',
      modelCount: policy.data.model_allow_list.length,
      providerCount: policy.data.provider_allow_list.length,
    };
  }
  return { kind: policy.data.mode };
}

/** The localized summary for the row and the selected option. */
export function defaultModelAccessSummaryText(
  t: TFunction,
  policy: DefaultModelAccessPolicy | undefined
): string {
  const summary = summarizeDefaultModelAccessPolicy(policy);
  switch (summary.kind) {
    case 'default': {
      return t('organization.groups.defaults.modeDefault');
    }
    case 'all': {
      return t('organization.groups.defaults.modeAll');
    }
    case 'none': {
      return t('organization.groups.defaults.modeNone');
    }
    case 'selected': {
      const models = t('organization.groups.defaults.summaryModelsLabel', {
        modelCount: summary.modelCount,
      });
      const providers = t('organization.groups.defaults.summaryProvidersLabel', {
        providerCount: summary.providerCount,
      });
      return t('organization.groups.defaults.summarySelected', { models, providers });
    }
    default: {
      return assertDefaultModelAccessSummaryHandled(summary);
    }
  }
}

function assertDefaultModelAccessSummaryHandled(value: never): never {
  throw new Error(`Unhandled default model access summary: ${JSON.stringify(value)}`);
}

/**
 * The mutation a save runs for a chosen mode. Switching to the unset default
 * removes the model-access policy; every other mode sets one, preserving an
 * existing selected policy's allow lists rather than clearing them.
 */
export function buildDefaultModelAccessSaveAction(
  mode: DefaultModelAccessMode,
  existing: DefaultModelAccessPolicy | undefined
): DefaultModelAccessSaveAction {
  switch (mode) {
    case 'default': {
      return { kind: 'remove', policyType: 'model_access' };
    }
    case 'all': {
      return { kind: 'set', policy: { type: 'model_access', data: { mode: 'all' } } };
    }
    case 'none': {
      return { kind: 'set', policy: { type: 'model_access', data: { mode: 'none' } } };
    }
    case 'selected': {
      const lists: { model_allow_list: string[]; provider_allow_list: string[] } =
        existing?.data.mode === 'selected'
          ? {
              model_allow_list: [...existing.data.model_allow_list],
              provider_allow_list: [...existing.data.provider_allow_list],
            }
          : { model_allow_list: [], provider_allow_list: [] };
      return {
        kind: 'set',
        policy: { type: 'model_access', data: { mode: 'selected', ...lists } },
      };
    }
    default: {
      return assertDefaultModelAccessModeHandled(mode);
    }
  }
}

function assertDefaultModelAccessModeHandled(value: never): never {
  throw new Error(`Unhandled default model access mode: ${String(value)}`);
}
