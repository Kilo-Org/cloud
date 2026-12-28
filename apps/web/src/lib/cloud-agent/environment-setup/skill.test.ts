import type * as SkillModule from './skill';
import { ENVIRONMENT_SETUP_SKILL } from './skill';

describe('ENVIRONMENT_SETUP_SKILL', () => {
  it('renders the skill', () => {
    expect(ENVIRONMENT_SETUP_SKILL).toMatchSnapshot();
  });

  it('names the skill environment-setup', () => {
    expect(ENVIRONMENT_SETUP_SKILL.name).toBe('environment-setup');
  });

  it('derives limits and key pattern from the profile contracts', () => {
    jest.isolateModules(() => {
      jest.doMock('@kilocode/cloud-agent-profile', () => ({
        ENVIRONMENT_LIMITS: {
          MAX_COMMAND_LENGTH: 1234,
          MAX_VARS: 7,
          MAX_PLAINTEXT_VALUE_LENGTH: 11,
          MAX_SECRET_VALUE_LENGTH: 2222,
        },
        ENVIRONMENT_KEY_PATTERN: /^[a-z]+$/,
      }));
      const { ENVIRONMENT_SETUP_SKILL: isolatedSkill } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./skill') as typeof SkillModule;
      expect(isolatedSkill.rawMarkdown).toContain('at most 1,234 characters');
      expect(isolatedSkill.rawMarkdown).toContain('keys match [a-z]+, at most 7 variables');
      expect(isolatedSkill.rawMarkdown).toContain('plain values at most 11 characters');
      expect(isolatedSkill.rawMarkdown).toContain('secrets at most 2,222');
    });
    jest.dontMock('@kilocode/cloud-agent-profile');
  });
});
