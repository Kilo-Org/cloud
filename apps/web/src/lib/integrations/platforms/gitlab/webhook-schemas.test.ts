import { GITLAB_ACTION } from '../../core/constants';
import * as webhookSchemas from './webhook-schemas';
import { MergeRequestPayloadSchema } from './webhook-schemas';

function buildMergeRequestPayload(action?: string) {
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user: { id: 1, name: 'User', username: 'user' },
    project: {
      id: 1,
      name: 'Project',
      web_url: 'https://gitlab.example.com/group/project',
      namespace: 'group',
      path_with_namespace: 'group/project',
      default_branch: 'main',
    },
    object_attributes: {
      id: 1,
      iid: 1,
      title: 'Title',
      state: 'opened',
      ...(action === undefined ? {} : { action }),
      source_branch: 'feature',
      target_branch: 'main',
      source_project_id: 1,
      target_project_id: 1,
      author_id: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      url: 'https://gitlab.example.com/group/project/-/merge_requests/1',
    },
  };
}

describe('GitLab webhook schemas', () => {
  it('exposes only the merge request payload schema', () => {
    expect(Object.keys(webhookSchemas).sort()).toEqual(['MergeRequestPayloadSchema']);
  });

  it.each(Object.values(GITLAB_ACTION))('accepts the shared %s action', action => {
    const result = MergeRequestPayloadSchema.safeParse(buildMergeRequestPayload(action));
    expect(result.success).toBe(true);
  });

  it('rejects unknown actions', () => {
    expect(
      MergeRequestPayloadSchema.safeParse(buildMergeRequestPayload('not_an_action')).success
    ).toBe(false);
  });

  it('accepts payloads with an omitted action', () => {
    expect(MergeRequestPayloadSchema.safeParse(buildMergeRequestPayload()).success).toBe(true);
  });
});
