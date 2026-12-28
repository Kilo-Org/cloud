import { parseGitHubOwnerRepo } from './repository-coordinates';

describe('parseGitHubOwnerRepo', () => {
  it.each([
    ['https://github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['http://github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['https://www.github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo.git', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo.git/', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo/', { owner: 'Kilo', repo: 'repo' }],
    ['git@github.com:Kilo/repo.git/', { owner: 'Kilo', repo: 'repo' }],
    ['ssh://git@github.com/Kilo/repo.git', { owner: 'Kilo', repo: 'repo' }],
  ])('parses %s', (url, expected) => {
    expect(parseGitHubOwnerRepo(url)).toEqual(expected);
  });

  it.each([
    'https://gitlab.com/Kilo/repo',
    'git@gitlab.com:Kilo/repo.git',
    'https://github.com/Kilo',
    'https://github.com/Kilo/repo/tree/main',
    'https://github.com/Kilo/repo/.git',
    'https://github.com/Kilo/..',
    'https://github.com/Kilo/.',
    'https://github.com/Kilo//repo',
    'https://github.com/Kilo/.git',
    'git@github.com:Kilo/..',
    'not-a-url',
    'https://github.com/acme.corp/repo',
    'https://github.com/Kilo/repo[1]',
    'git@github.com:acme corp/repo.git',
    'ssh://git@github.com/Kilo/repo;1.git',
  ])('rejects %s', url => {
    expect(parseGitHubOwnerRepo(url)).toBeNull();
  });
});
