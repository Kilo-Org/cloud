'use client';

import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Zap } from 'lucide-react';
import React, { useId, useMemo, useState } from 'react';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { useTRPC } from '@/lib/trpc/utils';

type Props = {
  organizationId?: string;
  readonly?: boolean;
};

const DEFAULT_OPTION: ModelOption = { id: 'default', name: 'Default', showGatewayMetadata: false };

export function AutoSmallModelCard({ organizationId, readonly = false }: Props) {
  const id = useId();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<{ organizationId?: string; value: string }>();
  const input = { organizationId };
  const query = useQuery(trpc.autoRouting.getSmallModel.queryOptions(input));
  const modelsQuery = useModelSelectorList(organizationId);

  const savedValue = query.data?.model ?? DEFAULT_OPTION.id;
  const selectedValue = draft && draft.organizationId === organizationId ? draft.value : savedValue;
  const catalog = modelsQuery.data?.data;
  const isUnlisted =
    selectedValue !== DEFAULT_OPTION.id &&
    catalog !== undefined &&
    !catalog.some(model => model.id === selectedValue);
  // After a failed refresh the list is stale, so it does not prove the model is gone.
  const isUnavailable = isUnlisted && !modelsQuery.error;

  const modelOptions = useMemo<ModelOption[]>(() => {
    const options: ModelOption[] = (catalog ?? [])
      .filter(model => !isVirtualAutoModelId(model.id))
      .map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
      }));
    // Keep a saved model visible after it leaves the catalog, so the owner can see what to replace.
    return isUnlisted
      ? [
          {
            id: selectedValue,
            name: selectedValue,
            unavailable: isUnavailable,
            showGatewayMetadata: false,
          },
          ...options,
        ]
      : options;
  }, [catalog, isUnlisted, isUnavailable, selectedValue]);

  const saveMutation = useMutation(
    trpc.autoRouting.setSmallModel.mutationOptions({
      onSuccess: (data, variables) => {
        queryClient.setQueryData(
          trpc.autoRouting.getSmallModel.queryKey({ organizationId: variables.organizationId }),
          data
        );
        setDraft(undefined);
        // The catalog advertises the model that Auto Small uses.
        void queryClient.invalidateQueries(trpc.models.selectorList.pathFilter());
      },
    })
  );

  const helperText =
    selectedValue !== DEFAULT_OPTION.id
      ? 'Requests fail if this model is blocked, unavailable, or needs credits you do not have.'
      : organizationId
        ? "Uses each member's personal model, then Kilo's default."
        : 'Kilo chooses the model.';

  return (
    <Card className="w-full" id={`auto-small-model-${organizationId ? 'org' : 'user'}`}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Zap className="size-5" aria-hidden />
          Auto Small model
        </CardTitle>
        <CardDescription>
          Kilo uses Auto Small for lightweight work such as session titles and summaries. Keep the
          default or choose one model for all of it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {query.isLoading ? (
          <div aria-busy="true" aria-label="Loading Auto Small model">
            <Skeleton className="h-11 w-full sm:max-w-sm" />
          </div>
        ) : query.data ? (
          <>
            <div className="max-w-sm">
              <ModelCombobox
                id={id}
                label="Model"
                helperText={helperText}
                models={modelOptions}
                pinnedModel={DEFAULT_OPTION}
                value={selectedValue}
                onValueChange={value => {
                  setDraft({ organizationId, value });
                  saveMutation.reset();
                }}
                isLoading={modelsQuery.isLoading}
                error={
                  modelsQuery.error && !catalog
                    ? 'Could not load models. Reload the page.'
                    : undefined
                }
                disabled={readonly || saveMutation.isPending}
                className="min-h-11"
              />
            </div>
            {isUnavailable ? (
              <Alert variant="warning">
                <AlertTitle>This model is not available</AlertTitle>
                <AlertDescription>
                  Auto Small requests fail until you choose another model or the default.
                </AlertDescription>
              </Alert>
            ) : null}
            <p className="text-muted-foreground text-sm">
              {organizationId
                ? 'An organization model overrides personal models for organization requests.'
                : 'An organization model takes precedence when you make organization requests.'}
            </p>
            {readonly ? (
              <p className="text-muted-foreground text-sm">
                Only organization owners, admins, and billing managers can change this model.
              </p>
            ) : (
              <Button
                type="button"
                className="min-h-11"
                disabled={saveMutation.isPending || selectedValue === savedValue}
                onClick={() =>
                  saveMutation.mutate({
                    organizationId,
                    model: selectedValue === DEFAULT_OPTION.id ? null : selectedValue,
                  })
                }
              >
                {saveMutation.isPending ? 'Saving…' : 'Save model'}
              </Button>
            )}
          </>
        ) : null}
        {query.isError ? (
          <Alert variant="destructive">
            <AlertTitle>Could not load the Auto Small model</AlertTitle>
            <AlertDescription>
              <p>{query.error.message}</p>
              <Button
                type="button"
                variant="secondary"
                className="min-h-11"
                onClick={() => void query.refetch()}
              >
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {saveMutation.isError ? (
          <Alert variant="destructive">
            <AlertTitle>Could not save the Auto Small model</AlertTitle>
            <AlertDescription>
              {saveMutation.error.message} Your changes are not saved.
            </AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
