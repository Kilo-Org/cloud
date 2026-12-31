// generated from system-search-contract.json; do not edit by hand.

export const SYSTEM_SEARCH_CONTRACT = {
  timeoutSeconds: 30,
  errors: {
    timeout: {
      code: 'ERR_SYSTEM_SEARCH_TIMEOUT',
      message: 'The system search index did not respond.',
    },
    unresolved: {
      code: 'ERR_SYSTEM_SEARCH_UNRESOLVED',
      message: 'The system search index could not resolve this result.',
    },
  },
} as const;
