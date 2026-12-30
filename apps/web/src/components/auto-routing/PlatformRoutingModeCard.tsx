'use client';

import { AutoRoutingModeSchema, type AutoRoutingMode } from '@kilocode/auto-routing-contracts';
import { Route } from 'lucide-react';
import React, { useId } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { MODE_OPTIONS } from './custom-router-display';

export type RoutingModeSelection = AutoRoutingMode | 'inherit';

type Props = {
  organizationId?: string;
  cardId?: string;
  selectedMode: RoutingModeSelection;
  savedMode: RoutingModeSelection;
  defaultMode?: AutoRoutingMode;
  onModeChange: (mode: RoutingModeSelection) => void;
  onSave: () => void;
  readonly?: boolean;
  saving?: boolean;
  loading?: boolean;
  available?: boolean;
  loadError?: string;
  onRetryLoad?: () => void;
  saveError?: string;
};

export function PlatformRoutingModeCard({
  organizationId,
  cardId,
  selectedMode,
  savedMode,
  defaultMode,
  onModeChange,
  onSave,
  readonly = false,
  saving = false,
  loading = false,
  available = true,
  loadError,
  onRetryLoad,
  saveError,
}: Props) {
  const id = useId();
  const inheritLabel = organizationId ? 'No organization override' : 'Use default setting';
  const modeDescription =
    selectedMode === 'inherit'
      ? organizationId
        ? "Uses each member's personal mode, or the default if they have not set one."
        : `Uses the default: ${MODE_OPTIONS.find(option => option.value === defaultMode)?.label ?? 'Best accuracy per dollar'}.`
      : selectedMode === 'best_accuracy'
        ? 'Picks the most accurate model.'
        : selectedMode === 'cheapest'
          ? 'Picks the cheapest model that meets the accuracy threshold.'
          : 'Picks the best accuracy per dollar among models that meet the accuracy threshold.';

  return (
    <Card
      className="w-full"
      id={cardId ?? `platform-routing-mode-${organizationId ? 'org' : 'user'}`}
    >
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Route className="size-5" aria-hidden />
          Platform routing mode
        </CardTitle>
        <CardDescription>
          Choose how Efficient and Frontier pick a model for each request. Custom routers have their
          own mode.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div aria-busy="true" aria-label="Loading platform routing mode">
            <Skeleton className="h-11 w-full sm:max-w-sm" />
          </div>
        ) : available ? (
          <>
            <div className="max-w-sm space-y-2">
              <Label htmlFor={id}>Routing mode</Label>
              <Select
                value={selectedMode}
                disabled={readonly || saving}
                onValueChange={value => {
                  onModeChange(value === 'inherit' ? value : AutoRoutingModeSchema.parse(value));
                }}
              >
                <SelectTrigger id={id} aria-describedby={`${id}-help`} className="min-h-11 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="inherit" className="min-h-11">
                    {inheritLabel}
                  </SelectItem>
                  {MODE_OPTIONS.map(option => (
                    <SelectItem key={option.value} value={option.value} className="min-h-11">
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id={`${id}-help`} className="text-muted-foreground text-sm">
                {modeDescription}
              </p>
            </div>
            <p className="text-muted-foreground text-sm">
              {organizationId
                ? 'An organization mode overrides personal modes for organization requests.'
                : 'An organization mode takes precedence when you make organization requests.'}
            </p>
            {readonly ? (
              <p className="text-muted-foreground text-sm">
                Only organization owners, admins, and billing managers can change this mode.
              </p>
            ) : (
              <Button
                type="button"
                className="min-h-11"
                disabled={saving || selectedMode === savedMode}
                onClick={onSave}
              >
                {saving ? 'Saving…' : 'Save mode'}
              </Button>
            )}
          </>
        ) : null}
        {loadError ? (
          <Alert variant="destructive">
            <AlertTitle>Could not load platform routing mode</AlertTitle>
            <AlertDescription>
              <p>{loadError}</p>
              {onRetryLoad ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  onClick={onRetryLoad}
                >
                  Try again
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {saveError ? (
          <Alert variant="destructive">
            <AlertTitle>Could not save platform routing mode</AlertTitle>
            <AlertDescription>{saveError}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
