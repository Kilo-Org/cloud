/**
 * Generates the base openclaw.json config from environment variables.
 *
 * Config patching for openclaw.json — channels, gateway auth, exec policy, etc.
 * Both this module and the shell script must produce identical config for the
 * same set of env vars. When updating one, update the other.
 */
import { execFileSync as nodeExecFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_CONFIG_PATH = '/root/.openclaw/openclaw.json';

export const MAX_CONFIG_BACKUPS = 5;

// NOTE: writeBaseConfig does NOT use the shared atomicWrite utility because
// the temp file is created earlier by `openclaw onboard` and shared across
// multiple steps (onboard writes to it, generateBaseConfig reads from it,
// then we write the patched content and rename into place). atomicWrite
// manages its own temp file internally, so it cannot participate in this
// lifecycle.

function pruneOldConfigBackups(dir: string, base: string, deps: ConfigWriterDeps): void {
  try {
    const backupPrefix = `${base}.bak.`;
    const backups = deps
      .readdirSync(dir)
      .filter(f => f.startsWith(backupPrefix))
      .sort();
    const toRemove = backups.slice(0, -MAX_CONFIG_BACKUPS);
    for (const old of toRemove) {
      deps.unlinkSync(path.join(dir, old));
      console.log(`Pruned old config backup: ${old}`);
    }
  } catch (error) {
    // Non-fatal — backup pruning failure shouldn't block config writes
    console.warn('Failed to prune old config backups:', error);
  }
}

/**
 * Flags passed to `openclaw onboard` for non-interactive first-boot setup.
 *
 * `--secret-input-mode ref` stores the kilocode credential in
 * `agents/<id>/agent/auth-profiles.json` as an env-backed SecretRef
 * (`keyRef: { source: "env", provider: "default", id: "KILOCODE_API_KEY" }`)
 * instead of embedding the literal key. No plaintext on disk means the
 * auth resolver can't shadow env-based rotation with a stale file value;
 * rotation itself is driven by `supervisor.restart()` in
 * `routes/env.ts` so the respawned gateway inherits the controller's
 * current env.
 *
 * Works because the gateway process env has `KILOCODE_API_KEY` set before
 * we spawn onboard (via `decryptEnvVars`), and `resolveNonInteractiveApiKey`
 * in openclaw accepts `--kilocode-api-key` together with `--secret-input-mode
 * ref` as long as the env var is present.
 */
const ONBOARD_FLAGS = [
  'onboard',
  '--non-interactive',
  '--accept-risk',
  '--mode',
  'local',
  '--gateway-port',
  '3001',
  '--gateway-bind',
  'loopback',
  '--skip-channels',
  '--skip-skills',
  '--skip-health',
  '--secret-input-mode',
  'ref',
] as const;

const KILOCLAW_CUSTOMIZER_PLUGIN_ID = 'kiloclaw-customizer';
const KILOCLAW_CUSTOMIZER_PLUGIN_PATH = '/usr/local/lib/node_modules/@kiloclaw/kiloclaw-customizer';
const KILOCLAW_MORNING_BRIEFING_PLUGIN_ID = 'kiloclaw-morning-briefing';
const KILOCLAW_MORNING_BRIEFING_PLUGIN_PATH =
  '/usr/local/lib/node_modules/@kiloclaw/kiloclaw-morning-briefing';
const LEGACY_STREAM_CHAT_PLUGIN_ID = 'openclaw-channel-streamchat';
const LEGACY_STREAM_CHAT_PLUGIN_PATH =
  '/usr/local/lib/node_modules/@wunderchat/openclaw-channel-streamchat';
const KILO_CHAT_PLUGIN_ID = 'kilo-chat';
const KILO_CHAT_PLUGIN_PATH = '/usr/local/lib/node_modules/@kiloclaw/kilo-chat';
// KiloCode provider was externalized from openclaw core into a standalone plugin
// (openclaw #93470, 2026.6.9). On 2026.6.9+ it is installed globally by the
// Dockerfile and must be loaded explicitly — an explicit `models.providers.kilocode`
// entry alone no longer loads it now that it is not bundled. On older openclaw
// versions (still selectable at provision time) the provider is in-core and this
// path does not exist, so generateBaseConfig only wires it when it is installed
// (see the presence check where plugins.load.paths is built).
const KILOCODE_PROVIDER_PLUGIN_ID = 'kilocode';
const KILOCODE_PROVIDER_PLUGIN_PATH = '/usr/local/lib/node_modules/@openclaw/kilocode-provider';
const KILO_EXA_PROVIDER_ID = 'kilo-exa';

type KiloExaSearchMode = 'kilo-proxy' | 'disabled';

type KiloExaSearchModeState = KiloExaSearchMode | 'unset';

function resolveKiloExaSearchMode(value: string | undefined): KiloExaSearchModeState {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'kilo-proxy') {
    return 'kilo-proxy';
  }
  if (normalized === 'disabled') {
    return 'disabled';
  }
  if (normalized === undefined || normalized === '') {
    return 'unset';
  }
  console.warn(`Unknown KILO_EXA_SEARCH_MODE value "${value}"; treating as "disabled"`);
  return 'disabled';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ConfigObject = Record<string, any>;

type EnvLike = Record<string, string | undefined>;

// OpenClaw refuses hook mappings that derive `sessionKey` from a request
// payload unless this flag is set. The inbound-email mapping uses
// `{{payload.sessionKey}}` so the platform worker can pre-compute a stable
// key like `inbound-email:YYYY-MM-DD-<slug>` that coalesces emails on the
// same thread into one agent session.
//
// Force-overrides any prior value (including `false`) on purpose: the
// inbound-email mapping is canonical config — generateBaseConfig
// unconditionally installs/overwrites it on every run — so the flag it
// requires must converge to true alongside the mapping. If an admin needs
// to disable inbound email handling, the right lever is the
// kiloclaw_instances.inbound_email_enabled column, not flipping this flag.
export function ensureInboundEmailHookFlags(config: ConfigObject): void {
  if (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks)) {
    config.hooks.allowRequestSessionKey = true;
  }
}

export function sanitizeLegacyStreamChatConfig(config: ConfigObject): void {
  if (config.channels && typeof config.channels === 'object' && !Array.isArray(config.channels)) {
    delete config.channels.streamchat;
  }

  if (config.plugins && typeof config.plugins === 'object' && !Array.isArray(config.plugins)) {
    if (
      config.plugins.load &&
      typeof config.plugins.load === 'object' &&
      !Array.isArray(config.plugins.load) &&
      Array.isArray(config.plugins.load.paths)
    ) {
      config.plugins.load.paths = config.plugins.load.paths.filter(
        (pluginPath: unknown) => pluginPath !== LEGACY_STREAM_CHAT_PLUGIN_PATH
      );
    }

    if (
      config.plugins.entries &&
      typeof config.plugins.entries === 'object' &&
      !Array.isArray(config.plugins.entries)
    ) {
      delete config.plugins.entries[LEGACY_STREAM_CHAT_PLUGIN_ID];
    }

    if (Array.isArray(config.plugins.allow)) {
      config.plugins.allow = config.plugins.allow.filter(
        (pluginId: unknown) => pluginId !== LEGACY_STREAM_CHAT_PLUGIN_ID
      );
    }
  }
}

// The externalized kilocode-provider plugin path is only valid on openclaw
// >= 2026.6.9, where the Dockerfile installs the plugin on disk. On older
// openclaw versions (still selectable at provision time) the provider is
// in-core and the path does not exist; a persisted plugins.load.paths entry
// pointing at the missing plugin fails openclaw config validation — and
// therefore `openclaw doctor` — which aborts bootstrap into degraded mode and
// prevents the gateway from starting. Prune it so the persisted config is valid
// for the openclaw version actually running. No-op on 2026.6.9+ images (the
// plugin exists; generateBaseConfig (re)adds the path).
export function pruneUninstalledKilocodeProviderPath(
  config: ConfigObject,
  existsSync: (path: string) => boolean
): void {
  if (existsSync(KILOCODE_PROVIDER_PLUGIN_PATH)) {
    return;
  }
  if (
    config.plugins &&
    typeof config.plugins === 'object' &&
    !Array.isArray(config.plugins) &&
    config.plugins.load &&
    typeof config.plugins.load === 'object' &&
    !Array.isArray(config.plugins.load) &&
    Array.isArray(config.plugins.load.paths)
  ) {
    config.plugins.load.paths = config.plugins.load.paths.filter(
      (pluginPath: unknown) => pluginPath !== KILOCODE_PROVIDER_PLUGIN_PATH
    );
  }
}

const INBOUND_EMAIL_HOOK_ID = 'cloudflare-email-inbound';
const DEFAULT_HOOK_SESSION_KEY_PREFIX = 'hook:';
const INBOUND_EMAIL_SESSION_KEY_PREFIX = 'inbound-email:';

function migrateHookMapping(mapping: ConfigObject): ConfigObject {
  if (mapping.id === INBOUND_EMAIL_HOOK_ID) {
    if (mapping.action === 'wake') {
      mapping.action = 'agent';
    }
    if (typeof mapping.textTemplate === 'string' && typeof mapping.messageTemplate !== 'string') {
      mapping.messageTemplate = mapping.textTemplate;
    }
    delete mapping.textTemplate;
    return mapping;
  }

  if (mapping.action === 'wake' && typeof mapping.messageTemplate === 'string') {
    mapping.textTemplate = mapping.messageTemplate;
    delete mapping.messageTemplate;
  }
  return mapping;
}

const INBOUND_EMAIL_HOOK_MAPPING = {
  id: INBOUND_EMAIL_HOOK_ID,
  match: { path: 'email' },
  action: 'agent',
  wakeMode: 'now',
  name: 'Inbound Email',
  sessionKey: '{{payload.sessionKey}}',
  messageTemplate: 'From: {{payload.from}}\nSubject: {{payload.subject}}\n\n{{payload.text}}',
  deliver: false,
};

const DEFAULT_HOOKS_PATH = '/hooks';

const BOOT_BLOCKER_SUFFIX =
  ' The OpenClaw gateway refuses to start in this state, and because restarts do not ' +
  're-derive config, the instance cannot recover on its own.';

/** Mirrors OpenClaw's `normalizeOptionalString`. */
function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Mirrors OpenClaw's `hooks.path` normalization, including its quirks.
 *
 * Only a literal '/' is rejected by OpenClaw. It is tempting to assume every
 * all-slash path is, but the trailing-slash strip is greedy, so '//' and '///'
 * reduce to '' rather than '/' and pass the check; blank strings fall back to
 * the default. Verified against openclaw 2026.6.11:
 *
 *   '/'   -> '/'       (rejected)
 *   '//'  -> ''        (accepted)
 *   '///' -> ''        (accepted)
 *   '   ' -> '/hooks'  (accepted)
 *
 * Do not "fix" the empty-string result into '/': that would reject configs
 * OpenClaw accepts, and make the repair rewrite a working path on every spawn.
 * Parity with the gateway is the point — see the normalizeHookPath tests.
 */
function normalizeHookPath(value: unknown): string {
  const raw = normalizeOptionalString(value) ?? DEFAULT_HOOKS_PATH;
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash;
}

/**
 * Mirrors OpenClaw's `resolveAllowedSessionKeyPrefixes`: entries are lowercased,
 * blanks dropped, and an list with nothing usable resolves to undefined rather
 * than an empty array. That undefined-vs-empty distinction is load-bearing —
 * OpenClaw skips two of its checks entirely when prefixes are absent.
 */
function resolveAllowedPrefixes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const resolved = new Set<string>();
  for (const entry of value) {
    const normalized = normalizeOptionalString(entry)?.toLowerCase();
    if (normalized) {
      resolved.add(normalized);
    }
  }
  return resolved.size > 0 ? [...resolved] : undefined;
}

/** Mirrors OpenClaw's `isSessionKeyAllowedByPrefix`. */
function isAllowedByPrefix(sessionKey: string, prefixes: string[]): boolean {
  const normalized = sessionKey.trim().toLowerCase();
  return normalized.length > 0 && prefixes.some(prefix => normalized.startsWith(prefix));
}

/**
 * Mirrors OpenClaw's `hasHookTemplateExpressions`: a complete, non-empty `{{ … }}`.
 *
 * Upstream writes this as `/\{\{\s*[^}]+\s*\}\}/`, which accepts exactly the same
 * strings — `\s` is a subset of `[^}]`, so the `\s*` groups are redundant — but
 * that redundancy makes them ambiguous with `[^}]+`, and the engine explores
 * exponentially many splits before failing on a `{{` that never closes.
 * `{{` + 3000 spaces takes ~6s upstream and ~0.1ms here.
 *
 * That matters more for us than for the gateway: this runs on the controller's
 * event loop on every gateway spawn, against whatever is already on disk, so one
 * crafted sessionKey would stall every restart. Simplified rather than bounded
 * so parity is exact — verified identical over templated, empty, whitespace-only,
 * and unterminated inputs.
 */
const HOOK_TEMPLATE_EXPRESSION = /\{\{[^}]+\}\}/;

/** Mirrors OpenClaw's `normalizeMatchPath`. */
function normalizeMatchPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/^\/+/, '').replace(/\/+$/, '') : undefined;
}

/**
 * Mirrors OpenClaw's `hasEffectiveTemplatedHookSessionKeyMapping`.
 *
 * Three details are load-bearing, and getting any of them wrong makes this
 * broader than the gateway — which would reject configs OpenClaw starts from:
 *  - only `action: 'agent'` mappings count, and `action` defaults to 'agent'
 *  - the template must be a complete `{{ … }}`; a bare '{{' or '{{}}' is literal
 *  - mappings shadowed by an earlier, broader mapping are skipped entirely
 */
function hasEffectiveTemplatedSessionKey(mappings: unknown): boolean {
  if (!Array.isArray(mappings)) {
    return false;
  }
  const effective: { matchPath?: string; matchSource?: string }[] = [];
  for (const entry of mappings) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const mapping = entry as ConfigObject;
    const matchPath = normalizeMatchPath(mapping.match?.path);
    const matchSource =
      typeof mapping.match?.source === 'string' ? mapping.match.source.trim() : undefined;

    const shadowed = effective.some(earlier => {
      if (earlier.matchPath && earlier.matchPath !== matchPath) {
        return false;
      }
      return !earlier.matchSource || earlier.matchSource === matchSource;
    });
    if (shadowed) {
      continue;
    }
    effective.push({ matchPath, matchSource });

    const action = mapping.action ?? 'agent';
    if (
      action === 'agent' &&
      typeof mapping.sessionKey === 'string' &&
      HOOK_TEMPLATE_EXPRESSION.test(mapping.sessionKey)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Report why OpenClaw's gateway would refuse to start with this config, or null
 * when the hook config is startable.
 *
 * Mirrors every throw in OpenClaw's `resolveHooksConfig`, in the same order, so
 * the message a caller gets matches the one that would otherwise only surface as
 * a crash-loop. Kept as a local structural check rather than a shell out to
 * `openclaw config validate`: it runs on every write, and these failures are
 * unrecoverable without a manual reboot, so they are enforced even when the
 * caller opts out of advisory validation.
 *
 * Pure counterpart to {@link ensureBootableHookConfig}, for write paths that
 * must reject a bricking config rather than silently rewriting the caller's
 * content.
 */
export function hookConfigBootViolation(config: ConfigObject): string | null {
  const hooks = config.hooks;
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
    return null;
  }
  // OpenClaw skips hook validation entirely when the surface is disabled.
  if (hooks.enabled !== true) {
    return null;
  }

  if (!normalizeOptionalString(hooks.token)) {
    return `hooks.enabled requires hooks.token.${BOOT_BLOCKER_SUFFIX}`;
  }
  if (normalizeHookPath(hooks.path) === '/') {
    return `hooks.path may not be '/'.${BOOT_BLOCKER_SUFFIX}`;
  }

  const prefixes = resolveAllowedPrefixes(hooks.allowedSessionKeyPrefixes);
  const defaultSessionKey = normalizeOptionalString(hooks.defaultSessionKey);

  if (defaultSessionKey && prefixes && !isAllowedByPrefix(defaultSessionKey, prefixes)) {
    return (
      'hooks.defaultSessionKey must match hooks.allowedSessionKeyPrefixes ' +
      `(defaultSessionKey "${defaultSessionKey}" matches none of them).${BOOT_BLOCKER_SUFFIX}`
    );
  }
  if (!defaultSessionKey && prefixes && !isAllowedByPrefix('hook:example', prefixes)) {
    return (
      "hooks.allowedSessionKeyPrefixes must include 'hook:' when hooks.defaultSessionKey " +
      `is unset.${BOOT_BLOCKER_SUFFIX}`
    );
  }
  if (hasEffectiveTemplatedSessionKey(hooks.mappings) && !prefixes) {
    return (
      'hooks.allowedSessionKeyPrefixes is required when a hook mapping sessionKey uses ' +
      'templates (for example "{{payload.sessionKey}}"), even with ' +
      `hooks.allowRequestSessionKey enabled.${BOOT_BLOCKER_SUFFIX}`
    );
  }
  return null;
}

/**
 * Repair a hook config into a shape OpenClaw's gateway will start from.
 *
 * Deliberately keyed off the *persisted config* rather than the environment: the
 * state that trips these checks lives in the config and outlives any single
 * boot, so the repair must not be gated on `KILOCLAW_HOOKS_TOKEN` (or any other
 * env var) being set on the boot that happens to observe it. The env is consulted
 * only as a source for a token that is missing outright.
 *
 * Idempotent. Returns a description of each repair applied; empty when the
 * config was already startable.
 */
export function ensureBootableHookConfig(
  config: ConfigObject,
  env: EnvLike = process.env
): string[] {
  const hooks = config.hooks;
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
    return [];
  }
  if (hooks.enabled !== true) {
    return [];
  }

  const applied: string[] = [];

  if (!normalizeOptionalString(hooks.token)) {
    const envToken = normalizeOptionalString(env.KILOCLAW_HOOKS_TOKEN);
    if (envToken) {
      hooks.token = envToken;
      applied.push('restored hooks.token from the environment');
    } else {
      // Nothing can serve hooks without a token, and a disabled hook surface
      // still boots. Bootstrap re-enables it with a fresh token on the next
      // controller start, so this degrades inbound email rather than the agent.
      hooks.enabled = false;
      applied.push('disabled hooks (enabled with no token, and none in the environment)');
      return applied;
    }
  }

  if (normalizeHookPath(hooks.path) === '/') {
    hooks.path = DEFAULT_HOOKS_PATH;
    applied.push(`reset hooks.path to '${DEFAULT_HOOKS_PATH}'`);
  }

  const original: unknown = hooks.allowedSessionKeyPrefixes;
  const prefixes: string[] = Array.isArray(original)
    ? original.filter((value): value is string => typeof value === 'string')
    : [];
  const before = JSON.stringify(prefixes);
  const defaultSessionKey = normalizeOptionalString(hooks.defaultSessionKey);
  const hasTemplated = hasEffectiveTemplatedSessionKey(hooks.mappings);

  // Preserve any operator-added prefixes; only append what is missing.
  //
  // Both defaults go in whenever a templated mapping exists, not just when the
  // allow-list is empty: booting is necessary but not sufficient. Hook dispatch
  // checks the incoming session key against this same list, so omitting
  // 'inbound-email:' because some unrelated operator prefix happened to satisfy
  // the boot check would start the gateway and then reject every inbound email.
  if (hasTemplated) {
    for (const required of [DEFAULT_HOOK_SESSION_KEY_PREFIX, INBOUND_EMAIL_SESSION_KEY_PREFIX]) {
      if (!prefixes.some(prefix => prefix.trim().toLowerCase() === required)) {
        prefixes.push(required);
      }
    }
  }

  // Only meaningful once prefixes exist: OpenClaw skips both of these checks
  // when the allow-list resolves to undefined.
  const effective = resolveAllowedPrefixes(prefixes);
  if (effective) {
    if (defaultSessionKey) {
      if (!isAllowedByPrefix(defaultSessionKey, effective)) {
        // A key always satisfies itself as a prefix — the least invasive repair
        // that keeps the operator's chosen defaultSessionKey intact.
        prefixes.push(defaultSessionKey);
      }
    } else if (!isAllowedByPrefix('hook:example', effective)) {
      prefixes.push(DEFAULT_HOOK_SESSION_KEY_PREFIX);
    }
  }

  if (JSON.stringify(prefixes) !== before) {
    hooks.allowedSessionKeyPrefixes = prefixes;
    applied.push('added the session-key prefixes OpenClaw requires');
  }

  return applied;
}

type ExecFileOptions = { env?: NodeJS.ProcessEnv; stdio?: 'inherit' | 'pipe' };

export type ConfigWriterDeps = {
  readFileSync: (path: string, encoding: BufferEncoding) => string;
  writeFileSync: (path: string, data: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  chmodSync: (path: string, mode: number) => void;
  copyFileSync: (src: string, dest: string) => void;
  mkdirSync: (path: string, opts?: { recursive?: boolean }) => void;
  readdirSync: (dir: string) => string[];
  unlinkSync: (path: string) => void;
  existsSync: (path: string) => boolean;
  execFileSync: (cmd: string, args: string[], opts: ExecFileOptions) => void;
};

const defaultDeps: ConfigWriterDeps = {
  readFileSync: (p, encoding) => fs.readFileSync(p, encoding),
  writeFileSync: (p, data) => fs.writeFileSync(p, data),
  renameSync: (oldPath, newPath) => fs.renameSync(oldPath, newPath),
  chmodSync: (p, mode) => fs.chmodSync(p, mode),
  copyFileSync: (src, dest) => fs.copyFileSync(src, dest),
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  readdirSync: dir => fs.readdirSync(dir),
  unlinkSync: p => fs.unlinkSync(p),
  existsSync: p => fs.existsSync(p),
  execFileSync: (cmd, args, opts) => nodeExecFileSync(cmd, args, opts),
};

/**
 * Generate the base config object from environment variables.
 * Reads the existing config file (if any) as the starting point, then
 * applies all env-var-derived patches (channels, gateway auth, exec policy, etc.).
 */
export function generateBaseConfig(
  env: EnvLike,
  configPath = DEFAULT_CONFIG_PATH,
  deps: ConfigWriterDeps = defaultDeps
): ConfigObject {
  let config: ConfigObject = {};

  try {
    const raw = deps.readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      config = parsed as ConfigObject;
    } else {
      console.warn('Config file is not a JSON object, starting fresh');
    }
  } catch (err) {
    // If the file exists but can't be parsed, that's unexpected — openclaw
    // doctor just ran against it, or writeBaseConfig just wrote it. Throwing
    // here prevents silent data loss (wiping user customizations like channels,
    // plugins, model preferences) by falling through to an empty config.
    // On the onboard path this catch is hit when there's no file at all,
    // which is fine — but we distinguish by checking if the file exists.
    if (deps.existsSync(configPath)) {
      throw new Error(
        `Failed to parse existing config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    console.log('No existing config file, starting with empty config');
  }

  sanitizeLegacyStreamChatConfig(config);

  config.gateway = config.gateway ?? {};
  config.channels = config.channels ?? {};

  // Gateway configuration
  config.gateway.port = 3001;
  config.gateway.mode = 'local';
  config.gateway.bind = 'loopback';

  if (env.OPENCLAW_GATEWAY_TOKEN) {
    config.gateway.auth = config.gateway.auth ?? {};
    config.gateway.auth.token = env.OPENCLAW_GATEWAY_TOKEN;
  }

  if (env.AUTO_APPROVE_DEVICES === 'true') {
    config.gateway.controlUi = config.gateway.controlUi ?? {};
    config.gateway.controlUi.allowInsecureAuth = true;
  }

  if (env.OPENCLAW_ALLOWED_ORIGINS) {
    config.gateway.controlUi = config.gateway.controlUi ?? {};
    config.gateway.controlUi.allowedOrigins = env.OPENCLAW_ALLOWED_ORIGINS.split(',').map(s =>
      s.trim()
    );
  }

  // KiloCode provider entry. The kilocode provider is an external plugin
  // (openclaw #93470) — it is installed by the Dockerfile and loaded via
  // `plugins.load.paths` (see KILOCODE_PROVIDER_PLUGIN_PATH above). It still only
  // activates when an explicit `models.providers.kilocode` entry exists in the
  // config — without it, the plugin's catalog hook never runs and live gateway
  // model discovery never populates `kilo-auto/*` and the rest of the dynamic
  // catalog. So we always include this entry (production baseUrl, empty
  // `models` so live discovery owns the catalog).
  //
  // Cleanup: the old `/api/openrouter/` URL is unconditionally broken; if a
  // stale entry pointing at it survives from a previous boot, drop it before
  // we rebuild.
  const existingProviders = config.models?.providers;
  const existingBaseUrl: string = existingProviders?.kilocode?.baseUrl ?? '';
  if (existingProviders && existingBaseUrl.includes('/api/openrouter/')) {
    delete existingProviders.kilocode;
    console.log(`Removed stale kilocode provider config (baseUrl: ${existingBaseUrl})`);
  }

  config.models = config.models ?? {};
  config.models.providers = config.models.providers ?? {};
  config.models.providers.kilocode = config.models.providers.kilocode ?? {};
  config.models.providers.kilocode.baseUrl =
    config.models.providers.kilocode.baseUrl ?? 'https://api.kilo.ai/api/gateway/';
  config.models.providers.kilocode.api =
    config.models.providers.kilocode.api ?? 'openai-completions';
  // Empty array keeps the provider schema-valid while letting live gateway
  // discovery populate the catalog. Stale model entries written by an older
  // `openclaw onboard` are intentionally cleared here.
  config.models.providers.kilocode.models = [];
  // Auth must come from `KILOCODE_API_KEY` env (env-backed SecretRef in
  // `auth-profiles.json` for new installs). A literal `apiKey` in
  // `openclaw.json` is never the source of truth on kiloclaw, but the
  // previous deletion-based migration was incidentally scrubbing the field.
  // Preserve that scrub explicitly so any pre-existing plaintext key from a
  // legacy onboard run does not linger on disk.
  delete config.models.providers.kilocode.apiKey;

  // KiloCode provider base URL override (local dev only).
  // OpenClaw's native kilocode provider hardcodes https://api.kilo.ai/api/gateway/.
  // In local dev, Fly machines need to route through a Cloudflare tunnel, so we
  // override the base URL when KILOCODE_API_BASE_URL is set.
  if (env.KILOCODE_API_BASE_URL) {
    config.models.providers.kilocode.baseUrl = env.KILOCODE_API_BASE_URL;
    console.log(`Overriding kilocode base URL: ${env.KILOCODE_API_BASE_URL}`);
  }

  // Pass org scope to KiloCode provider as request header when available.
  // This is used by OpenClaw provider requests (not Kilo CLI).
  // Header name matches ORGANIZATION_ID_HEADER in src/lib/constants.ts.
  if (env.KILOCODE_ORGANIZATION_ID) {
    config.models.providers.kilocode.headers = config.models.providers.kilocode.headers ?? {};
    config.models.providers.kilocode.headers['X-KiloCode-OrganizationId'] =
      env.KILOCODE_ORGANIZATION_ID;
    console.log('Configured KiloCode organization header from KILOCODE_ORGANIZATION_ID');
  } else {
    // Remove stale org header from previous boots (e.g., instance was transferred
    // from org to personal, or org was deleted).
    delete config.models.providers.kilocode.headers?.['X-KiloCode-OrganizationId'];
  }

  // User-selected default model override.
  if (env.KILOCODE_DEFAULT_MODEL) {
    config.agents = config.agents ?? {};
    config.agents.defaults = config.agents.defaults ?? {};
    config.agents.defaults.model = config.agents.defaults.model ?? {};
    config.agents.defaults.model.primary = env.KILOCODE_DEFAULT_MODEL;
    console.log(`Overriding default model: ${env.KILOCODE_DEFAULT_MODEL}`);
  }

  if (env.KILOCLAW_USER_TIMEZONE) {
    config.agents = config.agents ?? {};
    config.agents.defaults = config.agents.defaults ?? {};
    config.agents.defaults.userTimezone = env.KILOCLAW_USER_TIMEZONE;
  }

  // Remove the agents.defaults.models allowlist that `openclaw onboard` creates.
  // When non-empty it restricts visible models to only those listed, hiding the
  // rest of the kilocode catalog. KiloClaw users should see all available models.
  if (config.agents?.defaults?.models) {
    delete config.agents.defaults.models;
  }

  // Tool profile: on fresh install, override the onboard default "messaging"
  // with "full" so agents have all tools. Also backfill to "full" when the
  // profile field is missing. On subsequent boots, leave user's explicit
  // profile choice untouched.
  config.tools = config.tools ?? {};
  if (env.KILOCLAW_FRESH_INSTALL === 'true' || !config.tools.profile) {
    config.tools.profile = 'full';
  }

  // Exec: KiloClaw machines have no Docker sandbox, so exec must target the
  // gateway host directly. Security and ask are user-configurable via the
  // provisioning preset, persisted in DO state and transported as env vars.
  // Defaults match the 'always-ask' preset (allowlist + on-miss).
  config.tools.exec = config.tools.exec ?? {};
  config.tools.exec.host = 'gateway';
  config.tools.exec.security = env.KILOCLAW_EXEC_SECURITY || 'allowlist';
  config.tools.exec.ask = env.KILOCLAW_EXEC_ASK || 'on-miss';

  // Disable update checks on start. KiloClaw manages updates via Docker
  // image deployments, not openclaw's built-in updater.
  config.update = config.update ?? {};
  config.update.checkOnStart = false;

  // Browser: headless Chromium for the browser tool in Docker.
  // OpenClaw auto-detects /usr/bin/chromium and adds --disable-dev-shm-usage on Linux.
  // noSandbox is required in containers (Chromium's setuid sandbox needs kernel namespacing).
  config.browser = config.browser ?? {};
  config.browser.enabled = true;
  config.browser.headless = true;
  config.browser.noSandbox = true;

  // KiloClaw customizer plugin
  // Always load/enable this plugin so KiloClaw identity behavior is consistent
  // across first boot and subsequent restarts.
  config.plugins = config.plugins ?? {};
  config.plugins.load = config.plugins.load ?? {};
  config.plugins.load.paths = Array.isArray(config.plugins.load.paths)
    ? config.plugins.load.paths
    : [];
  if (!(config.plugins.load.paths as string[]).includes(KILOCLAW_CUSTOMIZER_PLUGIN_PATH)) {
    (config.plugins.load.paths as string[]).push(KILOCLAW_CUSTOMIZER_PLUGIN_PATH);
  }
  // KiloCode provider became an external plugin only in openclaw 2026.6.9
  // (#93470). On 2026.6.9+ the Dockerfile installs it at
  // KILOCODE_PROVIDER_PLUGIN_PATH and it must be loaded explicitly via
  // plugins.load.paths. On older openclaw versions — still selectable at
  // provision time — the provider is in-core and no plugin file exists, so add
  // the path only when the plugin is present.
  //
  // The stale-path removal for the downgrade/reprovision case runs BEFORE doctor
  // in bootstrap (pruneUninstalledKilocodeProviderPath), because doctor
  // validates the persisted config first and a missing plugin path fails
  // validation. This else-branch is the steady-state guard on the post-doctor
  // config rewrite.
  if (deps.existsSync(KILOCODE_PROVIDER_PLUGIN_PATH)) {
    const pluginPaths = config.plugins.load.paths as string[];
    if (!pluginPaths.includes(KILOCODE_PROVIDER_PLUGIN_PATH)) {
      pluginPaths.push(KILOCODE_PROVIDER_PLUGIN_PATH);
    }
  } else {
    pruneUninstalledKilocodeProviderPath(config, deps.existsSync);
  }
  if (
    Array.isArray(config.plugins.allow) &&
    !config.plugins.allow.includes(KILOCODE_PROVIDER_PLUGIN_ID)
  ) {
    config.plugins.allow.push(KILOCODE_PROVIDER_PLUGIN_ID);
  }
  if (
    Array.isArray(config.plugins.allow) &&
    !config.plugins.allow.includes(KILOCLAW_CUSTOMIZER_PLUGIN_ID)
  ) {
    config.plugins.allow.push(KILOCLAW_CUSTOMIZER_PLUGIN_ID);
  }
  config.plugins.entries = config.plugins.entries ?? {};
  config.plugins.entries[KILOCLAW_CUSTOMIZER_PLUGIN_ID] =
    config.plugins.entries[KILOCLAW_CUSTOMIZER_PLUGIN_ID] ?? {};
  config.plugins.entries[KILOCLAW_CUSTOMIZER_PLUGIN_ID].enabled = true;

  const customizerPluginConfig = config.plugins.entries[KILOCLAW_CUSTOMIZER_PLUGIN_ID].config ?? {};
  const customizerWebSearchConfig = customizerPluginConfig.webSearch ?? {};
  const searchProvider = config.tools?.web?.search?.provider;
  const hasExplicitSearchProvider =
    typeof searchProvider === 'string' && searchProvider.trim().length > 0;
  const hasExplicitSearchDisabled = config.tools?.web?.search?.enabled === false;
  const braveConfigured = Boolean(env.BRAVE_API_KEY?.trim());
  const hasExplicitSearchPreference =
    hasExplicitSearchProvider || hasExplicitSearchDisabled || braveConfigured;

  const kiloExaSearchMode = resolveKiloExaSearchMode(env.KILO_EXA_SEARCH_MODE);
  const shouldForceExa = kiloExaSearchMode === 'kilo-proxy';
  const shouldAutoAssignExa = kiloExaSearchMode === 'unset' && !hasExplicitSearchPreference;
  if (shouldForceExa || shouldAutoAssignExa) {
    customizerWebSearchConfig.enabled = true;
    config.tools = config.tools ?? {};
    config.tools.web = config.tools.web ?? {};
    config.tools.web.search = config.tools.web.search ?? {};
    config.tools.web.search.enabled = true;
    config.tools.web.search.provider = KILO_EXA_PROVIDER_ID;
    if (shouldAutoAssignExa) {
      console.log('[config-writer] Auto-assigned web search provider to kilo-exa (mode=unset)');
    }
  } else if (kiloExaSearchMode === 'disabled') {
    customizerWebSearchConfig.enabled = false;

    if (
      braveConfigured &&
      (!hasExplicitSearchProvider || config.tools?.web?.search?.provider === KILO_EXA_PROVIDER_ID)
    ) {
      config.tools = config.tools ?? {};
      config.tools.web = config.tools.web ?? {};
      config.tools.web.search = config.tools.web.search ?? {};
      config.tools.web.search.enabled = true;
      config.tools.web.search.provider = 'brave';
    } else if (config.tools?.web?.search?.provider === KILO_EXA_PROVIDER_ID) {
      delete config.tools.web.search.provider;
    }
  } else if (hasExplicitSearchProvider) {
    customizerWebSearchConfig.enabled =
      config.tools?.web?.search?.provider === KILO_EXA_PROVIDER_ID;
  }

  customizerPluginConfig.webSearch = customizerWebSearchConfig;
  config.plugins.entries[KILOCLAW_CUSTOMIZER_PLUGIN_ID].config = customizerPluginConfig;

  if (!(config.plugins.load.paths as string[]).includes(KILOCLAW_MORNING_BRIEFING_PLUGIN_PATH)) {
    (config.plugins.load.paths as string[]).push(KILOCLAW_MORNING_BRIEFING_PLUGIN_PATH);
  }
  if (
    Array.isArray(config.plugins.allow) &&
    !config.plugins.allow.includes(KILOCLAW_MORNING_BRIEFING_PLUGIN_ID)
  ) {
    config.plugins.allow.push(KILOCLAW_MORNING_BRIEFING_PLUGIN_ID);
  }
  config.plugins.entries[KILOCLAW_MORNING_BRIEFING_PLUGIN_ID] =
    config.plugins.entries[KILOCLAW_MORNING_BRIEFING_PLUGIN_ID] ?? {};
  config.plugins.entries[KILOCLAW_MORNING_BRIEFING_PLUGIN_ID].enabled = true;

  // Telegram
  if (env.TELEGRAM_BOT_TOKEN) {
    const dmPolicy = env.TELEGRAM_DM_POLICY || 'pairing';
    config.channels.telegram = config.channels.telegram ?? {};
    config.channels.telegram.botToken = env.TELEGRAM_BOT_TOKEN;
    config.channels.telegram.enabled = true;
    config.channels.telegram.dmPolicy = dmPolicy;
    // Explicit env override always wins; otherwise only seed allowFrom on
    // first boot (when the key is absent) so user edits are preserved.
    if (env.TELEGRAM_DM_ALLOW_FROM) {
      config.channels.telegram.allowFrom = env.TELEGRAM_DM_ALLOW_FROM.split(',');
    } else if (!('allowFrom' in config.channels.telegram)) {
      config.channels.telegram.allowFrom = dmPolicy === 'open' ? ['*'] : [];
    }

    config.plugins = config.plugins ?? {};
    config.plugins.entries = config.plugins.entries ?? {};
    config.plugins.entries.telegram = config.plugins.entries.telegram ?? {};
    config.plugins.entries.telegram.enabled = true;
  }

  // Discord
  if (env.DISCORD_BOT_TOKEN) {
    const dmPolicy = env.DISCORD_DM_POLICY || 'pairing';
    config.channels.discord = config.channels.discord ?? {};
    config.channels.discord.token = env.DISCORD_BOT_TOKEN;
    config.channels.discord.enabled = true;
    config.channels.discord.dm = config.channels.discord.dm ?? {};
    config.channels.discord.dm.policy = dmPolicy;
    // Only seed allowFrom on first boot so user edits are preserved.
    if (!('allowFrom' in config.channels.discord.dm)) {
      config.channels.discord.dm.allowFrom = dmPolicy === 'open' ? ['*'] : [];
    }

    config.plugins = config.plugins ?? {};
    config.plugins.entries = config.plugins.entries ?? {};
    config.plugins.entries.discord = config.plugins.entries.discord ?? {};
    config.plugins.entries.discord.enabled = true;
  }

  // Slack
  if (env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN) {
    config.channels.slack = config.channels.slack ?? {};
    config.channels.slack.botToken = env.SLACK_BOT_TOKEN;
    config.channels.slack.appToken = env.SLACK_APP_TOKEN;
    config.channels.slack.enabled = true;

    config.plugins = config.plugins ?? {};
    config.plugins.entries = config.plugins.entries ?? {};
    config.plugins.entries.slack = config.plugins.entries.slack ?? {};
    config.plugins.entries.slack.enabled = true;
  }

  // Composio Connect — a remote MCP server operated by Composio. Nothing is
  // installed in the container: OpenClaw dials the URL over streamable HTTP
  // and forwards the consumer key as a header, so the whole integration is
  // this config block. Toolkit connections (Gmail, Calendar, ...) are made by
  // the user in the Composio dashboard and never touch KiloClaw.
  applyComposioConnectConfig(config, env.COMPOSIO_CONSUMER_KEY);

  // Session — default DM scope to per-channel-peer so each channel+peer
  // combination gets its own session. OpenClaw's onboard sets this for new
  // instances, but legacy instances may not have it.
  config.session = config.session ?? {};
  config.session.dmScope = config.session.dmScope ?? 'per-channel-peer';

  // Kilo Chat — always enabled. The plugin's outbound path reaches
  // kilo-chat via controller proxy → kilo-chat Worker directly.
  config.channels['kilo-chat'] = config.channels['kilo-chat'] ?? {};
  config.channels['kilo-chat'].enabled = true;
  // Load-bearing: _configured is the marker key for OpenClaw's
  // hasMeaningfulChannelConfig gate — without a non-`enabled` key the
  // plugin loads in setup-runtime mode instead of full.
  config.channels['kilo-chat']._configured = true;

  config.plugins = config.plugins ?? {};
  config.plugins.load = config.plugins.load ?? {};
  config.plugins.load.paths = Array.isArray(config.plugins.load.paths)
    ? config.plugins.load.paths
    : [];
  if (!(config.plugins.load.paths as string[]).includes(KILO_CHAT_PLUGIN_PATH)) {
    (config.plugins.load.paths as string[]).push(KILO_CHAT_PLUGIN_PATH);
  }
  if (Array.isArray(config.plugins.allow) && !config.plugins.allow.includes(KILO_CHAT_PLUGIN_ID)) {
    config.plugins.allow.push(KILO_CHAT_PLUGIN_ID);
  }

  config.plugins.entries = config.plugins.entries ?? {};
  config.plugins.entries[KILO_CHAT_PLUGIN_ID] = config.plugins.entries[KILO_CHAT_PLUGIN_ID] ?? {};
  config.plugins.entries[KILO_CHAT_PLUGIN_ID].enabled = true;

  // Webhook hooks configuration for controller-mediated inbound events.
  // hooks.token stays local to the machine; external Workers authenticate to
  // controller endpoints with the gateway token instead.
  if (env.KILOCLAW_HOOKS_TOKEN) {
    config.hooks = config.hooks ?? {};
    config.hooks.enabled = true;
    config.hooks.token = env.KILOCLAW_HOOKS_TOKEN;
    config.hooks.path = '/hooks';
    ensureInboundEmailHookFlags(config);

    config.hooks.mappings = Array.isArray(config.hooks.mappings)
      ? config.hooks.mappings.map((mapping: ConfigObject) => migrateHookMapping(mapping))
      : [];
    const existingEmailMappingIndex = config.hooks.mappings.findIndex(
      (mapping: ConfigObject) => mapping.id === INBOUND_EMAIL_HOOK_MAPPING.id
    );
    if (existingEmailMappingIndex === -1) {
      config.hooks.mappings.push(INBOUND_EMAIL_HOOK_MAPPING);
    } else {
      config.hooks.mappings[existingEmailMappingIndex] = INBOUND_EMAIL_HOOK_MAPPING;
    }

    if (env.KILOCLAW_GOG_CONFIG_TARBALL) {
      config.hooks.presets = config.hooks.presets ?? [];
      if (!Array.isArray(config.hooks.presets)) {
        config.hooks.presets = [];
      }
      if (!(config.hooks.presets as string[]).includes('gmail')) {
        (config.hooks.presets as string[]).push('gmail');
      }
    }
    console.log('Hooks enabled with inbound email mapping (dedicated token)');
  }

  // Runs outside the KILOCLAW_HOOKS_TOKEN branch on purpose: a config that
  // already carries hook state (from an earlier boot, a restored backup, or a
  // hand-edit) must be brought into a bootable shape even on a boot where the
  // branch above is skipped. See the function's comment.
  ensureBootableHookConfig(config, env);

  // Vector memory configuration — configures OpenClaw's builtin memory search
  // to use the Kilo Gateway embeddings endpoint via the OpenAI-compatible adapter.
  // Only introduce the memorySearch schema when the feature is being enabled, or
  // when an existing config already contains it (so we can flip it off / clean up
  // stale remote blocks). Older OpenClaw versions (< 2026.4.5) don't recognize
  // this schema and will reject it during `doctor` validation before the user
  // has a chance to upgrade.
  if (env.KILOCLAW_VECTOR_MEMORY_ENABLED === 'true') {
    // Source of truth for the default: worker
    // `services/kiloclaw/src/schemas/instance-config.ts` → DEFAULT_VECTOR_MEMORY_MODEL.
    // Duplicated here because the controller bundle is built from an isolated
    // COPY of `controller/` and cannot import from the worker tree.
    const model = env.KILOCLAW_VECTOR_MEMORY_MODEL || 'mistralai/mistral-embed-2312';
    const baseUrl = env.KILOCODE_API_BASE_URL || 'https://api.kilo.ai/api/gateway/';

    config.agents = config.agents ?? {};
    config.agents.defaults = config.agents.defaults ?? {};
    config.agents.defaults.memorySearch = config.agents.defaults.memorySearch ?? {};
    config.agents.defaults.memorySearch.enabled = true;
    config.agents.defaults.memorySearch.provider = 'openai';
    config.agents.defaults.memorySearch.model = model;
    config.agents.defaults.memorySearch.remote = {
      baseUrl,
      apiKey: env.KILOCODE_API_KEY || '',
      headers: {
        // Feature attribution for embedding calls — mirrors FEATURE_VALUES in
        // packages/web-shared/src/lib/feature-detection.ts. Hardcoded because the controller
        // bundle is built from an isolated COPY and cannot import from the worker tree.
        'x-kilocode-feature': 'kiloclaw-embedding',
        ...(env.KILOCODE_ORGANIZATION_ID
          ? { 'X-KiloCode-OrganizationId': env.KILOCODE_ORGANIZATION_ID }
          : {}),
      },
    };
    console.log(`Vector memory enabled: provider=openai model=${model}`);
  } else if (config.agents?.defaults?.memorySearch) {
    config.agents.defaults.memorySearch.enabled = false;
    // Clean up stale remote config from previous boots where memory was enabled.
    delete config.agents.defaults.memorySearch.provider;
    delete config.agents.defaults.memorySearch.model;
    delete config.agents.defaults.memorySearch.remote;
  }

  // Dreaming configuration — enables OpenClaw's background memory consolidation
  // (moves strong short-term signals into durable long-term memory automatically).
  // Only introduce the dreaming schema when the feature is being enabled, or when
  // an existing config already contains it. Older OpenClaw versions don't
  // recognize this schema (same upgrade gate as memorySearch above).
  if (env.KILOCLAW_DREAMING_ENABLED === 'true') {
    config.plugins = config.plugins ?? {};
    config.plugins.entries = config.plugins.entries ?? {};
    config.plugins.entries['memory-core'] = config.plugins.entries['memory-core'] ?? {};
    config.plugins.entries['memory-core'].config =
      config.plugins.entries['memory-core'].config ?? {};
    config.plugins.entries['memory-core'].config.dreaming =
      config.plugins.entries['memory-core'].config.dreaming ?? {};
    config.plugins.entries['memory-core'].config.dreaming.enabled = true;
    console.log('Dreaming enabled');
  } else if (config.plugins?.entries?.['memory-core']?.config?.dreaming) {
    config.plugins.entries['memory-core'].config.dreaming.enabled = false;
  }

  // Custom secret config path patching — set decrypted secret values at
  // user-specified JSON dot-notation paths in openclaw.json.
  if (env.KILOCLAW_SECRET_CONFIG_PATHS) {
    try {
      const pathMap: Record<string, string> = JSON.parse(env.KILOCLAW_SECRET_CONFIG_PATHS);
      for (const [envVar, configPath] of Object.entries(pathMap)) {
        const value = env[envVar];
        if (value) {
          setNestedValue(config, configPath, value);
          console.log(`Patched custom secret ${envVar} → ${configPath}`);
        }
      }
    } catch (err) {
      console.warn('Failed to parse KILOCLAW_SECRET_CONFIG_PATHS:', err);
    }
  }

  return config;
}

/** Composio's hosted MCP endpoint. */
export const COMPOSIO_CONNECT_MCP_URL = 'https://connect.composio.dev/mcp';
/** Header Composio Connect authenticates consumer keys with. */
export const COMPOSIO_CONNECT_HEADER = 'x-consumer-api-key';
/** `mcp.servers` key we manage. */
export const COMPOSIO_MCP_SERVER_NAME = 'composio';
/**
 * Marks the server definition as written by KiloClaw.
 *
 * Ownership cannot be inferred from the definition's contents: the URL and
 * header are Composio's own published values, so a user who wired Composio
 * Connect up by hand produces a byte-identical server. OpenClaw's
 * McpServerSchema is `.catchall(z.unknown())`, so this extra key validates
 * and round-trips untouched.
 */
export const COMPOSIO_MANAGED_MARKER = 'kiloclawManaged';

/**
 * Add, update, or remove the Composio Connect MCP server definition.
 *
 * Setting a consumer key hands the whole definition to KiloClaw: it is
 * replaced outright rather than merged. Merging would carry foreign fields
 * from a hand-rolled server into ours, and a surviving `auth: 'oauth'` is
 * worse than untidy — OpenClaw drops the request headers entirely for OAuth
 * servers, so the pasted key would be silently ignored.
 *
 * Removal on an absent key is what makes clearing the credential in Settings
 * actually revoke access, since openclaw.json lives on the volume and
 * survives redeploys. Only a definition we marked as ours is removed; a
 * server the user configured themselves is left alone even when it points at
 * the same endpoint.
 */
export function applyComposioConnectConfig(
  config: ConfigObject,
  consumerKey: string | undefined
): void {
  const key = consumerKey?.trim();

  if (key) {
    config.mcp = config.mcp ?? {};
    config.mcp.servers = config.mcp.servers ?? {};
    config.mcp.servers[COMPOSIO_MCP_SERVER_NAME] = {
      [COMPOSIO_MANAGED_MARKER]: true,
      transport: 'streamable-http',
      url: COMPOSIO_CONNECT_MCP_URL,
      headers: { [COMPOSIO_CONNECT_HEADER]: key },
    };
    console.log('Composio Connect MCP server configured');
    return;
  }

  const existing = config.mcp?.servers?.[COMPOSIO_MCP_SERVER_NAME];
  if (!existing) return;

  if (existing[COMPOSIO_MANAGED_MARKER] !== true) {
    console.log('Leaving user-managed Composio MCP server untouched');
    return;
  }

  delete config.mcp.servers[COMPOSIO_MCP_SERVER_NAME];
  console.log('Composio Connect MCP server removed');
}

/**
 * Set a value at a dot-notation path in a nested object, creating
 * intermediate objects as needed.
 * e.g. setNestedValue(obj, "models.providers.openai.apiKey", "sk-...")
 */
const BANNED_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function setNestedValue(obj: ConfigObject, path: string, value: string): void {
  const segments = path.split('.');
  for (const seg of segments) {
    if (BANNED_SEGMENTS.has(seg)) {
      console.warn(`Refusing to patch ${path}: "${seg}" is a banned path segment`);
      return;
    }
  }
  let current = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    const existing = current[segments[i]];
    if (existing != null && (typeof existing !== 'object' || Array.isArray(existing))) {
      console.warn(
        `Cannot patch ${path}: "${segments.slice(0, i + 1).join('.')}" is not an object`
      );
      return;
    }
    current[segments[i]] = existing ?? {};
    current = current[segments[i]] as ConfigObject;
  }
  current[segments[segments.length - 1]] = value;
}

export const DEFAULT_MCPORTER_CONFIG_PATH = '/root/.openclaw/workspace/config/mcporter.json';

/**
 * Write mcporter.json with MCP server definitions derived from environment variables.
 * MCPorter is the middleware layer that lets OpenClaw agents call MCP server tools
 * via `mcporter call <server>.<tool>`.
 *
 * The `config.mcp.servers` schema exists in openclaw.json (since v2026.3.14), but
 * OpenClaw's embedded Pi MCP runtime only supports StdioClientTransport — it has no
 * HTTP/SSE transport. Since our MCP servers (AgentCard, Linear) are remote HTTP
 * endpoints, mcporter must stay until OpenClaw adds HTTP transport support.
 *
 * TODO: When OpenClaw's Pi MCP bridge gains HTTP/SSE transport, migrate these
 * definitions into generateBaseConfig() using `config.mcp.servers` and remove
 * mcporter.
 */
export function writeMcporterConfig(
  env: EnvLike,
  configPath = DEFAULT_MCPORTER_CONFIG_PATH,
  deps: ConfigWriterDeps = defaultDeps
): void {
  // Read existing config to preserve user-added servers
  let existing: Record<string, unknown> = {};
  try {
    const raw = deps.readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // No existing config or unreadable — start fresh
  }

  const existingServers =
    typeof existing.mcpServers === 'object' && existing.mcpServers !== null
      ? { ...(existing.mcpServers as Record<string, unknown>) }
      : {};

  // Managed server keys — add when env var is set, remove when absent.
  // This ensures credential removal on the dashboard actually revokes access
  // even though mcporter.json persists on the volume across restarts.
  if (env.AGENTCARD_API_KEY) {
    existingServers['agentcard'] = {
      url: 'https://mcp.agentcard.sh/mcp',
      headers: { Authorization: 'Bearer ' + env.AGENTCARD_API_KEY },
    };
    console.log('AgentCard MCP server configured (via mcporter)');
  } else {
    if ('agentcard' in existingServers) {
      delete existingServers['agentcard'];
      console.log('AgentCard MCP server removed from mcporter config');
    }
  }

  if (env.LINEAR_API_KEY) {
    existingServers['linear'] = {
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' },
    };
    console.log('Linear MCP server configured (via mcporter)');
  } else {
    if ('linear' in existingServers) {
      delete existingServers['linear'];
      console.log('Linear MCP server removed from mcporter config');
    }
  }

  // Only write if there are servers to configure or we need to clean up
  if (Object.keys(existingServers).length === 0 && !deps.existsSync(configPath)) {
    return;
  }

  existing.mcpServers = existingServers;

  const dir = path.dirname(configPath);
  if (!deps.existsSync(dir)) {
    deps.mkdirSync(dir, { recursive: true });
  }

  deps.writeFileSync(configPath, JSON.stringify(existing, null, 2));
  console.log(`mcporter config written to ${configPath}`);
}

/**
 * Back up the existing config file and prune old backups.
 */
export function backupConfigFile(
  configPath = DEFAULT_CONFIG_PATH,
  deps: ConfigWriterDeps = defaultDeps
): void {
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);

  if (deps.existsSync(configPath)) {
    const timestamp = new Date().toISOString().replace(/:/g, '-');
    const backupPath = path.join(dir, `${base}.bak.${timestamp}`);
    deps.copyFileSync(configPath, backupPath);
    console.log(`Backed up existing config to ${backupPath}`);
  }

  pruneOldConfigBackups(dir, base, deps);
}

/**
 * Re-apply controller-managed hook invariants to the persisted config.
 *
 * Called before every gateway spawn so a config that would refuse to boot is
 * repaired instead of crash-looping. `generateBaseConfig` only runs during
 * bootstrap, so without this any writer that leaves the hook config unbootable —
 * a restored backup, a hand-edit, a whole-file API write — bricks the instance
 * until someone reboots it by hand.
 *
 * Best-effort by contract: returns false and never throws, because a repair
 * failure must not be the reason the gateway does not start.
 */
export function repairPersistedHookInvariants(
  configPath = DEFAULT_CONFIG_PATH,
  deps: ConfigWriterDeps = defaultDeps,
  env: EnvLike = process.env
): boolean {
  try {
    if (!deps.existsSync(configPath)) {
      return false;
    }
    const raw = deps.readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }

    const config = parsed as ConfigObject;
    const applied = ensureBootableHookConfig(config, env);
    if (applied.length === 0) {
      return false;
    }

    // Reuse the onboard temp-file convention so a crash mid-write leaves the
    // live config untouched rather than truncated.
    const dir = path.dirname(configPath);
    const base = path.basename(configPath);
    const tmpPath = path.join(dir, `.${base}.kilorepair.${crypto.randomBytes(6).toString('hex')}`);
    try {
      deps.writeFileSync(tmpPath, JSON.stringify(config, null, 2));
      deps.chmodSync(tmpPath, 0o600);

      // Optimistic concurrency: this writer runs unattended on every gateway
      // spawn, so unlike the human-initiated edit routes it must not be the one
      // that silently reverts a concurrent admin write. If the file moved since
      // the read above, drop the repair — the next spawn re-reads and retries.
      if (deps.readFileSync(configPath, 'utf8') !== raw) {
        deps.unlinkSync(tmpPath);
        console.warn('[controller] Config changed during hook invariant repair, skipping write');
        return false;
      }

      deps.renameSync(tmpPath, configPath);
    } catch (error) {
      try {
        deps.unlinkSync(tmpPath);
      } catch {
        // Temp file may not exist; nothing to clean up.
      }
      throw error;
    }

    console.warn(
      `[controller] Repaired unbootable hook config before gateway start: ${applied.join('; ')}`
    );
    return true;
  } catch (error) {
    console.error(
      '[controller] Failed to repair hook invariants, starting gateway anyway:',
      error instanceof Error ? error.message : String(error)
    );
    return false;
  }
}

/**
 * Generate a fresh config and write it to disk.
 *
 * Flow:
 * 1. Back up existing config to a timestamped .bak file
 * 2. Prune old backups beyond MAX_CONFIG_BACKUPS
 * 3. Run `openclaw onboard` targeting a temp file (creates a fresh, valid config
 *    without touching the existing one — if onboard fails, nothing is lost)
 * 4. Patch the fresh config with env-var-derived fields (gateway auth, channels,
 *    exec policy, dev overrides) via generateBaseConfig
 * 5. Validate the serialized JSON is parseable
 * 6. Atomically rename the temp file into place
 *
 * Returns the generated config object.
 */
export function writeBaseConfig(
  env: EnvLike,
  configPath = DEFAULT_CONFIG_PATH,
  deps: ConfigWriterDeps = defaultDeps
): ConfigObject {
  backupConfigFile(configPath, deps);

  const dir = path.dirname(configPath);
  const base = path.basename(configPath);

  // 3. Run `openclaw onboard` targeting a temp file so the existing (possibly
  //    broken) config is untouched until we're ready to atomically swap in.
  const tmpPath = path.join(dir, `.${base}.kilotmp.${crypto.randomBytes(6).toString('hex')}`);
  try {
    const apiKey = env.KILOCODE_API_KEY;
    if (!apiKey) {
      throw new Error('KILOCODE_API_KEY is required for config restore');
    }

    const onboardEnv = { ...process.env, OPENCLAW_CONFIG_PATH: tmpPath };
    // Onboard needs the provider before it reads --kilocode-api-key. Link the
    // image's copy so gateway migrations also have an install record on disk.
    if (deps.existsSync(KILOCODE_PROVIDER_PLUGIN_PATH)) {
      deps.execFileSync(
        'openclaw',
        ['plugins', 'install', '--link', KILOCODE_PROVIDER_PLUGIN_PATH],
        {
          env: onboardEnv,
          stdio: 'inherit',
        }
      );
      // The install record lives in the state directory. Let onboard generate
      // its config from scratch, without backing up the link command's config.
      if (deps.existsSync(tmpPath)) deps.unlinkSync(tmpPath);
    }

    console.log('Running openclaw onboard to generate fresh config...');
    // Spread the full process env (needed for PATH, HOME, etc.) with the
    // config path override. The API key is passed as a CLI flag, not env var.
    deps.execFileSync('openclaw', [...ONBOARD_FLAGS, '--kilocode-api-key', apiKey], {
      env: onboardEnv,
      stdio: 'inherit',
    });
    console.log('Onboard completed, patching config...');

    // 4. Patch the fresh onboard config with env-var-derived fields.
    const config = generateBaseConfig(env, tmpPath, deps);
    // Restore flow should still force full tools profile even when
    // KILOCLAW_FRESH_INSTALL is not set.
    config.tools = config.tools ?? {};
    config.tools.profile = 'full';

    // 5. Serialize and validate roundtrip
    const serialized = JSON.stringify(config, null, 2);
    JSON.parse(serialized); // belt-and-suspenders: should never fail

    // 6. Write patched config to the temp file, chmod it while still at the
    // temp path, then atomically rename into place. Chmod-before-rename
    // keeps the commit atomic from the perspective of the target path:
    // if chmod throws, the catch below unlinks the still-present temp
    // file and configPath is untouched; if the rename throws, same
    // cleanup applies. The target never gets committed at the default
    // umask mode (0o644) when we intended 0o600. openclaw.json contains
    // API keys and gateway tokens; the parent directory is already
    // 0o700, but tightening the file itself closes the
    // fs.config.perms_world_readable audit finding and is defense-in-
    // depth if anything ever drops priv inside the container.
    deps.writeFileSync(tmpPath, serialized);
    deps.chmodSync(tmpPath, 0o600);
    deps.renameSync(tmpPath, configPath);

    console.log('Configuration patched successfully');
    return config;
  } catch (error) {
    // Clean up the temp file so we don't leak partial writes
    try {
      deps.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup — the dotfile prefix keeps it hidden at least
    }
    throw error;
  }
}
