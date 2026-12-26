import { useEffect, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

import { canLinkExternalPurchase } from '@/lib/billing/external-purchase-rule';
import {
  cachedStorefrontCountry,
  readStorefrontCountry,
  subscribeStorefrontCountry,
} from '@/lib/billing/storefront-country';

const noopUnsubscribe = () => undefined;
function noopSubscribe(): () => void {
  return noopUnsubscribe;
}
function noopSnapshot(): null {
  return null;
}

/**
 * The storefront rule for a rendered surface, with the read it needs.
 *
 * The read is asynchronous while a link decision is needed on the first frame,
 * so every unsettled case renders plain text: a pending read, a failed read and
 * a country the store did not name. A country the store did answer with is kept
 * for the session, so later surfaces paint settled on their first frame; a
 * failure is not kept, and the next mount asks again, while a read that missed
 * the store deadline stops further reads for the process. Android never asks
 * the store, because no storefront may show the link there.
 */
export function useCanLinkExternalPurchase(): boolean {
  const platformOS = Platform.OS;
  const isIOS = platformOS === 'ios';
  const storefrontCountry = useSyncExternalStore(
    isIOS ? subscribeStorefrontCountry : noopSubscribe,
    isIOS ? cachedStorefrontCountry : noopSnapshot
  );

  useEffect(() => {
    if (!isIOS || storefrontCountry != null) {
      return;
    }
    void readStorefrontCountry();
  }, [isIOS, storefrontCountry]);

  return canLinkExternalPurchase(platformOS, storefrontCountry);
}
