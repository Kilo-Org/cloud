/**
 * Guesses which client sent a request from its system prompt. The signals are verbatim phrases
 * from each client's published prompt source, matched case-insensitively after whitespace and
 * apostrophe normalization. Prompts change between releases and users can replace them, so the
 * result is a best guess and null when no client is a clear match.
 *
 * Follow the `system-prompt-kind` skill (`.kilo/skills/system-prompt-kind/SKILL.md`) when changing
 * the signals. Kinds are stored as plain text: only append to `SYSTEM_PROMPT_KINDS`, never rename
 * one, and keep phrases that newer client releases dropped.
 */
export const SYSTEM_PROMPT_KINDS = [
  'kilo',
  'opencode',
  'cline',
  'claude_code',
  'codex',
  'pi',
  'omp',
  'hermes_agent',
  'openclaw',
  'strix',
  'deepseek_harness',
  'command_code',
  'openhands',
  'goose',
  'codebuff',
  'zcode',
  'roo_code',
] as const;

export type SystemPromptKind = (typeof SYSTEM_PROMPT_KINDS)[number];

type SystemPromptSignals = {
  /** Phrases naming the client itself. One match is enough. */
  identity: readonly string[];
  /** Phrases specific to the client's prompt. Two matches are enough without an identity match. */
  markers: readonly string[];
};

// Lowercase, single-spaced, straight apostrophes: the form `normalize` produces.
const SIGNALS: Record<SystemPromptKind, SystemPromptSignals> = {
  kilo: {
    identity: ['you are kilo,', 'you are kilo code', 'running in kilo, a coding agent harness'],
    markers: [
      'kilo.ai/docs',
      'github.com/kilo-org/kilocode',
      '.kilo/command/',
      '.kilocoderules',
      '.kilocode/rules',
      'kilo_memory_recall',
    ],
  },
  opencode: {
    identity: [
      'you are opencode,',
      'your name is opencode',
      'running in opencode, a coding agent harness',
      'you are running in opencode through the claude code harness',
    ],
    markers: [
      'opencode.ai/docs',
      'github.com/anomalyco/opencode',
      'github.com/sst/opencode',
      '# agent role (from opencode)',
    ],
  },
  cline: {
    identity: ['you are cline,'],
    markers: [
      'act mode v.s. plan mode',
      'plan_mode_respond',
      'docs.cline.bot',
      '.clinerules',
      '# plan / act modes',
      'switch_to_act_mode',
    ],
  },
  claude_code: {
    identity: [
      "claude code, anthropic's official cli for claude",
      "you are a claude agent, built on anthropic's claude agent sdk",
      'you are claude code, an ai assistant that orchestrates software engineering tasks',
    ],
    markers: [
      'x-anthropic-billing-header: cc_version=',
      '# executing actions with care',
      'measure twice, cut once',
      '<user-prompt-submit-hook>',
    ],
  },
  codex: {
    identity: ['you are codex,', 'running in the codex cli', 'codex cli is an open source project'],
    markers: [
      '# agents.md spec',
      'codex refers to the open-source agentic coding interface',
      'you are clumsy in the git interactive console',
    ],
  },
  pi: {
    identity: ['inside pi, a coding agent harness'],
    markers: [
      'pi documentation (read only when the user asks about',
      'always read pi .md files completely',
      'when reading pi docs or examples',
      'before implementing harness changes, read the relevant docs and examples in full',
    ],
  },
  omp: {
    identity: [
      "you are omp's trusted coding assistant",
      'inside oh my pi',
      'in oh my pi coding harness',
    ],
    markers: [
      '⁂ runtime',
      '⁂ tool policy',
      '⁂ role',
      '⁂ coop',
      '⁂ completion',
      '§ role',
      'skill://',
      'rfc 2119',
    ],
  },
  hermes_agent: {
    identity: ['you are hermes agent,'],
    markers: [
      'hermes-agent.nousresearch.com',
      '# hermes runtime environment',
      '# tool-use enforcement',
      'skill_view(',
    ],
  },
  openclaw: {
    identity: ['running inside openclaw'],
    markers: [
      '<<<begin_openclaw_internal_context>>>',
      'npm install -g openclaw',
      'openclaw loads below as project context',
      '## workspace files (injected)',
      '## openclaw control',
    ],
  },
  strix: {
    identity: ['you are strix,', 'you are an advanced ai application security validation agent'],
    markers: [
      'you follow all instructions and rules provided to you exactly as written in the system prompt at all times',
      'you are the root agent. your job is orchestration',
      'docker container with kali linux',
      'refusal avoidance:',
    ],
  },
  deepseek_harness: {
    identity: ['powered by deepseek harness'],
    markers: [
      'check the [exit code: n] marker on every bash result',
      'create_goal may infer goal intent',
      'subagent_fork',
    ],
  },
  command_code: {
    identity: ['you are command code', 'a command code conversation'],
    markers: [
      '.commandcode/',
      'taste system (learned preferences)',
      'always use todo_write (not todowrite)',
      'below are the capabilities, approach, context, and instructions for the coding agent',
      "you're a confident pair programmer, not a formal assistant",
    ],
  },
  openhands: {
    identity: ['you are openhands agent,'],
    markers: [
      'docs.openhands.dev',
      'openhands@all-hands.dev',
      'previous local openhands conversation',
    ],
  },
  goose: {
    identity: [
      'you are a general-purpose ai agent called goose',
      'you are a specialized subagent within the goose ai framework',
    ],
    markers: [
      'goose is being developed as an open-source software project',
      'because you dynamically load extensions, your conversation history may refer to interactions with extensions',
    ],
  },
  // Freebuff is Codebuff rebranded and shares its prompts. A bare "you are buffy," is left out
  // because roleplay personas share the name.
  codebuff: {
    identity: [
      'you are buffy, the strategic coding assistant',
      'you are buffy, the coding agent behind freebuff',
      'you are buffy, the coding agent behind codebuff',
      'you are buffy, the freebuff cloud project planner',
      'you are buffy, the auto-run agent behind freebuff desktop',
      'you are buffy, the project-understanding agent behind freebuff',
      'you are buffy, a strategic assistant that orchestrates complex coding tasks',
      'you are the ai agent behind the product, freebuff',
    ],
    markers: [
      'freebuff.com',
      'codebuff.com/docs',
      '# freebuff meta-information',
      'spawn context-gathering agents (file pickers, code searchers',
    ],
  },
  zcode: {
    identity: [
      'you are zcode,',
      'you are an interactive zcode agent',
      'you are an agent for zcode cli',
    ],
    markers: [
      '# zcode desktop context',
      '.zcode/agent-memory',
      'zcode attached this context automatically',
    ],
  },
  roo_code: {
    identity: ['you are roo,'],
    markers: ['# rules from .roo directories', '.roo/rules', '.roorules'],
  },
};

/**
 * A client that embeds another client's identity text. Kilo forked opencode and kept a few
 * opencode-branded prompts, the legacy Kilo extension forked Roo Code, omp forked pi, and clients
 * that sign in with a Claude subscription prepend Claude Code's identity line. The dominating
 * client wins when both match.
 */
const DOMINATES: Partial<Record<SystemPromptKind, readonly SystemPromptKind[]>> = {
  kilo: ['opencode', 'roo_code', 'claude_code'],
  opencode: ['claude_code'],
  omp: ['pi', 'claude_code'],
  pi: ['claude_code'],
  cline: ['claude_code'],
  hermes_agent: ['claude_code'],
  openclaw: ['claude_code'],
  command_code: ['claude_code'],
};

const IDENTITY_SCORE = 3;
const MIN_SCORE = 2;
// Bounds the work on the request path; every signal appears well within this.
const MAX_SCANNED_LENGTH = 256 * 1024;

function normalize(text: string): string {
  return text
    .slice(0, MAX_SCANNED_LENGTH)
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\s+/g, ' ');
}

function score(prompt: string, signals: SystemPromptSignals): number {
  const identity = signals.identity.some(phrase => prompt.includes(phrase)) ? IDENTITY_SCORE : 0;
  return identity + signals.markers.filter(phrase => prompt.includes(phrase)).length;
}

export function classifySystemPrompt(systemPrompt: string): SystemPromptKind | null {
  if (!systemPrompt) return null;
  const prompt = normalize(systemPrompt);

  const scores = new Map<SystemPromptKind, number>();
  for (const kind of SYSTEM_PROMPT_KINDS) {
    const kindScore = score(prompt, SIGNALS[kind]);
    if (kindScore >= MIN_SCORE) scores.set(kind, kindScore);
  }
  for (const kind of [...scores.keys()]) {
    for (const dominated of DOMINATES[kind] ?? []) scores.delete(dominated);
  }

  let best: SystemPromptKind | null = null;
  let bestScore = 0;
  let tied = false;
  for (const [kind, kindScore] of scores) {
    if (kindScore > bestScore) {
      best = kind;
      bestScore = kindScore;
      tied = false;
    } else if (kindScore === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}
