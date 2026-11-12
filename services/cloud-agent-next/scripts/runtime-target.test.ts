import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { parse } from 'jsonc-parser';
import { selectRuntimeTarget, renderRuntimeTarget } from './runtime-target.js';
import {
  buildE2eWorkerConfig,
  buildLocalE2eWorkerConfig,
} from '../test/e2e/deploy/render-e2e-worker-config.mjs';
import {
  PR_MAINTENANCE_QUEUES,
  PR_MAINTENANCE_RECOVERY_CRON,
} from '../src/pr-maintenance/scheduling.js';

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
  { ids: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'] },
])('rejects obsolete interactive org scope $ids', ({ ids: interactiveOrgIds }) => {
  expect(() =>
    selectRuntimeTarget({ default: { ...startup, interactiveOrgIds }, targets: {} }, 'production')
  ).toThrow();
});
it('renders the published Kilo v2 release for its organization scope', () => {
  const kilo2 = {
    orgIds: ['9d278969-5453-4ae3-a51f-a8d2274a7b56', '11111111-1111-4111-8111-111111111111'],
  };
  const output = renderRuntimeTarget({
    config: baseline(),
    environment: 'production',
    startup: { ...startup, kilo2 },
    release: { ...release, kilo2DescriptorSha256: 'f'.repeat(64) },
  });
  expect(output.vars).toMatchObject({
    RUNTIME_RELEASE_DESCRIPTOR: release.descriptorSha256,
    RUNTIME_KILO2_ORG_IDS: kilo2.orgIds.join(','),
    RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'f'.repeat(64),
  });
  expect(output.vars).not.toHaveProperty('RUNTIME_KILO2_ALL_SESSION_ORG_IDS');
  expect(
    renderRuntimeTarget({
      config: baseline(),
      environment: 'production',
      startup,
      release: { ...release, kilo2DescriptorSha256: 'f'.repeat(64) },
    }).vars
  ).not.toHaveProperty('RUNTIME_KILO2_ORG_IDS');
  expect(() =>
    renderRuntimeTarget({
      config: baseline(),
      environment: 'production',
      startup: { ...startup, kilo2 },
      release,
    })
  ).toThrow('Kilo v2 runtime handoff');
  for (const invalid of [{ orgIds: [] }, { orgIds: ['*'] }, { ...kilo2, descriptorSha256: 'f' }])
    expect(() =>
      selectRuntimeTarget({ default: { ...startup, kilo2: invalid }, targets: {} }, 'production')
    ).toThrow();
  expect(() =>
    renderRuntimeTarget({
      config: { ...baseline(), vars: { RUNTIME_KILO2_ORG_IDS: kilo2.orgIds[0] } },
      environment: 'production',
      startup,
      release,
    })
  ).toThrow('configuration drift');
});
it('enables Kilo v2 for all accounts and session origins', () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../runtime-targets.json', import.meta.url), 'utf8')
  );
  const kilo2 = {
    orgIds: '*',
    allSessionOrgIds: '*',
  };
  expect(selectRuntimeTarget(catalog, 'dev').kilo2).toEqual(kilo2);
  for (const environment of ['production', 'isolated']) {
    const selected = selectRuntimeTarget(catalog, environment);
    expect(selected.kilo2).toEqual(kilo2);
    const output = renderRuntimeTarget({
      config: baseline(),
      environment,
      startup: selected,
      release: { ...release, kilo2DescriptorSha256: 'f'.repeat(64) },
    });
    const target = environment === 'production' ? output : output.env?.isolated;
    expect(target).toMatchObject({
      vars: {
        RUNTIME_KILO2_ORG_IDS: '*',
        RUNTIME_KILO2_ALL_SESSION_ORG_IDS: '*',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'f'.repeat(64),
      },
    });
  }
});
it('renders an all-session scope only inside the Kilo v2 organization scope', () => {
  const orgIds = ['9d278969-5453-4ae3-a51f-a8d2274a7b56', '11111111-1111-4111-8111-111111111111'];
  const rendered = (allSessionOrgIds: '*' | string[]) =>
    renderRuntimeTarget({
      config: baseline(),
      environment: 'production',
      startup: { ...startup, kilo2: { orgIds, allSessionOrgIds } },
      release: { ...release, kilo2DescriptorSha256: 'f'.repeat(64) },
    }).vars;
  expect(rendered([orgIds[0]])).toMatchObject({
    RUNTIME_KILO2_ALL_SESSION_ORG_IDS: orgIds[0],
  });
  for (const allSessionOrgIds of [
    '*',
    ['22222222-2222-4222-8222-222222222222'],
    [orgIds[0], '22222222-2222-4222-8222-222222222222'],
  ])
    expect(() =>
      selectRuntimeTarget(
        { default: { ...startup, kilo2: { orgIds, allSessionOrgIds } }, targets: {} },
        'production'
      )
    ).toThrow('inside the Kilo v2 organization scope');
  expect(
    renderRuntimeTarget({
      config: baseline(),
      environment: 'production',
      startup: { ...startup, kilo2: { orgIds: '*', allSessionOrgIds: '*' } },
      release: { ...release, kilo2DescriptorSha256: 'f'.repeat(64) },
    }).vars
  ).toMatchObject({ RUNTIME_KILO2_ALL_SESSION_ORG_IDS: '*' });
});
it('rejects manual all-session org settings in Wrangler vars', () => {
  expect(() =>
    renderRuntimeTarget({
      config: {
        ...baseline(),
        vars: { RUNTIME_KILO2_ALL_SESSION_ORG_IDS: '9d278969-5453-4ae3-a51f-a8d2274a7b56' },
      },
      environment: 'production',
      startup,
      release,
    })
  ).toThrow('configuration drift');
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
  source.vars.RUNTIME_TOKEN_AUDIENCE_MODE = 'per-destination';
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
    RUNTIME_TOKEN_AUDIENCE_MODE: 'combined',
  });
  expect(prepared.vars).toHaveProperty('RUNTIME_TOKEN_AUDIENCE_MODE', 'per-destination');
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
    'BYOC_LOOKUP_SENDER_AUTH',
    'PR_REFRESH_SENDER_AUTH',
    'CALLBACK_SENDER_AUTH_WEB',
    'CALLBACK_SENDER_AUTH_CODE_REVIEW',
    'CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST',
    'CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS',
  ]) {
    expect(output.vars).not.toHaveProperty(name);
  }
});

it('keeps the deployed E2E Worker off the production PR-maintenance queue and cron', () => {
  const source = parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  expect(source.queues.producers).toContainEqual(
    expect.objectContaining({ binding: 'PR_MAINTENANCE_QUEUE' })
  );
  expect(source.triggers.crons).toContain(PR_MAINTENANCE_RECOVERY_CRON);

  const output = buildE2eWorkerConfig(
    renderRuntimeTarget({ config: source, environment: 'production', startup, release }),
    {
      workerUrl: 'https://e2e.example.test',
      kiloOpenRouterBase: 'https://fake.example.test/api/openrouter',
    }
  );
  const producers: Array<{ binding: string; queue: string }> = output.queues.producers;
  const consumers: Array<{ queue: string }> = output.queues.consumers;
  expect(producers.map(producer => producer.binding)).not.toContain('PR_MAINTENANCE_QUEUE');
  for (const { queue } of [...producers, ...consumers]) {
    expect(PR_MAINTENANCE_QUEUES.has(queue)).toBe(false);
  }
  expect(consumers.map(consumer => consumer.queue)).toContain(
    'cloud-agent-next-callback-queue-e2e-test'
  );
  expect(output.triggers.crons).not.toContain(PR_MAINTENANCE_RECOVERY_CRON);
  expect(output.triggers.crons).toEqual(
    source.triggers.crons.filter((cron: string) => cron !== PR_MAINTENANCE_RECOVERY_CRON)
  );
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
