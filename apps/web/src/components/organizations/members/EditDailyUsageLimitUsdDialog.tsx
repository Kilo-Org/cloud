'use client';

import { useState } from 'react';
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
import { useUpdateDailyUsageLimitUsd } from '@/app/api/organizations/hooks';

const MAX_DAILY_LIMIT_USD = 2000;

type EditDailyUsageLimitUsdDialogProps = {
  onClose: () => void;
  organizationId: string;
  member: Extract<OrganizationMemberResponse, { status: 'active' }>;
};

const formatLimitValue = (limit: number | null): string => (limit !== null ? limit.toString() : '');

const formatLimitDisplay = (limit: number | null): string =>
  limit !== null ? `$${limit.toFixed(2)}` : 'Unlimited';

const parseAndValidateLimit = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return { parsed: null, isValid: true }; // Empty is valid for unlimited

  const parsed = Number(trimmed);
  const isValid = /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(trimmed) && parsed <= MAX_DAILY_LIMIT_USD;

  return { parsed: isValid ? parsed : null, isValid };
};

export function EditDailyUsageLimitUsdDialog({
  onClose,
  organizationId,
  member,
}: EditDailyUsageLimitUsdDialogProps) {
  const [limitValue, setLimitValue] = useState<string>(() =>
    formatLimitValue(member.dailyUsageLimitUsd)
  );

  const updateDailyUsageLimitUsdMutation = useUpdateDailyUsageLimitUsd();

  const { parsed: parsedLimit, isValid: isLimitValid } = parseAndValidateLimit(limitValue);
  const cannotSave =
    !isLimitValid ||
    parsedLimit === member.dailyUsageLimitUsd ||
    updateDailyUsageLimitUsdMutation.isPending;

  // Determine button text and styling based on the parsed limit
  const getButtonText = () => {
    if (isLimitValid && parsedLimit === null && member.dailyUsageLimitUsd !== null)
      return 'Remove limit';
    if (parsedLimit === 0) return 'Block paid requests';
    return 'Save limit';
  };

  const isBlockUsageButton = parsedLimit === 0;

  const handleUpdateLimit = () => {
    if (cannotSave) return;

    // If empty, send null for unlimited; otherwise send the parsed value (including 0)
    const finalLimit = parsedLimit;

    updateDailyUsageLimitUsdMutation.mutate(
      {
        organizationId,
        memberId: member.id,
        dailyUsageLimitUsd: finalLimit,
      },
      {
        onSuccess: () => {
          const message =
            finalLimit === null
              ? 'Daily usage limit removed (unlimited)'
              : finalLimit === 0
                ? 'Paid requests blocked for this member'
                : `Daily usage limit set to $${finalLimit.toFixed(2)}`;
          toast.success(message);
          onClose();
        },
        onError: (error: unknown) => {
          toast.error(
            error instanceof Error ? error.message : 'Failed to update daily usage limit'
          );
        },
      }
    );
  };

  const memberName = member.name || member.email;
  const currentLimitText = formatLimitDisplay(member.dailyUsageLimitUsd);

  return (
    <Dialog open onOpenChange={onClose}>
      <LockableContainer>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Daily spending limit</DialogTitle>
            <DialogDescription>
              <strong>{memberName}</strong> · Current limit: {currentLimitText}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="dailyLimit">Daily limit (USD)</Label>
              <div className="flex min-h-[60px] flex-col justify-start">
                <div className="relative">
                  <span className="text-muted-foreground absolute top-1/2 left-3 -translate-y-1/2">
                    $
                  </span>
                  <Input
                    id="dailyLimit"
                    inputMode="decimal"
                    placeholder="Unlimited"
                    value={limitValue}
                    onChange={e => setLimitValue(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        handleUpdateLimit();
                      }
                    }}
                    aria-invalid={!isLimitValid}
                    className="pl-8"
                  />
                </div>
                {!isLimitValid && (
                  <p role="alert" className="text-destructive mt-1 text-sm">
                    Enter $0 to ${MAX_DAILY_LIMIT_USD} with up to two decimal places.
                  </p>
                )}
                <p className="text-muted-foreground mt-1 text-xs">
                  Leave blank for unlimited spending. Maximum: $
                  {MAX_DAILY_LIMIT_USD.toLocaleString('en-US')}.
                </p>
              </div>
            </div>
            <p className="text-muted-foreground text-sm">
              New paid model requests stop when recorded spending reaches the limit. Enter $0 to
              block them now. Usage resets at midnight UTC.
            </p>
            <p className="text-muted-foreground text-sm">
              Requests in progress and organization guardrail scans can still incur charges.
            </p>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={onClose}
              disabled={updateDailyUsageLimitUsdMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={handleUpdateLimit}
              disabled={cannotSave}
              variant={isBlockUsageButton ? 'destructive' : 'default'}
            >
              {updateDailyUsageLimitUsdMutation.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              {getButtonText()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </LockableContainer>
    </Dialog>
  );
}
