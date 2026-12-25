import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const swaggerUiDist = require('swagger-ui-dist');

// Keep in sync with swaggerUiAssetBaseUrl in src/app/api/docs/route.ts and the
// swagger-ui-dist pin in package.json. next.config.mjs serves this versioned
// path with `Cache-Control: public, max-age=31536000, immutable`, so a version
// bump must move the copied assets and route URL together.
const swaggerUiVersion = '5.32.6';
const sourceDir = swaggerUiDist.getAbsoluteFSPath();
const destinationDir = new URL(
  `../public/api-docs/swagger-ui/${swaggerUiVersion}/`,
  import.meta.url
);

await mkdir(destinationDir, { recursive: true });

await Promise.all([
  copyFile(
    join(sourceDir, 'swagger-ui-bundle.js'),
    new URL('swagger-ui-bundle.js', destinationDir)
  ),
  copyFile(join(sourceDir, 'swagger-ui.css'), new URL('swagger-ui.css', destinationDir)),
]);
