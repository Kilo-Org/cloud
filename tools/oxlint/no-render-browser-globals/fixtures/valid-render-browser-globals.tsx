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
  useEffect(() => {
    const view = <div title={document.title} />;
    String(view);
    [1, 2].map(() => {
      const innerWidth = window.innerWidth;
      return innerWidth;
    });
  }, []);
  return <div />;
}

function jsxHelper() {
  return <div title={document.title} />;
}

function ReducerReads() {
  const [state] = useReducer((current: number) => current + localStorage.length, 0);
  return <div>{state}</div>;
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

export { Effects, Handlers, ReducerReads, Shadowed, TypeofOnly, jsxHelper, moduleHelper };
