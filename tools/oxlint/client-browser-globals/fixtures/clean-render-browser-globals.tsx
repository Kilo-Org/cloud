import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

declare const items: { id: number }[];

export function DeferredReads() {
  useEffect(() => {
    const handler = () => {
      document.title = 'updated';
    };
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);

  useLayoutEffect(() => {
    const width = window.innerWidth;
    return undefined;
  }, []);

  const onResize = useCallback(() => navigator.userAgent, []);

  function handleClick() {
    navigator.clipboard.writeText('copied');
  }

  useEffect(() => {
    setTimeout(() => window.scrollTo(0, 0), 0);
    void Promise.resolve().then(() => document.title);
  }, []);

  if (typeof window === 'undefined') return null;
  return <button onClick={handleClick}>{onResize ? 'ok' : 'no'}</button>;
}

export function ShadowedReads({
  window,
  document,
  navigator,
}: {
  window: { location: { href: string } };
  document: { title: string };
  navigator: { userAgent: string };
}) {
  const localStorage = { getItem: (key: string) => key };
  const sessionStorage = { getItem: (key: string) => key };
  return (
    <div>
      {window.location.href}
      {document.title}
      {navigator.userAgent}
      {localStorage.getItem('theme')}
      {sessionStorage.getItem('theme')}
      {items.map(item => (
        <span key={item.id}>{String(item.id)}</span>
      ))}
    </div>
  );
}

export function EffectOnlyReads({ onReady }: { onReady: () => void }) {
  const [value, setValue] = useState('linux');
  const memoized = useMemo(() => value.toUpperCase(), [value]);

  useEffect(() => {
    setValue(navigator.userAgent);
    onReady();
  }, [onReady]);

  return <span>{memoized}</span>;
}
