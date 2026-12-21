'use client';

import {
  FIRST_TOPUP_BONUS_AMOUNT,
  PROMO_CREDIT_EXPIRY_HRS,
} from '@kilocode/web-shared/lib/constants';

export function FirstTopupBonusPromo() {
  return (
    <div className="bg-surface-inset border-border rounded-lg border p-3">
      <div className="flex items-start gap-2">
        <div className="flex-1">
          <p className="text-foreground text-sm font-semibold">
            Get ${FIRST_TOPUP_BONUS_AMOUNT} extra on your first top-up
          </p>
          <p className="text-muted-foreground mt-1 text-sm">
            Top up any amount of credits and we&apos;ll add{' '}
            <span className="text-foreground font-mono font-bold tabular-nums">
              ${FIRST_TOPUP_BONUS_AMOUNT}
            </span>{' '}
            on top of it, instantly.
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            Free promotional credits expire in {Math.ceil(PROMO_CREDIT_EXPIRY_HRS / 24)} days.
          </p>
        </div>
      </div>
    </div>
  );
}
