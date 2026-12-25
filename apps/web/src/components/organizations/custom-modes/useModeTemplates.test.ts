import { fetchModeTemplates } from './useModeTemplates';

const MODES_YAML = `items:
  - id: valid
    name: Valid
    description: A valid template
    content: |
      slug: reviewer
      name: Reviewer
      roleDefinition: Review code changes
      whenToUse: When reviewing a pull request
      groups:
        - read
        - edit
  - id: empty-content
    name: Empty
    description: Empty content
    content: ""
  - id: comment-only-content
    name: Comment only
    description: Comment-only content
    content: "# nothing here\\n"
  - id: malformed-content
    name: Malformed
    description: Malformed YAML
    content: "slug: [unterminated"
  - id: invalid-content
    name: Invalid
    description: Missing role definition
    content: |
      slug: invalid
      name: Invalid
      groups:
        - read
  - id: invalid-groups
    name: Invalid groups
    description: Unknown tool group
    content: |
      slug: invalid-groups
      name: Invalid groups
      roleDefinition: Review code changes
      groups:
        - not-a-tool-group
`;

function mockFetch(text: string) {
  return jest.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    statusText: 'OK',
    text: async () => text,
  } as Response);
}

let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

beforeEach(() => {
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  jest.restoreAllMocks();
});

it('skips items with empty, comment-only, or malformed content', async () => {
  const fetchSpy = mockFetch(MODES_YAML);

  const templates = await fetchModeTemplates();

  expect(fetchSpy).toHaveBeenCalledWith('/api/marketplace/modes');
  expect(templates).toEqual([
    {
      id: 'valid',
      name: 'Valid',
      description: 'A valid template',
      config: {
        slug: 'reviewer',
        name: 'Reviewer',
        roleDefinition: 'Review code changes',
        whenToUse: 'When reviewing a pull request',
        groups: ['read', 'edit'],
      },
    },
  ]);
});

it.each(['', '# only comments\n', 'items:\n  - ['])(
  'throws when the top-level document fails to load: %j',
  async yamlText => {
    mockFetch(yamlText);

    await expect(fetchModeTemplates()).rejects.toThrow('Invalid modes.yaml structure');
  }
);
