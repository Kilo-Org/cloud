import { describe, expect, it } from 'vitest';

import {
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
  todoFromDraft,
  todoLinkCandidates,
  todoListGitUrl,
  todoListRepoSelection,
  todoSessionPrompt,
  todoSessionStatus,
} from './todo-model';

const PR_URL = 'https://github.com/owner/repo/pull/42';

describe('todoSessionStatus', () => {
  it('has no status without sessions', () => {
    expect(todoSessionStatus([])).toBeNull();
  });

  it('reads only the newest session', () => {
    expect(
      todoSessionStatus([
        { status: 'idle', prUrl: null },
        { status: 'question', prUrl: null },
      ])
    ).toEqual({ kind: 'done' });
  });

  it('puts a waiting session ahead of its pull request', () => {
    expect(todoSessionStatus([{ status: 'permission', prUrl: PR_URL }])).toEqual({
      kind: 'needsInput',
    });
  });

  it('shows a working session as running', () => {
    expect(todoSessionStatus([{ status: 'busy', prUrl: PR_URL }])).toEqual({ kind: 'running' });
  });

  it('shows the pull request number of an idle session', () => {
    expect(todoSessionStatus([{ status: 'idle', prUrl: PR_URL }])).toEqual({
      kind: 'pullRequest',
      number: 42,
    });
  });

  it('shows nothing for a session that reported no status yet', () => {
    expect(todoSessionStatus([{ status: null, prUrl: null }])).toBeNull();
  });
});

describe('todoSessionPrompt', () => {
  it('joins the title and notes with a blank line', () => {
    expect(todoSessionPrompt({ title: 'Fix login', notes: ' Steps:\n1. open ' })).toBe(
      'Fix login\n\nSteps:\n1. open'
    );
  });

  it('is the title alone without notes', () => {
    expect(todoSessionPrompt({ title: 'Fix login', notes: '  ' })).toBe('Fix login');
    expect(todoSessionPrompt({ title: 'Fix login', notes: null })).toBe('Fix login');
  });
});

describe('todoFromDraft', () => {
  it('splits the first line into the title and the rest into notes', () => {
    expect(todoFromDraft('  Fix login \n\n details\nmore ')).toEqual({
      title: 'Fix login',
      notes: 'details\nmore',
    });
  });

  it('has no notes for a one-line draft', () => {
    expect(todoFromDraft('Fix login')).toEqual({ title: 'Fix login', notes: null });
  });

  it('caps the title at the router limit', () => {
    const title = todoFromDraft('x'.repeat(TODO_TITLE_MAX_LENGTH + 20))?.title;
    expect(title).toHaveLength(TODO_TITLE_MAX_LENGTH);
  });

  it('backs the title cap off a code unit instead of splitting an emoji', () => {
    const prefix = 'x'.repeat(TODO_TITLE_MAX_LENGTH - 1);
    expect(todoFromDraft(`${prefix}😀 the rest`)).toEqual({ title: prefix, notes: null });
  });

  it('keeps a title that ends exactly on the cap whole', () => {
    const title = `${'x'.repeat(TODO_TITLE_MAX_LENGTH - 2)}😀`;
    expect(todoFromDraft(title)).toEqual({ title, notes: null });
  });

  it('backs the notes cap off a code unit instead of splitting an emoji', () => {
    const prefix = 'n'.repeat(TODO_NOTES_MAX_LENGTH - 1);
    expect(todoFromDraft(`Fix login\n${prefix}😀 the rest`)).toEqual({
      title: 'Fix login',
      notes: prefix,
    });
  });

  it('is null for a blank draft', () => {
    expect(todoFromDraft(' \n ')).toBeNull();
  });
});

describe('todoLinkCandidates', () => {
  const SAME_REPO_HTTPS = {
    session_id: 's-https',
    git_url: 'https://github.com/drain-labs/notes.git',
  };
  const SAME_REPO_SSH = { session_id: 's-ssh', git_url: 'git@github.com:drain-labs/notes.git' };
  const OTHER_REPO = { session_id: 's-other', git_url: 'https://github.com/drain-labs/tasks' };
  const NO_REPO = { session_id: 's-none', git_url: null };
  const sessions = [SAME_REPO_HTTPS, SAME_REPO_SSH, OTHER_REPO, NO_REPO];

  const linkedNone: ReadonlySet<string> = new Set();

  it.each([
    ['https clone URL', 'https://github.com/drain-labs/notes.git'],
    ['https clone URL without the .git suffix', 'https://github.com/drain-labs/notes'],
    ['ssh clone URL', 'git@github.com:drain-labs/notes.git'],
    ['owner/repo', 'drain-labs/notes'],
    ['another host case', 'https://GitHub.com/Drain-Labs/Notes.git'],
  ])('offers every session on the list repository for a %s list', (_label, repository) => {
    expect(
      todoLinkCandidates(sessions, { repository, linkedSessionIds: linkedNone }).map(
        session => session.session_id
      )
    ).toEqual(['s-https', 's-ssh']);
  });

  it('offers every unlinked session when the list names no repository', () => {
    expect(
      todoLinkCandidates(sessions, { repository: null, linkedSessionIds: linkedNone }).map(
        session => session.session_id
      )
    ).toEqual(['s-https', 's-ssh', 's-other', 's-none']);
  });

  it('never offers a session already linked to the to-do', () => {
    expect(
      todoLinkCandidates(sessions, {
        repository: 'drain-labs/notes',
        linkedSessionIds: new Set(['s-ssh']),
      }).map(session => session.session_id)
    ).toEqual(['s-https']);
  });

  it('offers nothing when the list repository has no session', () => {
    expect(
      todoLinkCandidates(sessions, {
        repository: 'drain-labs/missing',
        linkedSessionIds: linkedNone,
      })
    ).toEqual([]);
  });

  it('excludes sessions from a different provider when the list names a provider URL', () => {
    const mixedProviderSessions = [
      ...sessions,
      { session_id: 's-gitlab', git_url: 'https://gitlab.com/drain-labs/notes.git' },
      { session_id: 's-bitbucket', git_url: 'https://bitbucket.org/drain-labs/notes' },
    ];
    expect(
      todoLinkCandidates(mixedProviderSessions, {
        repository: 'https://gitlab.com/drain-labs/notes',
        linkedSessionIds: linkedNone,
      }).map(session => session.session_id)
    ).toEqual(['s-gitlab']);
    expect(
      todoLinkCandidates(mixedProviderSessions, {
        repository: 'https://github.com/drain-labs/notes',
        linkedSessionIds: linkedNone,
      }).map(session => session.session_id)
    ).toEqual(['s-https', 's-ssh']);
  });
});

describe('list repository mapping', () => {
  const repositories = [
    { platform: 'gitlab', fullName: 'Owner/Repo' },
    { platform: 'github', fullName: 'Owner/Repo' },
  ];

  it('selects the GitHub row case-insensitively', () => {
    expect(todoListRepoSelection('owner/repo', repositories)).toBe('github:Owner/Repo');
  });

  it('keeps an unknown repository selectable', () => {
    expect(todoListRepoSelection('other/repo', repositories)).toBe('github:other/repo');
  });

  it('ignores rows with non-canonical providers', () => {
    expect(
      todoListRepoSelection('owner/repo', [
        { platform: 'gitea', fullName: 'Owner/Repo' },
        { platform: 'gitlab', fullName: 'Owner/Repo' },
      ])
    ).toBe('gitlab:Owner/Repo');
  });

  it('retains a GitLab-only matching row', () => {
    expect(todoListRepoSelection('owner/repo', repositories.slice(0, 1))).toBe('gitlab:Owner/Repo');
  });

  it('is empty without a repository', () => {
    expect(todoListRepoSelection(null, repositories)).toBe('');
  });

  it('preserves the provider in a canonical repository URL', () => {
    expect(todoListGitUrl('github:owner/repo')).toBe('https://github.com/owner/repo');
    expect(todoListGitUrl('gitlab:group/project')).toBe('https://gitlab.com/group/project');
    expect(todoListGitUrl('gitlab:group/sub/project')).toBe('https://gitlab.com/group/sub/project');
    expect(todoListGitUrl('bitbucket:workspace/repo')).toBe('https://bitbucket.org/workspace/repo');
    expect(todoListGitUrl('')).toBeNull();
  });

  it('rejects unqualified, empty-name, and unknown-provider values', () => {
    expect(todoListGitUrl('group/project')).toBeNull();
    expect(todoListGitUrl('github:')).toBeNull();
    expect(todoListGitUrl('gitea:group/project')).toBeNull();
  });

  it('selects only the matching provider row for a provider URL', () => {
    expect(todoListRepoSelection('https://gitlab.com/owner/repo', repositories)).toBe(
      'gitlab:Owner/Repo'
    );
    expect(todoListRepoSelection('https://github.com/owner/repo', repositories)).toBe(
      'github:Owner/Repo'
    );
    expect(todoListRepoSelection('git@bitbucket.org:owner/repo.git', repositories)).toBe(
      'bitbucket:owner/repo'
    );
  });

  it('keeps the URL provider when no row matches, never falling back to GitHub', () => {
    expect(todoListRepoSelection('https://gitlab.com/group/sub/project', repositories)).toBe(
      'gitlab:group/sub/project'
    );
    expect(todoListRepoSelection('https://bitbucket.org/group/project', repositories)).toBe(
      'bitbucket:group/project'
    );
  });
});
