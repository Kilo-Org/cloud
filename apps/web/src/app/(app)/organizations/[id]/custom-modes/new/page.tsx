import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { NewModeForm } from '@/components/organizations/custom-modes/NewModeForm';

export default async function NewCustomModePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolvedSearchParams = await searchParams;
  const defaultModeSlug =
    typeof resolvedSearchParams.defaultMode === 'string'
      ? resolvedSearchParams.defaultMode
      : undefined;

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <NewModeForm organizationId={organization.id} defaultModeSlug={defaultModeSlug} />
      )}
    />
  );
}
