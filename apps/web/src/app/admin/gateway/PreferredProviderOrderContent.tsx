'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Editor from '@monaco-editor/react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  PreferredProviderOrderConfigSchema,
  type PreferredProviderOrderConfig,
  type PreferredProviderOrderRule,
} from '@kilocode/db/schema-types';
import {
  EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
  findPreferredProviderOrderRuleIndex,
} from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import { ProviderOrderRoutingDiagram } from '@/app/admin/gateway/ProviderOrderRoutingDiagram';
import { deepStrict } from '@/lib/zod/deep-strict';
import { formatZodError } from '@/lib/zod/format-zod-error';

const StrictPreferredProviderOrderConfigSchema = deepStrict(PreferredProviderOrderConfigSchema);

function toJson(config: PreferredProviderOrderConfig): string {
  return JSON.stringify(config, null, 2);
}

function parseConfig(json: string): { config: PreferredProviderOrderConfig } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { error: 'Invalid JSON syntax' };
  }
  const strict = StrictPreferredProviderOrderConfigSchema.safeParse(raw);
  if (!strict.success) return { error: formatZodError(strict.error) };
  const result = PreferredProviderOrderConfigSchema.safeParse(raw);
  if (!result.success) return { error: formatZodError(result.error) };
  return { config: result.data };
}

function PreviewResult({ rule }: { rule: PreferredProviderOrderRule | undefined }) {
  if (!rule) {
    return <>No preferred provider order; the gateway leaves provider selection to upstream.</>;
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
          <CardTitle>Current routing</CardTitle>
          <Badge variant={source === 'unsaved' ? 'beta' : 'secondary'}>
            {source === 'stored' && 'Stored configuration'}
            {source === 'none' && 'No configuration'}
            {source === 'unsaved' && 'Unsaved changes'}
          </Badge>
        </div>
        <CardDescription>
          The first rule whose substrings match the requested model ID sets the provider order.
          Enter a model ID to highlight the rule it matches.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <label htmlFor="provider-order-preview" className="text-sm font-medium">
            Preview a model ID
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
  const { data, isLoading } = useQuery(trpc.admin.preferredProviderOrder.get.queryOptions());

  const [json, setJson] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  useEffect(() => {
    if (data) {
      setJson(toJson(data.config ?? EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG));
      setValidationError(null);
      setHasChanges(false);
    }
  }, [data]);

  const mutation = useMutation(
    trpc.admin.preferredProviderOrder.set.mutationOptions({
      onSuccess: result => {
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

  if (isLoading) {
    return <div className="text-muted-foreground py-8 text-sm">Loading...</div>;
  }

  const hasStoredConfig = Boolean(data?.config);

  return (
    <div className="grid w-full gap-6 xl:grid-cols-2 xl:items-start">
      <Card>
        <CardHeader>
          <CardTitle>Provider Order</CardTitle>
          <CardDescription>
            Sets <code>provider.order</code> on non-BYOK OpenRouter and Vercel requests that do not
            send one. A rule matches when the model ID contains any <code>includes</code> substring
            and no <code>excludes</code> substring; the first match wins. Its first provider also
            sets the catalog price. Use OpenRouter provider slugs, optionally with an endpoint
            variant such as <code>minimax/fp8</code>. Add an optional <code>note</code> to explain
            why a rule exists. Changes apply within about a minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No configuration stored. The gateway sets no provider order.
            </p>
          )}
          <div className="border-input overflow-hidden rounded-md border">
            <Editor
              height="560px"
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
                ariaLabel: 'Preferred provider order configuration JSON',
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
