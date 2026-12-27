// RFC 9728 §3.1 document for the web STS canary route. next.config.mjs is plain ESM and cannot
// import the TypeScript contract package, so this literal is kept in parity with
// `STS_CANARY_WEB_METADATA_PATH` and `STS_CANARY_WEB_PATH` by src/lib/sts-canary-metadata.test.ts.
export const STS_CANARY_METADATA_REWRITE = {
  source: '/.well-known/oauth-protected-resource/api/internal/sts-canary',
  destination: '/api/internal/sts-canary/metadata',
};
