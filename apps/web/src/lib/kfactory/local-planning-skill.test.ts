import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  SKILL_NAME_PATTERN,
  parseSkillFrontmatter,
} from '@kilocode/app-shared/agent-profile';
import {
  KFACTORY_STARTER_PROMPT,
  MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS,
} from './configurations';
import {
  canonicalizeKFactoryWorkflowDefinition,
  kfactoryWorkflowDefinitionSchema,
  type KFactoryWorkflowDefinition,
} from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

const ROOT = path.resolve(__dirname, '../../../../..');
const readDoc = (relativePath: string) => readFileSync(path.join(ROOT, relativePath), 'utf8');

describe('KFactory published local planning skill and docs', () => {
  const skillPath = 'docs/kfactory-skills/kfactory-planning/SKILL.md';
  const planningDocPath = 'docs/kfactory-local-planning.md';
  const skillText = readDoc(skillPath);
  const skillFlat = skillText.replace(/\s+/g, ' ');
  const planningDoc = readDoc(planningDocPath);
  const planningFlat = planningDoc.replace(/\s+/g, ' ');
  const configurationsDoc = readDoc('docs/kfactory-configurations-api.md');

  it('publishes a versioned skill that satisfies the skill contract', () => {
    const frontmatter = parseSkillFrontmatter(skillText);
    expect(frontmatter).toEqual({
      name: 'kfactory-planning',
      description: expect.any(String),
    });
    expect(frontmatter.name).toBe('kfactory-planning');
    expect(frontmatter.name).toMatch(SKILL_NAME_PATTERN);
    expect(frontmatter.name!.length).toBeLessThanOrEqual(MAX_SKILL_NAME_LENGTH);
    expect(frontmatter.description!.length).toBeGreaterThan(0);
    expect(frontmatter.description!.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_LENGTH);
    expect(skillText).toMatch(/^---\n[\s\S]*\nversion: 2\n---\n/);
    expect(skillText).toContain('Skill version: `kfactory-planning@2`');
    expect(skillText.length).toBeLessThanOrEqual(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS);
    expect(skillText.length).toBeLessThanOrEqual(MAX_SKILL_MARKDOWN_LENGTH);
  });

  it('covers pinned workflows, preview/apply, evidence and conflict handling', () => {
    for (const required of [
      'GET /api/kfactory/configurations/{configurationId}/revisions/{configurationRevisionId}',
      'POST /api/kfactory/tasks/{taskId}/preview',
      'PATCH /api/kfactory/tasks/{taskId}',
      'POST .../assertions',
      'POST .../transitions',
      'POST .../messages',
      'POST .../handoffs',
      'GET .../units/{unitId}/discovery',
      'GET /api/kfactory/tasks/{taskId}/journal?cursor=&limit=',
      'single_unit',
      'milestone_groups',
      'parallel_branches',
      'outline: true',
      'role: "prd"',
      'text/markdown',
      'openQuestions=true',
      'expectedVersion',
      'expectedUnitVersion',
      'expectedAssertionVersion',
      'expectedConsumptionVersion',
      '409 stale_version',
      'idempotency_conflict',
      'simulation_contract_superseded',
      'deployment-asserted',
      'asserted: false',
      'clarification-only turn',
      'No write',
      'Never ask the owner to paste',
      'Never publish profile content from a local planning session unless the owner asks and confirms.',
      'X-KiloCode-OrganizationId',
      'user:<caller id>',
      'org:<organization id>',
      '409 profile_personal_only',
      'Never mix workspaces inside one task',
      '`content` is required; `role` is optional and nullable; `name` and scope are immutable',
      '`expectedUnitVersion` is required for unit targets and must be omitted for task targets',
      '`task` entry and each `units[]` entry contain',
    ]) {
      expect(skillFlat).toContain(required);
    }
  });

  it('validates the published pinned workflow payloads against the documented defaults', () => {
    const examples: [string, KFactoryWorkflowDefinition][] = [
      ['docs/kfactory-examples/quick-fix.workflow.json', quickFixWorkflow],
      ['docs/kfactory-examples/prd-driven.workflow.json', prdDrivenWorkflow],
      ['docs/kfactory-examples/maximum-safe-parallel.workflow.json', maximumSafeParallelWorkflow],
    ];
    for (const [file, fixture] of examples) {
      const parsed = kfactoryWorkflowDefinitionSchema.parse(JSON.parse(readDoc(file)) as unknown);
      expect(canonicalizeKFactoryWorkflowDefinition(parsed)).toEqual(
        canonicalizeKFactoryWorkflowDefinition(fixture)
      );
    }
  });

  it('keeps the local planning guide linked to the skill, workflow examples and starter prompt', () => {
    for (const required of [
      'kfactory-skills/kfactory-planning/SKILL.md',
      'docs/kfactory-examples/quick-fix.workflow.json',
      'docs/kfactory-examples/prd-driven.workflow.json',
      'docs/kfactory-examples/maximum-safe-parallel.workflow.json',
      'kfactory-configurations-api.md#quick-fix-example',
      'kfactory-configurations-api.md#prd-driven-example',
      'kfactory-configurations-api.md#maximum-safe-parallel-example',
      '## Setup and authentication',
      '## Install and load the versioned local planning skill',
      '## Editable default prompt',
      '## Example: quick-fix prompt and one unit',
      '## Example: structured planning with two milestones',
      '## Example: maximum-safe-parallel evidence and joins',
      '## Resume from a pinned handoff, compare revisions and answer a question',
      '## Checklist, journal and conflict recovery',
      'pinned `configurationRevisionId` from the task read',
      'Idempotency-Key: create-config-${WORKFLOW_FILE%.workflow.json}',
      'Idempotency-Key: assert-c-deployment-v1',
      'Idempotency-Key: reassert-b-deployment-v1',
      'manual_assertion_withdrawn',
      'validation-note.md',
    ]) {
      expect(planningFlat).toContain(required);
    }
    expect(planningDoc).not.toContain('configRevisionId');
    expect(planningDoc).not.toContain('Idempotency-Key: create-quick-fix-config');
    expect(planningDoc).toContain(KFACTORY_STARTER_PROMPT);
    expect(configurationsDoc).toContain('### Quick-fix example');
    expect(configurationsDoc).toContain('### PRD-driven example');
    expect(configurationsDoc).toContain('### Maximum-safe-parallel example');
    expect(configurationsDoc).toContain('kfactory-local-planning.md');
    expect(readDoc('docs/kfactory-skills/README.md')).toContain('kfactory-planning@2');
    expect(readDoc('docs/kfactory-operations.md')).toContain('kfactory-local-planning.md');
  });
});
