---
name: inference-provider-sync
description: Syncs the inference provider id lists in `packages/web-shared/src/lib/ai-gateway/providers/openrouter/inference-provider-id.ts` with the providers that serve models in the live OpenRouter and Vercel AI Gateway catalogs. Use when asked to sync, refresh, or audit inference provider ids, when a catalog provider slug is rejected or unmapped, or when adding an OpenRouter to Vercel provider mapping.
---

# Inference provider id sync

`inference-provider-id.ts` keeps hand-maintained lists of provider slugs that drift as
OpenRouter and Vercel AI Gateway add and drop providers:

| List | Holds |
|---|---|
| `OpenRouterInferenceProviderIdSchema` | OpenRouter endpoint `tag` slugs, plus a few Vercel-only providers named on the provider policy screen |
| `VercelUserByokInferenceProviderIdSchema` | Providers a user can bring their own key for through Vercel |
| `VercelNonUserByokInferenceProviderIdSchema` | Every other Vercel endpoint `provider_name` slug |
| `openRouterToVercelInferenceProviderMapping` | OpenRouter slugs Vercel names differently |

## Workflow

1. Run the diff from the repository root. It takes under a minute and changes nothing:

   ```sh
   pnpm exec tsx scripts/diff-inference-provider-ids.ts
   ```

   It reads `/models` and every model's `/models/{id}/endpoints` from both public
   catalogs, without credentials. If it warns that endpoints could not be fetched for
   some models, rerun it before removing any id: a missing response is not proof that
   a provider is gone.
2. Apply the report with the rules below. Keep each list's existing order and
   comment style.
3. Search the repository for every removed id (`rg -w '<id>'`), including tests,
   `packages/app-shared`, and `apps/mobile`. Update or drop the
   references; a removal that still has callers is a product decision, not a sync.
   Display names in `packages/app-shared/src/inference-provider-names.ts`, aliases in
   `apps/web/src/lib/public-inference-provider.ts` and terms links in
   `apps/web/src/lib/providers/openrouter/inject-vercel-models.ts` are keyed by
   open-ended Vercel slugs, not by these lists, so a removed id there is not a caller.
4. Rerun the diff and confirm that what remains is only the entries you chose to keep.
5. Verify:

   ```sh
   pnpm --filter web exec jest packages/web-shared/src/lib/ai-gateway/providers/openrouter/inference-provider-id.test.ts
   pnpm --filter web exec jest src/lib/public-inference-provider.test.ts
   pnpm --filter @kilocode/web-shared typecheck
   pnpm --filter web typecheck
   ```

   Then run `pnpm exec oxlint` and `pnpm exec oxfmt --check` on the changed files.

## Rules

- **Add** every slug the report lists as missing, to the OpenRouter schema or to
  `VercelNonUserByokInferenceProviderIdSchema`.
- **Keep** an OpenRouter id with no OpenRouter endpoints when Vercel serves it under
  its mapped id, and give it a comment saying so (see `novita` and `typesafe`).
  Remove it when neither catalog serves it.
- **Remove** `VercelNonUserByokInferenceProviderIdSchema` ids with no Vercel endpoints.
- **Do not change `VercelUserByokInferenceProviderIdSchema`** in a sync. Users store
  keys for those providers; the report lists unserved ones for a separate decision.
- **Leave out providers that are shutting down**, even if a catalog still lists them,
  and remove them if present. Check provider announcements for any newly added slug
  you do not recognise: search the web for the provider's name with "shutting down" or
  "sunset", and read OpenRouter's announcements blog. Press reports that name
  off-boarded providers can be disputed; the live catalogs decide what is served.
- **Map, do not duplicate.** When an OpenRouter slug has no same-named Vercel provider,
  check whether Vercel serves it under another slug. The report suggests pairs with
  similar names or mostly shared models; confirm that they serve the same models, then
  add the pair to `openRouterToVercelInferenceProviderMapping` and a test in
  `inference-provider-id.test.ts` (see `pareto-inference` to `pareto`). Reject a
  suggestion whose Vercel slug is already a distinct provider, or that several
  OpenRouter slugs would share, because popular models alone do not make a match.
  Also give the new pair a display name in `INFERENCE_PROVIDER_NAMES`
  in `packages/app-shared/src/inference-provider-names.ts`; the test in
  `apps/web/src/lib/public-inference-provider.test.ts` requires both slugs to resolve
  to the same name.
- Vercel slugs are case-sensitive (`vertexAnthropic`); copy them exactly.

## Pull request

`Kilo-Org/cloud` is public. In the PR description, list the ids added, removed, kept,
and mapped with one-line reasons and the catalog model counts the report printed. Do
not paste pricing or other catalog data beyond provider slugs and model ids. PR #14288
is a complete example.
