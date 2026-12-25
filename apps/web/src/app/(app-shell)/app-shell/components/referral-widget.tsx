'use client';

import { AlertTriangle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';

const WIDGET_LOAD_TIMEOUT_MS = 10_000;

const WIDGET_LOAD_TIMEOUT_MESSAGE =
  'Ad blockers or network filters can block the referral widget from loading. Either allow the blocked domains or turn off the ad blocker or network filters to see the referral widget.';

/**
 * The shell's referral sharing widget. The server mints the verified access
 * token from the shell session and hands it here, so the widget needs no
 * request outside the shell and exposes no navigation or purchase surface.
 */
export function KiloPassReferralWidget({
  token,
  widgetId,
}: Readonly<{ token: string; widgetId: string }>) {
  const [hasTimedOut, setHasTimedOut] = useState(false);

  useEffect(() => {
    window.impactToken = token;
    return () => {
      delete window.impactToken;
    };
  }, [token]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setHasTimedOut(true);
    }, WIDGET_LOAD_TIMEOUT_MS);

    return () => window.clearTimeout(timeoutId);
  }, [widgetId]);

  return (
    <div className="flex flex-col gap-5">
      <div data-impact-token={token ? 'loaded' : 'missing'}>
        <impact-embed widget={widgetId} className="block min-h-52 w-full">
          {hasTimedOut ? (
            <div
              className="border-status-warning-border bg-status-warning-surface flex gap-3 rounded-lg border p-4"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <AlertTriangle className="text-status-warning-icon mt-0.5 size-4 shrink-0" />
              <div>
                <p className="text-status-warning type-heading">Referral widget did not load</p>
                <p className="text-muted-foreground type-body mt-1">
                  {WIDGET_LOAD_TIMEOUT_MESSAGE}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">Loading referral widget…</p>
          )}
        </impact-embed>
      </div>
      <Button variant="outline" onClick={() => window.close()}>
        Return to the Kilo App
      </Button>
    </div>
  );
}
