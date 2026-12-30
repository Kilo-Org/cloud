import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { NewModeForm } from '@/components/organizations/custom-modes/NewModeForm';

type NewCustomModePageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function NewCustomModePage({ params, searchParams }: NewCustomModePageProps) {
  const { defaultMode } = await searchParams;
  const defaultModeSlug = typeof defaultMode === 'string' ? defaultMode : undefined;

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <NewModeForm organizationId={organization.id} defaultModeSlug={defaultModeSlug} />
      )}
    />
  );
}
