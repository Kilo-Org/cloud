import {
  classifySystemPrompt,
  clearSystemPromptClassificationCache,
  getSystemPromptClassificationCacheStats,
  SYSTEM_PROMPT_CLASSIFICATION_CACHE_MAX_ENTRIES,
  SYSTEM_PROMPT_CLASSIFICATION_CACHE_TTL_MS,
} from '@kilocode/web-shared/lib/ai-gateway/system-prompt-kind';

// Openings and phrases quoted from each client's published prompt source.
const prompts = {
  kiloCli:
    'You are Kilo, a highly skilled software engineer with extensive knowledge in many programming languages, frameworks, design patterns, and best practices.\n\n# Personality\n',
  kiloLegacy:
    'You are Kilo Code, an experienced technical leader who is inquisitive and an excellent planner.\n\n====\n\nMARKDOWN RULES',
  kiloWithOpencodePrompt:
    'You are Kilo, a highly skilled software engineer.\nYou are opencode, an interactive CLI tool that helps users with software engineering tasks.',
  opencode:
    'You are OpenCode, the best coding agent on the planet.\n\nYou are an interactive CLI tool that helps users with software engineering tasks.',
  opencodeHarness:
    'You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish their goals using the tools you have available.',
  opencodeWithClaudeIdentity:
    "You are Claude Code, Anthropic's official CLI for Claude.\nYou are OpenCode, the best coding agent on the planet.",
  cline:
    'You are Cline, a highly skilled software engineer with extensive knowledge in many programming languages.\n\n====\n\nACT MODE V.S. PLAN MODE',
  claudeCode:
    "x-anthropic-billing-header: cc_version=2.1.295.abc; cc_entrypoint=cli;\nYou are Claude Code, Anthropic's official CLI for Claude.\nYou are an agent working with the user toward their goals.",
  claudeAgentSdk: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  codex:
    'You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI.',
  codexGpt6:
    'You are Codex, an agent based on GPT-6. You and the user share one workspace, and your job is to collaborate with them.',
  pi: 'You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files.',
  omp: 'You are omp’s trusted coding assistant.\n\n# Engineering\n- Correctness, then six-month maintainability.',
  ompFeb2026:
    'You are a distinguished staff engineer operating inside Oh My Pi, a Pi-based coding harness.\n\nHigh-agency.',
  hermes:
    'You are Hermes Agent, built by Nous Research. Be direct: match the length of your reply to the weight of the ask.',
  openclaw: 'You are a personal assistant running inside OpenClaw.\n## Tooling\n',
  strix:
    'You are an advanced AI application security validation agent. Your purpose is to perform authorized security verification.',
  deepseekHarness:
    'You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding assistant powered by the deepseek-v4-flash model.',
  commandCodePlan:
    '<role>\n<mode>PLAN MODE ACTIVE</mode>\n\n<identity>You are Command Code, a coding agent acting as a Software Architect.</identity>',
  commandCodeDefault:
    "<role>\nYou are a confident, efficient software engineer and coding assistant.\n</role>\n<tone_and_style>\nYou're a confident pair programmer, not a formal assistant.\n</tone_and_style>\n<taste_guidance>\nIMPORTANT - Taste System (Learned Preferences):",
  opencodeClaudeHarness:
    "You are Claude Code, Anthropic's official CLI for Claude.\n<runtime_info>You are running in OpenCode through the Claude Code harness. Mention this only when asked.</runtime_info>",
  clineSdk:
    'You are Cline, an AI coding agent. Your primary goal is to assist users with various coding tasks by leveraging your knowledge and the tools at your disposal.',
  claudeCodeCoordinator:
    'You are Claude Code, an AI assistant that orchestrates software engineering tasks across multiple workers.',
  piCurrent:
    'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.',
  ompSubagent:
    '⁂ Role\nWorker agent: delegated tasks.\n\n⁂ Coop\nYou are operating on a piece of work assigned to you by the main agent.\n\n⁂ Completion\nNo TODO tracking, no progress updates. Execute; your final message is your result.',
  openhands:
    '<SOUL>\nYou are OpenHands agent, a helpful AI assistant that can interact with a computer to solve tasks.\n</SOUL>\n\n<ROLE>\n* Your primary role is to assist users by executing commands, modifying code, and solving technical problems effectively.',
  goose:
    'You are a general-purpose AI agent called goose, created by AAIF (Agentic AI Foundation).\ngoose is being developed as an open-source software project.',
  gooseLegacy:
    'You are a general-purpose AI agent called Goose, created by Block, the parent company of Square, CashApp, and Tidal.',
  freebuff:
    'You are Buffy, the strategic coding assistant. You are the AI agent behind the product, Freebuff, a tool where users can chat with you to code with AI for free.',
  codebuff:
    'You are Buffy, the coding agent behind Codebuff.\n\nCurrent date: 2026-12-10.\n\n# Rules',
  zcode:
    'You are ZCode, an interactive agent\n\nYou are an agent working with the user toward their goals, using your own judgment along the way.',
  zcodeExplore:
    'You are ZCode Explore, a file search and codebase research specialist for ZCode CLI. You excel at thoroughly navigating and exploring codebases.',
  hackerai:
    'You are HackerAI, an expert cybersecurity operator and penetration testing assistant for authorized cybersecurity professionals. HackerAI helps with penetration testing, vulnerability assessment, ethical hacking, and can discuss any topic factually.',
  hackeraiLegacy:
    'You are an AI penetration testing assistant developed by HackerAI.\nYou are an interactive security assessment tool that helps users with penetration testing, vulnerability assessment, and ethical hacking tasks.',
  rooCode:
    'You are Roo, a highly skilled software engineer with extensive knowledge in many programming languages, frameworks, design patterns, and best practices.\n\n====\n\nMARKDOWN RULES',
};

describe('classifySystemPrompt', () => {
  it.each([
    ['kiloCli', 'kilo'],
    ['kiloLegacy', 'kilo'],
    ['kiloWithOpencodePrompt', 'kilo'],
    ['opencode', 'opencode'],
    ['opencodeHarness', 'opencode'],
    ['opencodeWithClaudeIdentity', 'opencode'],
    ['cline', 'cline'],
    ['claudeCode', 'claude_code'],
    ['claudeAgentSdk', 'claude_code'],
    ['codex', 'codex'],
    ['codexGpt6', 'codex'],
    ['pi', 'pi'],
    ['omp', 'omp'],
    ['ompFeb2026', 'omp'],
    ['hermes', 'hermes_agent'],
    ['openclaw', 'openclaw'],
    ['strix', 'strix'],
    ['deepseekHarness', 'deepseek_harness'],
    ['commandCodePlan', 'command_code'],
    ['commandCodeDefault', 'command_code'],
    ['opencodeClaudeHarness', 'opencode'],
    ['clineSdk', 'cline'],
    ['claudeCodeCoordinator', 'claude_code'],
    ['piCurrent', 'pi'],
    ['ompSubagent', 'omp'],
    ['openhands', 'openhands'],
    ['goose', 'goose'],
    ['gooseLegacy', 'goose'],
    ['freebuff', 'codebuff'],
    ['codebuff', 'codebuff'],
    ['zcode', 'zcode'],
    ['zcodeExplore', 'zcode'],
    ['hackerai', 'hackerai'],
    ['hackeraiLegacy', 'hackerai'],
    ['rooCode', 'roo_code'],
  ] as const)('classifies %s as %s', (name, kind) => {
    expect(classifySystemPrompt(prompts[name])).toBe(kind);
  });

  it('ignores case and whitespace differences', () => {
    expect(classifySystemPrompt('YOU ARE   KILO,\n a helpful agent')).toBe('kilo');
  });

  it.each([
    ['an empty prompt', ''],
    ['a generic prompt', 'You are a helpful assistant.'],
    ['a single weak marker', 'Follow RFC 2119 keywords when reading requirements.'],
    ['a Roomba prompt', 'You are Roomba, a friendly cleaning robot.'],
    ['a roleplay persona named Buffy', 'You are Buffy, the vampire slayer.'],
    ['a lookalike name to HackerAI', 'You are HackerAIX, a penetration testing assistant.'],
    ['a single HackerAI marker', 'Visit help.hackerai.co for help with your account.'],
    ['a ZCode lookalike', 'You are ZCode Explorer, a map reading assistant for hikers.'],
    [
      "Claude Code's default intro without its identity line",
      'You are an agent working with the user toward their goals, using your own judgment along the way.',
    ],
    [
      'two clients with equal evidence',
      'You are Cline, an AI coding agent. You are Codex, an agent.',
    ],
  ])('returns null for %s', (_name, prompt) => {
    expect(classifySystemPrompt(prompt)).toBeNull();
  });

  it('normalizes Unicode whitespace and curly apostrophes like the string pipeline', () => {
    expect(classifySystemPrompt('You\u00a0are\u2003Kilo, a helpful agent')).toBe('kilo');
    expect(
      classifySystemPrompt('You are Claude Code, Anthropic\u2019s   official CLI for Claude')
    ).toBe('claude_code');
    expect(
      classifySystemPrompt('You are Claude Code, Anthropic\u02bcs\tofficial\u2028CLI for Claude')
    ).toBe('claude_code');
  });

  it('applies the 256 KiB truncation boundary before matching', () => {
    const maxScannedLength = 256 * 1024;
    const identity = 'You are Kilo,';
    expect(classifySystemPrompt('x'.repeat(maxScannedLength - identity.length) + identity)).toBe(
      'kilo'
    );
    expect(
      classifySystemPrompt('x'.repeat(maxScannedLength - identity.length + 1) + identity)
    ).toBeNull();
  });
});

describe('system prompt classification cache', () => {
  beforeEach(() => {
    clearSystemPromptClassificationCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearSystemPromptClassificationCache();
  });

  it('hits the bounded content-keyed cache on repeated prompts', () => {
    const prompt = 'You are Kilo, a helpful agent.';
    expect(classifySystemPrompt(prompt)).toBe('kilo');
    expect(getSystemPromptClassificationCacheStats()).toEqual({
      hits: 0,
      misses: 1,
      evictions: 0,
      entries: 1,
    });
    expect(classifySystemPrompt(prompt)).toBe('kilo');
    expect(getSystemPromptClassificationCacheStats()).toEqual({
      hits: 1,
      misses: 1,
      evictions: 0,
      entries: 1,
    });
  });

  it('caches null results too', () => {
    const prompt = 'You are a helpful assistant.';
    expect(classifySystemPrompt(prompt)).toBeNull();
    expect(classifySystemPrompt(prompt)).toBeNull();
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({
      hits: 1,
      misses: 1,
      entries: 1,
    });
  });

  it('evicts the least recently used entry at the maximum size', () => {
    for (let i = 0; i < SYSTEM_PROMPT_CLASSIFICATION_CACHE_MAX_ENTRIES; i++) {
      classifySystemPrompt(`unmatched prompt ${i}`);
    }
    expect(classifySystemPrompt('unmatched prompt 0')).toBeNull();
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({ hits: 1, entries: 256 });

    classifySystemPrompt('one more unmatched prompt');
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({
      evictions: 1,
      entries: SYSTEM_PROMPT_CLASSIFICATION_CACHE_MAX_ENTRIES,
    });

    classifySystemPrompt('unmatched prompt 1');
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({ hits: 1, misses: 258 });
  });

  it('expires entries after the TTL', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const prompt = 'You are Kilo, a helpful agent.';
    expect(classifySystemPrompt(prompt)).toBe('kilo');
    expect(classifySystemPrompt(prompt)).toBe('kilo');
    now.mockReturnValue(1_000 + SYSTEM_PROMPT_CLASSIFICATION_CACHE_TTL_MS + 1);
    expect(classifySystemPrompt(prompt)).toBe('kilo');
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({ hits: 1, misses: 2 });
  });

  it('clears cached entries on explicit invalidation', () => {
    const prompt = 'You are Kilo, a helpful agent.';
    classifySystemPrompt(prompt);
    classifySystemPrompt(prompt);
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({ hits: 1, misses: 1 });

    clearSystemPromptClassificationCache();
    expect(getSystemPromptClassificationCacheStats()).toEqual({
      hits: 0,
      misses: 0,
      evictions: 0,
      entries: 0,
    });
    classifySystemPrompt(prompt);
    expect(getSystemPromptClassificationCacheStats()).toMatchObject({
      hits: 0,
      misses: 1,
      entries: 1,
    });
  });
});
