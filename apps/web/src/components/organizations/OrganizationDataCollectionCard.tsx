'use client';

import { useId, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { LoadingCard } from '@/components/LoadingCard';
import { ErrorCard } from '@/components/ErrorCard';
import { Shield } from 'lucide-react';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useUserOrganizationRole } from './OrganizationContext';
import {
  useOrganizationWithMembers,
  useUpdateOrganizationDataCollection,
} from '@/app/api/organizations/hooks';
import { useOrganizationReadOnly } from '@/lib/organizations/use-organization-read-only';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { toast } from 'sonner';

export type DataCollection = NonNullable<OrganizationSettings['data_collection']> | null;

// The default sends no preference upstream, so today it routes like `allow`. Requests can still
// deny data collection themselves under either.
// “No training” is the badge on the Providers tab. A provider without it may train on prompts or
// have an unknown policy.
const DATA_COLLECTION_OPTIONS = [
  {
    key: 'default',
    value: null,
    label: 'Kilo default',
    description: 'Currently not limited to “No training” providers',
  },
  {
    key: 'allow',
    value: 'allow',
    label: 'Allow data collection',
    description: 'Not limited to “No training” providers',
  },
  {
    key: 'deny',
    value: 'deny',
    label: 'Deny data collection',
    description: 'Only “No training” providers, except with your own provider keys',
  },
] as const satisfies readonly {
  key: string;
  value: DataCollection;
  label: string;
  description: string;
}[];

export function DataCollectionSelect({
  id,
  labelledBy,
  describedBy,
  organizationId,
  value,
  disabled,
  onUpdated,
}: {
  id: string;
  labelledBy?: string;
  describedBy?: string;
  organizationId: string;
  value: DataCollection;
  disabled: boolean;
  onUpdated?: (value: DataCollection) => void;
}) {
  const mutation = useUpdateOrganizationDataCollection();
  const current = DATA_COLLECTION_OPTIONS.find(option => option.value === value);

  const handleChange = async (key: string) => {
    const next = DATA_COLLECTION_OPTIONS.find(option => option.key === key);
    if (!next || next.value === value) return;
    try {
      await mutation.mutateAsync({ organizationId, dataCollection: next.value });
      onUpdated?.(next.value);
      toast.success('Data collection policy updated successfully');
    } catch (error: unknown) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to update data collection policy'
      );
    }
  };

  return (
    <Select
      value={current?.key}
      onValueChange={handleChange}
      disabled={disabled || mutation.isPending}
    >
      <SelectTrigger
        id={id}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        className="min-h-11 w-full"
      >
        <SelectValue>{current?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {DATA_COLLECTION_OPTIONS.map(option => (
          <SelectItem key={option.key} value={option.key} className="min-h-11">
            <div className="flex flex-col">
              <span>{option.label}</span>
              <span className="text-muted-foreground text-xs">{option.description}</span>
            </div>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

type OrganizationDataCollectionCardProps = {
  organizationId: string;
  /**
   * Server-loaded data-collection policy. `null` is a loaded "Kilo default"
   * value; only `undefined` means the server did not load it.
   */
  initialDataCollection?: DataCollection;
  /** Server-loaded read-only state; `undefined` falls back to the client query. */
  initialReadOnly?: boolean;
};

export function OrganizationDataCollectionCard({
  organizationId,
  initialDataCollection,
  initialReadOnly,
}: OrganizationDataCollectionCardProps) {
  const currentUserRole = useUserOrganizationRole();
  const hasInitialDataCollection = initialDataCollection !== undefined;
  const hasInitialReadOnly = initialReadOnly !== undefined;
  const { data: organizationData, isLoading } = useOrganizationWithMembers(organizationId, {
    enabled: !hasInitialDataCollection,
  });
  const selectId = useId();
  const clientReadOnly = useOrganizationReadOnly(organizationId, {
    enabled: !hasInitialReadOnly,
  });
  const isReadOnly = hasInitialReadOnly ? initialReadOnly : clientReadOnly;
  const [optimisticDataCollection, setOptimisticDataCollection] = useState<{
    organizationId: string;
    serverValue: DataCollection | undefined;
    value: DataCollection;
  } | null>(null);

  if (!hasInitialDataCollection && isLoading) {
    return (
      <LoadingCard
        title="Data Collection Policy"
        description="Loading data collection settings..."
        rowCount={2}
      />
    );
  }

  if (!hasInitialDataCollection && !organizationData) {
    return (
      <ErrorCard
        title="Data Collection Policy"
        description="Error loading organization data"
        error={new Error('Organization data not found')}
        onRetry={() => {}}
      />
    );
  }

  const optimistic =
    optimisticDataCollection?.organizationId === organizationId &&
    optimisticDataCollection.serverValue === initialDataCollection
      ? optimisticDataCollection
      : null;
  if (optimisticDataCollection !== null && optimistic === null) {
    setOptimisticDataCollection(null);
  }
  const dataCollection = hasInitialDataCollection
    ? optimistic !== null
      ? optimistic.value
      : initialDataCollection
    : (organizationData?.settings?.data_collection ?? null);
  const canEdit = canManageOrganization(currentUserRole) && !isReadOnly;

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Shield className="mr-2 inline h-5 w-5" />
          Data Collection Policy
        </CardTitle>
        <CardDescription>
          Control whether your organization's data can be used for model training
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor={selectId}>Current Policy</Label>
          <DataCollectionSelect
            id={selectId}
            organizationId={organizationId}
            value={dataCollection}
            disabled={!canEdit}
            onUpdated={value =>
              setOptimisticDataCollection({
                organizationId,
                serverValue: initialDataCollection,
                value,
              })
            }
          />
        </div>

        {!canEdit && (
          <p className="text-muted-foreground text-xs">
            Only organization owners and admins can modify data collection settings.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
