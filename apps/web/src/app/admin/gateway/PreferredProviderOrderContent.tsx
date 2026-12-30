'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { JsonConfigEditor } from '@/app/admin/components/JsonConfigEditor';
import { Input } from '@/components/ui/input';
import {
  PreferredProviderOrderConfigSchema,
  type PreferredProviderOrderRule,
} from '@kilocode/db/schema-types';
import {
  EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
  findPreferredProviderOrderRuleIndex,
} from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import { ProviderOrderRoutingDiagram } from '@/app/admin/gateway/ProviderOrderRoutingDiagram';
import { formatZodError } from '@/lib/zod/format-zod-error';
import {
  createJsonConfigParser,
  GatewayConfigLoadError,
  useJsonConfigDraft,
} from '@/app/admin/gateway/json-config-editor';

const parseConfig = createJsonConfigParser(PreferredProviderOrderConfigSchema);

function PreviewResult({ rule }: { rule: PreferredProviderOrderRule | undefined }) {
  if (!rule) {
    return <>No rule matches this model. The gateway has no provider preference.</>;
  }
  return (
    <>
      Preferred order: <code>{rule.providers.join(' → ')}</code>
      {rule.note && (
        <span className="block whitespace-pre-wrap wrap-anywhere">Note: {rule.note}</span>
      )}
    </>
  );
}

function RoutingCard({ json, source }: { json: string; source: 'stored' | 'none' | 'unsaved' }) {
  const [model, setModel] = useState('');
  const trimmed = model.trim();
  const parsed = useMemo(() => parseConfig(json), [json]);
  const matchedRuleIndex =
    trimmed && 'config' in parsed
      ? findPreferredProviderOrderRuleIndex(parsed.config, trimmed)
      : null;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Routing preview</CardTitle>
          <Badge variant={source === 'unsaved' ? 'beta' : 'secondary'}>
            {source === 'stored' && 'Stored configuration'}
            {source === 'none' && 'No configuration'}
            {source === 'unsaved' && 'Unsaved changes'}
          </Badge>
        </div>
        <CardDescription>
          Enter a model ID to see which providers the gateway will try first.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <label htmlFor="provider-order-preview" className="text-sm font-medium">
            Model ID
          </label>
          <Input
            id="provider-order-preview"
            value={model}
            onChange={event => setModel(event.target.value)}
            placeholder="anthropic/claude-sonnet-4.5"
            className="max-w-md font-mono"
          />
          {matchedRuleIndex !== null && 'config' in parsed && (
            <p className="text-muted-foreground text-sm" aria-live="polite">
              <PreviewResult rule={parsed.config.rules[matchedRuleIndex]} />
            </p>
          )}
        </div>
        {'error' in parsed ? (
          <p className="text-muted-foreground text-sm">Fix the JSON to see the routing.</p>
        ) : (
          <ProviderOrderRoutingDiagram config={parsed.config} matchedRuleIndex={matchedRuleIndex} />
        )}
      </CardContent>
    </Card>
  );
}

export function PreferredProviderOrderContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery(
    trpc.admin.preferredProviderOrder.get.queryOptions()
  );

  const { json, hasChanges, validationError, handleChange, reset, parseForSave } =
    useJsonConfigDraft({
      saved: data?.config,
      fallback: EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
      parse: parseConfig,
    });

  const mutation = useMutation(
    trpc.admin.preferredProviderOrder.set.mutationOptions({
      onSuccess: result => {
        queryClient.setQueryData(trpc.admin.preferredProviderOrder.get.queryKey(), result);
        reset();
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.preferredProviderOrder.get.queryKey(),
        });
        toast.success(
          result.config
            ? 'Provider order configuration saved'
            : 'Provider order configuration cleared'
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
        resource="Provider order configuration"
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }

  const hasStoredConfig = Boolean(data.config);

  return (
    <div className="grid w-full gap-6 xl:grid-cols-2 xl:items-start">
      <Card>
        <CardHeader>
          <CardTitle>Provider order</CardTitle>
          <CardDescription>
            Choose which providers the gateway tries first for each model. The first matching rule
            sets the default order, and the catalog shows the price of the first available provider
            in that order. Requests that use a customer’s own API key or specify a provider order
            skip these rules. Changes take effect within about a minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No rules saved. The gateway has no provider preference.
            </p>
          )}
          <JsonConfigEditor
            value={json}
            onChange={handleChange}
            height="560px"
            ariaLabel="Preferred provider order configuration JSON"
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

      <RoutingCard
        json={json}
        source={hasChanges ? 'unsaved' : hasStoredConfig ? 'stored' : 'none'}
      />
    </div>
  );
}
