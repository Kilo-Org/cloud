import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { feedOrigin, managerOrigin, stsOrigin, utsOrigin } from '../../../../dev/local/auth/paths';
import { repoRoot } from './repo';

// Checked-in defaults that repeat an issuer or a development port must agree with the catalog
// entry that owns the fact (`STS_ISSUERS`, `UTS_ENDPOINTS`, the STS manifest's local block).
// Deliberate overrides stay free: only each surface's own default is compared.

const StsManifestSchema = z.looseObject({
  dev: z.looseObject({ port: z.number() }),
  vars: z.looseObject({ STS_ISSUER: z.string(), STS_ISSUER_SECONDARY: z.string() }),
  env: z.looseObject({
    local: z.looseObject({
      vars: z.looseObject({
        STS_ISSUER: z.string(),
        STS_ISSUER_SECONDARY: z.string(),
        MANAGER_BASE_URL: z.string(),
      }),
    }),
  }),
});

const stsManifest = () =>
  StsManifestSchema.parse(
    experimental_readRawConfig({ config: join(repoRoot, 'services/sts/wrangler.jsonc') }).rawConfig
  );

/** The previous production origin of cutover step 3: dual-accepted everywhere while its tokens drain. */
const PREVIOUS_STS_ISSUER = 'https://sts.kiloapps.io';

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

const GitHubEgressTemplateSchema = z.looseObject({
  Resources: z.looseObject({
    LaunchTemplate: z.looseObject({
      Properties: z.looseObject({
        LaunchTemplateData: z.looseObject({
          UserData: z.looseObject({
            'Fn::Base64': z.looseObject({
              'Fn::Sub': z.string(),
            }),
          }),
        }),
      }),
    }),
  }),
});

function githubEgressUserData(): string {
  const template = GitHubEgressTemplateSchema.parse(
    JSON.parse(
      readFileSync(join(repoRoot, 'services/github-egress/deploy/aws/template.egress.json'), 'utf8')
    ) as unknown
  );
  return template.Resources.LaunchTemplate.Properties.LaunchTemplateData.UserData['Fn::Base64'][
    'Fn::Sub'
  ];
}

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
    expect(manifest.env.local.vars.MANAGER_BASE_URL).toBe(managerOrigin);
  });

  it('dual-accepts the previous production issuer in production STS only (cutover step 3)', () => {
    const manifest = stsManifest();
    expect(manifest.vars.STS_ISSUER).toBe(STS_ISSUERS.production);
    expect(manifest.vars.STS_ISSUER_SECONDARY).toBe(PREVIOUS_STS_ISSUER);
    expect(manifest.env.local.vars.STS_ISSUER_SECONDARY).toBe('');
  });

  it.each(STS_RECEIVER_MANIFESTS)(
    'dual-accepts the previous production issuer in production vars of %s only',
    path => {
      const manifest = receiverManifest(path);
      expect(manifest.vars?.STS_ISSUER_SECONDARY).toBe(PREVIOUS_STS_ISSUER);
      for (const block of Object.values(manifest.env ?? {})) {
        expect(block.vars?.STS_ISSUER_SECONDARY ?? '').toBe('');
      }
    }
  );

  it('dual-accepts the previous production issuer in the AWS GitHub egress stack', () => {
    const userData = githubEgressUserData();
    expect(userData).toContain(`STS_ISSUER_SECONDARY=${PREVIOUS_STS_ISSUER}\n`);
    expect(userData).not.toContain(`STS_ISSUER_SECONDARY=${STS_ISSUERS.production}\n`);
  });

  it('serves the local STS issuer on the manifest dev port', () => {
    expect(stsManifest().dev.port).toBe(Number(new URL(LOCAL_STS_ISSUER).port));
  });

  it('points the local stack paths at the development catalog entries', () => {
    expect(stsOrigin).toBe(LOCAL_STS_ISSUER);
    expect(utsOrigin).toBe(UTS_ENDPOINTS.development.issuer);
    expect(feedOrigin).toBe(UTS_ENDPOINTS.development.feedOrigin);
  });
});
