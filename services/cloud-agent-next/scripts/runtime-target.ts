import { z } from 'zod';

const targetName = z.string().regex(/^[a-z][a-z0-9-]*$/);
const orgScopeSchema = z.union([z.literal('*'), z.array(z.uuid()).min(1)]);

/**
 * The catalog shape of a source revision that selected a runtime harness itself.
 * Current revisions name only the downloaded runtime; an older revision also
 * carried the Kilo v2 cohort, which its renderer wrote as rollout variables.
 */
export const runtimeTargetStartupSchema = z
  .object({
    mode: z.literal('downloaded'),
    image: z.literal('runtime-free'),
    kilo2: z
      .object({
        orgIds: orgScopeSchema,
        allSessionOrgIds: orgScopeSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RuntimeTargetStartup = z.infer<typeof runtimeTargetStartupSchema>;

export const runtimeTargetsSchema = z
  .object({
    default: runtimeTargetStartupSchema,
    targets: z.record(targetName, runtimeTargetStartupSchema),
  })
  .strict();
export function selectRuntimeTarget(raw: unknown, environment: string): RuntimeTargetStartup {
  targetName.parse(environment);
  const targets = runtimeTargetsSchema.parse(raw);
  return Object.hasOwn(targets.targets, environment)
    ? targets.targets[environment]
    : targets.default;
}

const configSchema = z
  .object({
    vars: z.record(z.string(), z.unknown()).optional(),
    r2_buckets: z
      .array(z.object({ binding: z.string(), bucket_name: z.string() }).passthrough())
      .optional(),
    containers: z
      .array(
        z
          .object({
            class_name: z.string(),
            images: z.record(z.string(), z.unknown()).optional(),
          })
          .passthrough()
      )
      .optional(),
    env: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export function runtimeDeploymentConfig(raw: unknown, environment: string) {
  const root = configSchema.parse(raw);
  const target = environment === 'production' ? root : configSchema.parse(root.env?.[environment]);
  return { root, target };
}

export function validateRuntimeTarget(config: unknown, environment: string) {
  const { root, target } = runtimeDeploymentConfig(config, environment);
  const vars = target.vars ?? {};
  if (
    [
      'RUNTIME_STARTUP_MODE',
      'NATIVE_RUNTIME_IMAGE',
      'RUNTIME_RELEASE_DESCRIPTOR',
      'RUNTIME_INTERACTIVE_ORG_IDS',
      'RUNTIME_KILO2_ORG_IDS',
      'RUNTIME_KILO2_ALL_SESSION_ORG_IDS',
      'RUNTIME_RELEASE_DESCRIPTOR_KILO2',
    ].some(key => vars[key] !== undefined)
  )
    throw new Error('Runtime configuration drift: startup settings belong in runtime-targets.json');
  const native = target.containers?.find(container => container.class_name === 'SandboxContainers');
  if (!native?.images?.['runtime-free'])
    throw new Error('Runtime target lacks its runtime-free image');
  const image = z
    .object({
      dockerfile: z.literal('./Dockerfile.containers.runtime-free'),
    })
    .strict()
    .safeParse(native.images['runtime-free']);
  if (!image.success || Object.keys(native.images).length !== 1)
    throw new Error(
      'Runtime configuration drift: native image must be rendered from runtime-targets.json'
    );

  return { root, target, vars, native };
}

export function runtimeBucketBindings(
  current: ReturnType<typeof runtimeDeploymentConfig>['target']['r2_buckets'],
  bucketName: string
) {
  const bucket = z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/)
    .parse(bucketName);
  const bindings = current ?? [];
  const existing = bindings.find(binding => binding.binding === 'RUNTIME_RELEASE_BUCKET');
  if (existing && existing.bucket_name !== bucket)
    throw new Error('Runtime target bucket binding changed');
  return existing
    ? bindings
    : [...bindings, { binding: 'RUNTIME_RELEASE_BUCKET', bucket_name: bucket }];
}

export type RuntimeTargetRelease = {
  descriptorSha256: string;
  baseImage: string;
  bucket: string;
};
/** The target catalog owns both Worker vars and the native image selection. */
export function renderRuntimeTarget(input: {
  config: unknown;
  environment: string;
  startup: RuntimeTargetStartup;
  release?: RuntimeTargetRelease;
}) {
  const startup = runtimeTargetStartupSchema.parse(input.startup);
  const { root, target, vars, native } = validateRuntimeTarget(input.config, input.environment);
  target.vars = {
    ...vars,
    RUNTIME_STARTUP_MODE: startup.mode,
    NATIVE_RUNTIME_IMAGE: startup.image,
  };
  const release = input.release;
  if (!release) throw new Error('Downloaded target requires a verified runtime handoff');
  target.r2_buckets = runtimeBucketBindings(target.r2_buckets, release.bucket);
  target.vars.RUNTIME_RELEASE_DESCRIPTOR = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(release.descriptorSha256);
  const digest = z
    .string()
    .regex(/^registry\.cloudflare\.com\/[a-f0-9]{32}\/kilo-runtime-base@sha256:[a-f0-9]{64}$/)
    .parse(release.baseImage);
  native.images = { 'runtime-free': { image: digest } };
  if (input.environment !== 'production') root.env = { ...root.env, [input.environment]: target };
  return root;
}

export type LegacyRuntimeTargetRelease = RuntimeTargetRelease & {
  /** The same source's Kilo v2 release, when its publisher packaged one. */
  kilo2DescriptorSha256?: string;
};

/**
 * Render the contract of a source revision that selected a runtime harness in
 * its catalog. Its Worker reads the primary descriptor for Kilo v1 and, when the
 * catalog enabled the v2 cohort, the v2 descriptor from its own variable.
 */
export function renderLegacyRuntimeTarget(input: {
  config: unknown;
  environment: string;
  startup: RuntimeTargetStartup;
  release: LegacyRuntimeTargetRelease;
}) {
  const startup = runtimeTargetStartupSchema.parse(input.startup);
  const { root, target, vars, native } = validateRuntimeTarget(input.config, input.environment);
  target.vars = {
    ...vars,
    RUNTIME_STARTUP_MODE: startup.mode,
    NATIVE_RUNTIME_IMAGE: startup.image,
  };
  if (startup.kilo2 !== undefined) {
    if (input.release.kilo2DescriptorSha256 === undefined)
      throw new Error('Kilo v2 target requires a verified Kilo v2 runtime handoff');
    target.vars.RUNTIME_KILO2_ORG_IDS =
      startup.kilo2.orgIds === '*' ? '*' : startup.kilo2.orgIds.join(',');
    if (startup.kilo2.allSessionOrgIds !== undefined)
      target.vars.RUNTIME_KILO2_ALL_SESSION_ORG_IDS =
        startup.kilo2.allSessionOrgIds === '*' ? '*' : startup.kilo2.allSessionOrgIds.join(',');
    target.vars.RUNTIME_RELEASE_DESCRIPTOR_KILO2 = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(input.release.kilo2DescriptorSha256);
  }
  target.r2_buckets = runtimeBucketBindings(target.r2_buckets, input.release.bucket);
  target.vars.RUNTIME_RELEASE_DESCRIPTOR = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(input.release.descriptorSha256);
  const digest = z
    .string()
    .regex(/^registry\.cloudflare\.com\/[a-f0-9]{32}\/kilo-runtime-base@sha256:[a-f0-9]{64}$/)
    .parse(input.release.baseImage);
  native.images = { 'runtime-free': { image: digest } };
  if (input.environment !== 'production') root.env = { ...root.env, [input.environment]: target };
  return root;
}
