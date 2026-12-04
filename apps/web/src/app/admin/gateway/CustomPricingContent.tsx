'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Editor from '@monaco-editor/react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CustomPricingConfigSchema, type CustomPricingConfig } from '@kilocode/db/schema-types';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import { deepStrict } from '@/lib/zod/deep-strict';
import { formatZodError } from '@/lib/zod/format-zod-error';

const StrictCustomPricingConfigSchema = deepStrict(CustomPricingConfigSchema);

function toJson(config: CustomPricingConfig): string {
  return JSON.stringify(config, null, 2);
}

function parseConfig(json: string): { config: CustomPricingConfig } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { error: 'Invalid JSON syntax' };
  }
  const strict = StrictCustomPricingConfigSchema.safeParse(raw);
  if (!strict.success) return { error: formatZodError(strict.error) };
  const result = CustomPricingConfigSchema.safeParse(raw);
  if (!result.success) return { error: formatZodError(result.error) };
  return { config: result.data };
}

export function CustomPricingContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery(trpc.admin.customPricing.get.queryOptions());

  const [json, setJson] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  useEffect(() => {
    if (data) {
      setJson(toJson(data.config ?? EMPTY_CUSTOM_PRICING_CONFIG));
      setValidationError(null);
      setHasChanges(false);
    }
  }, [data]);

  const mutation = useMutation(
    trpc.admin.customPricing.set.mutationOptions({
      onSuccess: result => {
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
    const parsed = parseConfig(json);
    if ('error' in parsed) {
      setValidationError(parsed.error);
      return;
    }
    mutation.mutate({ config: parsed.config });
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

  const hasStoredConfig = Boolean(data?.config);

  return (
    <div className="flex w-full flex-col gap-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Free and Expensive Models</CardTitle>
          <CardDescription>
            Exact model IDs in <code>free_models</code> are treated as free, in addition to the
            built-in free model ID rules such as a <code>:free</code> suffix. Kilo bills nothing for
            them. Exact model IDs in <code>expensive_models</code> get a <code>($$$$)</code> marker
            in their model list name unless they are free; their pricing is unchanged. Changes apply
            within about a minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No configuration stored. Only the built-in free model ID rules apply, and no model is
              marked expensive.
            </p>
          )}
          <div className="border-input overflow-hidden rounded-md border">
            <Editor
              height="320px"
              defaultLanguage="json"
              value={json}
              onChange={(value: string | undefined) => {
                setJson(value ?? '');
                setValidationError(null);
                setHasChanges(true);
              }}
              theme="vs-dark"
              options={{
                minimap: { enabled: false },
                fontSize: 13,
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                automaticLayout: true,
                tabSize: 2,
                formatOnPaste: true,
                ariaLabel: 'Custom pricing configuration JSON',
              }}
            />
          </div>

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
