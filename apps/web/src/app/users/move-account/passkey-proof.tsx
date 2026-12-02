'use client';

import { useState, useSyncExternalStore } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { Button } from '@/components/ui/button';

export function GuidedPasskeyProof({
  flow,
  previous = false,
}: {
  flow?: string;
  previous?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  async function confirm() {
    setPending(true);
    setFailed(false);
    try {
      if (previous) {
        const binding = await fetch('/api/auth/guided-migration/prepare', { method: 'POST' });
        if (!binding.ok) throw new Error('Browser proof unavailable');
        const query = flow ? `?${new URLSearchParams({ flow })}` : '';
        const endpoint = `/api/auth/guided-migration/previous-passkey${query}`;
        const post = (body: object) =>
          fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        const prepared = await post({ action: 'options' });
        if (!prepared.ok) throw new Error('Passkey unavailable');
        const { challengeId, options } = await prepared.json();
        const response = await startAuthentication({ optionsJSON: options });
        const verified = await post({ action: 'verify', challengeId, response });
        if (!verified.ok) throw new Error('Passkey not verified');
        window.location.assign(`/users/move-account${query}`);
        return;
      }
      const endpoint = flow
        ? `/api/auth/guided-migration?${new URLSearchParams({ flow })}`
        : '/api/auth/guided-migration';
      const post = (body: URLSearchParams) => fetch(endpoint, { method: 'POST', body });
      const prepared = await post(new URLSearchParams({ action: 'passkey-options' }));
      if (!prepared.ok || prepared.redirected) throw new Error('Passkey unavailable');
      const { challengeId, options } = await prepared.json();
      const response = await startAuthentication({ optionsJSON: options });
      const verified = await post(
        new URLSearchParams({
          action: 'passkey-verify',
          challengeId,
          assertion: JSON.stringify(response),
        })
      );
      if (!verified.redirected) throw new Error('Passkey not verified');
      const destination = new URL(verified.url);
      if (
        destination.origin !== window.location.origin ||
        destination.pathname !== '/users/move-account'
      )
        throw new Error('Passkey not verified');
      window.location.assign(destination.href);
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  return (
    <>
      <Button type="button" disabled={!ready || pending} onClick={() => void confirm()}>
        Use your passkey
      </Button>
      {failed && <p role="alert">We couldn't confirm your passkey. Try again.</p>}
    </>
  );
}
