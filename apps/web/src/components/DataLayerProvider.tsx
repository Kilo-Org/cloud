'use client';

import { hashDataLayerUserData } from '@/lib/data-layer-hashing';
import type {} from '@/types/datalayer';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { useEffect } from 'react';

export function DataLayerProvider() {
  return (
    <>
      <AddUserData />
    </>
  );
}

function AddUserData() {
  const { status, email, name, isNewUser } = useBrowserViewer();

  useEffect(() => {
    // Ensure dataLayer object exists
    window.dataLayer = window.dataLayer || [];

    if (status !== 'authenticated' || !email) return;

    let cancelled = false;
    const baseEvent = {
      event: 'data_layer_update',
      is_new_user: isNewUser,
    };
    const pushDataLayerEvent = (event: Record<string, unknown>) => {
      if (cancelled) return;
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push(event);
    };

    // Push hashed user data to dataLayer for authenticated users. These hashes are
    // intentionally unsalted so ad platforms can match them for client-side conversions.
    // Legacy `email`/`name` keys are still populated, but contain hashes rather than raw values.
    void hashDataLayerUserData({ email, name }).then(
      hashedUserData =>
        pushDataLayerEvent(hashedUserData ? { ...baseEvent, ...hashedUserData } : baseEvent),
      () => pushDataLayerEvent(baseEvent)
    );

    return () => {
      cancelled = true;
    };
  }, [isNewUser, email, name, status]);

  return null; // This component doesn't render anything
}
