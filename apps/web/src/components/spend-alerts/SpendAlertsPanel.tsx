'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertCircle, ExternalLink } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { cn } from '@/lib/utils';
import {
  SPEND_ALERTS_CTA_SLOT_CLASS,
  SPEND_ALERTS_OFF_COPY,
  SPEND_ALERTS_PANEL_SLOT_CLASS,
  SPEND_ALERTS_SAVED,
  SPEND_ALERT_WINDOW_HOURS,
  WINDOW_LABELS,
  derivePanelView,
  panelControlsVisible,
  pushChannelNote,
  pushControlDisabled,
  scopeLine,
  toSaveInput,
  type SpendAlertFieldErrors,
  type SpendAlertRuleDraft,
  type SpendAlertRuleKind,
  type SpendAlertsDraft,
  type SpendAlertWindowHours,
} from './spendAlertsPanelState';

/**
 * Every state renders into this slot, and every state gets at least as much
 * room as the ready form needs at that width, so the settings arriving (or
 * failing) never moves the dashboard below.
 *
 * The ready form's height follows the card's own width, not the viewport's.
 * The card is the dashboard's content column: the app sidebar narrows it at
 * `md`, and the organization usage-details view adds a second sidebar at `lg`,
 * which squeezes the card to ~385px while the viewport is still wide enough for
 * the two-column rule fields. The rule descriptions and the channel notes then
 * wrap, and the fields themselves collapse to one column below `sm`. The
 * reserved heights per band, and the worst ready-form height each one covers,
 * live next to the class in `spendAlertsPanelState.ts`; the unit test there
 * holds the two together.
 *
 * The bands are element queries rather than media queries because the card
 * width, not the viewport, is what wraps the form: the personal spend view has
 * no organization sidebar, so the same viewport width gives a wide card there
 * and a narrow one on the organization view. The loading skeleton (717px of
 * blocks at its tallest), the ready form, and the load-error and forbidden
 * states all render into this same slot, so every phase is the floor's height
 * and nothing below moves as the settings arrive, fail or are refused. The
 * ready form's own two call-to-action branches also share a reserved height, so
 * a save that fails rather than succeeds cannot move the dashboard either.
 */
const PANEL_SLOT_CLASS = SPEND_ALERTS_PANEL_SLOT_CLASS;

/**
 * The container that {@link PANEL_SLOT_CLASS}'s element query measures. A
 * container query can only style descendants, so the Card that owns the slot
 * has to sit inside this wrapper rather than carry `@container` itself. The
 * wrapper spans the same width as the Card, so the query sees the card's width.
 */
function PanelSlot({ children }: { children: ReactNode }) {
  return <div className="@container">{children}</div>;
}

export type SpendAlertsPanelProps = {
  /** Organization scope when set; personal scope when omitted. */
  organizationId?: string;
  /**
   * Caller's role in `organizationId`. A role that cannot manage billing gets
   * no panel at all; omitted in personal scope, which the owner always manages.
   */
  callerRole?: OrganizationRole;
};

/**
 * Spend-alert settings, mounted above the usage summary of the spend views.
 * Enabling the feature, choosing which alerts fire, at which thresholds, and on
 * which channels all happen here; the mobile app's notification category is the
 * push gate and agrees with the push choices saved here.
 */
export function SpendAlertsPanel({ organizationId, callerRole }: SpendAlertsPanelProps) {
  const trpc = useTRPC();
  const fieldId = useId();
  const scopeKey = organizationId ?? '';
  const [edit, setEdit] = useState<{ scope: string; draft: SpendAlertsDraft } | null>(null);
  const queryClient = useQueryClient();
  const saveRequestId = useRef(0);

  // A non-billing caller never has settings to read: skip the query rather than
  // asking the server for an answer the panel will not render.
  const roleCanManage = callerRole === undefined || canManageOrganizationBilling(callerRole);
  const queryInput = organizationId ? { organizationId } : {};

  const query = useQuery(trpc.spendAlerts.get.queryOptions(roleCanManage ? queryInput : skipToken));

  const saveMutation = useMutation(trpc.spendAlerts.save.mutationOptions({}));

  // A local edit belongs to the scope that made it; switching scopes drops it so
  // returning to the old scope cannot restore a stale draft.
  useEffect(() => {
    setEdit(null);
  }, [scopeKey]);

  const view = derivePanelView(
    { isLoading: query.isLoading, isError: query.isError, data: query.data },
    callerRole,
    { isPending: saveMutation.isPending, isError: saveMutation.isError }
  );

  if (view.status === 'hidden') return null;

  if (view.status === 'loading') {
    return (
      <PanelSlot>
        <Card className={cn(PANEL_SLOT_CLASS)} role="status">
          <span className="sr-only">Loading spend alerts</span>
          <CardHeader>
            <CardTitle>Spend alerts</CardTitle>
            {/* The ready form puts its owner line in a `type-body` line box
                under the title, so the skeleton reserves the same box: without
                it the settings arriving drop the switch row and both rule cards
                one line + gap (27px) instead of rendering into reserved space.
                `&nbsp;` keeps the box at the line height; `aria-hidden` keeps
                the blank placeholder out of the accessibility tree. */}
            <CardDescription aria-hidden="true">&nbsp;</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-6" aria-hidden="true">
              <div className="bg-muted h-24 rounded-lg" />
              <div className="bg-muted h-[13.5rem] rounded-lg" />
              <div className="bg-muted h-[13.5rem] rounded-lg" />
              <div className="flex justify-end">
                <div className="bg-muted h-9 w-20 rounded-md" />
              </div>
            </div>
          </CardContent>
        </Card>
      </PanelSlot>
    );
  }

  if (view.status === 'load-error') {
    return (
      <PanelSlot>
        <Card className={cn(PANEL_SLOT_CLASS)}>
          <CardContent className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="text-muted-foreground size-5" />
            <p className="type-body text-muted-foreground max-w-md">{view.message}</p>
            <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      </PanelSlot>
    );
  }

  if (view.status === 'forbidden') {
    return (
      <PanelSlot>
        <Card className={cn(PANEL_SLOT_CLASS)}>
          <CardContent className="flex h-full items-center justify-center p-6 text-center">
            <p className="type-body text-muted-foreground max-w-md">{view.message}</p>
          </CardContent>
        </Card>
      </PanelSlot>
    );
  }

  // Derive untouched fields from the latest query data; only an edit made in
  // the active scope overrides the server draft.
  const activeEdit = edit !== null && edit.scope === scopeKey ? edit.draft : null;
  const currentDraft = activeEdit ?? view.draft;
  const validation = toSaveInput(currentDraft);
  const masterOff = !currentDraft.enabled;
  // Off with a saved row is not the empty state: its switch, its rules and Save
  // all stay live, so turning the feature off (or adjusting a saved limit) can
  // be persisted. The empty state reads back the unsaveable defaults, so its
  // only action is the master switch.
  const controlsVisible = panelControlsVisible(currentDraft, view.hasSettings);
  // The panel renders for both the caller's own account and an organization;
  // the owner line under the title is what tells the reader which one an alert
  // watches.
  const ownerLabel = scopeLine({
    scope: query.data?.scope,
    scopeName: query.data?.scopeName,
  });

  const updateDraft = (next: SpendAlertsDraft) => {
    // An edit invalidates a save failure the caller has not retried yet.
    saveMutation.reset();
    setEdit({ scope: scopeKey, draft: next });
  };

  const updateRule = (kind: SpendAlertRuleKind, patch: Partial<SpendAlertRuleDraft>) => {
    updateDraft({
      ...currentDraft,
      rules: currentDraft.rules.map(rule => (rule.kind === kind ? { ...rule, ...patch } : rule)),
    });
  };

  const save = () => {
    if (!validation.ok || validation.input === null) return;
    // Capture the draft this response belongs to. The response is adopted per
    // call rather than from the mutation's shared `onSuccess`, so a draft the
    // user edits (or saves again) while the request is open is never replaced
    // by the values it superseded. `updateDraft`'s `reset()` detaches the
    // observer and a second `mutate` moves it to the newer call, so the older
    // response is dropped instead of overwriting the newer draft.
    const submitted = currentDraft;
    const requestId = ++saveRequestId.current;
    saveMutation.mutate(
      organizationId ? { organizationId, ...validation.input } : validation.input,
      {
        onSuccess: saved => {
          // Ignore a superseded response: adopting its payload would overwrite
          // the cache with values older than the latest save in flight.
          if (requestId !== saveRequestId.current) return;
          toast.success(SPEND_ALERTS_SAVED);
          // The save returns the complete updated payload, including the viewer's
          // push category, so seed the active scope's cache directly instead of
          // refetching the rolling spend rollup.
          queryClient.setQueryData(trpc.spendAlerts.get.queryKey(queryInput), saved);
          setEdit(current => {
            if (current === null) return null;
            if (current.scope !== scopeKey) return current;
            return current.draft === submitted ? null : current;
          });
        },
      }
    );
  };

  return (
    <PanelSlot>
      <Card className={cn(PANEL_SLOT_CLASS)}>
        <CardHeader>
          <CardTitle>Spend alerts</CardTitle>
          {/* One line, ellipsised: a long account or organization name must not
              wrap and change the panel's reserved height. The full name stays
              available as the element's title. */}
          {ownerLabel && (
            <CardDescription className="truncate" title={ownerLabel}>
              {ownerLabel}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
            <div className="space-y-0.5">
              <Label htmlFor={`${fieldId}-enabled`} className="text-base font-semibold">
                Enable spend alerts
              </Label>
              {/* Two reserved lines: the copy must not move the rules when the
                  switch toggles. */}
              <p className="type-body text-muted-foreground min-h-10">
                {masterOff ? SPEND_ALERTS_OFF_COPY : ''}
              </p>
            </div>
            <Switch
              id={`${fieldId}-enabled`}
              checked={currentDraft.enabled}
              onCheckedChange={enabled => updateDraft({ ...currentDraft, enabled })}
            />
          </div>

          {currentDraft.rules.map(rule => (
            <RuleEditor
              key={rule.kind}
              id={`${fieldId}-${rule.kind}`}
              rule={rule}
              disabled={!controlsVisible}
              errors={validation.errors}
              pushCategoryEnabled={query.data?.pushCategoryEnabled ?? true}
              pushChannelBlocked={query.data?.pushChannelBlocked ?? false}
              onChange={patch => updateRule(rule.kind, patch)}
            />
          ))}

          {/* One call to action at a time: a failed save retries the same draft,
              otherwise Save posts it. The never-configured empty state has
              nothing to post, so both buttons are absent there and its only
              action is the switch above. Both branches sit in one wrapper whose
              reserved height is the taller save-error row, so a failed save
              cannot grow the panel and move the dashboard below. */}
          {controlsVisible && (
            <div className={SPEND_ALERTS_CTA_SLOT_CLASS}>
              {saveMutation.isError ? (
                <div className="border-destructive/40 bg-destructive/10 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
                  <p className="type-body text-destructive">{view.save.error}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={save}
                    disabled={saveMutation.isPending}
                  >
                    Retry
                  </Button>
                </div>
              ) : (
                <div className="flex justify-end">
                  <Button onClick={save} disabled={!validation.ok || saveMutation.isPending}>
                    Save
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </PanelSlot>
  );
}

type RuleEditorProps = {
  id: string;
  rule: SpendAlertRuleDraft;
  /**
   * The panel is showing the empty state, which has nothing to save: the rule
   * is shown, but not editable.
   */
  disabled: boolean;
  errors: SpendAlertFieldErrors;
  pushCategoryEnabled: boolean;
  /** The viewer has no registered device, so no push can be delivered. */
  pushChannelBlocked: boolean;
  onChange: (patch: Partial<SpendAlertRuleDraft>) => void;
};

function RuleEditor({
  id,
  rule,
  disabled,
  errors,
  pushCategoryEnabled,
  pushChannelBlocked,
  onChange,
}: RuleEditorProps) {
  const isThreshold = rule.kind === 'threshold';
  // Push with nowhere to deliver: the row disables its switch and the note is
  // that switch's explanation, so the reason is never hidden.
  const pushDisabled = pushControlDisabled(disabled, pushChannelBlocked);
  const channelNote = disabled
    ? null
    : pushChannelNote(pushCategoryEnabled, pushChannelBlocked, rule);
  // A disabled rule is not being edited, so its bounds are not the caller's
  // problem yet: only an editable, switched-on field reports what is wrong with
  // it. Switching a kind off also drops its error from `toSaveInput`, so the
  // hidden message and the enabled Save cannot disagree.
  const fieldError =
    disabled || !rule.enabled ? undefined : isThreshold ? errors.threshold : errors.multiplier;

  return (
    <div className={cn('rounded-lg border p-4', disabled && 'opacity-50')}>
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-0.5">
          <Label htmlFor={`${id}-enabled`} className="text-base font-semibold">
            {isThreshold ? 'Threshold crossing' : 'Hourly spike'}
          </Label>
          <p className="type-body text-muted-foreground">
            {isThreshold
              ? "This scope's rolling spend over the chosen window crosses your limit"
              : "This scope's hourly rate is far above its own p95 baseline"}
          </p>
        </div>
        <Switch
          id={`${id}-enabled`}
          checked={rule.enabled}
          onCheckedChange={enabled => onChange({ enabled })}
          disabled={disabled}
        />
      </div>

      <div className="mt-4 space-y-3">
        {isThreshold ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-limit`}>Limit (USD)</Label>
              <Input
                id={`${id}-limit`}
                type="number"
                inputMode="decimal"
                min={0}
                step="0.01"
                value={rule.thresholdUsd}
                onChange={event => onChange({ thresholdUsd: event.target.value })}
                disabled={disabled}
                aria-invalid={fieldError !== undefined}
                aria-describedby={fieldError ? `${id}-limit-error` : undefined}
              />
              {/* Reserved line: a field error must not move the row. */}
              <p id={`${id}-limit-error`} className="text-destructive min-h-5 text-xs">
                {fieldError}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-window`}>Window</Label>
              <Select
                value={String(rule.windowHours)}
                onValueChange={value =>
                  onChange({ windowHours: Number(value) as SpendAlertWindowHours })
                }
                disabled={disabled}
              >
                <SelectTrigger id={`${id}-window`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SPEND_ALERT_WINDOW_HOURS.map(hours => (
                    <SelectItem key={hours} value={String(hours)}>
                      {WINDOW_LABELS[hours]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-multiplier`}>Spike multiplier</Label>
            <Input
              id={`${id}-multiplier`}
              type="number"
              inputMode="decimal"
              min={1}
              max={50}
              step="0.1"
              value={rule.multiplier}
              onChange={event => onChange({ multiplier: event.target.value })}
              disabled={disabled}
              aria-invalid={fieldError !== undefined}
              aria-describedby={fieldError ? `${id}-multiplier-error` : undefined}
            />
            <p id={`${id}-multiplier-error`} className="text-destructive min-h-5 text-xs">
              {fieldError}
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex items-center gap-2">
            <Switch
              id={`${id}-email`}
              checked={rule.emailEnabled}
              onCheckedChange={emailEnabled => onChange({ emailEnabled })}
              disabled={disabled}
            />
            <Label htmlFor={`${id}-email`} className="font-normal">
              Email
            </Label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Switch
              id={`${id}-push`}
              checked={rule.pushEnabled}
              onCheckedChange={pushEnabled => onChange({ pushEnabled })}
              disabled={pushDisabled}
            />
            <Label htmlFor={`${id}-push`} className="font-normal">
              Push
            </Label>
            {channelNote && (
              <a
                href={channelNote.href}
                target="_blank"
                rel="noopener noreferrer"
                className="type-label text-muted-foreground hover:text-foreground inline-flex items-center gap-1 underline underline-offset-2"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                {channelNote.message}
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
