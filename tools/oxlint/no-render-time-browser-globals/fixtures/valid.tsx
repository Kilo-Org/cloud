'use client';

function getStoredTheme() {
  return window.localStorage.getItem('theme');
}

async function prefetchProfile() {
  return navigator.userAgent;
}

const api = {
  window: 'window',
  document: 'document',
  navigator: 'navigator',
  localStorage: 'localStorage',
  sessionStorage: 'sessionStorage',
};

export function AllowedReads() {
  const [count, setCount] = useState(0);

  useEffect(() => {
    setCount(window.innerWidth);
    localStorage.setItem('count', String(window.innerWidth));
  }, []);

  useLayoutEffect(() => {
    const body = document.body;
    document.title = body.dataset.title ?? '';
  }, []);

  useInsertionEffect(() => {
    sessionStorage.setItem('tab', '1');
  }, []);

  const measure = useCallback(() => navigator.userAgent.length, []);

  const focusActiveElement = () => {
    return document.activeElement;
  };

  const readClipboard = () => {
    navigator.clipboard.readText();
  };

  const handleClick = () => {
    window.history.back();
    readClipboard();
    return focusActiveElement();
  };

  const handleKeyDown = () => {
    navigator.clipboard.readText();
  };

  useEffect(() => {
    focusActiveElement();
  }, []);

  const handleCopy = () => {
    window.navigator.clipboard.writeText('copied');
  };

  const loadLater = async () => {
    await Promise.resolve(window.location.href);
  };

  const labels = [api.window, api.document, api.navigator, api.localStorage, api.sessionStorage];

  return (
    <div>
      <p>{typeof window !== 'undefined' ? 'browser' : 'server'}</p>
      <p>{typeof document === 'undefined' ? 'server' : 'browser'}</p>
      <button onClick={() => window.scrollTo(0, 0)}>Scroll</button>
      <button onClick={() => handleCopy()}>Copy</button>
      <button onClick={() => readClipboard()}>Read</button>
      <button onClick={handleClick} onKeyDown={handleKeyDown}>
        Back
      </button>
      <span>{String(measure() + labels.length + loadLater.length + count)}</span>
    </div>
  );
}

export function ShadowedBindings({ window, document }: { window: string; document: string }) {
  const navigator = { language: 'en' };
  const { localStorage: storage } = { localStorage: 'none' };
  return <div>{window.length + document.length + navigator.language.length + storage.length}</div>;
}
