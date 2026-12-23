'use client';

import type { AutoRoutingClassifierModelResponse } from '@kilocode/auto-routing-contracts';
import { useMutation } from '@tanstack/react-query';
import { Save } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { pinnedModelFor } from './BenchmarksSection';

type Regional = NonNullable<AutoRoutingClassifierModelResponse['regional']>;

function statusText({ model, keyConfigured }: Regional): string {
  if (keyConfigured === false) return 'Off: the Worker has no Vercel AI Gateway key.';
  if (keyConfigured === null) return 'Unknown: the Worker could not read its secrets.';
  if (model === null) return 'Not set: only regions that serve the effective model are classified.';
  return 'On';
}

export function RegionalClassifierCard({
  regional,
  models,
  isLoading,
  error,
  save,
}: {
  regional: Regional;
  models: ModelOption[];
  isLoading: boolean;
  error: string | undefined;
  save: (model: string | null) => Promise<unknown>;
}) {
  const current = regional.model;
  const [selected, setSelected] = useState(current ?? '');
  useEffect(() => setSelected(current ?? ''), [current]);
  const mutation = useMutation({
    mutationFn: save,
    onSuccess: (_data, model) =>
      toast.success(model === null ? 'Regional classifier cleared' : 'Regional classifier saved'),
    onError: cause =>
      toast.error(cause instanceof Error ? cause.message : 'Failed to update regional classifier'),
  });

  return (
    <Card className="rounded-lg">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-base">Regional classifier</CardTitle>
        <p className="text-muted-foreground text-sm">
          Used when an organization&apos;s inference region does not serve the effective model. Pick
          a model the Vercel AI Gateway serves in those regions.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 p-4 pt-0">
        <p className="text-sm">{statusText(regional)}</p>
        <div className="grid gap-4 lg:grid-cols-[1fr_auto_auto] lg:items-end">
          <ModelCombobox
            id="regional-classifier-model"
            label="Model"
            models={models}
            value={selected}
            onValueChange={setSelected}
            pinnedModel={
              current && !models.some(option => option.id === current)
                ? pinnedModelFor(current)
                : undefined
            }
            isLoading={isLoading}
            error={error}
            placeholder="Select regional classifier"
            className="w-full"
          />
          <Button
            type="button"
            onClick={() => mutation.mutate(selected)}
            disabled={selected === '' || selected === current || mutation.isPending}
            className="w-full lg:w-auto"
          >
            <Save className="size-4" />
            Save
          </Button>
          {current !== null ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => mutation.mutate(null)}
              disabled={mutation.isPending}
              className="text-destructive hover:text-destructive w-full lg:w-auto"
            >
              Clear
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
