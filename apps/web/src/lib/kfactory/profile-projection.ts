import { z } from 'zod';
import {
  MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS,
  MAX_KFACTORY_CONFIGURATION_SKILLS,
  MAX_KFACTORY_CONFIGURATION_SKILL_NAME_CHARS,
  MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS,
} from './configurations';

export const KFACTORY_PROFILE_INSTRUCTION_NAME = 'factory-prompt';

const projectionSkillNameSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_CONFIGURATION_SKILL_NAME_CHARS)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

const projectionSourceSchema = z.object({
  prompt: z.string().min(1).max(MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS),
  skills: z
    .array(
      z.object({
        name: projectionSkillNameSchema,
        text: z.string().min(1).max(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS),
      })
    )
    .max(MAX_KFACTORY_CONFIGURATION_SKILLS),
});

export type KFactoryProfileProjection = {
  instruction: {
    name: typeof KFACTORY_PROFILE_INSTRUCTION_NAME;
    content: string;
  };
  skills: Array<{
    name: string;
    rawMarkdown: string;
  }>;
};

export function projectKFactoryConfigurationRevisionForProfile(
  source: unknown
): KFactoryProfileProjection {
  const parsed = projectionSourceSchema.parse(source);
  return {
    instruction: {
      name: KFACTORY_PROFILE_INSTRUCTION_NAME,
      content: parsed.prompt,
    },
    skills: [...parsed.skills]
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      .map(skill => ({ name: skill.name, rawMarkdown: skill.text })),
  };
}
