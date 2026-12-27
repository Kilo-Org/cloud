const mockLoaderConfig = jest.fn();

describe('loadMonacoReact', () => {
  beforeEach(() => {
    jest.resetModules();
    mockLoaderConfig.mockReset();
  });

  afterEach(() => {
    jest.dontMock('@monaco-editor/react');
    jest.dontMock('monaco-editor');
  });

  it('configures the Monaco loader with the local package before resolving', async () => {
    const mockMonacoModule = { __esModule: true, version: '0.55.1' };
    const mockReactModule = {
      __esModule: true,
      default: () => null,
      Editor: () => null,
      DiffEditor: () => null,
      loader: { config: mockLoaderConfig },
    };
    jest.doMock('monaco-editor', () => mockMonacoModule);
    jest.doMock('@monaco-editor/react', () => mockReactModule);

    const { loadMonacoReact } = await import('./monaco-react');
    const result = await loadMonacoReact();

    expect(result).toBe(mockReactModule);
    expect(mockLoaderConfig).toHaveBeenCalledTimes(1);
    expect(mockLoaderConfig).toHaveBeenCalledWith({ monaco: mockMonacoModule });
  });

  it('shares one in-flight and resolved promise across callers', async () => {
    const mockMonacoModule = { __esModule: true };
    const mockReactModule = {
      __esModule: true,
      loader: { config: mockLoaderConfig },
    };
    jest.doMock('monaco-editor', () => mockMonacoModule);
    jest.doMock('@monaco-editor/react', () => mockReactModule);

    const { loadMonacoReact } = await import('./monaco-react');
    const first = loadMonacoReact();
    const second = loadMonacoReact();

    expect(second).toBe(first);
    await expect(first).resolves.toBe(mockReactModule);
    await expect(second).resolves.toBe(mockReactModule);
    expect(loadMonacoReact()).toBe(first);
    expect(mockLoaderConfig).toHaveBeenCalledTimes(1);
  });

  it('clears the cached promise when loading fails so a later call can retry', async () => {
    let mockMonacoLoadAttempts = 0;
    const mockMonacoModule = { __esModule: true };
    const mockReactModule = {
      __esModule: true,
      loader: { config: mockLoaderConfig },
    };
    jest.doMock('monaco-editor', () => {
      mockMonacoLoadAttempts += 1;
      if (mockMonacoLoadAttempts === 1) {
        throw new Error('transient Monaco load failure');
      }
      return mockMonacoModule;
    });
    jest.doMock('@monaco-editor/react', () => mockReactModule);

    const { loadMonacoReact } = await import('./monaco-react');

    await expect(loadMonacoReact()).rejects.toThrow('transient Monaco load failure');
    expect(mockLoaderConfig).not.toHaveBeenCalled();

    await expect(loadMonacoReact()).resolves.toBe(mockReactModule);
    expect(mockLoaderConfig).toHaveBeenCalledWith({ monaco: mockMonacoModule });
  });
});
