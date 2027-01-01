import { describe, expect, it } from 'vitest';
import {
  DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES,
  FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES,
  FIREFOX_UNSUPPORTED_BROWSER_TOOLS,
  INTERACT_BROWSER_TOOL_NAMES,
  NAVIGATE_BROWSER_TOOL_NAMES,
  PAGE_BROWSER_TOOL_NAMES,
  PAGE_CODE_BROWSER_TOOL_NAMES,
  READ_BROWSER_TOOL_NAMES,
  SCRIPTING_CALLABLE_BROWSER_TOOL_NAMES,
  SCRIPTING_UNSUPPORTED_METHOD_TOOLS,
  TAB_ONLY_BROWSER_TOOL_NAMES,
  UNSERVED_BROWSER_TOOL_NAMES,
  canStartDownload,
  isBrowserToolContractName,
  isNavigateDownloadStep,
  runsPageCode,
} from './browser-tool-capabilities';
import { BROWSER_TOOL_CONTRACT } from './browser-tool-contract';
import {
  browserConsoleMessagesArgumentsSchema,
  browserFindArgumentsSchema,
  browserNetworkRequestArgumentsSchema,
  browserNetworkRequestsArgumentsSchema,
  browserSnapshotArgumentsSchema,
  browserTakeScreenshotArgumentsSchema,
  browserWaitForArgumentsSchema,
} from './browser-tool-read-actions';
import {
  clickArgsSchema,
  dragArgsSchema,
  dropArgsSchema,
  fillFormArgsSchema,
  hoverArgsSchema,
  pressKeyArgsSchema,
  selectOptionArgsSchema,
  typeArgsSchema,
} from './browser-tool-interact-actions';

const contractEntries = new Map(BROWSER_TOOL_CONTRACT.map(entry => [entry.name, entry]));
const contractNames = BROWSER_TOOL_CONTRACT.map(entry => entry.name);
const legacyArgumentKeys: Readonly<Record<string, readonly string[]>> = {
  browser_network_request: ['number', 'requestId'],
};
const legacyArgumentKeySet = new Set(
  Object.entries(legacyArgumentKeys).flatMap(([tool, keys]) => keys.map(key => `${tool}.${key}`))
);
const contractKeysFor = (tool: string): string[] => {
  const entry = contractEntries.get(tool);

  if (entry === undefined) {
    throw new Error(`Missing contract entry for ${tool}`);
  }

  return Object.keys(entry.inputSchema.properties).toSorted();
};

describe('browser tool capabilities', () => {
  it('keeps the three families pairwise disjoint and covering the contract exactly', () => {
    const families = [
      READ_BROWSER_TOOL_NAMES,
      INTERACT_BROWSER_TOOL_NAMES,
      PAGE_BROWSER_TOOL_NAMES,
    ];
    const combined = families.flat();

    expect(new Set(combined).size).toBe(combined.length);
    expect(combined.toSorted()).toStrictEqual(contractNames.toSorted());
  });

  it('validates every capability name against the contract without stale entries', () => {
    const names = [
      ...NAVIGATE_BROWSER_TOOL_NAMES,
      ...DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES,
      ...PAGE_CODE_BROWSER_TOOL_NAMES,
      ...SCRIPTING_CALLABLE_BROWSER_TOOL_NAMES,
      ...UNSERVED_BROWSER_TOOL_NAMES,
      ...TAB_ONLY_BROWSER_TOOL_NAMES,
      ...SCRIPTING_UNSUPPORTED_METHOD_TOOLS.values(),
    ];

    for (const name of names) {
      expect(isBrowserToolContractName(name)).toBe(true);
    }
    expect(DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES).not.toContain('browser_navigate_forward');
    expect(DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES).not.toContain('browser_reload');
    expect(canStartDownload('browser_navigate_forward')).toBe(false);
    expect(canStartDownload('browser_reload')).toBe(false);
  });

  it('keeps the Firefox-unsupported tool set pinned to the platform gate', () => {
    const expected = [
      'browser_console_messages',
      'browser_drag',
      'browser_file_upload',
      'browser_handle_dialog',
      'browser_network_request',
      'browser_network_requests',
      'browser_run_code_unsafe',
    ].toSorted();

    expect([...FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES].toSorted()).toStrictEqual(expected);
    expect([...FIREFOX_UNSUPPORTED_BROWSER_TOOLS].toSorted()).toStrictEqual(
      expected.map(name => `kilo_${name}`)
    );
    expect(FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES.has('browser_navigate')).toBe(false);
    expect(FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES.has('browser_tabs')).toBe(false);
  });

  it('keeps page-code and navigation-download predicates aligned with their sets', () => {
    for (const name of PAGE_CODE_BROWSER_TOOL_NAMES) {
      expect(runsPageCode(name)).toBe(true);
    }
    expect(runsPageCode('browser_click')).toBe(false);

    for (const name of NAVIGATE_BROWSER_TOOL_NAMES) {
      expect(isNavigateDownloadStep(name)).toBe(true);
    }
    expect(isNavigateDownloadStep('browser_tabs', { action: 'new' })).toBe(true);
    expect(isNavigateDownloadStep('browser_tabs', { action: 'list' })).toBe(false);
    expect(isNavigateDownloadStep('browser_reload')).toBe(false);
  });

  it('keeps exported argument schemas aligned with the contract fields', () => {
    const schemas = [
      ['browser_console_messages', browserConsoleMessagesArgumentsSchema],
      ['browser_find', browserFindArgumentsSchema],
      ['browser_network_request', browserNetworkRequestArgumentsSchema],
      ['browser_network_requests', browserNetworkRequestsArgumentsSchema],
      ['browser_snapshot', browserSnapshotArgumentsSchema],
      ['browser_take_screenshot', browserTakeScreenshotArgumentsSchema],
      ['browser_wait_for', browserWaitForArgumentsSchema],
      ['browser_click', clickArgsSchema],
      ['browser_drag', dragArgsSchema],
      ['browser_drop', dropArgsSchema],
      ['browser_fill_form', fillFormArgsSchema],
      ['browser_hover', hoverArgsSchema],
      ['browser_press_key', pressKeyArgsSchema],
      ['browser_select_option', selectOptionArgsSchema],
      ['browser_type', typeArgsSchema],
    ] as const;

    for (const [tool, schema] of schemas) {
      const schemaKeys = Object.keys(schema.shape)
        .filter(key => !legacyArgumentKeySet.has(`${tool}.${key}`))
        .toSorted();

      expect(schemaKeys).toStrictEqual(contractKeysFor(tool));
    }
  });
});
