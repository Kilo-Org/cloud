import { describe, expect, test } from '@jest/globals';
import swaggerUiPackage from 'swagger-ui-dist/package.json';
import packageJson from '../../../../package.json';
import { GET } from './route';

const swaggerUiVersion = packageJson.dependencies['swagger-ui-dist'];

describe('GET /api/docs', () => {
  test('pins swagger-ui-dist to the version used for the asset path', () => {
    expect(swaggerUiVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(swaggerUiPackage.version).toBe(swaggerUiVersion);
  });

  test('references Swagger UI assets for the pinned version', async () => {
    const body = await GET().text();

    expect(body).toContain(
      `<link rel="stylesheet" href="/api-docs/swagger-ui/${swaggerUiVersion}/swagger-ui.css" />`
    );
    expect(body).toContain(
      `<script src="/api-docs/swagger-ui/${swaggerUiVersion}/swagger-ui-bundle.js"></script>`
    );
  });

  test('derives asset URLs from the swagger-ui-dist version declared in package.json', async () => {
    const derivedVersion = '9.8.7';
    let body = '';

    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('../../../../package.json', () => ({
          __esModule: true,
          default: { dependencies: { 'swagger-ui-dist': derivedVersion } },
        }));
        const isolated = await import('./route');
        body = await isolated.GET().text();
      } finally {
        jest.dontMock('../../../../package.json');
      }
    });

    expect(body).toContain(`/api-docs/swagger-ui/${derivedVersion}/swagger-ui.css`);
    expect(body).toContain(`/api-docs/swagger-ui/${derivedVersion}/swagger-ui-bundle.js`);
    expect(body).not.toContain(swaggerUiVersion);
  });

  test('renders Swagger UI as read-only without submit controls', async () => {
    const response = GET();
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(body).toContain('supportedSubmitMethods: []');
    expect(body).toContain('tryItOutEnabled: false');
    expect(body).toContain('.swagger-ui .auth-wrapper');
    expect(body).toContain('.swagger-ui .authorization__btn');
    expect(body).toContain('display: none !important');
    expect(body).toContain('Swagger UI generated from the Kilo Code OpenAPI document.');
    expect(body).not.toContain('tRPC OpenAPI document');
  });
});
