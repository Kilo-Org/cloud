import { classifyToolActivity, TOOL_ACTIVITY_KEYS } from './tool-activity';

describe('classifyToolActivity', () => {
  it('classifies every known tool to its shared activity key', () => {
    const expected = {
      read: 'exploring',
      grep: 'searching-codebase',
      glob: 'searching-codebase',
      list: 'searching-codebase',
      edit: 'making-edits',
      write: 'making-edits',
      bash: 'running-commands',
      websearch: 'searching-web',
      webfetch: 'searching-web',
      codesearch: 'searching-web',
      todowrite: 'planning-next-steps',
      todoread: 'planning-next-steps',
      task: 'delegating-work',
      question: 'asking-question',
      skill: 'loading-skill',
    } as const;

    for (const [tool, activity] of Object.entries(expected)) {
      expect(classifyToolActivity(tool)).toBe(activity);
    }
  });

  it('maps unknown and inherited Object property names to the fallback key', () => {
    expect(classifyToolActivity('unknown-tool')).toBe('considering-next-steps');
    expect(classifyToolActivity('toString')).toBe('considering-next-steps');
    expect(classifyToolActivity('constructor')).toBe('considering-next-steps');
    expect(classifyToolActivity('__proto__')).toBe('considering-next-steps');
    expect(TOOL_ACTIVITY_KEYS).toContain('considering-next-steps');
  });
});
