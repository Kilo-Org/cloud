'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS,
  WidgetFallbackContent,
  usePublishedImpactToken,
} from '@/components/referrals/ImpactAdvocateReferralCard';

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
  const isPublished = usePublishedImpactToken(token);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setHasTimedOut(true);
    }, IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS);

    return () => window.clearTimeout(timeoutId);
  }, [widgetId]);

  return (
    <div className="flex flex-col gap-5">
      <div data-impact-token={token ? 'loaded' : 'missing'}>
        {isPublished ? (
          <impact-embed widget={widgetId} className="block min-h-52 w-full">
            <WidgetFallbackContent hasTimedOut={hasTimedOut} />
          </impact-embed>
        ) : (
          <WidgetFallbackContent hasTimedOut={hasTimedOut} />
        )}
      </div>
      <Button variant="outline" onClick={() => window.close()}>
        Return to the Kilo App
      </Button>
    </div>
  );
}
