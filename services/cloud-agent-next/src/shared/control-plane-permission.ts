export const CONTROL_PLANE_SANDBOX_PERMISSION = {
  external_directory: 'allow',
  read: { '*': 'allow', '*.env': 'allow', '*.env.*': 'allow' },
  edit: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  bash: 'allow',
  task: 'allow',
  webfetch: 'allow',
  websearch: 'allow',
  codesearch: 'allow',
  lsp: 'allow',
  skill: 'allow',
  todowrite: 'allow',
  todoread: 'allow',
  doom_loop: 'allow',
  suggest: 'deny',
  cron_create: 'deny',
  cron_list: 'deny',
  cron_delete: 'deny',
} as const;

/**
 * Security Agent analysis sessions inspect a repository and return an
 * assessment. They keep source reads and repository search tools while every
 * mutating, network, process-spawning, and dotenv-reading capability stays off.
 */
export const SECURITY_AGENT_READ_ONLY_PERMISSION = {
  external_directory: 'deny',
  read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
  edit: 'deny',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  bash: 'deny',
  task: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  codesearch: 'deny',
  lsp: 'allow',
  skill: 'allow',
  todowrite: 'allow',
  todoread: 'allow',
  doom_loop: 'allow',
  suggest: 'deny',
  cron_create: 'deny',
  cron_list: 'deny',
  cron_delete: 'deny',
  question: 'deny',
} as const;

export const NATIVE_WAKEUP_DENIALS = { schedule_wakeup: 'deny', cancel_wakeup: 'deny' } as const;

/**
 * The session origins that have a person behind them, able to answer a question
 * or a CLI-enforced human approval.
 *
 * `agent-manager` is the authenticated IDE/Agent Manager Session Host, which
 * supervises a local user session and can answer questions.
 */
export const INTERACTIVE_SESSION_ORIGINS = ['cloud-agent-web', 'desktop', 'agent-manager'] as const;

const INTERACTIVE_SESSION_ORIGIN_SET: ReadonlySet<string> = new Set(INTERACTIVE_SESSION_ORIGINS);

/**
 * The single canonical interaction-policy vocabulary shared by sandbox idle
 * timeouts, retained-disk grace, and the persisted release record.
 */
export const SANDBOX_INTERACTION_POLICIES = ['unattended', 'interactive'] as const;

export type SandboxInteractionPolicy = (typeof SANDBOX_INTERACTION_POLICIES)[number];

/**
 * Only interactive Cloud Agent clients have a person who can answer a question
 * or a CLI-enforced human approval. Every other origin runs unattended.
 */
export function isInteractiveSessionOrigin(createdOnPlatform: string | undefined): boolean {
  // A sandbox-v1 workspace has no interactive session behind it. Its lifetime is
  // governed by the workspace idle timeout, and cloud wakeups do not apply.
  if (createdOnPlatform === 'sandbox-v1') return false;
  return createdOnPlatform !== undefined && INTERACTIVE_SESSION_ORIGIN_SET.has(createdOnPlatform);
}
