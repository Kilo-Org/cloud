import { generateKeyPairSync } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_configs,
  cloud_agent_code_reviews,
  github_app_installations,
  github_review_repository_assignments,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { prepareReviewPayload } from './prepare-review-payload';
import type { CodeReviewAgentConfig } from '@kilocode/db/schema-types';

jest.mock('@/lib/integrations/platforms/github/adapter', () =>
  jest.requireActual('../../integrations/platforms/github/adapter')
);

const SOURCE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const FRONTEND_BLOB = '1'.repeat(40);
const BACKEND_TREE = '2'.repeat(40);
const API_BLOB = '3'.repeat(40);
const SYMLINK_BLOB = '4'.repeat(40);
const ENV_BLOB = '5'.repeat(40);

const DELEGATED_INSTALLATION_ID = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const DELEGATED_REPOSITORY_ID = 424242;
const SCOPED_REVIEW_TOKEN = 'synthetic-review-scoped-token';
const INSTALLATION_READ_TOKEN = 'synthetic-installation-read-token';

function file(content: string) {
  return { type: 'file', encoding: 'base64', content: Buffer.from(content).toString('base64') };
}

function requestPath(input: string | URL | Request): string {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    .pathname;
}

function requestOrigin(input: string | URL | Request): string {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    .origin;
}

function requestAuthorization(init?: RequestInit): string | null {
  return new Headers(init?.headers).get('authorization');
}

it('prepares the real prompt and persists import metadata with only GitHub HTTP faked', async () => {
  const originalAppId = process.env.GITHUB_APP_ID;
  const originalPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY;
  process.env.GITHUB_APP_ID = '123456';
  process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;

  const requests: URL[] = [];
  const file = (content: string) => ({
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(content).toString('base64'),
  });
  const http = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    requests.push(url);
    if (url.origin !== 'https://api.github.com')
      throw new Error('Unexpected non-GitHub HTTP request');
    if (url.pathname.includes('/contents/') || url.pathname.startsWith('/repos/acme/guidelines')) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    let body: unknown;
    let status = 200;
    switch (url.pathname) {
      case '/app/installations/987654/access_tokens':
        body = {
          token: 'synthetic-installation-token',
          expires_at: '2099-01-01T00:00:00.000Z',
          permissions: { contents: 'read', pull_requests: 'write' },
          repository_selection: 'selected',
        };
        status = 201;
        break;
      case '/repos/acme/app':
        body = { size: 1024 };
        break;
      case '/repos/acme/app/contents/REVIEW.md':
        expect(url.searchParams.get('ref')).toBe('release');
        body = file(
          '---\nextends:\n  - acme/guidelines:frontend.md\n  - acme/guidelines:backend/api.md\n  - acme/guidelines:missing.md\n  - acme/guidelines:secrets.md\n  - acme/blocked:policy.md\n  - acme/inaccessible:policy.md\n  - "acme/guidelines:bad\\u0000.md"\n---\nRepository-specific rules.'
        );
        break;
      case '/repos/acme/guidelines':
        body = { default_branch: 'policy/main' };
        break;
      case '/repos/acme/guidelines/git/ref/heads/policy%2Fmain':
      case '/repos/acme/guidelines/git/ref/heads/policy/main':
      case '/repos/acme/guidelines/git/ref/heads%2Fpolicy%2Fmain':
        body = { object: { sha: SOURCE_SHA, type: 'commit' } };
        break;
      case `/repos/acme/guidelines/git/trees/${SOURCE_SHA}`:
        body = {
          tree: [
            { path: 'frontend.md', mode: '100644', type: 'blob', sha: FRONTEND_BLOB, size: 80 },
            { path: 'backend', mode: '040000', type: 'tree', sha: BACKEND_TREE },
            { path: 'secrets.md', mode: '120000', type: 'blob', sha: SYMLINK_BLOB, size: 4 },
            { path: '.env', mode: '100644', type: 'blob', sha: ENV_BLOB, size: 30 },
          ],
          truncated: false,
        };
        break;
      case `/repos/acme/guidelines/git/trees/${BACKEND_TREE}`:
        body = {
          tree: [{ path: 'api.md', mode: '100644', type: 'blob', sha: API_BLOB, size: 17 }],
          truncated: false,
        };
        break;
      case `/repos/acme/guidelines/git/blobs/${FRONTEND_BLOB}`:
        body = file('---\nextends: [acme/guidelines:nested.md]\n---\nShared frontend rules.');
        break;
      case `/repos/acme/guidelines/git/blobs/${API_BLOB}`:
        body = file('Shared API rules.');
        break;
      case '/repos/acme/inaccessible':
        body = { message: 'Not Found' };
        status = 404;
        break;
      case '/repos/acme/app/issues/42/comments':
      case '/repos/acme/app/pulls/42/comments':
        body = [];
        break;
      case '/repos/acme/app/pulls/42':
        body = { head: { sha: HEAD_SHA } };
        break;
      default:
        throw new Error(`Unexpected GitHub HTTP path: ${url.pathname}`);
    }
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });

  try {
    const user = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: '987654',
        platform_account_id: '765432',
        platform_account_login: 'acme',
        repository_access: 'selected',
        integration_status: 'active',
        github_app_type: 'standard',
        github_connection_role: 'workflow',
      })
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        platform_integration_id: integration.id,
        repo_full_name: 'acme/app',
        pr_number: 42,
        pr_url: 'https://github.com/acme/app/pull/42',
        pr_title: 'Synthetic guideline import test',
        pr_author: 'synthetic-author',
        base_ref: 'release',
        head_ref: 'feature',
        head_sha: HEAD_SHA,
        platform: 'github',
        status: 'pending',
      })
      .returning();
    const config = {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
      disable_review_md: false,
      review_guideline_source_repositories: ['acme/guidelines', 'acme/inaccessible'],
    } satisfies CodeReviewAgentConfig;
    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: user.id, userId: user.id },
      agentConfig: { config },
    });
    const prompt = payload.sessionInput.prompt;
    expect(prompt).toContain('## Source: acme/guidelines:frontend.md');
    expect(prompt).toContain('## Source: acme/guidelines:backend/api.md');
    expect(prompt).toContain('## Source: acme/app:REVIEW.md');
    expect(prompt.indexOf('Shared frontend rules.')).toBeLessThan(
      prompt.indexOf('Shared API rules.')
    );
    expect(prompt.indexOf('Shared API rules.')).toBeLessThan(
      prompt.indexOf('Repository-specific rules.')
    );
    expect(prompt).toContain('The repository text wins on conflict.');
    expect(prompt).not.toContain('extends:');
    expect(prompt).not.toContain('nested.md');
    expect(prompt).not.toContain('# WHAT TO REVIEW');
    expect(payload.sessionInput.upstreamBranch).toBe('refs/pull/42/head');
    const [saved] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, review.id));
    expect(saved).toMatchObject({
      repository_review_instructions_used: true,
      repository_review_instructions_ref: 'release',
      repository_review_instructions_truncated: false,
      repository_review_instructions_imports: [
        { source: 'acme/guidelines:frontend.md', sha: SOURCE_SHA, status: 'imported' },
        { source: 'acme/guidelines:backend/api.md', sha: SOURCE_SHA, status: 'imported' },
        { source: 'acme/guidelines:missing.md', sha: SOURCE_SHA, status: 'not_found' },
        { source: 'acme/guidelines:secrets.md', sha: SOURCE_SHA, status: 'not_found' },
        { source: 'acme/blocked:policy.md', sha: null, status: 'not_allowed' },
        { source: 'acme/inaccessible:policy.md', sha: null, status: 'not_accessible' },
        { source: 'acme/guidelines:bad\ufffd.md', sha: null, status: 'invalid' },
      ],
    });
    expect(requests.filter(url => url.pathname === '/repos/acme/guidelines')).toHaveLength(1);
    expect(requests.filter(url => url.pathname.includes('/git/ref/'))).toHaveLength(1);
    expect(requests.some(url => url.pathname.includes('/acme/blocked'))).toBe(false);
    expect(requests.some(url => url.pathname.includes('nested.md'))).toBe(false);
    expect(requests.some(url => url.pathname.includes('/acme/guidelines/contents/'))).toBe(false);
    expect(
      requests.filter(url => url.pathname.startsWith('/repos/acme/guidelines/git/blobs/'))
    ).toHaveLength(2);

    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'github',
      created_by: user.id,
      config: { ...config, review_guideline_source_repositories: [] },
    });
    await db
      .update(cloud_agent_code_reviews)
      .set({ status: 'completed' })
      .where(eq(cloud_agent_code_reviews.id, review.id));
    const [manual] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        platform_integration_id: integration.id,
        repo_full_name: 'acme/app',
        pr_number: 42,
        pr_url: 'https://github.com/acme/app/pull/42',
        pr_title: 'Synthetic queued manual review',
        pr_author: 'synthetic-author',
        base_ref: 'release',
        head_ref: 'feature',
        head_sha: HEAD_SHA,
        manual_config: { agentConfig: config, instructions: null, outputMode: 'provider' },
      })
      .returning();
    const manualPayload = await prepareReviewPayload({
      reviewId: manual.id,
      owner: { type: 'user', id: user.id, userId: user.id },
      agentConfig: { config },
    });
    expect(manualPayload.sessionInput.prompt).not.toContain('Shared frontend rules.');
    expect(manualPayload.sessionInput.prompt).toContain('Repository-specific rules.');
    const [savedManual] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, manual.id));
    expect(savedManual.repository_review_instructions_imports?.map(entry => entry.status)).toEqual([
      'not_allowed',
      'not_allowed',
      'not_allowed',
      'not_allowed',
      'not_allowed',
      'not_allowed',
      'invalid',
    ]);
    expect(requests.filter(url => url.pathname === '/repos/acme/guidelines')).toHaveLength(1);
  } finally {
    http.mockRestore();
    if (originalAppId === undefined) delete process.env.GITHUB_APP_ID;
    else process.env.GITHUB_APP_ID = originalAppId;
    if (originalPrivateKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
    else process.env.GITHUB_APP_PRIVATE_KEY = originalPrivateKey;
  }
});

it('keeps a delegated review token on its repository and reads imports with a server token', async () => {
  const originalAppId = process.env.GITHUB_APP_ID;
  const originalPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY;
  process.env.GITHUB_APP_ID = '123456';
  process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;

  const tokenRequests: Array<{ repository_ids?: number[] }> = [];
  const http = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (requestOrigin(input) !== 'https://api.github.com')
      throw new Error('Unexpected non-GitHub HTTP request');
    const respond = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const path = requestPath(input);
    switch (path) {
      case `/app/installations/${DELEGATED_INSTALLATION_ID}/access_tokens`: {
        const body = JSON.parse(String(init?.body ?? '{}')) as { repository_ids?: number[] };
        tokenRequests.push(body);
        return respond(
          {
            token: body.repository_ids ? SCOPED_REVIEW_TOKEN : INSTALLATION_READ_TOKEN,
            expires_at: '2099-01-01T00:00:00.000Z',
            permissions: { contents: 'read', pull_requests: 'write' },
            repository_selection: 'selected',
          },
          201
        );
      }
      case '/repos/acme/app':
        return respond({ size: 1024 });
      case '/repos/acme/app/contents/REVIEW.md':
        // The root REVIEW.md is read from the reviewed repository with the session token.
        expect(requestAuthorization(init)).toBe(`token ${SCOPED_REVIEW_TOKEN}`);
        return respond(
          file('---\nextends:\n  - acme/guidelines:frontend.md\n---\nRepository-specific rules.')
        );
      case '/repos/acme/guidelines':
        expect(requestAuthorization(init)).toBe(`token ${INSTALLATION_READ_TOKEN}`);
        return respond({ default_branch: 'main' });
      case '/repos/acme/guidelines/git/ref/heads/main':
        expect(requestAuthorization(init)).toBe(`token ${INSTALLATION_READ_TOKEN}`);
        return respond({ object: { sha: SOURCE_SHA, type: 'commit' } });
      case `/repos/acme/guidelines/git/trees/${SOURCE_SHA}`:
        expect(requestAuthorization(init)).toBe(`token ${INSTALLATION_READ_TOKEN}`);
        return respond({
          tree: [
            { path: 'frontend.md', mode: '100644', type: 'blob', sha: FRONTEND_BLOB, size: 80 },
          ],
          truncated: false,
        });
      case `/repos/acme/guidelines/git/blobs/${FRONTEND_BLOB}`:
        expect(requestAuthorization(init)).toBe(`token ${INSTALLATION_READ_TOKEN}`);
        return respond(file('Shared frontend rules.'));
      case '/repos/acme/app/issues/42/comments':
      case '/repos/acme/app/pulls/42/comments':
        return respond([]);
      case '/repos/acme/app/pulls/42':
        return respond({ head: { sha: HEAD_SHA } });
      default:
        throw new Error(`Unexpected GitHub HTTP path: ${path}`);
    }
  });

  try {
    const user = await insertTestUser();
    const [reviewOrganization] = await db
      .insert(organizations)
      .values({ name: 'Guideline review organization', created_by_kilo_user_id: user.id })
      .returning();
    const [holderOrganization] = await db
      .insert(organizations)
      .values({
        name: 'Guideline workflow holder',
        parent_organization_id: reviewOrganization.id,
        created_by_kilo_user_id: user.id,
      })
      .returning();
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: DELEGATED_INSTALLATION_ID,
        account_login: 'acme',
        account_type: 'Organization',
        lifecycle_state: 'active',
        sharing_mode: 'web_cloud_agent',
      })
      .returning();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: holderOrganization.id,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: DELEGATED_INSTALLATION_ID,
      platform_account_id: '765432',
      platform_account_login: 'acme',
      repository_access: 'all',
      integration_status: 'active',
      github_app_type: 'standard',
      github_installation_id: installation.id,
      github_connection_role: 'workflow',
    });
    const [sharedIntegration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: reviewOrganization.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: DELEGATED_INSTALLATION_ID,
        platform_account_id: '765432',
        platform_account_login: 'acme',
        repository_access: 'selected',
        integration_status: 'active',
        github_app_type: 'standard',
        github_installation_id: installation.id,
        github_connection_role: 'agent_only',
      })
      .returning();
    await db.insert(github_review_repository_assignments).values({
      github_installation_id: installation.id,
      repository_id: DELEGATED_REPOSITORY_ID,
      organization_id: reviewOrganization.id,
      created_by: user.id,
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_organization_id: reviewOrganization.id,
        platform_integration_id: sharedIntegration.id,
        repo_full_name: 'acme/app',
        provider_repository_id: String(DELEGATED_REPOSITORY_ID),
        pr_number: 42,
        pr_url: 'https://github.com/acme/app/pull/42',
        pr_title: 'Synthetic delegated guideline import test',
        pr_author: 'synthetic-author',
        base_ref: 'release',
        head_ref: 'feature',
        head_sha: HEAD_SHA,
        platform: 'github',
        status: 'pending',
      })
      .returning();
    const config = {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
      disable_review_md: false,
      review_guideline_source_repositories: ['acme/guidelines'],
    } satisfies CodeReviewAgentConfig;

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: reviewOrganization.id, userId: user.id },
      agentConfig: { config },
    });

    // The dispatched token is the one minted for the reviewed repository only.
    expect(payload.sessionInput).toMatchObject({
      githubToken: SCOPED_REVIEW_TOKEN,
      githubIntegrationId: sharedIntegration.id,
      githubAccessPurpose: 'agent',
      githubRepositoryId: DELEGATED_REPOSITORY_ID,
    });
    expect(
      tokenRequests
        .filter(body => body.repository_ids !== undefined)
        .map(body => body.repository_ids)
    ).toEqual([[DELEGATED_REPOSITORY_ID]]);
    expect(payload.sessionInput.prompt).toContain('## Source: acme/guidelines:frontend.md');
    expect(payload.sessionInput.prompt).toContain('Shared frontend rules.');
    expect(payload.sessionInput.prompt).toContain('Repository-specific rules.');
    const [saved] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, review.id));
    expect(saved.repository_review_instructions_imports).toEqual([
      { source: 'acme/guidelines:frontend.md', sha: SOURCE_SHA, status: 'imported' },
    ]);
  } finally {
    http.mockRestore();
    if (originalAppId === undefined) delete process.env.GITHUB_APP_ID;
    else process.env.GITHUB_APP_ID = originalAppId;
    if (originalPrivateKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
    else process.env.GITHUB_APP_PRIVATE_KEY = originalPrivateKey;
  }
});
