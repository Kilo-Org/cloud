import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { parse } from 'jsonc-parser';
import { selectRuntimeTarget, renderRuntimeTarget } from './runtime-target.js';
import {
  buildE2eWorkerConfig,
  buildLocalE2eWorkerConfig,
} from '../test/e2e/deploy/render-e2e-worker-config.mjs';

const startup = { mode: 'downloaded', image: 'runtime-free' } as const;
const release = {
  descriptorSha256: 'e'.repeat(64),
  bucket: 'runtime-test',
  baseImage:
    'registry.cloudflare.com/' + 'c'.repeat(32) + '/kilo-runtime-base@sha256:' + 'd'.repeat(64),
};
const baseline = () => ({
  vars: { EXISTING: 'keep' },
  containers: [
    {
      class_name: 'SandboxContainers',
      scheduling_policy: 'durable_object',
      images: { 'runtime-free': { dockerfile: './Dockerfile.containers.runtime-free' } },
    },
  ],
  env: {
    isolated: {
      vars: { EXISTING: 'isolated' },
      containers: [
        {
          class_name: 'SandboxContainers',
          scheduling_policy: 'durable_object',
          images: { 'runtime-free': { dockerfile: './Dockerfile.containers.runtime-free' } },
        },
      ],
    },
  },
});

it('renders the selected runtime-free digest and retains unrelated target settings', () => {
  const original = baseline();
  const output = renderRuntimeTarget({
    config: original,
    environment: 'production',
    startup,
    release,
  });
  expect(output.containers?.[0].images?.app).toBeUndefined();
  expect(output.containers?.[0].images?.['runtime-free']).toEqual({ image: release.baseImage });
  expect(output.vars).toMatchObject({
    EXISTING: 'keep',
    RUNTIME_STARTUP_MODE: 'downloaded',
    NATIVE_RUNTIME_IMAGE: 'runtime-free',
    RUNTIME_RELEASE_DESCRIPTOR: release.descriptorSha256,
  });
  expect(output.r2_buckets).toContainEqual({
    binding: 'RUNTIME_RELEASE_BUCKET',
    bucket_name: release.bucket,
  });
  expect(original.containers[0].images['runtime-free']).toEqual({
    dockerfile: './Dockerfile.containers.runtime-free',
  });
});
it('isolated rendering leaves production selection and vars untouched', () => {
  const output = renderRuntimeTarget({
    config: baseline(),
    environment: 'isolated',
    startup,
    release,
  });
  expect(output.vars).toEqual({ EXISTING: 'keep' });
  expect(output.env?.isolated).toMatchObject({
    vars: {
      EXISTING: 'isolated',
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
    },
    containers: [{ images: { 'runtime-free': { image: release.baseImage } } }],
  });
});
it.each([
  { mode: 'downloaded', image: 'all-in-one' },
  { mode: 'preinstalled', image: 'all-in-one' },
])('rejects retired deployment selection %s', startup => {
  expect(() => selectRuntimeTarget({ default: startup, targets: {} }, 'production')).toThrow();
});
it.each([
  { ids: [] },
  { ids: ['*'] },
  { ids: ['not-an-org-id'] },
  { ids: ['11111111-1111-4111-8111-111111111111'] },
])('rejects obsolete interactive org scope $ids', ({ ids: interactiveOrgIds }) => {
  expect(() =>
    selectRuntimeTarget({ default: { ...startup, interactiveOrgIds }, targets: {} }, 'production')
  ).toThrow();
});
it('renders the one published Kilo v2 release for every environment', () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../runtime-targets.json', import.meta.url), 'utf8')
  );
  expect(selectRuntimeTarget(catalog, 'dev')).toEqual(startup);
  for (const environment of ['production', 'isolated']) {
    const selected = selectRuntimeTarget(catalog, environment);
    expect(selected).toEqual(startup);
    const output = renderRuntimeTarget({
      config: baseline(),
      environment,
      startup: selected,
      release,
    });
    const target = environment === 'production' ? output : output.env?.isolated;
    const vars = (target as { vars?: Record<string, unknown> } | undefined)?.vars;
    expect(target).toMatchObject({
      vars: {
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        RUNTIME_RELEASE_DESCRIPTOR: release.descriptorSha256,
      },
    });
    expect(vars).not.toHaveProperty('RUNTIME_RELEASE_DESCRIPTOR_KILO2');
    expect(vars).not.toHaveProperty('RUNTIME_KILO2_ORG_IDS');
  }
});
it('rejects retired Kilo v1 and v2 rollout settings in Wrangler vars', () => {
  for (const name of [
    'RUNTIME_KILO2_ORG_IDS',
    'RUNTIME_KILO2_ALL_SESSION_ORG_IDS',
    'RUNTIME_RELEASE_DESCRIPTOR_KILO2',
  ]) {
    expect(() =>
      renderRuntimeTarget({
        config: { ...baseline(), vars: { [name]: '11111111-1111-4111-8111-111111111111' } },
        environment: 'production',
        startup,
        release,
      })
    ).toThrow('configuration drift');
  }
});
it('rejects manual cohort settings and secondary image drift', () => {
  const scopedVars = { ...baseline(), vars: { RUNTIME_INTERACTIVE_ORG_IDS: '*' } };
  expect(() =>
    renderRuntimeTarget({ config: scopedVars, environment: 'production', startup, release })
  ).toThrow('configuration drift');
  const imageDrift = baseline();
  Object.assign(imageDrift.containers[0].images, { 'runtime-free': { image: release.baseImage } });
  expect(() =>
    renderRuntimeTarget({ config: imageDrift, environment: 'production', startup, release })
  ).toThrow('configuration drift');
});
it('rejects manual Worker settings and image drift before rendering', () => {
  const varsDrift = { ...baseline(), vars: { RUNTIME_STARTUP_MODE: 'downloaded' } };
  expect(() =>
    renderRuntimeTarget({ config: varsDrift, environment: 'production', startup, release })
  ).toThrow('configuration drift');
  const imageDrift = baseline();
  imageDrift.containers[0].images['runtime-free'].dockerfile = './other';
  expect(() =>
    renderRuntimeTarget({ config: imageDrift, environment: 'production', startup, release })
  ).toThrow('configuration drift');
});
it('rejects an invalid startup pair in the target catalog', () => {
  expect(() =>
    selectRuntimeTarget(
      { default: { mode: 'preinstalled', image: 'runtime-free' }, targets: {} },
      'production'
    )
  ).toThrow();
});

it('an unlisted constructor environment inherits the default rather than the prototype', () => {
  const fallback = { mode: 'downloaded', image: 'runtime-free' };
  expect(selectRuntimeTarget({ default: fallback, targets: {} }, 'constructor')).toEqual(fallback);
});
it('rejects a misspelled mode in the catalog before publication lookup', () => {
  expect(() =>
    selectRuntimeTarget(
      { default: { mode: 'downlaoded', image: 'all-in-one' }, targets: {} },
      'production'
    )
  ).toThrow();
});

it('keeps verified downloaded runtime selection in deployed E2E configuration', () => {
  const source = parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const prepared = renderRuntimeTarget({
    config: source,
    environment: 'production',
    startup,
    release,
  });
  const output = buildE2eWorkerConfig(prepared, {
    fakeLlmHostname: 'fake.example.test',
  });
  expect(output.vars).toMatchObject({
    RUNTIME_STARTUP_MODE: 'downloaded',
    NATIVE_RUNTIME_IMAGE: 'runtime-free',
    RUNTIME_RELEASE_DESCRIPTOR: release.descriptorSha256,
  });
  expect(prepared.vars).toHaveProperty('KILO_TOKEN_ADMISSION_OBSERVATION_ENABLED', 'true');
  expect(output.vars).not.toHaveProperty('KILO_TOKEN_ADMISSION_OBSERVATION_ENABLED');
  expect(output.containers[0].images).toEqual({
    'runtime-free': { image: release.baseImage, dockerfile: undefined },
  });
  // The runtime bucket is production's publication bucket, so the e2e Worker
  // never binds it.
  expect(output).not.toHaveProperty('r2_buckets');
  // The E2E Worker is renamed, so it may not keep the broker binding whose props.caller names the
  // production Worker, and it may not inherit a later flip to the `sts` source.
  expect(output.services ?? []).not.toContainEqual(expect.objectContaining({ binding: 'STS' }));
  expect(output.vars).toMatchObject({ SECRETS_SOURCE: 'secrets-store' });
  expect(prepared.vars).toHaveProperty('CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST', 'sts');
  // The E2E Worker cannot mint STS credentials for outbound calls.
  for (const name of [
    'CALLBACK_SENDER_AUTH_WEB',
    'CALLBACK_SENDER_AUTH_CODE_REVIEW',
    'CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST',
    'CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS',
  ]) {
    expect(output.vars).not.toHaveProperty(name);
  }
});

it('rebases only the runtime-free base for local HTTP E2E startup', () => {
  const source = parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const output = buildLocalE2eWorkerConfig(source);
  expect(output.env.dev.containers[0].images).toEqual({
    'runtime-free': { dockerfile: '../Dockerfile.containers.runtime-free' },
  });
  expect(output.env.dev.r2_buckets).toContainEqual({
    binding: 'RUNTIME_RELEASE_BUCKET',
    bucket_name: 'cloud-agent-runtime-dev',
  });
});
