declare const Link: (props: Record<string, unknown>) => unknown;
declare const window: {
  open(url: string, target?: string, features?: string): unknown;
};
declare const globalThis: {
  open(url: string, target?: string, features?: string): unknown;
  window: typeof window;
};
declare const dynamicRel: string;
declare const dynamicFeatures: string;
declare const dynamicTarget: string;

export const flaggedLinks = [
  <a href="https://example.com" target="_blank" />, // reported
  <a href="https://example.com" target="_blank" rel="" />, // reported
  <a href="https://example.com" target="_blank" rel="noopener" />, // reported
  <a href="https://example.com" target="_blank" rel="noreferrer" />, // reported
  <a href="/invoice" target="_blank" rel="external noopener" />, // reported
  <a href="/invoice" target="_blank" rel="noopenerx noreferrer" />, // reported
  <a href="/invoice" target="_blank" rel="noopener,noreferrer" />, // reported
  <a href="/invoice" target="_blank" rel="NOOPENER" />, // reported
  <a href="https://example.com" target="_blank" rel={dynamicRel} />, // reported
  <a href="https://example.com" target="_BLANK" />, // reported
  <a href="https://example.com" target={'_blank'} />, // reported
  <a href="https://example.com" target={`_blank`} />, // reported
  <a href="https://example.com" target={'_blank' as const} />, // reported
  <Link href="/settings" target="_blank" />, // reported
  <Link href="/settings" target="_blank" rel="noopener" />, // reported
];

export const flaggedWindowOpens = [
  window.open('https://example.com'), // reported
  window.open('https://example.com', ''), // reported
  window.open('https://example.com', dynamicTarget, 'noopener'), // reported
  window.open('https://example.com', '_blank'), // reported
  window.open('https://example.com', '_blank', ''), // reported
  window.open('https://example.com', '_blank', 'noopener'), // reported
  window.open('https://example.com', '_blank', 'noreferrer'), // reported
  window.open('https://example.com', '_blank', 'noopener=0,noreferrer'), // reported
  window.open('https://example.com', '_blank', 'noopener,noreferrer=no'), // reported
  window.open('https://example.com', '_blank', 'noopener=false,noreferrer=0'), // reported
  window.open('https://example.com', '_blank', 'noopenerx,noreferrer'), // reported
  window.open('https://example.com', '_blank', 'noopener noreferrer'), // reported
  window.open('https://example.com', '_BLANK', 'noopener'), // reported
  window.open('https://example.com', '_blank', 'width=800,height=600'), // reported
  window.open('https://example.com', `_blank`, 'noopener'), // reported
  window.open('https://example.com', '_blank', dynamicFeatures), // reported
  globalThis.open('https://example.com', '_blank', 'noopener'), // reported
  globalThis.window.open('https://example.com', '_blank'), // reported
  window['open']('https://example.com', '_blank', 'noopener'), // reported
];

export function flagsOpenWithoutNeutralizingOpener() {
  const opened = window.open('https://example.com', '_blank'); // reported
  return opened;
}

export function flagsOpenNeutralizingOpenerAfterAnotherStatement() {
  const opened = window.open('https://example.com', '_blank'); // reported
  if (!opened) return null;
  void opened;
  opened.opener = null;
  return opened;
}
