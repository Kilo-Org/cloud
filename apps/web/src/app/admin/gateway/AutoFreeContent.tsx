'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { JsonConfigEditor } from '@/app/admin/components/JsonConfigEditor';
import { AutoFreeConfigSchema } from '@kilocode/db/schema-types';
import { AUTO_FREE_FALLBACK_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config.constants';
import { formatZodError } from '@/lib/zod/format-zod-error';
import {
  createJsonConfigParser,
  GatewayConfigLoadError,
  useJsonConfigDraft,
} from '@/app/admin/gateway/json-config-editor';

const parseConfig = createJsonConfigParser(AutoFreeConfigSchema);

export function AutoFreeContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery(
    trpc.admin.autoFreeConfig.get.queryOptions()
  );

  const { json, hasChanges, validationError, handleChange, reset, parseForSave } =
    useJsonConfigDraft({
      saved: data?.config,
      fallback: data?.fallback ?? AUTO_FREE_FALLBACK_CONFIG,
      parse: parseConfig,
    });

  const mutation = useMutation(
    trpc.admin.autoFreeConfig.set.mutationOptions({
      onSuccess: result => {
        queryClient.setQueryData(trpc.admin.autoFreeConfig.get.queryKey(), {
          config: result.config,
          fallback: data?.fallback ?? AUTO_FREE_FALLBACK_CONFIG,
        });
        reset();
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.autoFreeConfig.get.queryKey(),
        });
        toast.success(
          result.config ? 'Auto Free configuration saved' : 'Auto Free configuration cleared'
        );
      },
      onError: error => {
        toast.error(formatZodError(error));
      },
    })
  );

  function handleSave() {
    const config = parseForSave();
    if (!config) return;
    mutation.mutate({ config });
  }

  function handleClear() {
    mutation.mutate({ config: null });
  }

  if (isLoading) {
    return <div className="text-muted-foreground py-8 text-sm">Loading...</div>;
  }

  if (error || !data) {
    return (
      <GatewayConfigLoadError
        resource="Auto Free configuration"
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }

  const hasStoredConfig = Boolean(data.config);

  return (
    <div className="flex w-full flex-col gap-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Auto Free</CardTitle>
          <CardDescription>
            Choose which free models Auto Free uses and how often it selects each one. Auto Free
            skips models missing from the catalog or blocked by the organization. If no eligible
            models remain, it uses <code>openrouter/free</code>. Changes take effect within about a
            minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No configuration saved. Auto Free uses <code>openrouter/free</code>.
            </p>
          )}
          <p className="text-muted-foreground text-sm">
            List free models or public free custom LLMs. A higher <code>weight</code> makes a model
            more likely to be selected. Set it to <code>0</code> to pause the model, even for
            existing sessions.
          </p>
          <JsonConfigEditor
            value={json}
            onChange={handleChange}
            height="420px"
            ariaLabel="Auto Free configuration JSON"
          />

          {validationError && (
            <pre
              className="bg-destructive/10 text-destructive rounded-md p-3 text-sm whitespace-pre-wrap"
              role="alert"
            >
              {validationError}
            </pre>
          )}

          <div className="flex items-center gap-3">
            <Button
              onClick={handleSave}
              disabled={mutation.isPending || (!hasChanges && hasStoredConfig)}
              size="sm"
            >
              {mutation.isPending ? 'Saving...' : 'Save'}
            </Button>
            {hasStoredConfig && (
              <Button
                onClick={handleClear}
                disabled={mutation.isPending}
                variant="outline"
                size="sm"
              >
                Clear configuration
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
