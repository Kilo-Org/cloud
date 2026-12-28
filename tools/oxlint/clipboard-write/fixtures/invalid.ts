declare const navigator: {
  clipboard: {
    writeText(value: string): Promise<void>;
    readText(): Promise<string>;
  };
};
declare const window: {
  navigator: typeof navigator;
};
declare const globalThis: {
  navigator: typeof navigator;
};
declare const customClipboard: {
  writeText(value: string): Promise<void>;
};
declare function handler(): void;

export async function unhandledClipboardWrites() {
  navigator.clipboard.writeText('bare call'); // reported
  void navigator.clipboard.writeText('voided call'); // reported
  await navigator.clipboard.writeText('awaited outside try'); // reported
  navigator.clipboard.writeText('then fulfilled only').then(() => {}); // reported
  navigator.clipboard.writeText('then undefined rejection').then(() => {}, undefined); // reported
  navigator.clipboard.writeText('then void rejection').then(() => {}, void 0); // reported
  navigator.clipboard.writeText('empty catch method').catch(); // reported
  navigator.clipboard // reported
    .writeText('then finally')
    .then(() => {})
    .finally(handler);
  navigator.clipboard // reported
    .writeText('then only chain')
    .then(() => {})
    .then(() => {});
  navigator?.clipboard?.writeText('optional chain'); // reported
  window.navigator.clipboard.writeText('window navigator'); // reported
  globalThis.navigator.clipboard.writeText('global navigator'); // reported
  navigator['clipboard']['writeText']('bracket access'); // reported
  window['navigator'].clipboard.writeText('bracket navigator'); // reported
  customClipboard.writeText('custom helper remains valid');
  navigator.clipboard.readText();
  try {
    navigator.clipboard.writeText('unawaited try catch'); // reported
  } catch {
    handler();
  }
  try {
    navigator.clipboard.writeText('unawaited then try catch').then(() => {}); // reported
  } catch {
    handler();
  }
  try {
    await navigator.clipboard.writeText('try finally without catch'); // reported
  } finally {
    handler();
  }
  try {
    await navigator.clipboard.writeText('awaited then finally only').then(() => {}); // reported
  } finally {
    handler();
  }
  try {
    const nested = async () => {
      await navigator.clipboard.writeText('nested function inside try'); // reported
    };
    await nested();
  } catch {
    handler();
  }
  try {
    handler();
  } catch {
    await navigator.clipboard.writeText('awaited inside catch block'); // reported
  }
  customClipboard.writeText('custom helper');
}
