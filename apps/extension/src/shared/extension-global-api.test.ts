import { describe, expect, it } from 'vitest';
import { resolveExtensionApi } from './extension-global-api';
import type { ExtensionGlobalScope } from './extension-global-api';

type TestApis = {
  debugger?: { attach: () => void };
  tabs?: { query: () => unknown[] };
};

describe('resolveExtensionApi', () => {
  it('prefers browser over chrome for the requested namespace', () => {
    const browserTabs = { query: () => [] };
    const chromeTabs = { query: () => [{ id: 1 }] };
    const scope: ExtensionGlobalScope<TestApis> = {
      browser: { tabs: browserTabs },
      chrome: { tabs: chromeTabs },
    };

    expect(resolveExtensionApi(scope, 'tabs')).toBe(browserTabs);
  });

  it('falls back to chrome when browser is absent', () => {
    const chromeTabs = { query: () => [] };
    const scope: ExtensionGlobalScope<TestApis> = { chrome: { tabs: chromeTabs } };

    expect(resolveExtensionApi(scope, 'tabs')).toBe(chromeTabs);
  });

  it('resolves each namespace independently when browser lacks a key chrome has', () => {
    const browserTabs = { query: () => [] };
    const chromeTabs = { query: () => [] };
    const chromeDebugger = { attach: () => undefined };
    const scope: ExtensionGlobalScope<TestApis> = {
      browser: { tabs: browserTabs },
      chrome: { debugger: chromeDebugger, tabs: chromeTabs },
    };

    expect(resolveExtensionApi(scope, 'tabs')).toBe(browserTabs);
    expect(resolveExtensionApi(scope, 'debugger')).toBe(chromeDebugger);
  });

  it('returns undefined when neither global exposes the namespace', () => {
    const emptyScope: ExtensionGlobalScope<TestApis> = {};
    const scope: ExtensionGlobalScope<TestApis> = { browser: {}, chrome: {} };

    expect(resolveExtensionApi(emptyScope, 'tabs')).toBeUndefined();
    expect(resolveExtensionApi(scope, 'tabs')).toBeUndefined();
  });
});
