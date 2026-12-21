import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

type Item = { id: number };
declare const items: Item[];

const moduleWidth = () => window.innerWidth;

function computeWidth() {
  return document.documentElement.clientWidth;
}

export function RenderReads() {
  const initialWidth = window.innerWidth; // @reported
  const storedTheme = localStorage.getItem('theme'); // @reported
  const query = matchMedia('(min-width: 768px)'); // @reported
  const currentDocument = document.location.pathname; // @reported
  const [size, setSize] = useState(() => sessionStorage.getItem('size')); // @reported
  const memo = useMemo(() => navigator.userAgent, []); // @reported
  const iife = (() => window.innerHeight)(); // @reported

  return (
    <div>
      <p>{document.title /* @reported */}</p>
      <ul>
        {items.map(item => (
          <li key={item.id}>{window.location.hash /* @reported */}</li>
        ))}
      </ul>
      <button
        onClick={() => window.open('/docs')}
        onMouseEnter={() => navigator.clipboard.readText()}
      >
        {initialWidth}
        {storedTheme}
        {String(query)}
        {currentDocument}
        {String(size)}
        {memo}
        {String(iife)}
      </button>
    </div>
  );
}

export function useViewportWidth() {
  return window.innerWidth; // @reported
}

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
  return (
    <div>
      {window.location.href}
      {document.title}
      {navigator.userAgent}
      {localStorage.getItem('theme')}
      {String(moduleWidth())}
      {String(computeWidth())}
    </div>
  );
}
