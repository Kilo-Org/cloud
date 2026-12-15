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

  it('keeps the dedicated-zone secondary issuer dormant in every STS manifest block', () => {
    const manifest = stsManifest();
    expect(manifest.vars.STS_ISSUER_SECONDARY).toBe('');
    expect(manifest.env.local.vars.STS_ISSUER_SECONDARY).toBe('');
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
