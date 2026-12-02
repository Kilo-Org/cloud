// Dormant one-off export entry for the pinned Pages build.
//
// This is not the deployed entry point. `scripts/build-export.mjs` copies it beside the pinned
// `dist/worker/index.js`, and an operator deploys it by path only inside an armed window. The
// ordinary `wrangler.jsonc` keeps `main: dist/worker/index.js`, so a normal deploy never uses it.
//
// The hook is off by construction: the run window is empty, so `exportSecrets` returns undefined
// before reading anything and every request reaches the pinned Worker unchanged. Arming it is a
// separate reviewed change that sets a real window and bearer hash in the run it ships with.
import worker from './index.js';
import { SECRET_EXPORT_PATH, exportSecrets } from './secret-export.mjs';

const RUN = Object.freeze({
  batchId: 'pages-dev-export-unarmed',
  // No bearer can match a 64-zero digest; the arming change replaces this with the real hash.
  bearerSha256: '0'.repeat(64),
  windowStart: 0,
  windowEnd: 0,
});

// `export *` keeps every named export of the pinned bundle (the Durable Object classes) on this
// module; the default handler below preserves its fetch, scheduled and other entry points.
export * from './index.js';

const serve = typeof worker === 'function' ? { fetch: worker } : worker;

if (typeof serve?.fetch !== 'function') {
  throw new TypeError('pinned Pages bundle has no fetch handler');
}

export default {
  ...serve,
  fetch(request, env, ctx) {
    if (!request.url.endsWith(SECRET_EXPORT_PATH)) return serve.fetch(request, env, ctx);
    return exportSecrets(request, env, 'workers/pages-dev', { run: RUN }).then(
      response => response ?? serve.fetch(request, env, ctx)
    );
  },
};
