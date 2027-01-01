import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CODE_REVIEW_PRODUCTION_ORIGIN,
  EVENT_SERVICE_PRODUCTION_ORIGIN,
  LOCAL_STS_ISSUER,
  MANAGER_PRODUCTION_BASE_URL,
  MANAGER_PRODUCTION_PROJECT_ID,
  O11Y_LOCAL_ORIGIN,
  O11Y_PRODUCTION_ORIGIN,
  STS_ISSUERS,
  USAGE_INGEST_PRODUCTION_ORIGIN,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { usageIngestPublishUrl } from '../../../../packages/usage-contracts/src/index';
import { localAuthOrigins } from '../../../../dev/local/auth/paths';
import { repoRoot } from './repo';

// Checked-in defaults that repeat an issuer or a development port must agree with the catalog
// entry that owns the fact (`STS_ISSUERS`, `UTS_ENDPOINTS`, the STS manifest's local block).
// Deliberate overrides stay free: only each surface's own default is compared.
vi.hoisted(() => {
  vi.stubEnv('KILO_PORT_OFFSET', '0');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const StsManifestSchema = z.looseObject({
  dev: z.looseObject({ port: z.number() }),
  vars: z.looseObject({
    STS_ISSUER: z.string(),
    STS_ISSUER_SECONDARY: z.string().optional(),
    MANAGER_BASE_URL: z.string(),
    MANAGER_PROJECT_ID: z.string(),
  }),
  env: z.looseObject({
    local: z.looseObject({
      vars: z.looseObject({
        STS_ISSUER: z.string(),
        STS_ISSUER_SECONDARY: z.string().optional(),
        MANAGER_BASE_URL: z.string(),
      }),
    }),
  }),
});

const stsManifest = () =>
  StsManifestSchema.parse(
    experimental_readRawConfig({ config: join(repoRoot, 'services/sts/wrangler.jsonc') }).rawConfig
  );

const ReceiverManifestSchema = z.looseObject({
  vars: z.looseObject({ STS_ISSUER_SECONDARY: z.string().optional() }).optional(),
  env: z
    .record(
      z.string(),
      z.looseObject({
        vars: z.looseObject({ STS_ISSUER_SECONDARY: z.string().optional() }).optional(),
      })
    )
    .optional(),
});

/**
 * Every Worker that verifies STS service tokens: the `@kilocode/worker-utils` internal
 * receivers and the direct `createVerifier` receivers (audit-relay, internal-read-proxy,
 * usage-ingest's canary, uts, uts-feed).
 */
const STS_RECEIVER_MANIFESTS = [
  'services/ai-attribution/wrangler.jsonc',
  'services/audit-relay/wrangler.jsonc',
  'services/auto-routing/wrangler.jsonc',
  'services/auto-routing-benchmark/wrangler.jsonc',
  'services/cloud-agent-next/wrangler.jsonc',
  'services/code-review-infra/wrangler.jsonc',
  'services/event-service/wrangler.jsonc',
  'services/git-token-service/wrangler.jsonc',
  'services/internal-read-proxy/wrangler.jsonc',
  'services/kilo-chat/wrangler.jsonc',
  'services/kiloclaw/wrangler.jsonc',
  'services/model-eval-ingest/wrangler.jsonc',
  'services/notifications/wrangler.jsonc',
  'services/o11y/wrangler.jsonc',
  'services/security-auto-analysis/wrangler.jsonc',
  'services/security-sync/wrangler.jsonc',
  'services/session-ingest/wrangler.jsonc',
  'services/session-sync/wrangler.jsonc',
  'services/usage-ingest/wrangler.jsonc',
  'services/user-data-export/wrangler.jsonc',
  'services/uts/wrangler.jsonc',
  'services/uts-feed/wrangler.jsonc',
  'services/webhook-agent-ingest/wrangler.jsonc',
];

const receiverManifest = (path: string) =>
  ReceiverManifestSchema.parse(
    experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig
  );

const UsageIngestManifestSchema = z.looseObject({
  name: z.string(),
  workers_dev: z.boolean().optional(),
  routes: z.array(z.looseObject({ pattern: z.string() })).optional(),
});

const usageIngestManifest = () =>
  UsageIngestManifestSchema.parse(
    experimental_readRawConfig({ config: join(repoRoot, 'services/usage-ingest/wrangler.jsonc') })
      .rawConfig
  );

const CodeReviewWorkerManifestSchema = z.looseObject({
  name: z.string(),
  workers_dev: z.boolean().optional(),
  routes: z.array(z.looseObject({ pattern: z.string() })).optional(),
});

const codeReviewWorkerManifest = () =>
  CodeReviewWorkerManifestSchema.parse(
    experimental_readRawConfig({
      config: join(repoRoot, 'services/code-review-infra/wrangler.jsonc'),
    }).rawConfig
  );

const ActionSchema = z.looseObject({
  inputs: z.looseObject({
    'sts-url': z.looseObject({ default: z.string() }),
  }),
});

const actionDefault = (name: string) =>
  ActionSchema.parse(
    parseYaml(
      readFileSync(join(repoRoot, '.github/actions', name, 'action.yml'), 'utf8')
    ) as unknown
  ).inputs['sts-url'].default;

describe('checked-in issuer and development-port defaults', () => {
  it.each(['sts-bundle', 'sts-db-lease', 'sts-github-app-token'])(
    'defaults the %s action sts-url input to the production STS issuer',
    name => {
      expect(actionDefault(name)).toBe(STS_ISSUERS.production);
    }
  );

  it('names each STS issuer and the local manager origin in the STS manifest', () => {
    const manifest = stsManifest();
    expect(manifest.vars.STS_ISSUER).toBe(STS_ISSUERS.production);
    expect(manifest.env.local.vars.STS_ISSUER).toBe(STS_ISSUERS.development);
    expect(manifest.env.local.vars.MANAGER_BASE_URL).toBe(localAuthOrigins(0).managerOrigin);
  });

  it('pins production manager coordinates to the shared contracts', () => {
    const manifest = stsManifest();
    expect(manifest.vars.MANAGER_BASE_URL).toBe(MANAGER_PRODUCTION_BASE_URL);
    expect(manifest.vars.MANAGER_PROJECT_ID).toBe(MANAGER_PRODUCTION_PROJECT_ID);
  });

  it('sets no secondary issuer on STS (the dedicated-zone cutover is complete)', () => {
    const manifest = stsManifest();
    expect(manifest.vars.STS_ISSUER).toBe(STS_ISSUERS.production);
    expect(manifest.vars.STS_ISSUER_SECONDARY).toBeUndefined();
    expect(manifest.env.local.vars.STS_ISSUER_SECONDARY).toBeUndefined();
  });

  it.each(STS_RECEIVER_MANIFESTS)('sets no secondary issuer in any block of %s', path => {
    const manifest = receiverManifest(path);
    expect(manifest.vars?.STS_ISSUER_SECONDARY).toBeUndefined();
    for (const block of Object.values(manifest.env ?? {})) {
      expect(block.vars?.STS_ISSUER_SECONDARY).toBeUndefined();
    }
  });

  it('serves the local STS issuer on the manifest dev port', () => {
    expect(stsManifest().dev.port).toBe(Number(new URL(LOCAL_STS_ISSUER).port));
  });

  it('keeps github-egress AWS template and bundle verifier aligned with the production STS issuer', () => {
    const egressTemplate = JSON.parse(
      readFileSync(join(repoRoot, 'services/github-egress/deploy/aws/template.egress.json'), 'utf8')
    ) as {
      Resources: {
        LaunchTemplate: {
          Properties: {
            LaunchTemplateData: {
              UserData: { 'Fn::Base64': { 'Fn::Sub': string } };
            };
          };
        };
      };
    };
    const userData =
      egressTemplate.Resources.LaunchTemplate.Properties.LaunchTemplateData.UserData['Fn::Base64'][
        'Fn::Sub'
      ];
    expect(userData).not.toContain('STS_ISSUER_SECONDARY');

    const verifierSource = readFileSync(
      join(repoRoot, 'services/github-egress/deploy/aws/verify-bundle.mjs'),
      'utf8'
    );
    expect(verifierSource).toContain('packages/sts-contracts/src/issuers.ts');
    expect(verifierSource).toContain('STS_ISSUERS.production');
    expect(verifierSource).not.toContain(`'${STS_ISSUERS.production}'`);
  });

  it('pins the event-service resource origin in the Worker env manifest', () => {
    const workers = parseYaml(readFileSync(join(repoRoot, 'config/env/workers.yaml'), 'utf8')) as {
      vars: Record<string, { production: string }>;
    };
    expect(workers.vars.STS_RESOURCE_ORIGIN_EVENT_SERVICE?.production).toBe(
      EVENT_SERVICE_PRODUCTION_ORIGIN
    );
  });

  it('pins the production usage-ingest URL in the Vercel env manifest', () => {
    const vercel = parseYaml(readFileSync(join(repoRoot, 'config/env/vercel.yaml'), 'utf8')) as {
      vars: Record<string, { production: string }>;
    };
    const url = vercel.vars.USAGE_INGEST_URL?.production;
    expect(url).toBe(usageIngestPublishUrl(USAGE_INGEST_PRODUCTION_ORIGIN));
    expect(new URL(url).origin).toBe(USAGE_INGEST_PRODUCTION_ORIGIN);
  });

  it('serves the canonical usage-ingest origin from the Worker ingress', () => {
    const manifest = usageIngestManifest();
    const hostname = new URL(USAGE_INGEST_PRODUCTION_ORIGIN).hostname;
    const viaWorkersDev =
      manifest.workers_dev === true &&
      hostname.endsWith('.workers.dev') &&
      hostname.split('.')[0] === manifest.name;
    const viaCustomDomain = (manifest.routes ?? []).some(route => route.pattern === hostname);
    expect(viaWorkersDev || viaCustomDomain).toBe(true);
  });

  it('pins the production code review worker URL in the Vercel env manifest', () => {
    const vercel = parseYaml(readFileSync(join(repoRoot, 'config/env/vercel.yaml'), 'utf8')) as {
      vars: Record<string, { production: string }>;
    };
    expect(vercel.vars.CODE_REVIEW_WORKER_URL?.production).toBe(CODE_REVIEW_PRODUCTION_ORIGIN);
  });

  it('serves the canonical code review worker origin from the Worker ingress', () => {
    const manifest = codeReviewWorkerManifest();
    const hostname = new URL(CODE_REVIEW_PRODUCTION_ORIGIN).hostname;
    const viaWorkersDev =
      manifest.workers_dev === true &&
      hostname.endsWith('.workers.dev') &&
      hostname.split('.')[0] === manifest.name;
    const viaCustomDomain = (manifest.routes ?? []).some(route => route.pattern === hostname);
    expect(viaWorkersDev || viaCustomDomain).toBe(true);
  });

  it('pins the production o11y origin in the Vercel env manifest', () => {
    const vercel = parseYaml(readFileSync(join(repoRoot, 'config/env/vercel.yaml'), 'utf8')) as {
      vars: Record<string, { production: string }>;
    };
    expect(vercel.vars.O11Y_SERVICE_URL_AI_GATEWAY?.production.trim()).toBe(O11Y_PRODUCTION_ORIGIN);
    expect(vercel.vars.O11Y_SERVICE_URL_APP?.production.trim()).toBe(O11Y_PRODUCTION_ORIGIN);
  });

  it('pins the local o11y origin in the local env manifest', () => {
    const local = parseYaml(readFileSync(join(repoRoot, 'config/env/local.yaml'), 'utf8')) as {
      vars: Record<string, { dev: string }>;
    };
    expect(local.vars.LOCAL_WEB_O11Y_SERVICE_URL?.dev).toBe(O11Y_LOCAL_ORIGIN);
  });

  it('points the local stack paths at the development catalog entries', () => {
    const { stsOrigin, utsOrigin, feedOrigin } = localAuthOrigins(0);
    expect(stsOrigin).toBe(LOCAL_STS_ISSUER);
    expect(utsOrigin).toBe(UTS_ENDPOINTS.development.issuer);
    expect(feedOrigin).toBe(UTS_ENDPOINTS.development.feedOrigin);
  });
});
