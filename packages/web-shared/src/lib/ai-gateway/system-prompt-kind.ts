import { createHash } from 'node:crypto';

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
  'hackerai',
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
    markers: ['docs.openhands.dev', 'previous local openhands conversation'],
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
      'you are zcode explore,',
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
  hackerai: {
    identity: ['you are hackerai,', 'an ai penetration testing assistant developed by hackerai'],
    markers: ['help.hackerai.co', 'hackerai desktop app', 'the selected hackerai model mode is'],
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
const CLASSIFICATION_CACHE_MAX_ENTRIES = 256;
const CLASSIFICATION_CACHE_TTL_MS = 10 * 60 * 1000;
const LOWER_CASE_CACHE_MAX_ENTRIES = 1024;

type CompiledKindPhrases = {
  readonly identity: readonly number[];
  readonly markers: readonly number[];
};

type CompiledMatcher = {
  readonly alphabetLength: number;
  readonly asciiSymbols: Int32Array;
  readonly symbolByCode: ReadonlyMap<number, number>;
  readonly transitions: Int32Array;
  readonly outputs: readonly (readonly number[])[];
  readonly kindPhrases: readonly CompiledKindPhrases[];
  readonly phraseCount: number;
};

/**
 * Builds one Aho-Corasick automaton over every normalized signal phrase. Classification streams
 * normalized code units through this table in a single pass, so overlapping phrases and phrases
 * spanning normalized whitespace match exactly as repeated `String.prototype.includes` scans did.
 */
function buildMatcher(): CompiledMatcher {
  const phrases: string[] = [];
  const kindPhrases: CompiledKindPhrases[] = [];
  const symbolByCode = new Map<number, number>();
  const alphabetCodes: number[] = [];

  for (const kind of SYSTEM_PROMPT_KINDS) {
    const identity: number[] = [];
    const markers: number[] = [];
    const addPhrase = (text: string, target: number[]) => {
      const id = phrases.length;
      phrases.push(text);
      target.push(id);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (!symbolByCode.has(code)) {
          symbolByCode.set(code, alphabetCodes.length);
          alphabetCodes.push(code);
        }
      }
    };
    for (const phrase of SIGNALS[kind].identity) addPhrase(phrase, identity);
    for (const phrase of SIGNALS[kind].markers) addPhrase(phrase, markers);
    kindPhrases.push({ identity, markers });
  }

  const children: Map<number, number>[] = [new Map<number, number>()];
  const outputs: number[][] = [[]];
  for (let id = 0; id < phrases.length; id++) {
    const phrase = phrases[id];
    let state = 0;
    for (let i = 0; i < phrase.length; i++) {
      const code = phrase.charCodeAt(i);
      let next = children[state].get(code);
      if (next === undefined) {
        next = children.length;
        children[state].set(code, next);
        children.push(new Map<number, number>());
        outputs.push([]);
      }
      state = next;
    }
    outputs[state].push(id);
  }

  const states = children.length;
  const fail = new Int32Array(states);
  const queue: number[] = [];
  for (const child of children[0].values()) {
    fail[child] = 0;
    queue.push(child);
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const state = queue[qi];
    for (const [code, next] of children[state]) {
      let candidate = fail[state];
      while (candidate !== 0 && !children[candidate].has(code)) candidate = fail[candidate];
      const fallback = children[candidate].get(code);
      fail[next] = fallback === undefined ? 0 : fallback;
      if (outputs[fail[next]].length > 0) outputs[next].push(...outputs[fail[next]]);
      queue.push(next);
    }
  }

  const alphabetLength = alphabetCodes.length;
  const transitions = new Int32Array(states * alphabetLength);
  for (let symbol = 0; symbol < alphabetLength; symbol++) {
    transitions[symbol] = children[0].get(alphabetCodes[symbol]) ?? 0;
  }
  for (const state of queue) {
    const base = state * alphabetLength;
    const failBase = fail[state] * alphabetLength;
    for (let symbol = 0; symbol < alphabetLength; symbol++) {
      const child = children[state].get(alphabetCodes[symbol]);
      transitions[base + symbol] = child === undefined ? transitions[failBase + symbol] : child;
    }
  }

  const asciiSymbols = new Int32Array(128).fill(-1);
  for (const [code, symbol] of symbolByCode) {
    if (code < 128) asciiSymbols[code] = symbol;
  }

  return {
    alphabetLength,
    asciiSymbols,
    symbolByCode,
    transitions,
    outputs,
    kindPhrases,
    phraseCount: phrases.length,
  };
}

const MATCHER = buildMatcher();

type ClassificationCacheEntry = {
  readonly kind: SystemPromptKind | null;
  readonly expiresAt: number;
};

const classificationCache = new Map<string, ClassificationCacheEntry>();
const lowerCaseCache = new Map<number, string>();

let cacheHits = 0;
let cacheMisses = 0;
let cacheEvictions = 0;

export const SYSTEM_PROMPT_CLASSIFICATION_CACHE_MAX_ENTRIES = CLASSIFICATION_CACHE_MAX_ENTRIES;
export const SYSTEM_PROMPT_CLASSIFICATION_CACHE_TTL_MS = CLASSIFICATION_CACHE_TTL_MS;

export function clearSystemPromptClassificationCache(): void {
  classificationCache.clear();
  lowerCaseCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  cacheEvictions = 0;
}

export function getSystemPromptClassificationCacheStats(): {
  hits: number;
  misses: number;
  evictions: number;
  entries: number;
} {
  return {
    hits: cacheHits,
    misses: cacheMisses,
    evictions: cacheEvictions,
    entries: classificationCache.size,
  };
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isWhitespaceCodePoint(code: number): boolean {
  return (
    isAsciiWhitespace(code) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function lowerCodePoint(codePoint: number): string {
  let lowered = lowerCaseCache.get(codePoint);
  if (lowered === undefined) {
    lowered = String.fromCodePoint(codePoint).toLowerCase();
    if (lowerCaseCache.size >= LOWER_CASE_CACHE_MAX_ENTRIES) lowerCaseCache.clear();
    lowerCaseCache.set(codePoint, lowered);
  }
  return lowered;
}

function classifyUncached(systemPrompt: string): SystemPromptKind | null {
  const {
    alphabetLength,
    asciiSymbols,
    symbolByCode,
    transitions,
    outputs,
    kindPhrases,
    phraseCount,
  } = MATCHER;
  const found = new Uint8Array(phraseCount);
  let state = 0;

  const emit = (code: number) => {
    let symbol: number | undefined;
    if (code < 128) {
      const asciiSymbol = asciiSymbols[code];
      if (asciiSymbol < 0) {
        state = 0;
        return;
      }
      symbol = asciiSymbol;
    } else {
      symbol = symbolByCode.get(code);
      if (symbol === undefined) {
        state = 0;
        return;
      }
    }
    state = transitions[state * alphabetLength + symbol];
    const matched = outputs[state];
    if (matched.length > 0) {
      for (let i = 0; i < matched.length; i++) found[matched[i]] = 1;
    }
  };

  let previousWhitespace = false;
  const emitWhitespace = () => {
    if (!previousWhitespace) {
      previousWhitespace = true;
      emit(0x20);
    }
  };

  const limit = Math.min(systemPrompt.length, MAX_SCANNED_LENGTH);
  let index = 0;
  while (index < limit) {
    const code = systemPrompt.charCodeAt(index);
    if (code < 0x80) {
      if (code >= 0x41 && code <= 0x5a) {
        previousWhitespace = false;
        emit(code + 0x20);
      } else if (isAsciiWhitespace(code)) {
        emitWhitespace();
      } else {
        previousWhitespace = false;
        emit(code);
      }
      index++;
      continue;
    }

    let codePoint = code;
    let step = 1;
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < limit &&
      systemPrompt.charCodeAt(index + 1) >= 0xdc00 &&
      systemPrompt.charCodeAt(index + 1) <= 0xdfff
    ) {
      codePoint = ((code - 0xd800) << 10) + (systemPrompt.charCodeAt(index + 1) - 0xdc00) + 0x10000;
      step = 2;
    }

    if (codePoint === 0x2018 || codePoint === 0x2019 || codePoint === 0x02bc) {
      previousWhitespace = false;
      emit(0x27);
      index += step;
      continue;
    }
    if (isWhitespaceCodePoint(codePoint)) {
      emitWhitespace();
      index += step;
      continue;
    }

    const lowered = lowerCodePoint(codePoint);
    for (let i = 0; i < lowered.length; i++) {
      const loweredCode = lowered.charCodeAt(i);
      if (loweredCode === 0x2018 || loweredCode === 0x2019 || loweredCode === 0x02bc) {
        previousWhitespace = false;
        emit(0x27);
      } else if (isWhitespaceCodePoint(loweredCode)) {
        emitWhitespace();
      } else {
        previousWhitespace = false;
        emit(loweredCode);
      }
    }
    index += step;
  }

  const scores = new Map<SystemPromptKind, number>();
  for (let kindIndex = 0; kindIndex < SYSTEM_PROMPT_KINDS.length; kindIndex++) {
    const kind = SYSTEM_PROMPT_KINDS[kindIndex];
    const { identity, markers } = kindPhrases[kindIndex];
    let hasIdentity = false;
    for (let i = 0; i < identity.length; i++) {
      if (found[identity[i]] === 1) {
        hasIdentity = true;
        break;
      }
    }
    let markerCount = 0;
    for (let i = 0; i < markers.length; i++) {
      if (found[markers[i]] === 1) markerCount++;
    }
    const kindScore = (hasIdentity ? IDENTITY_SCORE : 0) + markerCount;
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

export function classifySystemPrompt(systemPrompt: string): SystemPromptKind | null {
  if (!systemPrompt) return null;
  const scanned =
    systemPrompt.length > MAX_SCANNED_LENGTH
      ? systemPrompt.slice(0, MAX_SCANNED_LENGTH)
      : systemPrompt;
  const key = createHash('sha256').update(scanned).digest('base64');
  const now = Date.now();
  const cached = classificationCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      cacheHits++;
      classificationCache.delete(key);
      classificationCache.set(key, cached);
      return cached.kind;
    }
    classificationCache.delete(key);
  }

  cacheMisses++;
  const kind = classifyUncached(systemPrompt);
  classificationCache.set(key, { kind, expiresAt: now + CLASSIFICATION_CACHE_TTL_MS });
  if (classificationCache.size > CLASSIFICATION_CACHE_MAX_ENTRIES) {
    const oldest = classificationCache.keys().next().value;
    if (oldest !== undefined) classificationCache.delete(oldest);
    cacheEvictions++;
  }
  return kind;
}
