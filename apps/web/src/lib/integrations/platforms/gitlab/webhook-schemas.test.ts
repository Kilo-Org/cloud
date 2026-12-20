import * as webhookSchemas from './webhook-schemas';

describe('GitLab webhook schemas', () => {
  it('exposes only the merge request payload schema', () => {
    expect(Object.keys(webhookSchemas).sort()).toEqual(['MergeRequestPayloadSchema']);
  });
});
