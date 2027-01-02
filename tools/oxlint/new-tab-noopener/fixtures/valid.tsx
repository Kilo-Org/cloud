declare const Link: (props: Record<string, unknown>) => unknown;
declare const window: {
  open(url: string, target?: string, features?: string): unknown;
};
declare const globalThis: {
  open(url: string, target?: string, features?: string): unknown;
  window: typeof window;
};
declare const custom: {
  open(url: string, target?: string, features?: string): unknown;
  window: typeof window;
};
declare const someWindow: typeof window;
declare const dynamicTarget: string;

export const acceptedLinks = [
  <a href="https://example.com">same tab no target</a>,
  <a href="https://example.com" target="_self">
    same tab
  </a>,
  <a href="https://example.com" target="_parent">
    parent tab
  </a>,
  <a href="https://example.com" target={dynamicTarget}>
    dynamic target
  </a>,
  <a href="https://example.com" target="_blank" rel="noopener noreferrer">
    both
  </a>,
  <a href="/invoice" target="_blank" rel="noopener noreferrer external">
    extra
  </a>,
  <a href="/invoice" target="_blank" rel="NOOPENER NOREFERRER">
    upper
  </a>,
  <a href="/invoice" target="_blank" rel=" noreferrer   noopener ">
    padded
  </a>,
  <a href="/invoice" target="_BLANK" rel="noreferrer noopener">
    case
  </a>,
  <a href="/invoice" target={'_blank'} rel={'noopener noreferrer'}>
    expr
  </a>,
  <a href="/invoice" target={`_blank`} rel={`noopener noreferrer`}>
    tpl
  </a>,
  <a href="/invoice" target={'_blank' as const} rel={'noopener noreferrer' as const}>
    const
  </a>,
  <Link href="/settings" target="_blank" rel="noopener noreferrer">
    next link
  </Link>,
  <Link href="/settings">next same tab</Link>,
];

export const acceptedWindowOpens = [
  window.open('https://example.com', '_self'),
  window.open('https://example.com', '_parent', 'noopener'),
  window.open('https://example.com', '', 'noopener,noreferrer'),
  window.open('https://example.com', dynamicTarget, 'noopener,noreferrer'),
  window.open('https://example.com', '_blank', 'noopener,noreferrer'),
  window.open('https://example.com', '_blank', 'noopener, noreferrer'),
  window.open('https://example.com', '_blank', 'NOOPENER, NOREFERRER'),
  window.open('https://example.com', '_blank', 'width=800,height=600,noopener,noreferrer'),
  window.open('https://example.com', '_blank', 'noopener=yes,noreferrer=1'),
  window.open('https://example.com', '_blank', ' noopener , noreferrer '),
  window.open('https://example.com', `_blank`, `noopener,noreferrer`),
  globalThis.open('https://example.com', '_blank', 'noopener,noreferrer'),
  globalThis.window.open('https://example.com', '_blank', 'noopener,noreferrer'),
  window['open']('https://example.com', '_blank', 'noopener,noreferrer'),
  custom.open('https://example.com', '_blank'),
  custom.window.open('https://example.com', '_blank'),
  someWindow.open('https://example.com', '_blank'),
];

export function opensWithManualOpenerNeutralization() {
  const opened = window.open('https://example.com', '_blank');
  if (!opened) return false;
  opened.opener = null;
  return true;
}
