export const config = {
  // The migration hook prints one line and exits 0 unless the project's production environment
  // holds STEP1_WRITER_TOKEN; see scripts/secrets-migration/batch-copy/vercel-export-build.mjs.
  buildCommand:
    'node ../../scripts/secrets-migration/batch-copy/vercel-export-build.mjs kilocode-ai-gateway && pnpm run build',
  regions: ['fra1', 'sfo1'],
  skipMiddlewareRequestBody: true,
};
