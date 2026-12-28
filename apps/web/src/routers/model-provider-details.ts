import * as z from 'zod';
import {
  fromCatalogModelDataPolicy,
  fromCatalogProviderDataPolicy,
  OrganizationDataRegionSchema,
  type OpenRouterModel,
  type StoredCatalogProvider,
  type StoredModelsByProvider,
} from '@kilocode/db/schema-types';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { getOfferingDataPolicy } from '@/components/organizations/providers-and-models/offeringDataPolicy';
import { getOfferingPricing } from '@/components/organizations/providers-and-models/offeringPricing';
import { normalizeProviderIconUrl } from '@/components/organizations/providers-and-models/providerIconUrl';

/**
 * The provider/model pricing and data-policy details a client renders in its
 * model and provider detail sheets: the same per-offering prices and policy
 * guarantees the web providers-and-models page derives from the
 * `/api/openrouter/models-by-provider` catalog, projected here so a client
 * that cannot read that REST catalog (the mobile app) shows identical values.
 *
 * This is the global gateway catalog only. It carries no user or organization
 * data: organization-specific rules (enabled providers, allowed models, and
 * the Kilo BYOK-only provider rules) stay on their organization procedures,
 * so `byokOnly` names only providers that serve an organization's own keys
 * by construction.
 *
 * Provider-level `noTraining`/`zdr`/`safetyRetention` summarize the projected
 * offerings exactly as web `buildProviderRows` does (a protection only when
 * every offering has it; safety retention when any does) — never the raw
 * provider policy, which offerings can override and which is a placeholder
 * for the virtual router provider. Web narrows that summary to an
 * organization's enabled models; this global summary covers every offering,
 * and a client can recompute it from an organization-filtered subset of
 * `models` when it needs the narrowed form.
 *
 * Model context length is deliberately absent: the snapshot's
 * `context_length` is not what web's model dialog shows (it reads the
 * gateway model catalog), and mobile already reads context length from that
 * same gateway catalog, so carrying a second value here would let the two
 * disagree.
 */
export const ModelProviderDetailsOutput = z.object({
  providers: z.array(
    z.object({
      slug: z.string(),
      displayName: z.string(),
      headquarters: z.string().optional(),
      byokOnly: z.boolean(),
      noTraining: z.boolean(),
      zdr: z.boolean(),
      safetyRetention: z.boolean(),
      icon: z
        .object({
          url: z.string(),
          className: z.string().optional(),
          treatment: z.string().optional(),
          darkUrl: z.string().optional(),
        })
        .optional(),
      models: z.array(
        z.object({
          modelId: z.string(),
          variantId: z.string(),
          modelName: z.string(),
          description: z.string(),
          author: z.string(),
          inputModalities: z.array(z.string()),
          outputModalities: z.array(z.string()),
          promptPrice: z.string(),
          completionPrice: z.string(),
          noTraining: z.boolean(),
          zdr: z.boolean(),
          safetyRetention: z.boolean(),
          openRouterRequired: z.boolean(),
          inferenceRegions: z.array(OrganizationDataRegionSchema),
        })
      ),
    })
  ),
});

export type ModelProviderDetails = z.infer<typeof ModelProviderDetailsOutput>;

type ProviderDetails = ModelProviderDetails['providers'][number];

/**
 * The icon a client may render: the same allowlisted-HTTPS resolution web
 * applies (`normalizeProviderIconUrl`), so a relative OpenRouter path or an
 * unvetted catalog URL never reaches a client verbatim. An icon whose `url`
 * is rejected is omitted entirely; a rejected `darkUrl` drops only itself.
 */
function projectedIcon(icon: StoredCatalogProvider['icon']): ProviderDetails['icon'] {
  if (icon === undefined) return undefined;
  const url = normalizeProviderIconUrl(icon.url);
  if (url === null) return undefined;
  const darkUrl = normalizeProviderIconUrl(icon.darkUrl);
  return {
    url,
    ...(icon.className !== undefined && { className: icon.className }),
    ...(icon.treatment !== undefined && { treatment: icon.treatment }),
    ...(darkUrl !== null && { darkUrl }),
  };
}

/**
 * Projects the stored catalog snapshot into {@link ModelProviderDetails}.
 *
 * The stored snapshot keeps OpenRouter's catalog policy names, where `true`
 * is a risk; the `fromCatalog*` conversions turn them into the guarantees
 * (`noTraining`, `zdr`) every client renders, matching the parse the web
 * catalog page applies to the same body. A `null` snapshot means no catalog
 * has been stored yet; the caller then shows no providers rather than
 * failing, as `models.providerNames` does.
 *
 * `normalizeInferenceProviderId` is many-to-one (`deepinfra` and
 * `DeepInfra/turbo` are one provider to a model), so snapshot providers that
 * normalize to one slug merge into a single entry — offerings combined
 * before the policy aggregation, first provider's metadata kept — and
 * `providers[].slug` stays unique for a client keying on it.
 *
 * The snapshot object is the shared TTL-cached catalog, so the projection
 * is memoized on its identity: repeat calls within one snapshot's lifetime
 * return the same object instead of reformatting every price and policy.
 */
const projectionBySnapshot = new WeakMap<StoredModelsByProvider, ModelProviderDetails>();

export function modelProviderDetails(
  snapshot: StoredModelsByProvider | null
): ModelProviderDetails {
  if (!snapshot) return { providers: [] };
  const cached = projectionBySnapshot.get(snapshot);
  if (cached !== undefined) return cached;
  const projected = projectModelProviderDetails(snapshot);
  projectionBySnapshot.set(snapshot, projected);
  return projected;
}

function projectModelProviderDetails(snapshot: StoredModelsByProvider): ModelProviderDetails {
  const providersBySlug = new Map<string, ProviderDetails>();
  for (const provider of snapshot.providers) {
    const dataPolicy = fromCatalogProviderDataPolicy(provider.dataPolicy);
    const models: ModelProviderDetails['providers'][number]['models'] = [];
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const parsedModel: OpenRouterModel = {
        ...model,
        endpoint: {
          ...model.endpoint,
          data_policy: model.endpoint.data_policy
            ? fromCatalogModelDataPolicy(model.endpoint.data_policy)
            : model.endpoint.data_policy,
        },
      };
      models.push({
        modelId: normalizeModelId(model.slug),
        variantId: getSnapshotModelVariantId(parsedModel),
        modelName: model.name,
        description: model.description,
        author: model.author,
        inputModalities: model.input_modalities,
        outputModalities: model.output_modalities,
        ...getOfferingPricing(model.endpoint.pricing, model.output_modalities),
        ...getOfferingDataPolicy({ slug: provider.slug, dataPolicy }, parsedModel),
        openRouterRequired: model.endpoint.openrouter_required === true,
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
      });
    }
    const slug = normalizeInferenceProviderId(provider.slug);
    const icon = projectedIcon(provider.icon);
    const existing = providersBySlug.get(slug);
    if (existing === undefined) {
      providersBySlug.set(slug, {
        slug,
        displayName: provider.displayName,
        ...(provider.headquarters !== undefined && { headquarters: provider.headquarters }),
        byokOnly: provider.byokOnly === true,
        // Recomputed from the merged offerings below.
        noTraining: false,
        zdr: false,
        safetyRetention: false,
        ...(icon !== undefined && { icon }),
        models,
      });
    } else {
      if (existing.headquarters === undefined && provider.headquarters !== undefined) {
        existing.headquarters = provider.headquarters;
      }
      if (existing.icon === undefined && icon !== undefined) {
        existing.icon = icon;
      }
      existing.models.push(...models);
    }
  }

  const providers: ProviderDetails[] = [];
  for (const provider of providersBySlug.values()) {
    // As in web `buildProviderRows`, a provider with no routable offering
    // has no detail sheet to show.
    if (provider.models.length === 0) continue;
    // Aggregated from the (merged) offerings, as `buildProviderRows` does:
    // the raw provider policy can overstate both (offering overrides, and
    // the virtual provider's placeholder policy that `getOfferingDataPolicy`
    // suppresses per offering).
    provider.noTraining = provider.models.every(model => model.noTraining);
    provider.zdr = provider.models.every(model => model.zdr);
    provider.safetyRetention = provider.models.some(model => model.safetyRetention);
    providers.push(provider);
  }

  // Code-unit order, not `localeCompare`, so the list a client renders does
  // not depend on the server's locale (as `providerDisplayNames` orders).
  providers.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { providers };
}
