'use client';

import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Settings, Lock } from 'lucide-react';
import type { ProviderModelCount } from '@/lib/organizations/providers-and-models-summary';

interface CondensedProviderAndModelsListProps {
  providers: ReadonlyArray<ProviderModelCount>;
  defaultModel?: string;
  onDefaultModelClick: () => void;
  readonly?: boolean;
}

export function CondensedProviderAndModelsList({
  providers,
  defaultModel,
  onDefaultModelClick,
  readonly = false,
}: CondensedProviderAndModelsListProps) {
  const providersWithSelections = useMemo(() => {
    return providers
      .filter(provider => provider.modelCount > 0)
      .map(provider => ({
        slug: provider.slug,
        displayName: provider.displayName || provider.slug,
        modelCount: provider.modelCount,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [providers]);

  const visibleProviders = providersWithSelections.slice(0, 4);
  const remainingCount = providersWithSelections.length - visibleProviders.length;

  return (
    <div className="space-y-2">
      {/* Default model row */}
      {defaultModel ? (
        readonly ? (
          <div className="bg-muted/25 mb-6 flex items-center justify-between rounded-md border border-gray-500 px-3 py-2">
            <span className="mr-3 flex-1 truncate text-sm font-bold">{defaultModel}</span>
            <Badge variant="secondary" className="flex-shrink-0 text-xs">
              Default model
            </Badge>
          </div>
        ) : (
          <div
            onClick={onDefaultModelClick}
            className="bg-muted/25 hover:bg-muted/30 mb-6 flex cursor-pointer items-center justify-between rounded-md border px-3 py-2 transition-all hover:border-primary"
          >
            <span className="mr-3 flex-1 truncate text-sm font-bold">{defaultModel}</span>
            <Badge variant="secondary" className="flex-shrink-0 text-xs">
              Default model
            </Badge>
          </div>
        )
      ) : readonly ? (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="group bg-muted/10 border-muted-foreground/30 hover:border-muted-foreground/50 hover:bg-muted/20 mb-6 flex cursor-not-allowed items-center justify-between rounded-md border-2 border-dashed px-3 py-2 opacity-60 transition-all duration-200">
                <span className="text-muted-foreground mr-3 flex-1 truncate text-sm font-medium">
                  Set default model
                </span>
                <Lock className="text-muted-foreground h-4 w-4" />
              </div>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              <p>
                You don't have permission to change the default model. Contact your organization
                owner to update this setting.
              </p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : (
        <div
          onClick={onDefaultModelClick}
          className="group bg-muted/10 border-muted-foreground/30 hover:border-muted-foreground/50 hover:bg-muted/20 mb-6 flex cursor-pointer items-center justify-between rounded-md border-2 border-dashed px-3 py-2 transition-all duration-200"
        >
          <span className="text-muted-foreground group-hover:text-foreground mr-3 flex-1 truncate text-sm font-medium transition-colors">
            Set default model
          </span>
          <Settings className="text-muted-foreground group-hover:text-foreground h-4 w-4 transition-colors" />
        </div>
      )}

      {visibleProviders.map(provider => (
        <div key={provider.slug} className="flex items-center justify-between border-b px-3 py-2">
          <span className="mr-3 flex-1 truncate text-sm font-medium">{provider.displayName}</span>
          <Badge variant="secondary" className="flex-shrink-0 text-xs">
            {provider.modelCount} {provider.modelCount === 1 ? 'model' : 'models'}
          </Badge>
        </div>
      ))}

      {remainingCount > 0 && (
        <p className="text-muted-foreground px-3 pt-1 text-xs">
          And {remainingCount} more {remainingCount === 1 ? 'provider' : 'providers'}
        </p>
      )}
    </div>
  );
}
