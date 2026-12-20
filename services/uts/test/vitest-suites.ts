/**
 * Unit tests that need the Workers runtime: either `cloudflare:test` directly or
 * `test/runtime/test-env` bindings. They run in the Workers pool with test/runtime;
 * every other test/unit file runs in the Node unit project.
 */
export const WORKERS_UNIT_TEST_FILES = [
  'test/unit/broker-proof.test.ts',
  'test/unit/client-context-logs.test.ts',
  'test/unit/fetch-timeout.test.ts',
  'test/unit/lazy-import.test.ts',
  'test/unit/native-signin.test.ts',
  'test/unit/oauth-params.test.ts',
  'test/unit/passkey-signin.test.ts',
  'test/unit/scheduled.test.ts',
  'test/unit/security-principal.test.ts',
  'test/unit/signer-keys.test.ts',
  'test/unit/signin-native-scope.test.ts',
  'test/unit/signin-providers.test.ts',
  'test/unit/signup-ja4.test.ts',
  'test/unit/sts-callers.test.ts',
  'test/unit/subject-sso-authority.test.ts',
  'test/unit/widget-grants.test.ts',
] as const;

/** Runtime tests that need no Workers runtime and run in the Node unit project. */
export const NODE_RUNTIME_TEST_FILES = ['test/runtime/personal-grant-sso.test.ts'] as const;
