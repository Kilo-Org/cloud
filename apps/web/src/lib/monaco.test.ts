const mockLoaderConfig = jest.fn();

describe('loadMonacoReact', () => {
  beforeEach(() => {
    mockLoaderConfig.mockReset();
  });

  test('configures the loader with the local monaco-editor module and caches the load promise', async () => {
    const monaco = { __esModule: true, editor: { create: jest.fn() } };
    const monacoReact = {
      __esModule: true,
      loader: { config: mockLoaderConfig },
    };

    await jest.isolateModulesAsync(async () => {
      jest.doMock('monaco-editor', () => monaco);
      jest.doMock('@monaco-editor/react', () => monacoReact);
      try {
        const { loadMonacoReact } = await import('./monaco');
        const first = loadMonacoReact();
        const second = loadMonacoReact();

        expect(second).toBe(first);
        await expect(first).resolves.toBe(monacoReact);
        expect(mockLoaderConfig).toHaveBeenCalledTimes(1);
        expect(mockLoaderConfig).toHaveBeenCalledWith({ monaco });

        expect(loadMonacoReact()).toBe(first);
        expect(mockLoaderConfig).toHaveBeenCalledTimes(1);
      } finally {
        jest.dontMock('monaco-editor');
        jest.dontMock('@monaco-editor/react');
      }
    });
  });

  test('clears the cached promise after a failed load so a retry can succeed', async () => {
    const monaco = { __esModule: true, editor: { create: jest.fn() } };
    const monacoReact = {
      __esModule: true,
      loader: { config: mockLoaderConfig },
    };
    let failMonacoImport = true;

    await jest.isolateModulesAsync(async () => {
      jest.doMock('monaco-editor', () => {
        if (failMonacoImport) throw new Error('monaco load failed');
        return monaco;
      });
      jest.doMock('@monaco-editor/react', () => monacoReact);
      try {
        const { loadMonacoReact } = await import('./monaco');

        await expect(loadMonacoReact()).rejects.toThrow('monaco load failed');
        expect(mockLoaderConfig).not.toHaveBeenCalled();

        failMonacoImport = false;
        await expect(loadMonacoReact()).resolves.toBe(monacoReact);
        expect(mockLoaderConfig).toHaveBeenCalledTimes(1);
        expect(mockLoaderConfig).toHaveBeenCalledWith({ monaco });
      } finally {
        jest.dontMock('monaco-editor');
        jest.dontMock('@monaco-editor/react');
      }
    });
  });
});
