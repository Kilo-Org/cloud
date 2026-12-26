'use client';

function moduleHelper() {
  return window.innerWidth + document.title.length + navigator.language.length;
}

function Effects() {
  useEffect(() => {
    const width = window.innerWidth;
    document.title = String(width);
  }, []);
  useLayoutEffect(() => {
    navigator.language;
  }, []);
  useInsertionEffect(() => {
    matchMedia('(prefers-color-scheme: dark)');
  }, []);
  return <div />;
}

function Handlers() {
  const onClick = useCallback(() => {
    window.scrollTo(0, 0);
  }, []);
  function nestedHelper() {
    return sessionStorage.getItem('draft');
  }
  return (
    <button
      onClick={() => {
        window.open('/');
      }}
      onFocus={() => {
        localStorage.getItem('theme');
      }}
    >
      {nestedHelper()}
    </button>
  );
}

function Shadowed({
  window,
  document,
  location,
}: {
  window: { innerWidth: number };
  document: { title: string };
  location: { pathname: string };
}) {
  const matchMedia = () => false;
  return (
    <div title={document.title}>
      {window.innerWidth}
      {location.pathname}
      {String(matchMedia())}
    </div>
  );
}

function TypeofOnly() {
  return typeof window === 'undefined' ? null : null;
}

export { Effects, Handlers, Shadowed, TypeofOnly, moduleHelper };
