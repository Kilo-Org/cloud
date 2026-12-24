import { useTranslation } from 'react-i18next';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PickerSheet } from '@/components/picker-sheet';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useTodoLists } from '@/lib/hooks/use-todos';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';

/**
 * Membership boundary and visible scope label for the to-do list settings
 * sheet. Personal scope never inherits the active organization context.
 */
export function useListSettingsScope(organizationId: string | null, listId: string | null) {
  const { t } = useTranslation();
  const boundary = useOrgBoundary(organizationId ?? '');
  // A failed background refetch keeps the cached membership list, so only an
  // unresolved boundary or one with no matching membership withholds content.
  const boundaryReady = organizationId === null || (!boundary.isResolving && boundary.org != null);
  const lists = useTodoLists(organizationId, boundaryReady && listId !== null);
  let eyebrow = t('common.personal');
  if (organizationId !== null && boundaryReady && boundary.org) {
    eyebrow = boundary.org.organizationName;
  }
  return { boundaryReady, eyebrow, lists };
}

/**
 * Stand-in while an organization-scoped sheet verifies the deep-linked
 * organization is one of the signed-in user's memberships.
 */
export function ListScopeSheet({
  listId,
  organizationId,
  onDone,
}: Readonly<{
  listId: string | null;
  organizationId: string;
  onDone: () => void;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  return (
    <PickerSheet
      title={listId === null ? t('todos.lists.newList') : t('todos.listSettings.title')}
      onDone={onDone}
      scrollable={false}
      topInset={headerTopInset}
    >
      <OrganizationBoundary organizationIdOverride={organizationId} />
    </PickerSheet>
  );
}
