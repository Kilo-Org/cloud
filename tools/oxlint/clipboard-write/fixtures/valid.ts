declare const navigator: {
  clipboard: {
    writeText(value: string): Promise<void>;
    readText(): Promise<string>;
    write(value: string): Promise<void>;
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
declare const clipboardHelper: {
  writeText(value: string): Promise<void>;
};
declare const otherNavigator: {
  clipboard: {
    writeText(value: string): Promise<void>;
  };
};
declare const onFulfilled: () => void;
declare const onRejected: (error: unknown) => void;
declare function handler(): void;

export async function handledClipboardWrites() {
  try {
    await navigator.clipboard.writeText('awaited in try catch');
  } catch {
    handler();
  }
  try {
    await window.navigator.clipboard.writeText('window awaited in try catch');
  } catch {}
  try {
    await globalThis.navigator.clipboard.writeText('global awaited in try catch');
  } catch {}
  try {
    await navigator?.clipboard?.writeText('optional awaited in try catch');
  } catch {}
  try {
    await navigator['clipboard']['writeText']('bracket awaited in try catch');
  } catch {}
  try {
    await (navigator.clipboard.writeText('wrapped awaited') as Promise<void>);
  } catch {}
  try {
    await navigator.clipboard.writeText('awaited then in try catch').then(onFulfilled);
  } catch {}
  try {
    try {
      await navigator.clipboard.writeText('inner finally outer catch');
    } finally {
      handler();
    }
  } catch {
    handler();
  }
  navigator.clipboard.writeText('catch handler').catch(onRejected);
  void navigator.clipboard.writeText('void catch handler').catch(onRejected);
  navigator.clipboard.writeText('then rejection handler').then(onFulfilled, onRejected);
  navigator.clipboard.writeText('then catch').then(onFulfilled).catch(onRejected);
  navigator.clipboard
    .writeText('then rejection then catch')
    .then(onFulfilled, onRejected)
    .catch(onRejected);
  navigator.clipboard.writeText('finally then catch').finally(onFulfilled).catch(onRejected);
  navigator.clipboard.writeText('catch then').catch(onRejected).then(onFulfilled);
  navigator['clipboard']['writeText']('bracket catch').catch(onRejected);
  window.navigator.clipboard.writeText('window catch').catch(onRejected);
  globalThis.navigator.clipboard.writeText('global catch').catch(onRejected);
  navigator?.clipboard?.writeText('optional catch')?.catch(onRejected);
  customClipboard.writeText('custom clipboard helper');
  clipboardHelper.writeText('helper object');
  otherNavigator.clipboard.writeText('unrelated navigator');
  navigator.clipboard.readText();
  navigator.clipboard.write('write method');
  const run = async () => {
    try {
      await navigator.clipboard.writeText('nested awaited in try catch');
    } catch {
      handler();
    }
  };
  await run();
}
