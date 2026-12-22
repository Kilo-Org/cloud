import { DiffEditor, Editor, loader } from '@monaco-editor/react';

describe('Monaco configuration', () => {
  it('configures the shared loader to load copied assets from the same origin', async () => {
    const config = jest.spyOn(loader, 'config');

    const setup = await import('../components/MonacoLoaderSetup');

    expect(config).toHaveBeenCalledTimes(1);
    expect(config).toHaveBeenCalledWith({ paths: { vs: '/monaco-editor/vs' } });
    expect(setup.MonacoLoaderSetup()).toBeNull();

    const monaco = await import('./monaco');
    expect(config).toHaveBeenCalledTimes(1);
    expect(monaco.Editor).toBe(Editor);
    expect(monaco.DiffEditor).toBe(DiffEditor);

    const scripts: Array<{ src: string }> = [];
    const globals = globalThis as unknown as Record<string, unknown>;
    const previous = new Map(['window', 'document'].map(name => [name, globals[name]]));
    globals.window = {};
    globals.document = {
      body: {
        appendChild: (script: { src: string }) => {
          scripts.push(script);
        },
      },
      createElement: () => ({ src: '', onload: null, onerror: null }),
    };

    try {
      void loader.init();
    } finally {
      previous.forEach((value, name) => {
        globals[name] = value;
      });
      config.mockRestore();
    }

    expect(scripts.map(script => script.src)).toEqual(['/monaco-editor/vs/loader.js']);
  });
});
