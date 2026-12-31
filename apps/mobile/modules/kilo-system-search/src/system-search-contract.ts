// generated from system-search-contract.json; do not edit by hand.

export const SYSTEM_SEARCH_APP_SCHEME_PREFIX = 'kiloapp://';
export const SYSTEM_SEARCH_APP_GROUP_PREFIX = '/(app)/';

export const SYSTEM_SEARCH_TIMEOUT_SECONDS = 30;
export const SYSTEM_SEARCH_TIMEOUT_MESSAGE = 'The system search index did not respond.';

export const SYSTEM_SEARCH_TIMEOUT_ERROR_CODE = 'ERR_SYSTEM_SEARCH_TIMEOUT';
export const SYSTEM_SEARCH_UNRESOLVED_ERROR_CODE = 'ERR_SYSTEM_SEARCH_UNRESOLVED';

export const SYSTEM_SEARCH_SESSION_HREF_PREFIX = '/(app)/agent-chat/';
export const SYSTEM_SEARCH_PULL_REQUEST_HREF_PREFIX = '/(app)/pr-review/';
export const SYSTEM_SEARCH_FINDING_HREF_PREFIX = '/(app)/security-agent/';

export const SYSTEM_SEARCH_MOVED_HREF_PREFIXES: readonly (readonly [string, string])[] = [
  ['/(app)/(tabs)/(3_profile)/security-agent', '/(app)/security-agent'],
];
