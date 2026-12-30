'use client';

import {
  AutoRoutingModeResponseSchema,
  type AutoRoutingModeResponse,
} from '@kilocode/auto-routing-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useState } from 'react';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { PlatformRoutingModeCard, type RoutingModeSelection } from './PlatformRoutingModeCard';

type Props = {
  organizationId?: string;
  readonly?: boolean;
};

async function readModeResponse(response: Response): Promise<AutoRoutingModeResponse> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `Request failed (HTTP ${response.status})`
    );
  }
  const parsed = AutoRoutingModeResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error('Invalid routing mode response. Try again.');
  return parsed.data;
}

export function AutoRoutingModeCard({ organizationId, readonly = false }: Props) {
  const queryClient = useQueryClient();
  const endpoint = organizationId
    ? `/api/auto-routing/mode?${new URLSearchParams({ organizationId })}`
    : '/api/auto-routing/mode';
  const [draft, setDraft] = useState<{ endpoint: string; mode: RoutingModeSelection }>();
  const query = useQuery({
    queryKey: ['auto-routing-mode', organizationId ?? 'personal'],
    queryFn: async () => readModeResponse(await adminFetch(endpoint)),
  });
  const savedMode = query.data?.configuredMode ?? 'inherit';
  const selectedMode = draft?.endpoint === endpoint ? draft.mode : savedMode;
  const saveMutation = useMutation({
    mutationFn: async (mode: RoutingModeSelection) =>
      readModeResponse(
        await adminFetch(endpoint, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: mode === 'inherit' ? null : mode }),
        })
      ),
    onSuccess: data => {
      const ownerOrganizationId = data.ownerType === 'org' ? data.ownerId : undefined;
      queryClient.setQueryData(['auto-routing-mode', ownerOrganizationId ?? 'personal'], data);
      setDraft(undefined);
    },
  });

  return (
    <PlatformRoutingModeCard
      organizationId={organizationId}
      selectedMode={selectedMode}
      savedMode={savedMode}
      defaultMode={query.data?.defaultMode}
      onModeChange={mode => {
        setDraft({ endpoint, mode });
        saveMutation.reset();
      }}
      onSave={() => saveMutation.mutate(selectedMode)}
      readonly={readonly}
      saving={saveMutation.isPending}
      loading={query.isLoading}
      available={query.data !== undefined}
      loadError={query.isError ? query.error.message : undefined}
      onRetryLoad={() => void query.refetch()}
      saveError={
        saveMutation.isError
          ? `${saveMutation.error.message} Your changes are not saved.`
          : undefined
      }
    />
  );
}
