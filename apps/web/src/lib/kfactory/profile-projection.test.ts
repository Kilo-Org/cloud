import { projectKFactoryConfigurationRevisionForProfile } from './profile-projection';

describe('KFactory profile projection', () => {
  it('projects only prompt and named skills and ignores forward-compatible extra fields', () => {
    const fixture = {
      id: 'revision-1',
      configurationId: 'configuration-1',
      version: 4,
      createdAt: '2026-12-22T00:00:00.000Z',
      prompt: 'Selected orchestrator prompt',
      skills: [
        {
          name: 'zeta-skill',
          text: 'Zeta text',
          files: [{ path: 'secret-file', text: 'FILES_SENTINEL' }],
          handoff: 'HANDOFF_SENTINEL',
        },
        {
          name: 'alpha-skill',
          text: 'Alpha text',
          messages: ['MESSAGE_SENTINEL'],
        },
      ],
      rules: [{ name: 'rule-sentinel', body: 'RULES_SENTINEL' }],
      messages: [{ role: 'user', content: 'MESSAGES_SENTINEL' }],
      files: [{ path: 'folder', text: 'FILES_SENTINEL' }],
      handoffs: [{ target: 'HANDOFF_SENTINEL' }],
      workflow: { defaults: 'WORKFLOW_SENTINEL' },
      futureField: { nested: 'FUTURE_SENTINEL' },
    };

    const projection = projectKFactoryConfigurationRevisionForProfile(fixture);

    expect(projection).toEqual({
      instruction: { name: 'factory-prompt', content: 'Selected orchestrator prompt' },
      skills: [
        { name: 'alpha-skill', rawMarkdown: 'Alpha text' },
        { name: 'zeta-skill', rawMarkdown: 'Zeta text' },
      ],
    });
    const serialized = JSON.stringify(projection);
    for (const sentinel of [
      'RULES_SENTINEL',
      'MESSAGES_SENTINEL',
      'FILES_SENTINEL',
      'HANDOFF_SENTINEL',
      'WORKFLOW_SENTINEL',
      'FUTURE_SENTINEL',
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it('rejects invalid projection fields while tolerating unknown fields', () => {
    expect(() =>
      projectKFactoryConfigurationRevisionForProfile({
        prompt: '',
        skills: [],
        extra: true,
      })
    ).toThrow();
    expect(() =>
      projectKFactoryConfigurationRevisionForProfile({
        prompt: 'prompt',
        skills: [{ name: 'Invalid Name', text: 'text' }],
      })
    ).toThrow();
  });
});
