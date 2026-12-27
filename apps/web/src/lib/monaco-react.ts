import type * as MonacoReactModule from '@monaco-editor/react';

let loading: Promise<typeof MonacoReactModule> | undefined;

export function loadMonacoReact(): Promise<typeof MonacoReactModule> {
  loading ??= Promise.all([import('@monaco-editor/react'), import('monaco-editor')])
    .then(([reactModule, monaco]) => {
      reactModule.loader.config({
        monaco,
      } as Parameters<typeof reactModule.loader.config>[0]);
      return reactModule;
    })
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}
