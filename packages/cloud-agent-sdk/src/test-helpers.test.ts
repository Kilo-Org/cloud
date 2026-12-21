import { makeSnapshot } from './test-helpers';

describe('makeSnapshot', () => {
  it('preserves every supplied SessionInfo field and defaults messages to []', () => {
    const snapshot = makeSnapshot({
      id: 'ses-1',
      parentID: 'ses-parent',
      title: 'Test session',
      model: { providerID: 'provider', id: 'model', variant: 'high' },
      goal: { text: 'Ship it', status: 'active' },
    });

    expect(snapshot).toEqual({
      info: {
        id: 'ses-1',
        parentID: 'ses-parent',
        title: 'Test session',
        model: { providerID: 'provider', id: 'model', variant: 'high' },
        goal: { text: 'Ship it', status: 'active' },
      },
      messages: [],
    });
  });
});
