import { BROWSER_TOOL_CONTRACT, toKiloBrowserToolName } from './browser-tool-contract';

// Canonical browser tool capability sets; every name is validated against the generated contract.
export const READ_BROWSER_TOOL_NAMES = [
  'browser_console_messages',
  'browser_find',
  'browser_network_request',
  'browser_network_requests',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
] as const;

export const INTERACT_BROWSER_TOOL_NAMES = [
  'browser_click',
  'browser_drag',
  'browser_drop',
  'browser_fill_form',
  'browser_hover',
  'browser_press_key',
  'browser_select_option',
  'browser_type',
] as const;

export const PAGE_BROWSER_TOOL_NAMES = [
  'browser_close',
  'browser_evaluate',
  'browser_file_upload',
  'browser_handle_dialog',
  'browser_navigate',
  'browser_navigate_back',
  'browser_resize',
  'browser_run_code_unsafe',
  'browser_tabs',
  'browser_webmcp_call',
  'browser_webmcp_list',
] as const;

export const NAVIGATE_BROWSER_TOOL_NAMES = ['browser_navigate', 'browser_navigate_back'] as const;

export const DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES: readonly string[] = BROWSER_TOOL_CONTRACT.filter(
  entry => !entry.readOnly && entry.name !== 'browser_close'
).map(entry => entry.name);

export const PAGE_CODE_BROWSER_TOOL_NAMES = [
  'browser_evaluate',
  'browser_run_code_unsafe',
  'browser_webmcp_call',
] as const;

export const UNSERVED_BROWSER_TOOL_NAMES = new Set(['browser_run_code_unsafe']);
export const TAB_ONLY_BROWSER_TOOL_NAMES = new Set(['browser_close', 'browser_tabs']);
export const SCRIPTING_CALLABLE_BROWSER_TOOL_NAMES = [
  'browser_resize',
  'browser_evaluate',
  'browser_drop',
  'browser_find',
  'browser_fill_form',
  'browser_press_key',
  'browser_type',
  'browser_navigate',
  'browser_navigate_back',
  'browser_take_screenshot',
  'browser_snapshot',
  'browser_click',
  'browser_hover',
  'browser_select_option',
  'browser_wait_for',
  'browser_webmcp_list',
  'browser_webmcp_call',
] as const;

const SCRIPTING_CALLABLE_SET: ReadonlySet<string> = new Set(SCRIPTING_CALLABLE_BROWSER_TOOL_NAMES);

export const FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(
  BROWSER_TOOL_CONTRACT.map(entry => entry.name).filter(
    name => !SCRIPTING_CALLABLE_SET.has(name) && !TAB_ONLY_BROWSER_TOOL_NAMES.has(name)
  )
);

export const FIREFOX_UNSUPPORTED_BROWSER_TOOLS: readonly string[] = [
  ...FIREFOX_UNSUPPORTED_BROWSER_TOOL_NAMES,
].map(name => toKiloBrowserToolName(name));

export const SCRIPTING_UNSUPPORTED_METHOD_TOOLS: ReadonlyMap<string, string> = new Map([
  ['DOM.setFileInputFiles', 'browser_file_upload'],
  ['Network.enable', 'browser_network_requests'],
  ['Network.getResponseBody', 'browser_network_request'],
  ['Page.handleJavaScriptDialog', 'browser_handle_dialog'],
  ['Page.setInterceptFileChooserEnabled', 'browser_file_upload'],
]);

const BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  BROWSER_TOOL_CONTRACT.map(entry => entry.name)
);
const NAVIGATE_BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(NAVIGATE_BROWSER_TOOL_NAMES);
const DOWNLOAD_CAPABLE_TOOL_SET: ReadonlySet<string> = new Set(DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES);
const PAGE_CODE_TOOL_SET: ReadonlySet<string> = new Set(PAGE_CODE_BROWSER_TOOL_NAMES);

const assertKnownNames = (label: string, names: readonly string[]): void => {
  for (const name of names) {
    if (!BROWSER_TOOL_NAME_SET.has(name)) {
      throw new Error(`${label} names an unknown browser tool: ${name}.`);
    }
  }
};

assertKnownNames('read family', READ_BROWSER_TOOL_NAMES);
assertKnownNames('interact family', INTERACT_BROWSER_TOOL_NAMES);
assertKnownNames('page family', PAGE_BROWSER_TOOL_NAMES);
assertKnownNames('navigate set', NAVIGATE_BROWSER_TOOL_NAMES);
assertKnownNames('download-capable set', DOWNLOAD_CAPABLE_BROWSER_TOOL_NAMES);
assertKnownNames('page-code set', PAGE_CODE_BROWSER_TOOL_NAMES);
assertKnownNames('unserved set', [...UNSERVED_BROWSER_TOOL_NAMES]);
assertKnownNames('tab-only set', [...TAB_ONLY_BROWSER_TOOL_NAMES]);
assertKnownNames('scripting callable set', SCRIPTING_CALLABLE_BROWSER_TOOL_NAMES);
assertKnownNames('unsupported CDP method set', [...SCRIPTING_UNSUPPORTED_METHOD_TOOLS.values()]);

const FAMILY_TOOL_NAMES = [
  ...READ_BROWSER_TOOL_NAMES,
  ...INTERACT_BROWSER_TOOL_NAMES,
  ...PAGE_BROWSER_TOOL_NAMES,
];
const FAMILY_TOOL_NAME_SET: ReadonlySet<string> = new Set(FAMILY_TOOL_NAMES);

if (FAMILY_TOOL_NAME_SET.size !== FAMILY_TOOL_NAMES.length) {
  throw new Error('Browser tool families overlap.');
}
if (
  FAMILY_TOOL_NAME_SET.size !== BROWSER_TOOL_NAME_SET.size ||
  [...BROWSER_TOOL_NAME_SET].some(name => !FAMILY_TOOL_NAME_SET.has(name))
) {
  throw new Error('Browser tool families do not cover the generated contract exactly.');
}

export const isBrowserToolContractName = (name: string): boolean => BROWSER_TOOL_NAME_SET.has(name);

// `browser_tabs` opens a page only for `new`; list, select and close touch no document.
export const canStartDownload = (toolName: string, args: Record<string, unknown> = {}): boolean => {
  if (toolName === 'browser_tabs') {
    return args['action'] === 'new';
  }

  return DOWNLOAD_CAPABLE_TOOL_SET.has(toolName);
};

export const isNavigateDownloadStep = (
  toolName: string,
  args: Record<string, unknown> = {}
): boolean =>
  NAVIGATE_BROWSER_TOOL_NAME_SET.has(toolName) ||
  (toolName === 'browser_tabs' && args['action'] === 'new');

export const runsPageCode = (toolName: string): boolean => PAGE_CODE_TOOL_SET.has(toolName);
