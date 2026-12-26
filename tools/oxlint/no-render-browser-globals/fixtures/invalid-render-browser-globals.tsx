'use client';

function DirectReads() {
  const width = window.innerWidth; // reported
  const title = document.title; // reported
  const language = navigator.language; // reported
  const theme = localStorage.getItem('theme'); // reported
  const token = sessionStorage.getItem('token'); // reported
  const pathname = location.pathname; // reported
  const state = history.state; // reported
  const matches = matchMedia('(prefers-color-scheme: dark)'); // reported
  return (
    <div title={title}>
      {width}
      {language}
      {theme}
      {token}
      {pathname}
      {String(state)}
      {String(matches)}
    </div>
  );
}

function InlineJsx() {
  return <div>{typeof window !== 'undefined' ? window.location?.pathname : ''}</div>; // reported
}

function NonHandlerProp() {
  return <div title={document.title} />; // reported
}

function MemoRead() {
  const width = useMemo(() => window.innerWidth, []); // reported
  return <div>{width}</div>;
}

export { DirectReads, InlineJsx, MemoRead, NonHandlerProp };
