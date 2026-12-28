import type * as MonacoReact from '@monaco-editor/react';

type MonacoReactModule = typeof MonacoReact;

let monacoReactPromise: Promise<MonacoReactModule> | undefined;

export function loadMonacoReact(): Promise<MonacoReactModule> {
  if (!monacoReactPromise) {
    monacoReactPromise = (async () => {
      const [monaco, monacoReact] = await Promise.all([
        import('monaco-editor'),
        import('@monaco-editor/react'),
      ]);
      monacoReact.loader.config({ monaco });
      return monacoReact;
    })().catch(error => {
      monacoReactPromise = undefined;
      throw error;
    });
  }
  return monacoReactPromise;
}
