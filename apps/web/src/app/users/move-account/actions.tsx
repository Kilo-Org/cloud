'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
const endpoint = '/api/auth/guided-migration';

export function ReconnectButton({ children, selection }: { children: string; selection: string }) {
  const [pending, setPending] = useState(false);

  async function reconnect() {
    setPending(true);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: new URLSearchParams({ action: 'start', selection }),
      });
      const launch = await response.json();
      if (launch.kind === 'launch') {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = launch.url;
        const token = document.createElement('input');
        token.type = 'hidden';
        token.name = 'launch_token';
        token.value = launch.token;
        form.append(token);
        document.body.append(form);
        form.submit();
        return;
      }
      if (launch.kind === 'company-help') {
        window.location.assign('/users/move-account?result=company-help');
        return;
      }
    } catch {
      // Keep tokens and upstream errors out of the retry page.
    }
    window.location.assign('/users/move-account?result=failed');
  }

  return (
    <Button type="button" disabled={pending} onClick={() => void reconnect()}>
      {children}
    </Button>
  );
}

export function GuidedCallback() {
  const form = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);
  useEffect(() => {
    if (!form.current || submitted.current) return;
    submitted.current = true;
    form.current.requestSubmit();
  }, []);
  return (
    <form action={endpoint} method="post" ref={form}>
      <Button type="submit">Continue</Button>
      <input type="hidden" name="action" value="claim" />
    </form>
  );
}

export function ChooseMethodButton({ children, href }: { children: string; href: string }) {
  const signOut = useBrowserSignOut();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <Button
        type="button"
        disabled={pending}
        onClick={() =>
          void signOut({
            callbackUrl: href,
            onStart: () => {
              setPending(true);
              setFailed(false);
            },
            onUnfinished: () => {
              setPending(false);
              setFailed(true);
            },
          })
        }
      >
        {children}
      </Button>
      {failed && <p role="alert">We couldn't end this sign-in. Try again.</p>}
    </>
  );
}
