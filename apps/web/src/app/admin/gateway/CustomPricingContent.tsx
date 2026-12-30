'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { JsonConfigEditor } from '@/app/admin/components/JsonConfigEditor';
import { CustomPricingConfigSchema } from '@kilocode/db/schema-types';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import { formatZodError } from '@/lib/zod/format-zod-error';
import {
  createJsonConfigParser,
  GatewayConfigLoadError,
  useJsonConfigDraft,
} from '@/app/admin/gateway/json-config-editor';

const parseConfig = createJsonConfigParser(CustomPricingConfigSchema);

export function CustomPricingContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery(trpc.admin.customPricing.get.queryOptions());

  const { json, hasChanges, validationError, handleChange, reset, parseForSave } =
    useJsonConfigDraft({
      saved: data?.config,
      fallback: EMPTY_CUSTOM_PRICING_CONFIG,
      parse: parseConfig,
    });

  const mutation = useMutation(
    trpc.admin.customPricing.set.mutationOptions({
      onSuccess: result => {
        queryClient.setQueryData(trpc.admin.customPricing.get.queryKey(), result);
        reset();
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.customPricing.get.queryKey(),
        });
        toast.success(result.config ? 'Custom pricing saved' : 'Custom pricing cleared');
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

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(json);
      toast.success('Copied to clipboard');
    } catch {
      toast.error('Could not copy to the clipboard');
    }
  }

  if (isLoading) {
    return <div className="text-muted-foreground py-8 text-sm">Loading...</div>;
  }

  if (error || !data) {
    return (
      <GatewayConfigLoadError
        resource="Custom pricing configuration"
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
          <CardTitle>Free and expensive models</CardTitle>
          <CardDescription>
            Choose which models are free to use and which show a high-cost warning{' '}
            <code>($$$$)</code> in the catalog. The warning doesn’t change the price and never
            appears on free models. Changes take effect within about a minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No additional free models or high-cost warnings configured.
            </p>
          )}
          <p className="text-muted-foreground text-sm">
            Enter exact model IDs in <code>free_models</code> to make additional models free or in{' '}
            <code>expensive_models</code> to show the warning. Built-in rules such as the{' '}
            <code>:free</code> suffix still apply.
          </p>
          <JsonConfigEditor
            value={json}
            onChange={handleChange}
            height="320px"
            ariaLabel="Custom pricing configuration JSON"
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
            <Button onClick={() => void handleCopy()} variant="outline" size="sm">
              Copy JSON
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
