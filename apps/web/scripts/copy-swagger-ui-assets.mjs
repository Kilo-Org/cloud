import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const swaggerUiDist = require('swagger-ui-dist');

// package.json dependencies['swagger-ui-dist'] is the single source of truth
// for the versioned Swagger UI asset path, shared with src/app/api/docs/route.ts.
// next.config.mjs serves this path with `Cache-Control: public, max-age=31536000, immutable`,
// so the declared pin must exactly match the installed package before copying.
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const swaggerUiVersion = packageJson.dependencies?.['swagger-ui-dist'];
if (
  typeof swaggerUiVersion !== 'string' ||
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(swaggerUiVersion)
) {
  throw new Error(
    `Expected an exact swagger-ui-dist version in apps/web/package.json, got ${JSON.stringify(swaggerUiVersion)}`
  );
}

const sourceDir = swaggerUiDist.getAbsoluteFSPath();
const installedSwaggerUi = JSON.parse(await readFile(join(sourceDir, 'package.json'), 'utf8'));
if (installedSwaggerUi.version !== swaggerUiVersion) {
  throw new Error(
    `Expected swagger-ui-dist ${swaggerUiVersion}, but installed version is ${installedSwaggerUi.version}`
  );
}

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
