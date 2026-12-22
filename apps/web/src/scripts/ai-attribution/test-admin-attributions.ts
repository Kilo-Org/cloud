/**
 * Test script to hit the AI Attribution Worker's /admin/attributions endpoint.
 *
 * `/admin/*` routes run STS-only in every environment: they accept only an STS
 * `web` bearer token (`ai-attribution:admin.read`) and refuse `X-Admin-Secret`.
 * Defaults to the local dev Worker (http://localhost:8787). Set
 * `AI_ATTRIBUTION_STS_TOKEN` to a scoped STS bearer token and optionally
 * `AI_ATTRIBUTION_SERVICE_URL` to target another origin.
 *
 * Usage:
 *   pnpm script:run ai-attribution test-admin-attributions <organization_id> <project_id> <file_path> [branch]
 *
 * Example:
 *   pnpm script:run ai-attribution test-admin-attributions org-123 my-project src/index.ts
 *   pnpm script:run ai-attribution test-admin-attributions org-123 my-project src/index.ts main
 */

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

const DEFAULT_SERVICE_URL = 'http://localhost:8787';
// The WHATWG URL parser keeps the brackets on an IPv6 hostname.
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
  '::1': true,
};

function resolveServiceUrl(): URL {
  let url: URL;
  try {
    url = new URL(getEnvVariable('AI_ATTRIBUTION_SERVICE_URL') || DEFAULT_SERVICE_URL);
  } catch {
    // Never echo the raw value: an invalid URL may contain credentials.
    console.error('Error: AI_ATTRIBUTION_SERVICE_URL is not a valid URL');
    process.exit(1);
  }
  if (url.username !== '' || url.password !== '') {
    console.error('Error: AI_ATTRIBUTION_SERVICE_URL must not contain credentials');
    process.exit(1);
  }
  const loopback = Object.hasOwn(LOOPBACK_HOSTS, url.hostname);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url;
  console.error(
    'Error: AI_ATTRIBUTION_SERVICE_URL must be https, or http on localhost, 127.0.0.1 or [::1]'
  );
  process.exit(1);
}

export async function run(
  organization_id?: string,
  project_id?: string,
  file_path?: string,
  branch?: string
): Promise<void> {
  if (!organization_id || !project_id || !file_path) {
    console.error(
      'Usage: pnpm script:run ai-attribution test-admin-attributions <organization_id> <project_id> <file_path> [branch]'
    );
    console.error('');
    console.error('Arguments:');
    console.error('  organization_id  - The organization ID');
    console.error('  project_id       - The project ID');
    console.error('  file_path        - The file path to query');
    console.error('  branch           - (optional) Filter by specific branch');
    process.exit(1);
  }

  const stsToken = getEnvVariable('AI_ATTRIBUTION_STS_TOKEN');
  if (!stsToken) {
    console.error('Error: AI_ATTRIBUTION_STS_TOKEN environment variable is not set');
    process.exit(1);
  }

  const url = new URL('/admin/attributions', resolveServiceUrl());
  url.searchParams.set('organization_id', organization_id);
  url.searchParams.set('project_id', project_id);
  url.searchParams.set('file_path', file_path);
  if (branch) {
    url.searchParams.set('branch', branch);
  }

  console.log('Request URL:', url.toString());
  console.log('');

  const response = await fetch(url.toString(), {
    method: 'GET',
    // A redirect would carry Authorization to another origin.
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${stsToken}`,
    },
  });

  console.log('Response Status:', response.status, response.statusText);
  console.log('');

  const json = await response.json();
  console.log('Response Body:');
  console.log(JSON.stringify(json, null, 2));

  if (!response.ok) {
    process.exit(1);
  }
}
