'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { LockableContainer } from '../LockableContainer';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { OrganizationMemberResponse } from '@kilocode/web-shared/lib/organizations/organization-types';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useUpdateMemberSpendLimits } from '@/app/api/organizations/hooks';

const MAX_DAILY_LIMIT_USD = 2_000;
const MAX_MONTHLY_LIMIT_USD = 100_000;

type EditMemberSpendLimitsDialogProps = {
  onClose: () => void;
  organizationId: string;
  member: Extract<OrganizationMemberResponse, { status: 'active' }>;
  allowMonthlyLimit: boolean;
};

function parseLimit(value: string, savedLimit: number | null, max: number) {
  const trimmed = value.trim();
  if (trimmed === '') return { value: null, valid: true };

  const parsed = Number(trimmed);
  // Previously saved limits can have sub-cent precision. Leave those intact unless edited.
  const valid =
    trimmed === savedLimit?.toString() ||
    (/^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(trimmed) && parsed <= max);
  return { value: parsed, valid };
}

type LimitInputProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  valid: boolean;
  disabled: boolean;
};

function LimitInput({ label, value, onChange, max, valid, disabled }: LimitInputProps) {
  const id = useId();
  const helpId = `${id}-help`;

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <span
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
        >
          $
        </span>
        <Input
          id={id}
          inputMode="decimal"
          placeholder="Unlimited"
          value={value}
          onChange={event => onChange(event.target.value)}
          disabled={disabled}
          aria-invalid={!valid}
          aria-describedby={helpId}
          className="pl-8 tabular-nums"
        />
      </div>
      {valid ? (
        <p id={helpId} className="text-muted-foreground text-xs">
          Maximum ${max.toLocaleString('en-US')}
        </p>
      ) : (
        <p id={helpId} role="alert" className="text-destructive text-xs">
          Enter $0 to ${max.toLocaleString('en-US')} with up to two decimal places.
        </p>
      )}
    </div>
  );
}

export function EditMemberSpendLimitsDialog({
  onClose,
  organizationId,
  member,
  allowMonthlyLimit,
}: EditMemberSpendLimitsDialogProps) {
  const [savedDaily] = useState(member.dailyUsageLimitUsd);
  const [savedMonthly] = useState(allowMonthlyLimit ? (member.monthlyUsageLimitUsd ?? null) : null);
  const [dailyInput, setDailyInput] = useState(() => savedDaily?.toString() ?? '');
  const [monthlyInput, setMonthlyInput] = useState(() => savedMonthly?.toString() ?? '');
  const updateLimits = useUpdateMemberSpendLimits();

  const daily = parseLimit(dailyInput, savedDaily, MAX_DAILY_LIMIT_USD);
  const monthly = parseLimit(monthlyInput, savedMonthly, MAX_MONTHLY_LIMIT_USD);
  const dailyChanged = daily.value !== savedDaily;
  const monthlyChanged = allowMonthlyLimit && monthly.value !== savedMonthly;
  const cannotSave =
    !daily.valid ||
    (allowMonthlyLimit && !monthly.valid) ||
    (!dailyChanged && !monthlyChanged) ||
    updateLimits.isPending;

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (cannotSave) return;

    updateLimits.mutate(
      {
        organizationId,
        memberId: member.id,
        ...(dailyChanged ? { dailyUsageLimitUsd: daily.value } : {}),
        ...(monthlyChanged ? { monthlyUsageLimitUsd: monthly.value } : {}),
      },
      {
        onSuccess: () => {
          toast.success('Member spending limits updated');
          onClose();
        },
        onError: (error: unknown) => {
          toast.error(error instanceof Error ? error.message : 'Failed to update spending limits');
        },
      }
    );
  };

  return (
    <Dialog open onOpenChange={open => !open && !updateLimits.isPending && onClose()}>
      <LockableContainer>
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[500px]"
          showCloseButton={!updateLimits.isPending}
        >
          <DialogHeader>
            <DialogTitle>
              {allowMonthlyLimit ? 'Member spending limits' : 'Daily spending limit'}
            </DialogTitle>
            <DialogDescription>{member.name || member.email}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <LimitInput
                label="Daily limit (USD)"
                value={dailyInput}
                onChange={setDailyInput}
                max={MAX_DAILY_LIMIT_USD}
                valid={daily.valid}
                disabled={updateLimits.isPending}
              />
              {allowMonthlyLimit && (
                <LimitInput
                  label="Monthly limit (USD)"
                  value={monthlyInput}
                  onChange={setMonthlyInput}
                  max={MAX_MONTHLY_LIMIT_USD}
                  valid={monthly.valid}
                  disabled={updateLimits.isPending}
                />
              )}
            </div>
            <div className="text-muted-foreground space-y-2 text-sm">
              <p>
                {allowMonthlyLimit
                  ? 'Set either or both limits. Leave a field blank for no limit in that period, or enter $0 to block requests that count toward it.'
                  : 'Leave blank for unlimited daily spending, or enter $0 to block requests that count toward the limit.'}
              </p>
              <p>
                Daily usage resets at midnight UTC.
                {allowMonthlyLimit &&
                  ' Monthly usage resets on the first of the month at midnight UTC. The first month may be partial if tracking started mid-month.'}
              </p>
              <p>
                These are best-effort guardrails. Requests can exceed a limit once started, and
                organization guardrail scans can still incur charges.
              </p>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={onClose}
                disabled={updateLimits.isPending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={cannotSave}>
                {updateLimits.isPending && <Loader2 className="size-4 animate-spin" />}
                {updateLimits.isPending ? 'Saving…' : 'Save limits'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </LockableContainer>
    </Dialog>
  );
}
