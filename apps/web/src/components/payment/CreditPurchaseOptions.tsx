'use client';

import type { FormEvent, KeyboardEvent } from 'react';
import { useCallback, useRef, useState } from 'react';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  MAXIMUM_TOP_UP_AMOUNT,
  MINIMUM_TOP_UP_AMOUNT,
  FIRST_TOPUP_BONUS_AMOUNT,
  PROMO_CREDIT_EXPIRY_HRS,
} from '@kilocode/web-shared/lib/constants';
import { formatDollars } from '@/lib/utils';
import { FirstTopupBonusPromo } from './FirstTopupBonusPromo';
import { AlertTriangle, Coins } from 'lucide-react';
import Link from 'next/link';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { CreditExpiryNotice } from './CreditExpiryNotice';

/**
 * NOTE: Crypto payment support (Coinbase Commerce) was removed in January 2026.
 * This component now only supports Stripe payments.
 */
type CreditPurchaseOptionsProps = {
  amounts?: number[];
  organizationId?: string;
  isFirstPurchase?: boolean;
  // Deprecated, use isFirstPurchase instead
  showOrganizationWarning?: boolean;
  redirectUrl?: string;
  showExpiryNotice?: boolean;
  purchaseActionVariant?: 'primary' | 'secondary';
};

const OrgPurchasWarning = () => {
  return (
    <div className="bg-surface-inset flex items-start gap-2 rounded-md p-3">
      <AlertTriangle className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
      <div className="text-muted-foreground text-xs">
        Personal credits are for your account only. Need organization credits?{' '}
        <Link className="text-link hover:text-link-hover hover:underline" href="/organizations">
          Buy here
        </Link>
      </div>
    </div>
  );
};

const DEFAULT_AMOUNTS = [20, 50, 100];
const FIRST_TOPUP_AMOUNTS = [10, 20, 100];
export const DEFAULT_ORG_AMOUNTS = [100, 500, 1000];

export default function CreditPurchaseOptions({
  amounts = DEFAULT_AMOUNTS,
  isFirstPurchase,
  organizationId,
  redirectUrl,
  showOrganizationWarning = false,
  showExpiryNotice = true,
  purchaseActionVariant = 'primary',
}: CreditPurchaseOptionsProps) {
  // Use hasNoTopups if provided, otherwise fall back to isFirstPurchase for backward compatibility
  const showFirstPurchasePromo = isFirstPurchase && FIRST_TOPUP_BONUS_AMOUNT > 0;
  const purchaseAmounts = showFirstPurchasePromo ? FIRST_TOPUP_AMOUNTS : amounts;
  const [submitting, setSubmitting] = useState(false);
  const [customAmount, setCustomAmount] = useState('');
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [customAmountError, setCustomAmountError] = useState('');
  const [showValidationError, setShowValidationError] = useState(false);
  const [selectedAmount, setSelectedAmount] = useState<number | null>(null);
  const amountRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const effectiveSelectedAmount =
    selectedAmount !== null && purchaseAmounts.includes(selectedAmount)
      ? selectedAmount
      : (purchaseAmounts[0] ?? DEFAULT_AMOUNTS[0]);

  const handleAmountKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % purchaseAmounts.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + purchaseAmounts.length) % purchaseAmounts.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = purchaseAmounts.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    setSelectedAmount(purchaseAmounts[nextIndex]);
    amountRefs.current[nextIndex]?.focus();
  };

  const validateCustomAmount = (value: string) => {
    if (!value.trim()) {
      return 'Please enter an amount';
    }

    const amount = parseFloat(value);
    if (isNaN(amount)) {
      return 'Please enter a valid number';
    }

    if (amount < MINIMUM_TOP_UP_AMOUNT) {
      return `Minimum amount is ${formatDollars(MINIMUM_TOP_UP_AMOUNT)}`;
    }

    if (amount > MAXIMUM_TOP_UP_AMOUNT) {
      return `Maximum amount is ${formatDollars(MAXIMUM_TOP_UP_AMOUNT)}`;
    }

    // Check for decimal places beyond cents
    if (Math.round(amount * 100) !== amount * 100) {
      return 'Please enter a valid dollar amount (maximum 2 decimal places)';
    }

    return '';
  };

  const buildTopupUrl = useCallback(
    (amount: number | string) => {
      const params = new URLSearchParams({
        amount: amount.toString(),
      });

      if (organizationId) {
        params.set('organization-id', organizationId);
      }
      if (redirectUrl) {
        params.set('redirect', redirectUrl);
      }

      return `/payments/topup?${params.toString()}`;
    },
    [organizationId, redirectUrl]
  );

  const handleCustomAmountSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const error = validateCustomAmount(customAmount);
    if (error) {
      setCustomAmountError(error);
      setShowValidationError(true);
      return;
    }

    setSubmitting(true);
    setIsDialogOpen(false);

    const form = event.currentTarget as HTMLFormElement;
    form.submit();
  };

  const handleCustomAmountChange = (value: string) => {
    setCustomAmount(value);

    // Clear validation error when user starts typing
    if (showValidationError) {
      setShowValidationError(false);
      setCustomAmountError('');
    }
  };

  const cardTitle = showOrganizationWarning ? 'Buy personal credits' : 'Buy credits';

  return (
    <Card className="w-full rounded-xl">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2">
          <Coins className="h-5 w-5" />
          {cardTitle}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {showFirstPurchasePromo && (
          <div className="mb-4">
            <FirstTopupBonusPromo />
          </div>
        )}

        {showOrganizationWarning && (
          <div className="mb-4">
            <OrgPurchasWarning />
          </div>
        )}

        <div className="flex flex-col gap-4">
          {showExpiryNotice && <CreditExpiryNotice />}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div
              role="radiogroup"
              aria-label="Credit amount"
              className="col-span-2 grid grid-cols-3 gap-2 sm:col-span-3 sm:gap-3"
            >
              {purchaseAmounts.map((amount, index) => {
                const isSelected = effectiveSelectedAmount === amount;
                return (
                  <button
                    key={amount}
                    ref={element => {
                      amountRefs.current[index] = element;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    disabled={submitting}
                    onClick={() => setSelectedAmount(amount)}
                    onKeyDown={event => handleAmountKeyDown(event, index)}
                    className={`type-label flex min-h-control-touch cursor-pointer flex-col items-center justify-center gap-1 rounded-md border px-3 py-2 transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 ${
                      isSelected
                        ? 'border-border-strong bg-surface-selected text-foreground'
                        : 'border-border bg-surface-inset text-foreground hover:bg-surface-hover'
                    }`}
                  >
                    <span className="font-mono text-base tabular-nums">${amount}</span>
                    {showFirstPurchasePromo && (
                      <span className="text-muted-foreground text-xs">
                        +${FIRST_TOPUP_BONUS_AMOUNT} bonus
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
              <DialogTrigger asChild>
                <Button
                  variant="outline"
                  className="type-label col-span-2 min-h-control-touch w-full sm:col-span-1"
                  disabled={submitting}
                >
                  <span>Custom amount</span>
                </Button>
              </DialogTrigger>
              <DialogContent className="sm:max-w-[425px]">
                <DialogHeader>
                  <DialogTitle>Custom credit amount</DialogTitle>
                  <DialogDescription>
                    Enter the amount of credits you want to purchase.
                    {showFirstPurchasePromo && (
                      <>
                        <span className="mt-2 block font-semibold">
                          You&apos;ll receive an extra ${FIRST_TOPUP_BONUS_AMOUNT} on your first
                          purchase.
                        </span>
                        <p className="text-muted-foreground mt-1 text-xs">
                          Free promotional credits expire in{' '}
                          {Math.ceil(PROMO_CREDIT_EXPIRY_HRS / 24)} days.
                        </p>
                      </>
                    )}
                  </DialogDescription>
                </DialogHeader>
                {showExpiryNotice && <CreditExpiryNotice />}
                <form
                  onSubmit={handleCustomAmountSubmit}
                  action={buildTopupUrl(customAmount)}
                  method="post"
                >
                  <div className="grid gap-4 py-4">
                    <div>
                      <div className="grid grid-cols-4 items-center gap-4">
                        <label htmlFor="amount" className="text-right whitespace-nowrap">
                          Amount ($)
                        </label>
                        <div className="col-span-3">
                          <Input
                            id="amount"
                            type="number"
                            value={customAmount}
                            onChange={e => handleCustomAmountChange(e.target.value)}
                            placeholder="Enter amount"
                            className="col-span-3"
                          />
                          {showValidationError && customAmountError && (
                            <p className="text-destructive mt-1 text-sm">{customAmountError}</p>
                          )}
                        </div>
                      </div>
                      <p className="text-muted-foreground mt-2 min-h-[20px] text-sm">
                        {customAmount &&
                        !showValidationError &&
                        showFirstPurchasePromo &&
                        !isNaN(parseFloat(customAmount)) &&
                        parseFloat(customAmount) >= MINIMUM_TOP_UP_AMOUNT ? (
                          <span className="text-status-success font-medium">
                            You&apos;ll receive $
                            {Math.floor(parseFloat(customAmount)) + FIRST_TOPUP_BONUS_AMOUNT} in
                            total credits
                          </span>
                        ) : (
                          `Minimum amount is ${formatDollars(MINIMUM_TOP_UP_AMOUNT)}`
                        )}
                      </p>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button
                      type="submit"
                      variant={purchaseActionVariant}
                      className="min-h-control-touch"
                      disabled={submitting || !customAmount.trim()}
                    >
                      Buy credits
                    </Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
          </div>

          <form
            action={buildTopupUrl(effectiveSelectedAmount)}
            method="post"
            onSubmit={() => setSubmitting(true)}
            className="flex flex-col gap-2"
          >
            <Button
              type="submit"
              variant={purchaseActionVariant}
              className="min-h-control-touch w-full sm:w-auto"
              disabled={submitting}
            >
              Buy ${effectiveSelectedAmount} in credits
            </Button>
            {showFirstPurchasePromo && (
              <p className="text-muted-foreground text-xs">
                Includes ${FIRST_TOPUP_BONUS_AMOUNT} bonus credits on your first top-up.
              </p>
            )}
          </form>
        </div>
      </CardContent>
    </Card>
  );
}
