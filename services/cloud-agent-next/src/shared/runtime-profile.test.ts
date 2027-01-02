import { describe, expect, it } from 'vitest';
import {
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_MODEL_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_OPTIONS_JSON_BYTES,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_NESTING_DEPTH,
  MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_AGENT_PROMPT_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_INSTRUCTION_CONTENT_LENGTH,
  MAX_INSTRUCTION_COUNT,
  MAX_INSTRUCTION_NAME_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PERMISSION_CONFIG_JSON_BYTES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
  MAX_PERMISSION_RULE_JSON_BYTES,
  MAX_PERMISSION_TOOL_ENTRIES,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_SKILLS,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  RESERVED_AGENT_SLUGS,
  acceptedSkillCompanionFiles,
  skillCompanionFileIssues,
  type SkillCompanionFileSpec,
} from '@kilocode/app-shared/agent-profile';
import {
  AGENT_PERMISSION_ACTIONS as CANONICAL_AGENT_PERMISSION_ACTIONS,
  AGENT_VISIBILITY_MODES as CANONICAL_AGENT_VISIBILITY_MODES,
  PERMISSION_RESPONSES as CANONICAL_PERMISSION_RESPONSES,
  agentPermissionActionSchema as canonicalAgentPermissionActionSchema,
  agentVisibilityModeSchema as canonicalAgentVisibilityModeSchema,
  permissionResponseSchema as canonicalPermissionResponseSchema,
} from '@kilocode/session-ingest-contracts';
import {
  AGENT_PERMISSION_ACTIONS,
  AGENT_VISIBILITY_MODES,
  agentPermissionActionSchema,
  agentVisibilityModeSchema,
  acceptedRuntimeSkillFiles,
  isReservedRuntimeAgentSlug,
  isSafeSkillFilePath,
  PERMISSION_RESPONSES,
  permissionResponseSchema,
  PersistedRuntimeAgentsSchema,
  PersistedRuntimeSkillsSchema,
  projectStoredRouteSpec,
  projectStoredRuntimeAgents,
  projectStoredRuntimeSkills,
  RESERVED_RUNTIME_AGENT_SLUGS,
  RuntimeAgentSchema,
  RuntimeAgentsSchema,
  RuntimeProfileLimits,
  RuntimeSkillsSchema,
} from './runtime-profile.js';

function agent(slug: string) {
  return { slug, name: slug, config: { prompt: `You are ${slug}` } };
}

describe('shared runtime limit parity', () => {
  it('keeps every mirrored runtime limit equal to the canonical profile contract', () => {
    expect(RuntimeProfileLimits).toMatchObject({
      MAX_RUNTIME_INSTRUCTIONS: MAX_INSTRUCTION_COUNT,
      MAX_RUNTIME_INSTRUCTION_NAME_LENGTH: MAX_INSTRUCTION_NAME_LENGTH,
      MAX_RUNTIME_INSTRUCTION_CONTENT: MAX_INSTRUCTION_CONTENT_LENGTH,
      MAX_RUNTIME_SKILLS: MAX_PROFILE_SKILLS,
      MAX_RUNTIME_SKILL_MARKDOWN: MAX_SKILL_MARKDOWN_LENGTH,
      MAX_RUNTIME_SKILL_NAME_LENGTH: MAX_SKILL_NAME_LENGTH,
      MAX_RUNTIME_SKILL_COMPANION_FILES: MAX_SKILL_COMPANION_FILES,
      MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE: MAX_SKILL_COMPANION_FILE_SIZE,
      MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL: MAX_SKILL_COMPANION_FILES_TOTAL,
      MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH: MAX_SKILL_COMPANION_PATH_LENGTH,
      MAX_RUNTIME_AGENTS: MAX_PROFILE_AGENTS,
      MAX_RUNTIME_AGENT_SLUG_LENGTH: MAX_AGENT_SLUG_LENGTH,
      MAX_RUNTIME_AGENT_NAME_LENGTH: MAX_AGENT_NAME_LENGTH,
      MAX_RUNTIME_AGENT_PROMPT: MAX_AGENT_PROMPT_LENGTH,
      MAX_RUNTIME_AGENT_DESCRIPTION: MAX_AGENT_DESCRIPTION_LENGTH,
      MAX_RUNTIME_AGENT_MODEL_LENGTH: MAX_AGENT_MODEL_LENGTH,
      MAX_RUNTIME_KILO_COMMANDS: MAX_PROFILE_KILO_COMMANDS,
      MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH,
      MAX_RUNTIME_KILO_COMMAND_TEMPLATE: MAX_KILO_COMMAND_TEMPLATE_LENGTH,
      MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
      MAX_PERMISSION_TOOL_ENTRIES,
      MAX_PERMISSION_PATTERN_ENTRIES,
      MAX_PERMISSION_KEY_LENGTH,
      MAX_PERMISSION_RULE_JSON_BYTES,
      MAX_PERMISSION_CONFIG_JSON_BYTES,
      MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS,
      MAX_AGENT_OPTIONS_TOTAL_NODES,
      MAX_AGENT_OPTIONS_KEY_LENGTH,
      MAX_AGENT_OPTIONS_NESTING_DEPTH,
      MAX_AGENT_OPTIONS_JSON_BYTES,
    });
  });
});

describe('shared skill companion path rule parity', () => {
  const spec: SkillCompanionFileSpec = {
    maxFiles: MAX_SKILL_COMPANION_FILES,
    maxFileSize: MAX_SKILL_COMPANION_FILE_SIZE,
    maxTotalSize: MAX_SKILL_COMPANION_FILES_TOTAL,
    pathLength: { max: MAX_SKILL_COMPANION_PATH_LENGTH, tooLong: path => path },
    tooManyFiles: 'too-many-files',
    pathInvalidCharacters: path => `invalid:${path}`,
    pathRejected: path => `rejected:${path}`,
    manifestInFiles: 'manifest-in-files',
    duplicatePath: path => `duplicate:${path}`,
    fileTooLarge: path => `too-large:${path}`,
    totalTooLarge: total => `total:${total}`,
  };

  it('agrees on every boundary companion path', () => {
    const paths = [
      'scripts/run.sh',
      'nested/dir/file.md',
      '.',
      '..',
      'a/./b.md',
      'a/../b.md',
      'a..b.md',
      'a//b.md',
      '/absolute.md',
      'bad path.md',
      'a\\b',
      'SKILL.md',
      'skill.md',
      './SKILL.md',
      '',
      'p'.repeat(MAX_SKILL_COMPANION_PATH_LENGTH),
      'p'.repeat(MAX_SKILL_COMPANION_PATH_LENGTH + 1),
    ];
    for (const path of paths) {
      const issues: string[] = [];
      skillCompanionFileIssues({ [path]: 'x' }, spec, message => issues.push(message));
      expect(isSafeSkillFilePath(path), path).toBe(issues.length === 0);
    }
  });

  it('agrees on accepted and rejected companion files', () => {
    const tooLong = 'p'.repeat(MAX_SKILL_COMPANION_PATH_LENGTH + 1);
    const files = {
      'scripts/run.sh': 'first',
      'scripts/RUN.sh': 'second',
      './bad.md': 'drop',
      'a..b.md': 'drop-interior-dots',
      'bad path.md': 'drop-invalid-characters',
      [tooLong]: 'drop-too-long',
      'a.md': 'first-a',
      'A.md': 'second-a',
      'skill.md': 'manifest',
    };

    const runtime = acceptedRuntimeSkillFiles(files);

    expect(runtime.accepted).toEqual(acceptedSkillCompanionFiles(files));
    expect(runtime.accepted).toEqual({ 'scripts/run.sh': 'first', 'a.md': 'first-a' });
    expect(runtime.rejected).toEqual([
      { path: 'scripts/RUN.sh', reason: 'duplicate' },
      { path: './bad.md', reason: 'path' },
      { path: 'a..b.md', reason: 'path' },
      { path: 'bad path.md', reason: 'path' },
      { path: tooLong, reason: 'path' },
      { path: 'A.md', reason: 'duplicate' },
      { path: 'skill.md', reason: 'path' },
    ]);
  });
});

describe('shared agent vocabulary parity', () => {
  it('keeps permission actions equal to the canonical contract', () => {
    expect([...AGENT_PERMISSION_ACTIONS].sort()).toEqual(
      [...CANONICAL_AGENT_PERMISSION_ACTIONS].sort()
    );
    for (const action of CANONICAL_AGENT_PERMISSION_ACTIONS) {
      expect(agentPermissionActionSchema.safeParse(action).success, action).toBe(true);
      expect(canonicalAgentPermissionActionSchema.safeParse(action).success, action).toBe(true);
    }
    expect(agentPermissionActionSchema.safeParse('maybe').success).toBe(false);
  });

  it('keeps visibility modes equal to the canonical contract', () => {
    expect([...AGENT_VISIBILITY_MODES].sort()).toEqual(
      [...CANONICAL_AGENT_VISIBILITY_MODES].sort()
    );
    for (const mode of CANONICAL_AGENT_VISIBILITY_MODES) {
      expect(agentVisibilityModeSchema.safeParse(mode).success, mode).toBe(true);
      expect(canonicalAgentVisibilityModeSchema.safeParse(mode).success, mode).toBe(true);
    }
    expect(agentVisibilityModeSchema.safeParse('hidden').success).toBe(false);
  });

  it('keeps permission responses equal to the canonical contract', () => {
    expect([...PERMISSION_RESPONSES].sort()).toEqual([...CANONICAL_PERMISSION_RESPONSES].sort());
    for (const response of CANONICAL_PERMISSION_RESPONSES) {
      expect(permissionResponseSchema.safeParse(response).success, response).toBe(true);
      expect(canonicalPermissionResponseSchema.safeParse(response).success, response).toBe(true);
    }
    expect(permissionResponseSchema.safeParse('never').success).toBe(false);
  });
});

describe('shared agent id list parity', () => {
  it('keeps the runtime list equal to the shared profile list', () => {
    expect([...RESERVED_RUNTIME_AGENT_SLUGS].sort()).toEqual([...RESERVED_AGENT_SLUGS].sort());
  });

  it('agrees with the shared helper on every id', () => {
    for (const slug of RESERVED_AGENT_SLUGS) {
      expect(isReservedRuntimeAgentSlug(slug), slug).toBe(true);
    }
    expect(isReservedRuntimeAgentSlug('reviewer')).toBe(false);
  });
});

describe('RuntimeAgentSchema CLI-owned ids', () => {
  it('accepts every canonical agent visibility mode', () => {
    for (const mode of AGENT_VISIBILITY_MODES) {
      expect(
        RuntimeAgentSchema.safeParse({ slug: 'reviewer', name: 'Reviewer', config: { mode } })
          .success,
        mode
      ).toBe(true);
    }
    expect(
      RuntimeAgentSchema.safeParse({
        slug: 'reviewer',
        name: 'Reviewer',
        config: { mode: 'hidden' },
      }).success
    ).toBe(false);
  });
  it.each(['general', 'explore', 'compaction', 'title', 'summary'])(
    'rejects an id that belongs to the CLI: %j',
    slug => {
      expect(RuntimeAgentSchema.safeParse(agent(slug)).success).toBe(false);
    }
  );

  it('accepts a free slug and keeps the entry', () => {
    const reviewer = agent('reviewer');

    expect(RuntimeAgentSchema.parse(reviewer)).toEqual(reviewer);
  });
});

describe('PersistedRuntimeAgentsSchema', () => {
  it('drops an entry with a CLI-owned id and keeps the rest verbatim', () => {
    const reviewer = agent('reviewer');

    expect(PersistedRuntimeAgentsSchema.parse([reviewer, agent('explore')])).toEqual([reviewer]);
  });

  it('keeps undefined undefined', () => {
    expect(PersistedRuntimeAgentsSchema.parse(undefined)).toBeUndefined();
  });

  it('passes a non-array value through the projection unchanged', () => {
    const notAList = { slug: 'explore' };

    expect(projectStoredRuntimeAgents(notAList)).toBe(notAList);
    expect(PersistedRuntimeAgentsSchema.safeParse(notAList).success).toBe(false);
  });

  it('preserves the array and its entries when nothing is dropped', () => {
    const reviewer = agent('reviewer');
    const agents = [reviewer];

    expect(projectStoredRuntimeAgents(agents)).toBe(agents);
    expect(PersistedRuntimeAgentsSchema.parse(agents)).toEqual([reviewer]);
  });

  it('keeps wire agent validation strict for the same reserved slug', () => {
    expect(RuntimeAgentsSchema.safeParse([agent('explore')]).success).toBe(false);
  });
});

describe('PersistedRuntimeSkillsSchema', () => {
  it('keeps valid companion files and leaves wire validation strict', () => {
    const skills = [
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ];

    expect(PersistedRuntimeSkillsSchema.parse(skills)).toEqual(skills);
    expect(RuntimeSkillsSchema.parse(skills)).toEqual(skills);
  });

  it('drops rejected, duplicate, and non-string companion entries and keeps the rest', () => {
    const parsed = PersistedRuntimeSkillsSchema.parse([
      {
        name: 'review',
        rawMarkdown: '# Review',
        files: {
          'scripts/run.sh': 'echo ok',
          './bad.md': 'drop',
          'scripts/RUN.sh': 'duplicate',
          'notes.txt': 7,
        },
      },
    ]);

    expect(parsed).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ]);
  });

  it('reads each valid companion property once during schema validation', () => {
    let reads = 0;
    const files: Record<string, string> = {};
    Object.defineProperty(files, 'scripts/run.sh', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'echo ok';
      },
    });
    const parsed = PersistedRuntimeSkillsSchema.parse([
      { name: 'review', rawMarkdown: '# Review', files },
    ]);

    expect(parsed).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ]);
    expect(reads).toBe(1);
  });

  it('keeps wire skill validation strict for the same stored companion paths', () => {
    expect(
      RuntimeSkillsSchema.safeParse([
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: { 'legacy/./notes.md': 'legacy', 'scripts/run.sh': 'echo ok' },
        },
      ]).success
    ).toBe(false);
  });
});

describe('projectStoredRuntimeSkills', () => {
  it('preserves the array, skill, and companion map references when nothing changes', () => {
    const files = { 'scripts/run.sh': 'echo ok' };
    const skill = { name: 'review', rawMarkdown: '# Review', files };
    const skills = [skill];

    const projected = projectStoredRuntimeSkills(skills) as typeof skills;

    expect(projected).toBe(skills);
    expect(projected[0]).toBe(skill);
    expect(projected[0].files).toBe(files);
  });

  it('preserves untouched skill references when another skill drops a companion entry', () => {
    const validSkill = { name: 'review', rawMarkdown: '# Review', files: { 'a.txt': 'ok' } };
    const legacySkill = {
      name: 'legacy',
      rawMarkdown: '# Legacy',
      files: { './bad.md': 'drop', 'b.txt': 'ok' },
    };
    const skills = [validSkill, legacySkill];

    const projected = projectStoredRuntimeSkills(skills) as typeof skills;

    expect(projected).not.toBe(skills);
    expect(projected[0]).toBe(validSkill);
    expect(projected[1]).not.toBe(legacySkill);
    expect(projected[1].files).toEqual({ 'b.txt': 'ok' });
  });

  it('keeps an own __proto__ companion entry when another entry is dropped', () => {
    const files = Object.fromEntries([
      ['__proto__', 'kept'],
      ['./bad.md', 'drop'],
    ]);
    const skills = [{ name: 'legacy', rawMarkdown: '# Legacy', files }];

    const projected = projectStoredRuntimeSkills(skills) as typeof skills;
    const projectedFiles = projected[0].files;

    expect(Object.keys(projectedFiles)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(projectedFiles, '__proto__')?.value).toBe('kept');
  });
});

describe('RuntimeAgentSchema permission and options bounds', () => {
  function reviewerWithConfig(config: Record<string, unknown>) {
    return { slug: 'reviewer', name: 'Reviewer', config };
  }

  it('accepts permission and options within the profile limits', () => {
    const manyTools = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`tool-${index}`, 'allow'])
    );
    const manyPatterns = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [`pattern-${index}`, 'deny'])
    );
    expect(
      RuntimeAgentSchema.safeParse(reviewerWithConfig({ permission: manyTools })).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        reviewerWithConfig({ permission: { bash: manyPatterns, edit: null } })
      ).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        reviewerWithConfig({ options: { nested: { list: [1, 'two', null, true] } } })
      ).success
    ).toBe(true);
  });

  it('rejects permission maps beyond the tool, pattern, key, and byte caps', () => {
    const tooManyTools = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`tool-${index}`, 'allow'])
    );
    const tooManyPatterns = {
      bash: Object.fromEntries(
        Array.from({ length: 129 }, (_, index) => [`pattern-${index}`, 'allow'])
      ),
    };
    const longToolKey = { ['k'.repeat(257)]: 'allow' };
    const longPatternKey = { bash: { ['k'.repeat(257)]: 'allow' } };
    const oversizedRule = {
      bash: Object.fromEntries(
        Array.from({ length: 128 }, (_, index) => [`${'k'.repeat(200)}-${index}`, 'allow'])
      ),
    };
    const oversizedConfig = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `tool-${index}`,
        Object.fromEntries(
          Array.from({ length: 7 }, (__, pattern) => [`${'p'.repeat(240)}-${pattern}`, 'allow'])
        ),
      ])
    );
    for (const permission of [
      tooManyTools,
      tooManyPatterns,
      longToolKey,
      longPatternKey,
      oversizedRule,
      oversizedConfig,
    ]) {
      expect(RuntimeAgentSchema.safeParse(reviewerWithConfig({ permission })).success).toBe(false);
    }
  });

  it('rejects options beyond the key, node, depth, shape, and byte caps', () => {
    const tooManyKeys = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`key-${index}`, index])
    );
    const tooManyNodes = { list: Array.from({ length: 2048 }, () => 0) };
    const longKey = { ['k'.repeat(257)]: 'value' };
    let deep: unknown = 1;
    for (let level = 0; level < 34; level++) deep = { nested: deep };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const options of [
      tooManyKeys,
      tooManyNodes,
      longKey,
      { deep },
      { value: Number.POSITIVE_INFINITY },
      { value: Number.NaN },
      { value: new Date() },
      cyclic,
      { text: 'x'.repeat(70_000) },
    ]) {
      expect(RuntimeAgentSchema.safeParse(reviewerWithConfig({ options })).success).toBe(false);
    }
  });

  it('keeps legacy stored permission and options shapes readable', () => {
    const legacy = reviewerWithConfig({
      permission: Object.fromEntries(
        Array.from({ length: 65 }, (_, index) => [`tool-${index}`, 'allow'])
      ),
      options: { text: 'x'.repeat(70_000), nested: { list: Array.from({ length: 2048 }) } },
    });

    expect(PersistedRuntimeAgentsSchema.parse([legacy, agent('explore')])).toEqual([legacy]);
  });
});

describe('projectStoredRouteSpec', () => {
  it('returns a valid stored spec and its runtime fields unchanged', () => {
    const skill = { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'ok' } };
    const reviewer = agent('reviewer');
    const runtimeSkills = [skill];
    const runtimeAgents = [reviewer];
    const spec = {
      model: 'kilo/anthropic/claude-sonnet-4.5',
      runtimeSkills,
      runtimeAgents,
    };

    const projected = projectStoredRouteSpec(spec);

    expect(projected).toBe(spec);
  });

  it('preserves untouched nested runtime references when only one field changes', () => {
    const skill = { name: 'review', rawMarkdown: '# Review', files: { './bad.md': 'drop' } };
    const runtimeAgents = [agent('reviewer')];
    const skillsSpec = {
      runtimeSkills: [skill],
      runtimeAgents,
    };

    const projectedSkills = projectStoredRouteSpec(skillsSpec) as typeof skillsSpec;

    expect(projectedSkills).not.toBe(skillsSpec);
    expect(projectedSkills.runtimeAgents).toBe(runtimeAgents);
    expect(projectedSkills.runtimeSkills).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: {} },
    ]);

    const validRuntimeSkills = [
      { name: 'review', rawMarkdown: '# Review', files: { 'a.txt': 'ok' } },
    ];
    const agentsSpec = {
      runtimeSkills: validRuntimeSkills,
      runtimeAgents: [agent('reviewer'), agent('explore')],
    };

    const projectedAgents = projectStoredRouteSpec(agentsSpec) as typeof agentsSpec;

    expect(projectedAgents).not.toBe(agentsSpec);
    expect(projectedAgents.runtimeSkills).toBe(validRuntimeSkills);
    expect(projectedAgents.runtimeAgents).toEqual([agent('reviewer')]);
  });

  it('projects both the skill files and the runtime agents of a stored spec', () => {
    const spec = {
      model: 'kilo/anthropic/claude-sonnet-4.5',
      runtimeSkills: [
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: { 'scripts/run.sh': 'echo ok', './bad.md': 'drop' },
        },
      ],
      runtimeAgents: [agent('reviewer'), agent('explore')],
    };

    expect(projectStoredRouteSpec(spec)).toEqual({
      model: 'kilo/anthropic/claude-sonnet-4.5',
      runtimeSkills: [
        { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
      ],
      runtimeAgents: [agent('reviewer')],
    });
  });

  it('leaves a spec with neither key unchanged', () => {
    const spec = { model: 'kilo/anthropic/claude-sonnet-4.5' };

    expect(projectStoredRouteSpec(spec)).toBe(spec);
  });
});
