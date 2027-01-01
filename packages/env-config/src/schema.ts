import { z } from 'zod';

/** Supported deployment/development environments: strictly dev and production. */
export const EnvNameSchema = z.enum(['dev', 'production']);
export type EnvName = z.infer<typeof EnvNameSchema>;

/** Valid POSIX / platform environment variable key name. */
export const EnvKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Z][A-Z0-9_]*$/, 'Environment variable name must match ^[A-Z][A-Z0-9_]*$');

/** Stable target identifier, e.g. `vercel:kilocode-app`, `github:repo`, `worker:uts`. */
export const TargetIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9:._-]*$/, 'Target id must be lowercase [a-z0-9:._-]');

export type TargetId = z.infer<typeof TargetIdSchema>;

/** Repo-relative path that forbids absolute paths, parent traversal (`..`), and NUL bytes. */
export const RepoRelativePathSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    value => {
      if (value.includes('\0')) return false;
      if (value.startsWith('/') || value.startsWith('\\')) return false;
      if (/^[A-Za-z]:/.test(value)) return false;
      const segments = value.split(/[\\/]+/);
      return !segments.some(segment => segment === '..');
    },
    { message: 'Path must be repo-relative without absolute prefix or .. traversal' }
  );

const VercelTargetSchema = z.strictObject({
  kind: z.literal('vercel'),
  projectName: z.string().min(1).max(128),
  projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{1,128}$/),
  teamId: z
    .string()
    .regex(/^team_[A-Za-z0-9_-]{1,128}$/)
    .optional(),
});

const GithubRepoTargetSchema = z.strictObject({
  kind: z.literal('github-repo'),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Expected owner/repo format'),
});

const GithubEnvTargetSchema = z.strictObject({
  kind: z.literal('github-env'),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Expected owner/repo format'),
  environment: z.string().min(1).max(255),
});

const EasTargetSchema = z
  .strictObject({
    kind: z.literal('eas'),
    projectId: z.uuid(),
    scope: z.enum(['project', 'shared']).default('project'),
    environments: z
      .array(z.enum(['production', 'preview', 'development']))
      .min(1)
      .refine(environments => new Set(environments).size === environments.length, {
        message: 'EAS environments must be unique',
      })
      .default(['production']),
    accountName: z.string().min(1).optional(),
  })
  .refine(target => target.scope !== 'shared' || target.accountName !== undefined, {
    path: ['accountName'],
    message: 'EAS shared scope requires accountName',
  });

const WorkerTargetSchema = z.strictObject({
  kind: z.literal('worker'),
  /** Repo-relative path to the Worker's wrangler.jsonc (e.g. `services/uts/wrangler.jsonc`). */
  wranglerPath: RepoRelativePathSchema,
  /** Optional named `env.<name>.vars` block inside wrangler.jsonc; omitted = top-level `vars`. */
  wranglerEnv: z.string().min(1).max(64).optional(),
});

const LocalTargetSchema = z.strictObject({
  kind: z.literal('local'),
  /** Repo-relative path of the generated local env file (e.g. `.env.local`, `apps/web/.env.development.local`). */
  file: RepoRelativePathSchema,
  description: z.string().min(1).max(500).optional(),
});

const RemoteTargetSchemas = [
  VercelTargetSchema,
  GithubRepoTargetSchema,
  GithubEnvTargetSchema,
  EasTargetSchema,
] as const;

export const RemoteTargetDefinitionSchema = z.discriminatedUnion('kind', RemoteTargetSchemas);

export type RemoteTargetDefinition = z.infer<typeof RemoteTargetDefinitionSchema>;
export type RemoteTargetKind = RemoteTargetDefinition['kind'];

const REMOTE_TARGET_KIND_MAP: Record<RemoteTargetKind, true> = {
  'github-repo': true,
  'github-env': true,
  vercel: true,
  eas: true,
};

export const REMOTE_TARGET_KINDS: readonly RemoteTargetKind[] = Object.keys(
  REMOTE_TARGET_KIND_MAP
) as RemoteTargetKind[];

const REMOTE_TARGET_KIND_SET: ReadonlySet<string> = new Set(REMOTE_TARGET_KINDS);

export function isRemoteTargetKind(value: unknown): value is RemoteTargetKind {
  return typeof value === 'string' && REMOTE_TARGET_KIND_SET.has(value);
}

export function isRemoteTargetDefinition(
  target: TargetDefinition
): target is RemoteTargetDefinition {
  switch (target.kind) {
    case 'github-repo':
    case 'github-env':
    case 'vercel':
    case 'eas':
      return true;
    case 'worker':
    case 'local':
      return false;
    default: {
      const exhaustive: never = target;
      return exhaustive;
    }
  }
}

export const TargetDefinitionSchema = z.discriminatedUnion('kind', [
  ...RemoteTargetSchemas,
  WorkerTargetSchema,
  LocalTargetSchema,
]);

export type TargetDefinition = z.infer<typeof TargetDefinitionSchema>;

/** Optional local-dev derivation hint consumed by `dev/local/env-sync`. */
export const LocalDerivationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('url'),
    service: z.string().min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal('lan-url'),
    service: z.string().min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal('override'),
  }),
]);

export type LocalDerivation = z.infer<typeof LocalDerivationSchema>;

/** Binding of one manifest variable to one target, with optional per-target rename or env filter. */
const TargetBindingObjectSchema = z.strictObject({
  target: TargetIdSchema,
  /** Optional renamed key on this target (e.g. `POSTHOG_KEY` -> `NEXT_PUBLIC_POSTHOG_KEY`). */
  as: EnvKeySchema.optional(),
  /** Restrict delivery on this target to a subset of environments. */
  only: z.array(EnvNameSchema).min(1).max(2).optional(),
  /** Optional local-dev derivation metadata (only valid on `local` targets). */
  localDerivation: LocalDerivationSchema.optional(),
});

export const TargetBindingSchema = z.union([TargetIdSchema, TargetBindingObjectSchema]);

export type TargetBinding = z.infer<typeof TargetBindingSchema>;

export type NormalizedTargetBinding = {
  target: TargetId;
  as?: string;
  only?: EnvName[];
  localDerivation?: LocalDerivation;
};

export function normalizeTargetBinding(binding: TargetBinding): NormalizedTargetBinding {
  if (typeof binding === 'string') {
    return { target: binding };
  }
  return binding;
}

function hasUnsupportedJsonNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value) || Object.is(value, -0);
  if (Array.isArray(value)) return value.some(hasUnsupportedJsonNumber);
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(hasUnsupportedJsonNumber);
  }
  return false;
}

const ManagedVarEntrySchema = z
  .strictObject({
    description: z.string().min(1).max(2000),
    /** Shorthand when `dev` and `production` share the exact same value. */
    value: z.string().optional(),
    dev: z.string().optional(),
    production: z.string().optional(),
    /** Repo-relative UTF-8 file whose contents supply the production value. */
    productionFile: RepoRelativePathSchema.optional(),
    /** Optional per-target bindings; omitted only when the enclosing file declares `defaultTarget`. */
    targets: z.array(TargetBindingSchema).min(1).optional(),
    /**
     * Required when an ambiguous key name (such as `*_API_KEY` or `*_TOKEN`) is genuinely public
     * (e.g. a bundled client analytics key). Never overrides hard-blocked secret names or secret value checks.
     */
    allowPublicName: z.string().min(8).max(300).optional(),
    /** Render and compare this Worker variable as native JSON rather than a quoted string. */
    json: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    const hasValue = entry.value !== undefined;
    const hasDev = entry.dev !== undefined;
    const hasProd = entry.production !== undefined;
    const hasProductionFile = entry.productionFile !== undefined;
    if (hasValue && (hasDev || hasProd || hasProductionFile)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Specify either `value` or `dev`/`production`/`productionFile`, not both',
      });
    }
    if (hasProd && hasProductionFile) {
      ctx.addIssue({
        code: 'custom',
        message: 'Specify either `production` or `productionFile`, not both',
      });
    }
    if (!hasValue && !hasDev && !hasProd && !hasProductionFile) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Managed variable must set at least one of `value`, `dev`, `production`, or `productionFile`',
      });
    }
    if (entry.json === true) {
      for (const [field, value] of [
        ['value', entry.value],
        ['dev', entry.dev],
        ['production', entry.production],
      ] as const) {
        if (value === undefined) continue;
        try {
          const parsed: unknown = JSON.parse(value);
          if (hasUnsupportedJsonNumber(parsed)) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `Variable with \`json: true\` must not contain non-finite JSON numbers or -0 in \`${field}\``,
            });
          }
        } catch {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `Variable with \`json: true\` must have valid JSON in \`${field}\``,
          });
        }
      }
    }
  });

export const VarEntrySchema = ManagedVarEntrySchema;

export type VarEntry = z.infer<typeof VarEntrySchema>;
export type ManagedVarEntry = z.infer<typeof ManagedVarEntrySchema>;

export const RepoVisibilitySchema = z.enum(['public', 'private']);
export type RepoVisibility = z.infer<typeof RepoVisibilitySchema>;

/**
 * Root metadata / targets file (`targets.yaml` in a directory manifest, or top-level of single `env.yaml`).
 */
export const ManifestFileSchema = z.strictObject({
  version: z.literal(1).optional(),
  /** Repository visibility controls strict public-repo privacy guardrails (defaults to `public`). */
  visibility: RepoVisibilitySchema.optional(),
  /** Optional default target applied to every variable in this file that omits `targets`. */
  defaultTarget: TargetIdSchema.optional(),
  targets: z.record(TargetIdSchema, TargetDefinitionSchema).optional(),
  vars: z.record(EnvKeySchema, VarEntrySchema).optional(),
});

export type ManifestFile = z.infer<typeof ManifestFileSchema>;
