'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Editor from '@monaco-editor/react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  ByokOnlyProvidersConfigSchema,
  type ByokOnlyProvidersConfig,
} from '@kilocode/db/schema-types';
import { EMPTY_BYOK_ONLY_PROVIDERS_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { deepStrict } from '@/lib/zod/deep-strict';
import { formatZodError } from '@/lib/zod/format-zod-error';

const StrictByokOnlyProvidersConfigSchema = deepStrict(ByokOnlyProvidersConfigSchema);

function toJson(config: ByokOnlyProvidersConfig): string {
  return JSON.stringify(config, null, 2);
}

function parseConfig(json: string): { config: ByokOnlyProvidersConfig } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { error: 'Invalid JSON syntax' };
  }
  const strict = StrictByokOnlyProvidersConfigSchema.safeParse(raw);
  if (!strict.success) return { error: formatZodError(strict.error) };
  const result = ByokOnlyProvidersConfigSchema.safeParse(raw);
  if (!result.success) return { error: formatZodError(result.error) };
  return { config: result.data };
}

function CodeList({ values }: { values: string[] }) {
  return (
    <>
      {values.map((value, index) => (
        <span key={value}>
          {index > 0 && ', '}
          <code>{value}</code>
        </span>
      ))}
    </>
  );
}

function RulesCard({ json, source }: { json: string; source: 'stored' | 'none' | 'unsaved' }) {
  const parsed = useMemo(() => parseConfig(json), [json]);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Current rules</CardTitle>
          <Badge variant={source === 'unsaved' ? 'beta' : 'secondary'}>
            {source === 'stored' && 'Stored configuration'}
            {source === 'none' && 'No configuration'}
            {source === 'unsaved' && 'Unsaved changes'}
          </Badge>
        </div>
        <CardDescription>
          Every rule that matches a model applies, and their providers are combined.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {'error' in parsed ? (
          <p className="text-muted-foreground text-sm">Fix the JSON to see the rules.</p>
        ) : parsed.config.rules.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No rules. Kilo routes every model to every provider.
          </p>
        ) : (
          <ol className="flex flex-col gap-3">
            {parsed.config.rules.map((rule, index) => (
              <li key={index} className="flex flex-col gap-1 rounded-md border p-3 text-sm">
                <div>
                  Models containing <CodeList values={rule.includes} />
                  {rule.excludes && rule.excludes.length > 0 && (
                    <>
                      {' '}
                      but not <CodeList values={rule.excludes} />
                    </>
                  )}
                </div>
                <div>
                  Not routed to <CodeList values={rule.providers} />
                </div>
                <div className="text-muted-foreground">
                  {rule.includePaidEnterprise
                    ? 'Applies to every caller, including paid enterprise organizations.'
                    : 'Applies to every caller except paid enterprise organizations.'}
                </div>
                {rule.note && (
                  <p className="text-muted-foreground whitespace-pre-wrap wrap-anywhere">
                    Note: {rule.note}
                  </p>
                )}
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

export function ByokOnlyProvidersContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery(trpc.admin.byokOnlyProviders.get.queryOptions());

  const [json, setJson] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  useEffect(() => {
    if (data) {
      setJson(toJson(data.config ?? EMPTY_BYOK_ONLY_PROVIDERS_CONFIG));
      setValidationError(null);
      setHasChanges(false);
    }
  }, [data]);

  const mutation = useMutation(
    trpc.admin.byokOnlyProviders.set.mutationOptions({
      onSuccess: result => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.byokOnlyProviders.get.queryKey(),
        });
        toast.success(
          result.config
            ? 'BYOK-only providers configuration saved'
            : 'BYOK-only providers configuration cleared'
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
          <CardTitle>BYOK-only providers</CardTitle>
          <CardDescription>
            We usually list providers whose anti-abuse requirements we can’t meet. To use matching
            chat models through these providers, users and organizations need their own keys instead
            of Kilo credits.
          </CardDescription>
          <CardDescription>
            A model ID must contain a value from <code>includes</code> and none from{' '}
            <code>excludes</code>. Use OpenRouter provider IDs like <code>amazon-bedrock</code> in{' '}
            <code>providers</code>. Set <code>includePaidEnterprise</code> to <code>false</code> to
            exempt paid enterprise organizations. Add an optional <code>note</code> to explain why a
            rule exists. Changes take about a minute.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!hasStoredConfig && (
            <p className="text-muted-foreground text-sm">
              No configuration stored. Kilo routes every model to every provider.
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
                ariaLabel: 'BYOK-only providers configuration JSON',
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

      <RulesCard
        json={json}
        source={hasChanges ? 'unsaved' : hasStoredConfig ? 'stored' : 'none'}
      />
    </div>
  );
}
