import { describe, expect, it, vi } from 'vitest';
import { buildBuiltinAgentEntries } from './runtime-profile-config.js';
import { RuntimeBuiltinAgentsSchema } from './runtime-profile.js';
import {
  buildCommandGuardBashPermissions,
  getCommandGuardPermissions,
  getCommandGuardPolicy,
} from '../session/command-guard.js';
import {
  matchesKiloPermissionPattern,
  narrowProfileAgents,
  narrowProfilePermission,
  type PermissionMap,
} from './profile-permission-policy.js';

function resolve(session: PermissionMap, composed: PermissionMap, tool: string, command: string) {
  const rules = [session[tool], composed[tool]].flatMap(value =>
    typeof value === 'string'
      ? [{ pattern: '*', action: value }]
      : typeof value === 'object'
        ? Object.entries(value).map(([pattern, action]) => ({ pattern, action }))
        : []
  );
  let action: string | undefined;
  for (const rule of rules) {
    if (matchesKiloPermissionPattern(command, rule.pattern)) action = rule.action;
  }
  return action;
}

function resolveWithToolGlobs(
  session: PermissionMap,
  composed: PermissionMap,
  tool: string,
  command: string
) {
  const rules = [session, composed].flatMap(permission =>
    Object.entries(permission)
      .filter(([toolKey]) => matchesKiloPermissionPattern(tool, toolKey))
      .flatMap(([, value]) =>
        typeof value === 'string'
          ? [{ pattern: '*', action: value }]
          : typeof value === 'object' && value !== null
            ? Object.entries(value).map(([pattern, action]) => ({ pattern, action }))
            : []
      )
  );
  let action: string | undefined;
  for (const rule of rules) {
    if (matchesKiloPermissionPattern(command, rule.pattern)) action = rule.action;
  }
  return action;
}

describe('matchesKiloPermissionPattern', () => {
  it('treats a trailing space-star as optional arguments', () => {
    expect(matchesKiloPermissionPattern('git log', 'git log *')).toBe(true);
    expect(matchesKiloPermissionPattern('git log --oneline', 'git log *')).toBe(true);
    expect(matchesKiloPermissionPattern('git logs', 'git log *')).toBe(false);
  });

  it('matches wildcards, single characters, literals, and path separators', () => {
    expect(matchesKiloPermissionPattern('ls -la', 'ls ?*')).toBe(true);
    expect(matchesKiloPermissionPattern('ls', 'ls ?*')).toBe(false);
    expect(matchesKiloPermissionPattern('ls -', 'ls ?')).toBe(true);
    expect(matchesKiloPermissionPattern('ls -a', 'ls ?')).toBe(false);
    expect(matchesKiloPermissionPattern('git log --output=/tmp/x', 'git log *--output*')).toBe(
      true
    );
    expect(matchesKiloPermissionPattern('dir/file', 'dir\\*')).toBe(true);
    expect(matchesKiloPermissionPattern('a.b', 'a.b')).toBe(true);
    expect(matchesKiloPermissionPattern('axb', 'a.b')).toBe(false);
  });

  it('preserves wildcard, optional suffix, newline, and UTF-16 matching semantics', () => {
    expect(matchesKiloPermissionPattern('git log', 'git log *')).toBe(true);
    expect(matchesKiloPermissionPattern('git log ', 'git log *')).toBe(true);
    expect(matchesKiloPermissionPattern('git log --oneline', 'git log *')).toBe(true);
    expect(matchesKiloPermissionPattern('git logs', 'git log *')).toBe(false);
    expect(matchesKiloPermissionPattern('a\nb', 'a*b')).toBe(true);
    expect(matchesKiloPermissionPattern('😀', '?')).toBe(false);
    expect(matchesKiloPermissionPattern('😀', '??')).toBe(true);
    expect(matchesKiloPermissionPattern('😀', '😀')).toBe(true);
    expect(matchesKiloPermissionPattern('', '')).toBe(true);
    expect(matchesKiloPermissionPattern('', '*')).toBe(true);
    expect(matchesKiloPermissionPattern('', '?')).toBe(false);
    expect(matchesKiloPermissionPattern('a+b(c)[d]', 'a+b(c)[d]')).toBe(true);
    expect(matchesKiloPermissionPattern('aab', 'a+b')).toBe(false);
    expect(matchesKiloPermissionPattern('a+b', 'a+b')).toBe(true);
    expect(matchesKiloPermissionPattern('dir/file', 'dir\\*')).toBe(true);
  });

  it('matches multiple wildcard runs within bounded work', () => {
    const pattern = `${'*a'.repeat(40)}*b`;
    expect(matchesKiloPermissionPattern('a'.repeat(200), pattern)).toBe(false);
    expect(matchesKiloPermissionPattern(`${'a'.repeat(200)}b`, pattern)).toBe(true);
  });
});

const reviewSession: PermissionMap = {
  edit: 'deny',
  bash: {
    '*': 'deny',
    'gh pr diff': 'allow',
    'gh pr diff *': 'allow',
    'git log': 'allow',
    'git log *': 'allow',
    'git push': 'deny',
    'git push *': 'deny',
  },
  webfetch: 'deny',
  todowrite: 'allow',
};

describe('narrowProfilePermission', () => {
  it('drops a flat allow when the session sets a restriction', () => {
    expect(narrowProfilePermission(reviewSession, 'allow')).toBeUndefined();
  });

  it('keeps a flat denial', () => {
    expect(narrowProfilePermission(reviewSession, 'deny')).toBe('deny');
  });

  it('keeps a tool that the session denies denied, and a tool the session leaves alone at its value', () => {
    expect(
      narrowProfilePermission(reviewSession, { edit: 'allow', webfetch: 'allow', read: 'allow' })
    ).toEqual({ read: 'allow' });
  });

  it('keeps a stricter tool denial and the session allow for another tool', () => {
    expect(narrowProfilePermission(reviewSession, { edit: 'deny', todowrite: 'allow' })).toEqual({
      edit: 'deny',
      todowrite: 'allow',
    });
  });

  it('refuses the denied command and omits allowances the session does not write', () => {
    const narrowed = narrowProfilePermission(reviewSession, {
      bash: { 'git log --oneline': 'allow', 'git push origin main': 'allow', npm: 'deny' },
    });
    // Neither allowance repeats a session pattern, so both are omitted; the
    // profile refusal applies as written.
    expect(narrowed).toEqual({ bash: { npm: 'deny' } });
  });

  it('keeps an agent allowance the session writes and omits one it does not', () => {
    // The profile's other allowance has no session entry, and the session's
    // refusals are written before the kept allowance or name a command it
    // cannot cover, so only the allowance the session writes is kept and the
    // session's own verdicts still govern.
    expect(
      narrowProfilePermission(reviewSession, { bash: { 'git log *': 'allow', 'ls *': 'allow' } })
    ).toEqual({
      bash: { 'git log *': 'allow' },
    });
    expect(narrowProfilePermission(reviewSession, { bash: { '*': 'allow' } })).toBeUndefined();
  });

  it('keeps a stricter denial for a pattern the session permits', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'git status': 'allow', 'git status *': 'allow' },
    };
    expect(
      narrowProfilePermission(session, { bash: { 'git status *': 'deny', 'git log *': 'allow' } })
    ).toEqual({ bash: { 'git status *': 'deny' } });
  });

  it('keeps a profile refusal and the exception the session writes after it', () => {
    const session: PermissionMap = {
      bash: { find: 'allow', 'find *': 'allow', 'find *-delete*': 'deny' },
    };
    // The profile refuses every command and permits the one the session permits;
    // the session's refusal for the delete form follows it.
    expect(narrowProfilePermission(session, { bash: { '*': 'deny', 'find *': 'allow' } })).toEqual({
      bash: { '*': 'deny', 'find *': 'allow', 'find *-delete*': 'deny' },
    });
  });

  it('applies the session verdicts for the commands a kept allowance covers', () => {
    const session: PermissionMap = {
      bash: {
        find: 'allow',
        'find *': 'allow',
        'find *-delete*': 'deny',
        'git status': 'allow',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'find *': 'allow' },
    }) as PermissionMap;
    // The refusal written after the allowance follows it, so it decides the
    // delete form; the session's later allow for another command covers no
    // command of this allowance and is left out.
    expect(Object.keys(composed['bash'] as Record<string, string>)).toEqual([
      'find *',
      'find *-delete*',
    ]);
    expect(resolve(session, composed, 'bash', 'find . -name x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'find . -name x -delete')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git status')).toBe('allow');
  });

  it('leaves out a session refusal written before the allowance', () => {
    const session: PermissionMap = {
      bash: {
        'git *': 'deny',
        'git log': 'allow',
        'git log *': 'allow',
        'git log *--output*': 'deny',
        'git push': 'deny',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git log *': 'allow' },
    }) as PermissionMap;
    // The broad git refusal is written before the allowance, so it is not
    // carried and the session's allows keep deciding the read forms; a refusal
    // the session writes after the allowance is carried, and the session still
    // denies the output form itself.
    expect(Object.keys(composed['bash'] as Record<string, string>)).toEqual([
      'git log *',
      'git log *--output*',
    ]);
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git log --output=/tmp/x')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('deny');
  });

  it('carries the session refusals for commands inside a kept allowance', () => {
    const session: PermissionMap = {
      bash: {
        find: 'allow',
        'find *': 'allow',
        'find *-delete*': 'deny',
        'git status': 'allow',
      },
    };
    // The guard refuses a form of find after permitting find, so the refusal
    // follows the allowance in the composed map; the session's later allow for
    // another command is not carried.
    expect(narrowProfilePermission(session, { bash: { 'find *': 'allow' } })).toEqual({
      bash: { 'find *': 'allow', 'find *-delete*': 'deny' },
    });
  });

  it('carries a session refusal whose glob overlaps a kept allowance', () => {
    const session: PermissionMap = {
      bash: { 'git log *': 'allow', 'git *--output*': 'deny' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git log *': 'allow' },
    }) as PermissionMap;
    // The refusal names the output option in another position than the
    // allowance, so neither pattern's text satisfies the other and only the
    // overlapping globs and the rule order carry it.
    expect(composed['bash']).toEqual({ 'git log *': 'allow', 'git *--output*': 'deny' });
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git log --output=/tmp/x')).toBe('deny');
  });

  it('carries the shell syntax refusals that a kept allowance covers', () => {
    const session: PermissionMap = {
      bash: { ls: 'allow', 'ls *': 'allow', '*$*': 'deny', '*>*': 'deny' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'ls *': 'allow' },
    }) as PermissionMap;
    // The guard refuses the shell syntax a permitted command can carry, and each
    // refusal's glob reaches the allowance, so it follows the allowance.
    expect(composed['bash']).toEqual({
      'ls *': 'allow',
      '*$*': 'deny',
      '*>*': 'deny',
    });
    expect(resolve(session, composed, 'bash', 'ls -la')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'ls $(id)')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'ls -la > /tmp/x')).toBe('deny');
  });

  it('carries a session refusal written with a leading wildcard', () => {
    const session: PermissionMap = {
      bash: { 'find *': 'allow', '*|*': 'deny', 'git log *': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'find *': 'allow' },
    }) as PermissionMap;
    const bash = composed['bash'] as Record<string, string>;
    // The refusal starts with a wildcard, so its glob can cover the allowance and
    // it is carried even though the session writes a later allow for another
    // command.
    expect(bash['*|*']).toBe('deny');
    expect(resolve(session, composed, 'bash', 'find x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'find x | cat')).toBe('deny');
  });

  it('skips a refusal that a later session allow provably covers', () => {
    const session: PermissionMap = {
      bash: { 'find *': 'allow', 'find *-delete*': 'deny', 'find *-delete* *': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'find *': 'allow' },
    }) as PermissionMap;
    // The session writes an allow for the refused form after the refusal, and
    // that allow decides the refusal's own pattern, so the refusal is skipped
    // and both forms stay allowed.
    expect(composed['bash']).toEqual({ 'find *': 'allow' });
    expect(resolve(session, composed, 'bash', 'find . -delete')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'find . -name x')).toBe('allow');
  });

  it('does not drop a refusal for a matching-looking allow', () => {
    const session: PermissionMap = {
      bash: { 'a*': 'allow', 'a*c': 'deny', 'a?c': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'a*': 'allow' },
    }) as PermissionMap;
    // The later allow's glob takes the refusal's pattern text, because `?`
    // accepts the literal `*`, but it matches no command with two characters
    // between the `a` and the `c`, so the refusal still decides `abbc`.
    expect(composed['bash']).toEqual({ 'a*': 'allow', 'a*c': 'deny' });
    expect(resolve(session, composed, 'bash', 'abbc')).toBe('deny');
  });

  it('drops a refusal a later allow of the same pattern covers', () => {
    const session: PermissionMap = {
      bash: { 'a*b': 'allow', 'a*bc': 'deny', 'a*bc*': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'a*b': 'allow' },
    }) as PermissionMap;
    // The later allow matches every command the refusal names, so it decides
    // them on its own and the refusal is left out of the composed map.
    expect(resolve(session, composed, 'bash', 'axbc')).toBe('allow');
    expect(Object.keys(composed['bash'] as Record<string, string>)).not.toContain('a*bc');
  });

  it('carries the bitbucket shell syntax refusals for a permitted command', () => {
    const policy = getCommandGuardPolicy('code-review', 'bitbucket', 'review-1')!;
    const session: PermissionMap = { bash: buildCommandGuardBashPermissions(policy) };
    const composed = narrowProfilePermission(session, {
      bash: { 'bb pr diff *': 'allow' },
    }) as PermissionMap;
    // The guard permits the diff read and refuses the shell syntax written after
    // it, so every shell form of the permitted command stays refused.
    expect(resolve(session, composed, 'bash', 'bb pr diff x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'bb pr diff x | cat')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'bb pr diff x > out')).toBe('deny');
  });

  it('keeps a profile catch-all refusal over a later session allow', () => {
    const session: PermissionMap = {
      bash: { find: 'allow', 'find *': 'allow', 'find *-delete*': 'deny', 'git status': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { '*': 'deny', 'find *': 'allow' },
    }) as PermissionMap;
    // The profile refuses every command and permits the one the session
    // permits, so the session's allow for another command is not carried and
    // the catch-all refusal keeps deciding every command the profile did not
    // name.
    expect(composed['bash']).toEqual({
      '*': 'deny',
      'find *': 'allow',
      'find *-delete*': 'deny',
    });
    expect(resolve(session, composed, 'bash', 'find . -name x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'find . -delete')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git status')).toBe('deny');
  });

  it('leaves the session refusals for other commands out of a kept allowance', () => {
    const session: PermissionMap = {
      bash: {
        find: 'allow',
        'find *': 'allow',
        git: 'deny',
        'git log': 'allow',
        'git log *': 'allow',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'find *': 'allow' },
    }) as PermissionMap;
    // The refusal names a command the allowance cannot cover, so it is left
    // out; the session's own later allow for git log keeps deciding.
    expect(composed['bash']).toEqual({ 'find *': 'allow' });
    expect(resolve(session, composed, 'bash', 'find . -name x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
  });

  it('carries every refusal the allowance can reach when the session has no later exception', () => {
    const session: PermissionMap = {
      bash: { 'git log *': 'allow', 'git *--output*': 'deny', 'git *--no-pager*': 'deny' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git log *': 'allow' },
    }) as PermissionMap;
    // The session writes no exception, so both refusals follow the allowance and
    // the read form still passes over them.
    expect(composed['bash']).toEqual({
      'git log *': 'allow',
      'git *--output*': 'deny',
      'git *--no-pager*': 'deny',
    });
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git log --output=/tmp/x')).toBe('deny');
  });

  it('keeps an agent ask as written and carries the session decisions it reaches', () => {
    // A session that says nothing about the tool leaves the ask as written.
    expect(narrowProfilePermission({ edit: 'deny' }, { bash: { '*': 'ask' } })).toEqual({
      bash: { '*': 'ask' },
    });
    // The session's own refusal on the ask's key is carried after the ask, and
    // every session allow the ask covers becomes the profile's ask, so a
    // refusal the session wrote stays a refusal.
    const composed = narrowProfilePermission(reviewSession, {
      bash: { '*': 'ask' },
    }) as PermissionMap;
    expect(composed['bash']).toEqual({
      '*': 'deny',
      'git push': 'deny',
      'git push *': 'deny',
      'gh pr diff': 'ask',
      'gh pr diff *': 'ask',
      'git log': 'ask',
      'git log *': 'ask',
    });
    expect(resolve(reviewSession, composed, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(reviewSession, composed, 'bash', 'rm -rf /')).toBe('deny');
    // The ask keeps its own entry as written and the session's allows for the
    // same commands become asks, so the read form prompts while every other
    // command keeps the session's refusal.
    const narrow = narrowProfilePermission(reviewSession, {
      bash: { 'git log *': 'ask' },
    }) as PermissionMap;
    expect(narrow['bash']).toEqual({ 'git log *': 'ask', 'git log': 'ask' });
    expect(resolve(reviewSession, narrow, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(reviewSession, narrow, 'bash', 'node x')).toBe('deny');
  });

  it('carries the session refusals an agent ask can reach', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'cat *': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'gh pr diff *': 'ask' },
    }) as PermissionMap;
    // A session that delivers profile agents writes one rule per tool, so this
    // catch-all shape exists only for a map no profile agent reaches; it is kept
    // here to prove the composed entry stays within the session either way. The
    // refusal covers every command, so it is carried after the ask and the ask
    // decides nothing.
    expect(composed['bash']).toEqual({ 'gh pr diff *': 'ask', '*': 'deny' });
    expect(resolve(session, composed, 'bash', 'gh pr diff 1')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'cat x')).toBe('deny');
  });

  it('keeps a profile allowance that a narrower ask sits inside', () => {
    const session: PermissionMap = {
      bash: buildCommandGuardBashPermissions(
        getCommandGuardPolicy('security-remediation', 'github')!
      ),
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git *': 'allow', 'git push *': 'ask' },
    }) as PermissionMap;
    // The ask reaches only the push form, so the session's wider git allow keeps
    // its own effect for the reads the profile allows.
    expect(resolve(session, composed, 'bash', 'git status')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('ask');
  });

  it('renders the session refusal after an ask written on the same pattern', () => {
    const session: PermissionMap = { bash: { '*': 'deny' } };
    // The ask is kept on its own key, and the session's refusal on that same key
    // follows it, so the last decision is the refusal and no prompt survives.
    const composed = narrowProfilePermission(session, { bash: { '*': 'ask' } }) as PermissionMap;
    expect(composed).toEqual({ bash: { '*': 'deny' } });
    expect(resolve(session, composed, 'bash', 'rm -rf /')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
  });

  it('does not carry a wider session allow into an ask', () => {
    const session: PermissionMap = { bash: { git: 'allow', 'git *': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { 'git push *': 'ask' },
    }) as PermissionMap;
    // The session's allows are wider than the ask, so they stay out of the
    // composed map and keep their own effect; the ask decides the push form.
    expect(composed['bash']).toEqual({ 'git push *': 'ask' });
    expect(resolve(session, composed, 'bash', 'git status')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('ask');
  });

  it('does not carry a session allow that reaches past the ask', () => {
    const session: PermissionMap = { bash: { 'a*c': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { 'a?c': 'ask' },
    }) as PermissionMap;
    // The session's allow reaches commands the ask does not name, so it stays
    // out of the composed map and those commands keep the session's verdict.
    expect(composed['bash']).toEqual({ 'a?c': 'ask' });
    expect(resolve(session, composed, 'bash', 'axc')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'abbc')).toBe('allow');
  });

  it('does not let an agent ask widen a flat session denial', () => {
    const session: PermissionMap = { bash: 'deny' };
    const composed = narrowProfilePermission(session, { bash: { '*': 'ask' } }) as PermissionMap;
    // The session's flat refusal covers every command of the tool and names the
    // ask's own pattern, so it is carried after the ask and no prompt survives.
    expect(composed).toEqual({ bash: { '*': 'deny' } });
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
  });

  it('keeps an agent ask over a session allow for the same tool', () => {
    const session: PermissionMap = { bash: 'allow' };
    const composed = narrowProfilePermission(session, {
      bash: { '*': 'ask', 'rm *': 'deny' },
    }) as PermissionMap;
    // The session allows every command, so the profile's ask stands as written
    // and its own refusal still decides the destructive form.
    expect(resolve(session, composed, 'bash', 'ls -la')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'rm -rf /')).toBe('deny');
  });

  it('carries the session refusals that follow a kept allowance', () => {
    const session: PermissionMap = {
      bash: buildCommandGuardBashPermissions(getCommandGuardPolicy('code-review', 'github')!),
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'find *': 'allow' },
    }) as PermissionMap;
    // The guard permits find and refuses the options that run another program,
    // so each refusal follows the allowance that reaches it.
    expect(composed['bash']).toMatchObject({ 'find *': 'allow', 'find *-delete*': 'deny' });
    expect(resolve(session, composed, 'bash', 'find . -name x')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'find . -name x -delete')).toBe('deny');
  });

  it('keeps the profile ask over a session allow it covers', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'git log': 'allow', 'git log *': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { '*': 'ask' },
    }) as PermissionMap;
    // The session's allows satisfy the ask's pattern, so each is carried as the
    // profile's ask; the session's refusal on the ask's own key follows the ask
    // and keeps the rest refused.
    expect(composed['bash']).toEqual({
      '*': 'deny',
      'git log': 'ask',
      'git log *': 'ask',
    });
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'rm -rf /')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
  });

  it('does not carry a session allow wider than the ask', () => {
    const session: PermissionMap = {
      bash: {
        'gh api repos/*/pulls/*/reviews': 'allow',
        'gh api repos/*/pulls/*/reviews --input*': 'allow',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'gh api repos/*/pulls/*/reviews --input*': 'ask' },
    }) as PermissionMap;
    // The wider allow does not satisfy the ask's pattern, so it keeps its own
    // verdict; the allow that repeats the ask's pattern is the ask itself.
    expect(composed['bash']).toEqual({ 'gh api repos/*/pulls/*/reviews --input*': 'ask' });
    expect(resolve(session, composed, 'bash', 'gh api repos/o/r/pulls/1/reviews')).toBe('allow');
    expect(
      resolve(session, composed, 'bash', 'gh api repos/o/r/pulls/1/reviews --input p.json')
    ).toBe('ask');
  });

  it('keeps the profile ask for git reads in a review session', () => {
    const session: PermissionMap = {
      bash: buildCommandGuardBashPermissions(getCommandGuardPolicy('code-review', 'github')!),
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git *': 'ask' },
    }) as PermissionMap;
    // The guard refuses every git form and permits the read subcommands it
    // names, so each permitted read becomes an ask while every other command
    // keeps the guard's refusal.
    const bash = composed['bash'] as Record<string, string>;
    expect(bash['git *']).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git status')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git diff')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'rm -rf /')).toBe('deny');
  });

  it('carries a session allow for a pattern the profile does not name in either profile key order', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'git log': 'allow', 'git log *': 'allow' },
    };
    const expected = {
      '*': 'deny',
      'git *': 'ask',
      'git log': 'ask',
      'git log *': 'ask',
      'rm *': 'deny',
    };
    const askFirst = narrowProfilePermission(session, {
      bash: { 'git *': 'ask', 'rm *': 'deny' },
    }) as PermissionMap;
    const refusalFirst = narrowProfilePermission(session, {
      bash: { 'rm *': 'deny', 'git *': 'ask' },
    }) as PermissionMap;
    expect(askFirst['bash']).toEqual(expected);
    expect(refusalFirst['bash']).toEqual(expected);
    // The session refuses every command and its refusal is carried after the
    // asks, so it settles every command the asks reach, whatever their order.
    for (const composed of [askFirst, refusalFirst]) {
      expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('deny');
      expect(resolve(session, composed, 'bash', 'git status')).toBe('deny');
      expect(resolve(session, composed, 'bash', 'rm -rf /')).toBe('deny');
    }
  });

  it('keeps the profile verdict for a pattern the profile decides when an ask covers it', () => {
    const session: PermissionMap = { bash: { 'git log *': 'allow' } };
    const refusal = narrowProfilePermission(session, {
      bash: { 'git log *': 'deny', 'git *': 'ask' },
    }) as PermissionMap;
    const allowance = narrowProfilePermission(session, {
      bash: { 'git log *': 'allow', 'git *': 'ask' },
    }) as PermissionMap;
    expect(refusal['bash']).toEqual({ 'git log *': 'deny', 'git *': 'ask' });
    expect(allowance['bash']).toEqual({ 'git log *': 'allow', 'git *': 'ask' });
    // The profile decides the kept pattern, so its verdict settles the command
    // and the ask decides only the commands the profile named no rule for.
    expect(resolve(session, refusal, 'bash', 'git log --oneline')).toBe('deny');
    expect(resolve(session, refusal, 'bash', 'git status')).toBe('ask');
    expect(resolve(session, allowance, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, allowance, 'bash', 'git status')).toBe('ask');
  });

  it('drops an empty agent map', () => {
    expect(narrowProfilePermission(reviewSession, {})).toBeUndefined();
    expect(narrowProfilePermission(reviewSession, { bash: {} })).toBeUndefined();
  });

  it('composes a pattern map against a flat session action', () => {
    // A flat denial covers every pattern, so an agent allowance for any pattern
    // of that tool is omitted and the session policy governs the tool.
    expect(narrowProfilePermission({ edit: 'deny' }, { edit: { '*': 'allow' } })).toBeUndefined();
    expect(
      narrowProfilePermission({ edit: 'deny' }, { edit: { '*': 'allow', 'notes.txt': 'deny' } })
    ).toEqual({ edit: { 'notes.txt': 'deny' } });
    expect(narrowProfilePermission({ webfetch: 'ask' }, { webfetch: { '*': 'allow' } })).toBe(
      undefined
    );
  });

  it('keeps a pattern map against a flat session allow, including its own denials', () => {
    expect(
      narrowProfilePermission({ bash: 'allow' }, { bash: { '*': 'allow', 'rm *': 'deny' } })
    ).toEqual({ bash: { '*': 'allow', 'rm *': 'deny' } });
  });

  it('composes a flat ask action with session denials instead of dropping it', () => {
    expect(narrowProfilePermission({}, 'ask')).toBe('ask');
    expect(narrowProfilePermission({ todowrite: 'allow' }, 'ask')).toBe('ask');
    // When the session denies any tool, flat `'ask'` composes into a map that
    // preserves every session denial while converting allowances and the default
    // catch-all to `'ask'`.
    expect(narrowProfilePermission({ edit: 'deny' }, 'ask')).toEqual({
      '*': 'ask',
      edit: 'deny',
    });
    expect(narrowProfilePermission({ bash: { '*': 'deny' } }, 'ask')).toEqual({
      '*': 'ask',
      bash: { '*': 'deny' },
    });
    expect(narrowProfilePermission({ edit: 'deny' }, 'allow')).toBeUndefined();
    expect(narrowProfilePermission({}, 'allow')).toBe('allow');
  });

  it('preserves session denials and downgrades session allowances to ask for flat ask across nested and wildcard maps', () => {
    const composedReview = narrowProfilePermission(reviewSession, 'ask') as PermissionMap;
    expect(composedReview).toEqual({
      '*': 'ask',
      edit: 'deny',
      bash: {
        '*': 'deny',
        'gh pr diff': 'ask',
        'gh pr diff *': 'ask',
        'git log': 'ask',
        'git log *': 'ask',
        'git push': 'deny',
        'git push *': 'deny',
      },
      webfetch: 'deny',
      todowrite: 'ask',
    });
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'edit', 'a.ts')).toBe('deny');
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'webfetch', 'https://x')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'todowrite', 'x')).toBe('ask');
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'read', 'a.ts')).toBe('ask');
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'bash', 'git log --oneline')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'bash', 'gh pr diff 1')).toBe('ask');
    expect(
      resolveWithToolGlobs(reviewSession, composedReview, 'bash', 'git push origin main')
    ).toBe('deny');
    expect(resolveWithToolGlobs(reviewSession, composedReview, 'bash', 'rm -rf /')).toBe('deny');

    // Session with catch-all wildcard tool key before an allow.
    const wildcardDenyFirst: PermissionMap = { '*': 'deny', todowrite: 'allow' };
    const composedDenyFirst = narrowProfilePermission(wildcardDenyFirst, 'ask') as PermissionMap;
    expect(resolveWithToolGlobs(wildcardDenyFirst, composedDenyFirst, 'edit', 'x')).toBe('deny');
    expect(resolveWithToolGlobs(wildcardDenyFirst, composedDenyFirst, 'todowrite', 'x')).toBe(
      'ask'
    );

    // Session with catch-all wildcard deny AFTER an allow (effective verdict is deny for all).
    const wildcardDenyLast: PermissionMap = { todowrite: 'allow', '*': 'deny' };
    const composedDenyLast = narrowProfilePermission(wildcardDenyLast, 'ask') as PermissionMap;
    expect(resolveWithToolGlobs(wildcardDenyLast, composedDenyLast, 'todowrite', 'x')).toBe('deny');
    expect(resolveWithToolGlobs(wildcardDenyLast, composedDenyLast, 'edit', 'x')).toBe('deny');

    // Session with non-`*` wildcard tool key + narrower tool pattern map.
    const globDenySession: PermissionMap = {
      'ba*': 'deny',
      bash: { 'git log *': 'allow' },
    };
    const composedGlobDeny = narrowProfilePermission(globDenySession, 'ask') as PermissionMap;
    expect(resolveWithToolGlobs(globDenySession, composedGlobDeny, 'bash', 'rm -rf /')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(globDenySession, composedGlobDeny, 'bash', 'git log -1')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(globDenySession, composedGlobDeny, 'read', 'a.ts')).toBe('ask');

    // Session with partial wildcard pattern map (no catch-all `*` rule inside `session['*']`).
    const partialWildcardSession: PermissionMap = {
      edit: 'deny',
      todowrite: 'allow',
      bash: { '*': 'deny', 'git log *': 'allow' },
      '*': { 'git *': 'deny', 'rm *': 'deny' },
    };
    const composedPartial = narrowProfilePermission(partialWildcardSession, 'ask') as PermissionMap;
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'edit', 'a.ts')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'todowrite', 'rm x')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'todowrite', 'ls')).toBe(
      'ask'
    );
    expect(
      resolveWithToolGlobs(partialWildcardSession, composedPartial, 'bash', 'git log -1')
    ).toBe('deny');
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'bash', 'ls')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'read', 'rm x')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialWildcardSession, composedPartial, 'read', 'ls')).toBe('ask');

    // Partial wildcard with later allow override AND earlier tool glob deny:
    // precedence must stay exact for every tool and command.
    const partialOverrideSession: PermissionMap = {
      'to*': 'deny',
      todowrite: 'allow',
      edit: 'deny',
      bash: { '*': 'deny', 'git *': 'allow' },
      '*': { 'git *': 'deny', 'git log': 'allow', 'rm *': 'deny', 'rm safe': 'allow' },
    };
    const composedOverride = narrowProfilePermission(
      partialOverrideSession,
      'ask'
    ) as PermissionMap;
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'todowrite', 'ls')).toBe(
      'ask'
    );
    expect(
      resolveWithToolGlobs(partialOverrideSession, composedOverride, 'todowrite', 'rm x')
    ).toBe('deny');
    expect(
      resolveWithToolGlobs(partialOverrideSession, composedOverride, 'todowrite', 'rm safe')
    ).toBe('ask');
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'edit', 'ls')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'edit', 'rm safe')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'bash', 'git log')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'bash', 'git push')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'bash', 'ls')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'read', 'rm x')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(partialOverrideSession, composedOverride, 'read', 'rm safe')).toBe(
      'ask'
    );

    // Trailing catch-all allow after an earlier denial: Pass 2 must keep
    // `'*': 'ask'` so unmentioned tools never widen back to `'allow'`.
    const trailingWildcardAllow: PermissionMap = { edit: 'deny', '*': 'allow' };
    const composedTrailingAllow = narrowProfilePermission(
      trailingWildcardAllow,
      'ask'
    ) as PermissionMap;
    expect(resolveWithToolGlobs(trailingWildcardAllow, composedTrailingAllow, 'read', 'a.ts')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(trailingWildcardAllow, composedTrailingAllow, 'edit', 'a.ts')).toBe(
      'ask'
    );

    const trailingWildcardWithDeny: PermissionMap = {
      edit: 'deny',
      '*': { '*': 'allow', 'rm *': 'deny' },
    };

    // Narrowing must be strictly idempotent across repeated application
    // (`registration.ts` + `runtime-profile.ts`).
    for (const session of [
      reviewSession,
      { edit: 'deny' } as PermissionMap,
      { bash: { '*': 'deny' } } as PermissionMap,
      wildcardDenyFirst,
      wildcardDenyLast,
      trailingWildcardAllow,
      trailingWildcardWithDeny,
      globDenySession,
      partialWildcardSession,
      partialOverrideSession,
    ]) {
      const pass1 = narrowProfilePermission(session, 'ask') as PermissionMap;
      const pass2 = narrowProfilePermission(session, pass1) as PermissionMap;
      expect(pass2).toEqual(pass1);
    }
  });

  it('never allows a wildcard tool map with allow rules to widen session asks or denials', () => {
    const session: PermissionMap = {
      edit: 'deny',
      webfetch: 'ask',
      bash: { '*': 'allow', 'git push': 'ask' },
    };
    const composed = narrowProfilePermission(session, {
      '*': { dummy: 'ask', '*': 'allow' },
      edit: 'deny',
    }) as PermissionMap;
    expect(composed).toEqual({ edit: 'deny' });
    expect(resolveWithToolGlobs(session, composed, 'edit', 'a.ts')).toBe('deny');
    expect(resolveWithToolGlobs(session, composed, 'webfetch', 'https://x')).toBe('ask');
    expect(resolveWithToolGlobs(session, composed, 'bash', 'git push')).toBe('ask');

    // A wildcard map that places an overlapping `'ask'` rule AFTER `'*': 'deny'`
    // must not be accepted as preserving session denials.
    const denySession: PermissionMap = {
      edit: 'deny',
      bash: { 'git push *': 'deny' },
    };
    const narrowedDeny = narrowProfilePermission(denySession, {
      '*': { '*': 'deny', 'src/*': 'ask', 'git push *': 'ask' },
    }) as PermissionMap;
    expect(narrowedDeny).toEqual({ '*': { '*': 'deny' } });
    expect(resolveWithToolGlobs(denySession, narrowedDeny, 'edit', 'src/a.ts')).toBe('deny');
    expect(resolveWithToolGlobs(denySession, narrowedDeny, 'bash', 'git push origin main')).toBe(
      'deny'
    );
  });

  it('composes per-tool flat ask against session pattern maps that retain non-denied commands', () => {
    const composedReviewBash = narrowProfilePermission(reviewSession, {
      bash: 'ask',
    }) as PermissionMap;
    expect(resolve(reviewSession, composedReviewBash, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(reviewSession, composedReviewBash, 'bash', 'gh pr diff 1')).toBe('ask');
    expect(resolve(reviewSession, composedReviewBash, 'bash', 'git push origin main')).toBe('deny');
    expect(resolve(reviewSession, composedReviewBash, 'bash', 'rm -rf /')).toBe('deny');
    expect(narrowProfilePermission(reviewSession, composedReviewBash)).toEqual(composedReviewBash);

    const partialDenySession: PermissionMap = { bash: { 'rm *': 'deny' } };
    const composedPartialBash = narrowProfilePermission(partialDenySession, {
      bash: 'ask',
    }) as PermissionMap;
    expect(resolve(partialDenySession, composedPartialBash, 'bash', 'ls')).toBe('ask');
    expect(resolve(partialDenySession, composedPartialBash, 'bash', 'rm -rf /')).toBe('deny');

    // Real code-review bash policy uses `allowedAfterDenied` for git reads and
    // heredoc publication; per-tool `{ bash: 'ask' }` must preserve those as
    // `'ask'` rather than flipping them to `'deny'`.
    const realCodeReviewSession = getCommandGuardPermissions(
      getCommandGuardPolicy('code-review', 'github')!,
      '/workspace'
    );
    const composedRealBash = narrowProfilePermission(realCodeReviewSession, {
      bash: 'ask',
    }) as PermissionMap;
    const heredocReview =
      'gh api repos/o/r/pulls/7/reviews --input - << \'EOF\'\n{"body":"> finding"}\nEOF';
    expect(resolve(realCodeReviewSession, composedRealBash, 'bash', 'git diff')).toBe('ask');
    expect(resolve(realCodeReviewSession, composedRealBash, 'bash', 'git log --oneline')).toBe(
      'ask'
    );
    expect(resolve(realCodeReviewSession, composedRealBash, 'bash', 'git status')).toBe('ask');
    expect(resolve(realCodeReviewSession, composedRealBash, 'bash', heredocReview)).toBe('ask');
    expect(resolve(realCodeReviewSession, composedRealBash, 'bash', 'git push origin main')).toBe(
      'deny'
    );
    expect(
      resolve(realCodeReviewSession, composedRealBash, 'bash', 'git diff --output=/tmp/x')
    ).toBe('deny');
    expect(narrowProfilePermission(realCodeReviewSession, composedRealBash)).toEqual(
      composedRealBash
    );

    // A tool completely denied by the session stays dropped so the session deny governs.
    expect(narrowProfilePermission({ edit: 'deny' }, { edit: 'ask' })).toBeUndefined();
    expect(narrowProfilePermission({ bash: { '*': 'deny' } }, { bash: 'ask' })).toBeUndefined();
  });

  it('ignores a rule value that carries no action and keeps the rest of the tool', () => {
    expect(
      narrowProfilePermission({ bash: 'allow' }, {
        bash: { 'rm *': 'deny', 'cp *': null },
      } as unknown as Record<string, unknown>)
    ).toEqual({ bash: { 'rm *': 'deny' } });
  });

  it('keeps an entry for a tool the session does not mention', () => {
    expect(narrowProfilePermission({ edit: 'deny' }, { todowrite: 'allow' })).toEqual({
      todowrite: 'allow',
    });
    expect(narrowProfilePermission({ edit: 'deny' }, { todowrite: 'ask' })).toEqual({
      todowrite: 'ask',
    });
  });

  it('orders a narrower refusal after the broader ask in either profile key order', () => {
    const session: PermissionMap = { bash: { 'git log *': 'allow' } };
    const expectedKeys = ['git *', 'git log *'];
    for (const agent of [
      { bash: { 'git *': 'ask', 'git log *': 'deny' } },
      { bash: { 'git log *': 'deny', 'git *': 'ask' } },
    ]) {
      const composed = narrowProfilePermission(session, agent) as PermissionMap;
      expect(Object.keys(composed['bash'] as Record<string, string>)).toEqual(expectedKeys);
      expect((composed['bash'] as Record<string, string>)['git log *']).toBe('deny');
      expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('deny');
    }
  });

  it('lets a narrower profile allowance outrank a broader profile refusal', () => {
    const session: PermissionMap = { bash: { 'git log *': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { '*': 'deny', 'git log *': 'allow' },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
  });

  it('lets a narrower profile ask outrank a broader profile refusal', () => {
    const session: PermissionMap = { bash: { 'git *': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { '*': 'deny', 'git *': 'ask' },
    }) as PermissionMap;
    // The narrower rule is the profile's most specific decision, so the ask
    // settles the commands it reaches and the refusal keeps the rest.
    expect(resolve(session, composed, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
  });

  it('settles two overlapping patterns that contain neither other by their order', () => {
    const session: PermissionMap = { bash: { '*': 'allow', 'git p*': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { 'git p*': 'allow', '* push': 'ask', 'git *': 'deny' },
    }) as PermissionMap;
    // `git p*` and `* push` overlap without containing each other, so the
    // composed order settles a command that matches both. That order is
    // intended and deterministic: `git p*` has `git *` ahead of it because
    // `git *` contains it, so the unrelated `* push` is placed first and
    // `git p*` last.
    expect(resolve(session, composed, 'bash', 'git push')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git pull')).toBe('allow');
  });

  it('keeps a session refusal as the last word over a profile ask', () => {
    const session: PermissionMap = { bash: { '*': 'deny', 'cat *': 'allow' } };
    const composed = narrowProfilePermission(session, {
      bash: { 'gh pr diff *': 'ask' },
    }) as PermissionMap;
    // The session refusal covers every command, so it is carried after the ask
    // and the ask decides nothing, whatever the ask's own breadth is.
    expect((composed['bash'] as Record<string, string>)['*']).toBe('deny');
    expect(resolve(session, composed, 'bash', 'gh pr diff 1')).toBe('deny');
  });

  it('preserves a leading wildcard ask when a narrowed default-deny tool keeps a session allowance', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'git *': 'allow', 'git status': 'allow' },
      read: 'allow',
    };
    const composed = narrowProfilePermission(session, {
      '*': 'ask',
      bash: { '*': 'deny', 'git status': 'allow' },
    }) as PermissionMap;
    expect(composed['*']).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git status')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'npm test')).toBe('deny');
    expect(resolveWithToolGlobs(session, composed, 'read', 'readme.md')).toBe('ask');
  });

  it('preserves narrower agent exceptions when replaying a prior agent denial', () => {
    const session: PermissionMap = {
      bash: { 'git push': 'allow', '* status': 'allow', 'git*status': 'ask' },
    };
    const composed = narrowProfilePermission(session, {
      bash: {
        'git *': 'deny',
        'git push': 'allow',
        '* status': 'allow',
      },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'git push')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git pull')).toBe('deny');
  });

  it('preserves a carried session denial when replaying a narrower agent exception', () => {
    const session: PermissionMap = {
      bash: {
        'git push *': 'allow',
        'git push --force': 'deny',
        '* status': 'allow',
        'git*status': 'ask',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: {
        'git *': 'deny',
        'git push *': 'allow',
        '* status': 'allow',
      },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'git push --force')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('ask');
  });

  it('preserves an overlapping session ask when replaying a prior agent denial', () => {
    const session: PermissionMap = {
      bash: {
        '* status': 'allow',
        '* status*': 'ask',
        'git push *': 'allow',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: {
        'git *': 'deny',
        'git push *': 'allow',
        '* status': 'allow',
      },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'git push statusx')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git pull')).toBe('deny');
  });

  it('preserves a prior agent denial after replaying a narrower exception under a carried ask', () => {
    const session: PermissionMap = {
      bash: { '* status': 'allow', '* status*': 'ask', 'git push *': 'allow' },
    };
    const composed = narrowProfilePermission(session, {
      bash: {
        'npm *': 'deny',
        'git *': 'deny',
        'git push *': 'allow',
        '* status': 'allow',
      },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'npm status')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git push statusx')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('allow');
    expect(resolve(session, composed, 'bash', 'git pull')).toBe('deny');
  });

  it('preserves a carried session denial after replaying a narrower exception under a carried ask', () => {
    const session: PermissionMap = {
      bash: {
        '* status': 'allow',
        '* status*': 'ask',
        'npm status': 'deny',
        'git push *': 'allow',
      },
    };
    const composed = narrowProfilePermission(session, {
      bash: {
        'git *': 'deny',
        'git push *': 'allow',
        '* status': 'allow',
      },
    }) as PermissionMap;
    expect(resolve(session, composed, 'bash', 'npm status')).toBe('deny');
    expect(resolve(session, composed, 'bash', 'git push statusx')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git push origin main')).toBe('allow');
  });

  it('downgrades a narrower agent allowance when a carried session ask extends past a covering agent denial', () => {
    const session: PermissionMap = {
      bash: { 'git status': 'allow', '*': 'ask' },
    };
    const composed = narrowProfilePermission(session, {
      bash: { 'git *': 'deny', 'git status': 'allow' },
    }) as PermissionMap;
    expect(composed['bash']).toEqual({ 'git *': 'deny', 'git status': 'ask' });
    expect(resolve(session, composed, 'bash', 'git status')).toBe('ask');
    expect(resolve(session, composed, 'bash', 'git push')).toBe('deny');
  });
});

describe('wildcard tool keys', () => {
  it('narrows a flat allow or ask against a session tool key it overlaps', () => {
    const session: PermissionMap = { bash: 'deny' };
    for (const tool of ['*', 'ba*', 'b?sh', 'bash *']) {
      expect(narrowProfilePermission(session, { [tool]: 'allow' })).toBeUndefined();
      expect(narrowProfilePermission(session, { [tool]: 'ask' })).toBeUndefined();
    }
  });

  it('downgrades a flat allow to ask for an overlapping session ask', () => {
    expect(narrowProfilePermission({ bash: 'ask' }, { 'ba*': 'allow' })).toEqual({
      'ba*': 'ask',
    });
    expect(narrowProfilePermission({ bash: { '*': 'ask' } }, { 'b?sh': 'allow' })).toEqual({
      'b?sh': 'ask',
    });
  });

  it('preserves flat denials and wildcard keys that overlap no session key', () => {
    const session: PermissionMap = { bash: 'deny' };
    expect(narrowProfilePermission(session, { '*': 'deny', 'cron_*': 'allow' })).toEqual({
      '*': 'deny',
      'cron_*': 'allow',
    });
    expect(narrowProfilePermission(session, { 'cron_*': { '*': 'ask' } })).toEqual({
      'cron_*': { '*': 'ask' },
    });
  });

  it('keeps only refusals in a pattern map under a wildcard key overlapping a session restriction', () => {
    const session: PermissionMap = {
      bash: { '*': 'deny', 'git log *': 'allow' },
    };
    expect(
      narrowProfilePermission(session, {
        'ba*': { 'git log *': 'allow', 'rm *': 'deny' },
      })
    ).toEqual({ 'ba*': { 'rm *': 'deny' } });
    expect(
      narrowProfilePermission(session, {
        'b?sh': { 'git log *': 'allow', 'rm *': 'ask' },
      })
    ).toBeUndefined();
    expect(
      narrowProfilePermission(session, {
        'bash *': { 'git log *': 'deny', '*': 'allow' },
      })
    ).toEqual({ 'bash *': { 'git log *': 'deny' } });
  });

  it('narrows an exact-key pattern map against an unrelated session glob tool key', () => {
    const session: PermissionMap = {
      'mcp_*': 'deny',
      bash: { '*': 'deny', 'git log *': 'allow' },
    };
    expect(
      narrowProfilePermission(session, {
        bash: { '*': 'deny', 'git log *': 'allow' },
      })
    ).toEqual({ bash: { '*': 'deny', 'git log *': 'allow' } });

    const allowSession: PermissionMap = {
      'mcp_*': 'deny',
      bash: { '*': 'allow', 'rm *': 'deny' },
    };
    const composed = narrowProfilePermission(allowSession, {
      bash: { '*': 'ask' },
    }) as PermissionMap;
    expect(composed).toEqual({ bash: { '*': 'ask', 'rm *': 'deny' } });
    expect(resolve(allowSession, composed, 'bash', 'git status')).toBe('ask');
    expect(resolve(allowSession, composed, 'bash', 'rm -rf /')).toBe('deny');
  });

  it('keeps only refusals under a cron wildcard overlapping a session wildcard', () => {
    const session: PermissionMap = { 'cron_*': 'deny' };
    expect(narrowProfilePermission(session, { 'cron_*': 'allow' })).toBeUndefined();
    expect(
      narrowProfilePermission(session, {
        'cron_*': { '*': 'allow', 'cron_delete *': 'deny' },
      })
    ).toEqual({ 'cron_*': { 'cron_delete *': 'deny' } });
  });

  it('preserves ask rules in overlapping glob tool maps idempotently across repeated narrowing', () => {
    const scenarios: Array<{
      name: string;
      session: PermissionMap;
      verdicts: Array<[tool: string, command: string, expected: string]>;
    }> = [
      {
        name: 'glob tool map overlapping a narrower tool denial',
        session: {
          'mcp_*': { '*': 'deny', 'read *': 'allow' },
          mcp_a: 'deny',
        },
        verdicts: [
          ['mcp_b', 'read file', 'ask'],
          ['mcp_b', 'rm file', 'deny'],
          ['mcp_a', 'read file', 'deny'],
        ],
      },
      {
        name: 'two mutually overlapping glob tool maps',
        session: {
          'mcp_a*': { '*': 'deny', 'read *': 'allow' },
          'mcp_*_b': { '*': 'deny', 'write *': 'allow' },
        },
        verdicts: [
          ['mcp_a_x', 'read file', 'ask'],
          ['mcp_a_x', 'rm file', 'deny'],
          ['mcp_q_b', 'write file', 'ask'],
          ['mcp_q_b', 'rm file', 'deny'],
        ],
      },
      {
        name: 'restricted tool preceding a glob tool entry',
        session: {
          mcp_a: { 'read *': 'deny' },
          'mcp_*': { 'write *': 'allow' },
        },
        verdicts: [
          ['mcp_a', 'write file', 'ask'],
          ['mcp_a', 'read file', 'deny'],
          ['mcp_b', 'write file', 'ask'],
        ],
      },
      {
        name: 'partial wildcard map combined with overlapping glob tool entries',
        session: {
          mcp_a: { 'read *': 'deny' },
          'mcp_*': { 'write *': 'allow' },
          '*': { 'git *': 'deny', 'rm *': 'deny' },
        },
        verdicts: [
          ['mcp_a', 'write file', 'ask'],
          ['mcp_a', 'read file', 'deny'],
          ['mcp_a', 'git status', 'deny'],
          ['mcp_b', 'write file', 'ask'],
        ],
      },
      {
        name: 'all-ask downgraded exact-key map overlapping a session glob denial',
        session: {
          'mcp_*': { '*': 'deny', 'read *': 'allow' },
          mcp_a: 'allow',
        },
        verdicts: [
          ['mcp_a', 'read file', 'ask'],
          ['mcp_b', 'rm file', 'deny'],
        ],
      },
    ];

    for (const { name, session, verdicts } of scenarios) {
      const pass1 = narrowProfilePermission(session, 'ask') as PermissionMap;
      const pass2 = narrowProfilePermission(session, pass1) as PermissionMap;
      expect(pass2, name).toEqual(pass1);
      for (const [tool, command, expected] of verdicts) {
        expect(
          resolveWithToolGlobs(session, pass2, tool, command),
          `${name}: ${tool} ${command}`
        ).toBe(expected);
      }
    }
  });

  it('fails closed when an agent reorders or omits overlapping glob tool denials', () => {
    const session: PermissionMap = {
      'mcp_*': { '*': 'deny', 'read *': 'allow' },
      mcp_a: 'deny',
    };
    const reordered = narrowProfilePermission(session, {
      '*': 'ask',
      mcp_a: 'deny',
      'mcp_*': 'ask',
    }) as PermissionMap;
    expect(resolveWithToolGlobs(session, reordered, 'mcp_a', 'read file')).toBe('deny');
    expect(resolveWithToolGlobs(session, reordered, 'mcp_b', 'rm file')).toBe('deny');

    const omitted = narrowProfilePermission(session, {
      '*': { '*': 'ask' },
      'mcp_*': { '*': 'deny', 'read *': 'ask' },
    }) as PermissionMap;
    expect(resolveWithToolGlobs(session, omitted, 'mcp_a', 'read file')).toBe('deny');
    expect(resolveWithToolGlobs(session, omitted, 'mcp_b', 'rm file')).toBe('deny');
  });

  it('does not let a narrow session allow clear an earlier glob denial across the glob intersection', () => {
    const session: PermissionMap = {
      'mcp_a*': 'deny',
      'mcp_*': { 'read *': 'allow' },
      mcp_ab: 'allow',
    };
    const narrowed = (narrowProfilePermission(session, { 'mcp_*': 'ask' }) ?? {}) as PermissionMap;
    expect(resolveWithToolGlobs(session, narrowed, 'mcp_ax', 'rm file')).toBe('deny');
    expect(resolveWithToolGlobs(session, narrowed, 'mcp_ax', 'read file')).toBe('allow');
    expect(resolveWithToolGlobs(session, narrowed, 'mcp_ab', 'rm file')).toBe('allow');
  });

  it('keeps a wildcard pattern map when every overlapping session entry is a flat allow', () => {
    const session: PermissionMap = { bash: 'allow', edit: 'allow' };
    const agent = { '*': { '*': 'allow' as const, 'rm *': 'deny' as const } };
    const narrowed = narrowProfilePermission(session, agent) as PermissionMap;
    expect(narrowed).toEqual(agent);
    expect(resolveWithToolGlobs(session, narrowed, 'bash', 'git status')).toBe('allow');
    expect(resolveWithToolGlobs(session, narrowed, 'bash', 'rm -rf /')).toBe('deny');
    expect(resolveWithToolGlobs(session, narrowed, 'edit', 'x')).toBe('allow');
  });

  it('narrows entries against wildcard tool keys in the session map', () => {
    const denySession: PermissionMap = { 'ba*': 'deny' };
    expect(narrowProfilePermission(denySession, { bash: 'allow' })).toBeUndefined();
    expect(narrowProfilePermission(denySession, { cron_list: 'allow' })).toEqual({
      cron_list: 'allow',
    });
    expect(narrowProfilePermission(denySession, { bash: { 'rm *': 'deny' } })).toEqual({
      bash: { 'rm *': 'deny' },
    });
    expect(
      narrowProfilePermission(denySession, { bash: { 'git log *': 'allow', 'rm *': 'deny' } })
    ).toEqual({ bash: { 'rm *': 'deny' } });

    const askSession: PermissionMap = { 'b?sh': 'ask' };
    expect(narrowProfilePermission(askSession, { bash: 'allow' })).toEqual({ bash: 'ask' });

    const patternSession: PermissionMap = { 'bash *': { '*': 'deny' } };
    expect(narrowProfilePermission(patternSession, { bash: 'ask' })).toBeUndefined();
    expect(narrowProfilePermission(patternSession, { bash: 'deny' })).toEqual({ bash: 'deny' });

    const allowSession: PermissionMap = { 'ba*': 'allow' };
    const composed = narrowProfilePermission(allowSession, {
      bash: { '*': 'ask', 'rm *': 'deny' },
    }) as PermissionMap;
    expect(composed).toEqual({ bash: { '*': 'ask', 'rm *': 'deny' } });
    expect(resolveWithToolGlobs(allowSession, composed, 'bash', 'git status')).toBe('ask');
    expect(resolveWithToolGlobs(allowSession, composed, 'bash', 'rm -rf /')).toBe('deny');
  });

  it('orders an exact-key pattern map broadest first when an unrelated session glob key exists', () => {
    const session: PermissionMap = { 'mcp_*': 'deny', bash: 'allow' };
    const agent = { bash: { 'git log *': 'deny' as const, '*': 'allow' as const } };
    const narrowed = narrowProfilePermission(session, agent) as PermissionMap;
    expect(Object.keys(narrowed['bash'] as Record<string, string>)).toEqual(['*', 'git log *']);
    expect(resolveWithToolGlobs(session, narrowed, 'bash', 'git log --oneline')).toBe('deny');
    expect(resolveWithToolGlobs(session, narrowed, 'bash', 'git status')).toBe('allow');

    const emptyOverlap: PermissionMap = { 'mcp_*': 'deny' };
    const composed = narrowProfilePermission(emptyOverlap, agent) as PermissionMap;
    expect(Object.keys(composed['bash'] as Record<string, string>)).toEqual(['*', 'git log *']);
    expect(resolveWithToolGlobs(emptyOverlap, composed, 'bash', 'git log --oneline')).toBe('deny');
    expect(resolveWithToolGlobs(emptyOverlap, composed, 'bash', 'git status')).toBe('allow');
  });
});

describe('narrowProfileAgents', () => {
  const agent = {
    slug: 'reviewer',
    name: 'Reviewer',
    config: { mode: 'primary' as const, permission: { edit: 'allow' as const } },
  };

  it('narrows every agent and leaves the others untouched', () => {
    const [narrowed, untouched] = narrowProfileAgents(reviewSession, [
      agent,
      { slug: 'plain', name: 'Plain', config: { mode: 'subagent' as const } },
    ]);
    expect(narrowed?.config.permission).toBeUndefined();
    expect(untouched?.config).toEqual({ mode: 'subagent' });
  });

  it('keeps the profile restrictions that are stricter than the session', () => {
    const [narrowed] = narrowProfileAgents(reviewSession, [
      { ...agent, config: { ...agent.config, permission: { edit: 'deny', todowrite: 'allow' } } },
    ]);
    expect(narrowed?.config.permission).toEqual({ edit: 'deny', todowrite: 'allow' });
  });

  it('preserves flat ask on a profile agent idempotently across repeated narrowing passes', () => {
    const pass1 = narrowProfileAgents(reviewSession, [
      { ...agent, config: { ...agent.config, permission: 'ask' } },
    ]);
    const pass2 = narrowProfileAgents(reviewSession, pass1);
    const permission = pass2[0]?.config.permission as PermissionMap | undefined;
    expect(permission).toBeDefined();
    expect(permission).toEqual(pass1[0]?.config.permission);
    expect(resolveWithToolGlobs(reviewSession, permission!, 'edit', 'a.ts')).toBe('deny');
    expect(resolveWithToolGlobs(reviewSession, permission!, 'todowrite', 'x')).toBe('ask');
    expect(resolveWithToolGlobs(reviewSession, permission!, 'bash', 'git log --oneline')).toBe(
      'ask'
    );
    expect(resolveWithToolGlobs(reviewSession, permission!, 'bash', 'git push origin main')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(reviewSession, permission!, 'read', 'a.ts')).toBe('ask');

    // Full 2-pass idempotency against the real code-review and
    // security-remediation command-guard permission maps without exhausting NFA
    // work budgets or flipping `allowedAfterDenied` rules to `'deny'`.
    const codeReviewFull = getCommandGuardPermissions(
      getCommandGuardPolicy('code-review', 'github')!,
      '/workspace'
    );
    const crPass1 = narrowProfileAgents(codeReviewFull, [
      { ...agent, config: { ...agent.config, permission: 'ask' } },
    ]);
    const crPass2 = narrowProfileAgents(codeReviewFull, crPass1);
    const crPerm = crPass2[0]?.config.permission as PermissionMap;
    expect(crPerm).toEqual(crPass1[0]?.config.permission);
    const heredocReview =
      'gh api repos/o/r/pulls/7/reviews --input - << \'EOF\'\n{"body":"> finding"}\nEOF';
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', 'git diff')).toBe('ask');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', 'git status')).toBe('ask');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', heredocReview)).toBe('ask');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', 'git push origin main')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'bash', 'rg --pre sh src')).toBe('deny');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'edit', 'src/a.ts')).toBe('deny');
    expect(resolveWithToolGlobs(codeReviewFull, crPerm, 'todowrite', 'x')).toBe('ask');

    const secRemFull = getCommandGuardPermissions(
      getCommandGuardPolicy('security-remediation', 'github')!,
      '/workspace'
    );
    const srPass1 = narrowProfileAgents(secRemFull, [
      { ...agent, config: { ...agent.config, permission: 'ask' } },
    ]);
    const srPass2 = narrowProfileAgents(secRemFull, srPass1);
    const srPerm = srPass2[0]?.config.permission as PermissionMap;
    expect(srPerm).toEqual(srPass1[0]?.config.permission);
    expect(resolveWithToolGlobs(secRemFull, srPerm, 'bash', 'git push origin main')).toBe('ask');
    expect(resolveWithToolGlobs(secRemFull, srPerm, 'bash', 'git push --force origin main')).toBe(
      'deny'
    );
    expect(resolveWithToolGlobs(secRemFull, srPerm, 'bash', 'git switch -c fix/a')).toBe('ask');
    expect(resolveWithToolGlobs(secRemFull, srPerm, 'edit', 'src/a.ts')).toBe('ask');
    expect(resolveWithToolGlobs(secRemFull, srPerm, 'edit', '.git/config')).toBe('deny');
  });

  it('returns the agents unchanged for a session without a policy', () => {
    expect(narrowProfileAgents({}, [agent])).toEqual([agent]);
  });
});

describe('glob coverage edge cases', () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  function adversarialPair(offset: number) {
    const sequence = [...alphabet.slice(offset, offset + 50)].map(char => `${char}?`).join('');
    const refusal = `a*${sequence}*${'?'.repeat(10)}`;
    return { refusal, coveringAllow: `*${refusal}` };
  }

  it('treats equivalent patterns with single-character wildcards as covering each other', () => {
    // `*?` and `?*` both match every non-empty command, so the session's later
    // allow covers the refusal and the refusal is dropped.
    expect(
      narrowProfilePermission(
        { bash: { '??': 'allow', '*?': 'deny', '?*': 'allow' } },
        { bash: { '??': 'allow' } }
      )
    ).toEqual({ bash: { '??': 'allow' } });
  });

  it('does not treat differently ordered single-character wildcards as covering', () => {
    // `a?b*c` matches `aXbc`, which `a*b?c` cannot match, so the refusal stays.
    expect(
      narrowProfilePermission(
        { bash: { 'a*c': 'allow', 'a?b*c': 'deny', 'a*b?c': 'allow' } },
        { bash: { 'a*c': 'allow' } }
      )
    ).toEqual({ bash: { 'a*c': 'allow', 'a?b*c': 'deny' } });
  });

  it('bounds overlap DFS work across pattern pairs in one policy context', () => {
    const session: PermissionMap = {};
    const agentRules: PermissionMap = {};
    for (let index = 0; index < 8; index++) {
      const wildcards = '?*'.repeat(60 + index);
      const refusal = `${wildcards}ba`;
      const allow = `${wildcards}ca`;
      session[`tool${index}`] = { [refusal]: 'deny' };
      agentRules[`tool${index}`] = { [allow]: 'ask' };
    }
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    let narrowed: PermissionMap | undefined;
    let popCalls = 0;
    try {
      narrowed = narrowProfilePermission(session, agentRules) as PermissionMap | undefined;
      popCalls = popSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
    }
    expect(popCalls).toBeLessThan(50_010);
    const narrowedMap = narrowed as PermissionMap | undefined;
    for (let index = 0; index < 8; index++) {
      const rules = (narrowedMap?.[`tool${index}`] as Record<string, string> | undefined) ?? {};
      expect(rules[`${'?*'.repeat(60 + index)}ba`]).toBe('deny');
    }
  });

  it('handles patterns longer than a 64-bit mask', () => {
    const refusal = `a${'x'.repeat(68)}zb`;
    const coveringAllow = `a${'?'.repeat(68)}*b`;
    expect(
      narrowProfilePermission(
        { bash: { 'a*b': 'allow', [refusal]: 'deny', [coveringAllow]: 'allow' } },
        { bash: { 'a*b': 'allow' } }
      )
    ).toEqual({ bash: { 'a*b': 'allow' } });
  });

  it('composes multi-agent profiles against a full command-guard policy', () => {
    const session: PermissionMap = {
      bash: buildCommandGuardBashPermissions(getCommandGuardPolicy('code-review', 'github')!),
    };
    const agents = [
      {
        slug: 'reviewer',
        name: 'Reviewer',
        config: {
          mode: 'primary' as const,
          permission: { edit: 'allow' as const, bash: { 'git *': 'ask' as const } },
        },
      },
      {
        slug: 'finder',
        name: 'Finder',
        config: { mode: 'primary' as const, permission: { bash: { 'find *': 'allow' as const } } },
      },
    ];
    const [reviewer, finder] = narrowProfileAgents(session, agents);
    const reviewerPermission = reviewer!.config.permission as PermissionMap;
    const finderPermission = finder!.config.permission as PermissionMap;
    expect(reviewerPermission['edit']).toBe('allow');
    expect(resolve(session, reviewerPermission, 'bash', 'git log --oneline')).toBe('ask');
    expect(resolve(session, reviewerPermission, 'bash', 'git status')).toBe('ask');
    expect(resolve(session, reviewerPermission, 'bash', 'git diff')).toBe('ask');
    expect(resolve(session, reviewerPermission, 'bash', 'rm -rf /')).toBe('deny');
    expect(resolve(session, finderPermission, 'bash', 'find . -name x')).toBe('allow');
    expect(resolve(session, finderPermission, 'bash', 'find . -name x -delete')).toBe('deny');
  });

  it('composes multi-wildcard profiles across agents with bounded glob-state work', () => {
    const base = 'b*?*?a???b??**?*??*b??????????***???';
    const refusal = base.slice(0, 28);
    let coveringAllow = '*';
    for (const char of refusal) coveringAllow += `${char}*`;
    const session: PermissionMap = {
      bash: { '*': 'allow', [refusal]: 'deny', [coveringAllow]: 'allow' },
    };
    const agents = Array.from({ length: 2 }, (_, index) => ({
      slug: `agent-${index}`,
      name: `Agent ${index}`,
      config: { mode: 'primary' as const, permission: { bash: { '*': 'allow' as const } } },
    }));
    // Determinising both globs in a powerset exploration records millions of
    // state writes in Set instances for this pair; the NFA-by-DFA walk does not
    // allocate those sets at all. Count the structural work rather than time it.
    const addSpy = vi.spyOn(Set.prototype, 'add');
    let narrowed: ReturnType<typeof narrowProfileAgents> | undefined;
    let addCalls = 0;
    try {
      narrowed = narrowProfileAgents(session, agents);
      addCalls = addSpy.mock.calls.length;
    } finally {
      addSpy.mockRestore();
    }
    expect(narrowed!.map(agent => agent.config.permission)).toEqual(
      agents.map(() => ({ bash: { '*': 'allow' } }))
    );
    expect(addCalls).toBeLessThan(1000);
  });

  it('bounds NFA subset search for wide-class adversarial glob coverage pairs', () => {
    const { refusal, coveringAllow } = adversarialPair(0);
    const session: PermissionMap = {
      bash: { '*': 'allow', [refusal]: 'deny', [coveringAllow]: 'allow' },
    };
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    let narrowed: ReturnType<typeof narrowProfilePermission> | undefined;
    let popCalls = 0;
    try {
      narrowed = narrowProfilePermission(session, { bash: { '*': 'allow' } });
      popCalls = popSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
    }
    // Coverage cannot be proven within the work bound, so the refusal stays.
    expect(narrowed).toEqual({ bash: { '*': 'allow', [refusal]: 'deny' } });
    expect(popCalls).toBeLessThan(5_000);
  });

  it('bounds overlap DFS work and keeps the session refusal when the cap is exceeded', () => {
    const refusal = `${'?*'.repeat(60)}ba`;
    const other = `${'?*'.repeat(60)}ca`;
    const session: PermissionMap = { [other]: 'deny' };
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    let narrowed: ReturnType<typeof narrowProfilePermission> | undefined;
    let popCalls = 0;
    try {
      narrowed = narrowProfilePermission(session, { [refusal]: 'allow' });
      popCalls = popSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
    }
    expect(narrowed).toBeUndefined();
    expect(popCalls).toBeLessThan(10_010);

    expect(narrowProfilePermission({ 'bar*': 'deny' }, { 'foo*': 'allow' })).toEqual({
      'foo*': 'allow',
    });
  });

  it('fails closed on patterns whose trimmed NFA exceeds the token cap', () => {
    const tail = '?'.repeat(300);
    const refusal = `?*a${tail}`;
    const coveringAllow = `*a${tail}`;
    const session: PermissionMap = {
      bash: { '*': 'allow', [refusal]: 'deny', [coveringAllow]: 'allow' },
    };
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    let narrowed: ReturnType<typeof narrowProfilePermission> | undefined;
    let popCalls = 0;
    try {
      narrowed = narrowProfilePermission(session, { bash: { '*': 'allow' } });
      popCalls = popSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
    }
    expect(narrowed).toEqual({ bash: { '*': 'allow', [refusal]: 'deny' } });
    expect(popCalls).toBeLessThan(100);
  });

  it('keeps a narrow deny last when coverage exceeds the work budget', () => {
    const { refusal, coveringAllow } = adversarialPair(0);
    const session: PermissionMap = { bash: { [coveringAllow]: 'allow' } };
    const narrowed = narrowProfilePermission(session, {
      bash: { [refusal]: 'deny', [coveringAllow]: 'allow' },
    }) as PermissionMap;
    const bashRules = narrowed['bash'] as Record<string, string>;
    expect(Object.keys(bashRules)).toEqual([coveringAllow, refusal]);
    const middle = [...alphabet.slice(0, 50)].map(char => `${char}x`).join('');
    const command = `a${middle}${'y'.repeat(10)}`;
    expect(resolve(session, narrowed, 'bash', command)).toBe('deny');
  });

  it('keeps a narrow deny last when coverage exceeds the token cap', () => {
    const tail = '?'.repeat(260);
    const refusal = `a?b${tail}`;
    const coveringAllow = `a*b${tail}`;
    const session: PermissionMap = { bash: { [coveringAllow]: 'allow' } };
    const narrowed = narrowProfilePermission(session, {
      bash: { [refusal]: 'deny', [coveringAllow]: 'allow' },
    }) as PermissionMap;
    const bashRules = narrowed['bash'] as Record<string, string>;
    expect(Object.keys(bashRules)).toEqual([coveringAllow, refusal]);
    const command = `axb${'y'.repeat(260)}`;
    expect(resolve(session, narrowed, 'bash', command)).toBe('deny');
  });

  it('keeps a narrow deny last after the shared work budget is exhausted', () => {
    const session: PermissionMap = { tool: { 'a?b*': 'allow' } };
    const agentRules: PermissionMap = {};
    for (let index = 0; index < 6; index++) {
      const { refusal, coveringAllow } = adversarialPair(index);
      session[`burn${index}`] = {
        '*': 'allow',
        [refusal]: 'deny',
        [coveringAllow]: 'allow',
      };
      agentRules[`burn${index}`] = { '*': 'allow' };
    }
    agentRules['tool'] = { 'a*b*': 'deny', 'a?b*': 'allow' };
    const narrowed = narrowProfilePermission(session, agentRules) as PermissionMap;
    const toolRules = narrowed['tool'] as Record<string, string>;
    expect(Object.keys(toolRules)).toEqual(['a?b*', 'a*b*']);
    expect(resolve(session, narrowed, 'tool', 'axb')).toBe('deny');
  });

  it('bounds multi-rule adversarial agent maps and keeps session refusals', () => {
    const pairs = [0, 1, 2, 3].map(adversarialPair);
    const sessionBash: Record<string, 'allow' | 'deny'> = { '*': 'allow' };
    for (const { refusal, coveringAllow } of pairs) {
      sessionBash[refusal] = 'deny';
      sessionBash[coveringAllow] = 'allow';
    }
    const session: PermissionMap = { bash: sessionBash };
    const agents = [0, 1].map(index => {
      const rules: Record<string, 'ask'> = {};
      for (const { refusal, coveringAllow } of pairs.slice(index * 2, index * 2 + 2)) {
        rules[refusal] = 'ask';
        rules[coveringAllow] = 'ask';
      }
      return {
        slug: `agent-${index}`,
        name: `Agent ${index}`,
        config: { mode: 'primary' as const, permission: { bash: rules } },
      };
    });
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    let narrowed: ReturnType<typeof narrowProfileAgents> | undefined;
    let popCalls = 0;
    try {
      narrowed = narrowProfileAgents(session, agents);
      popCalls = popSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
    }
    expect(popCalls).toBeLessThan(33_000);
    narrowed!.forEach((agent, index) => {
      const bash = (agent.config.permission as PermissionMap)['bash'] as Record<string, string>;
      for (const { refusal } of pairs.slice(index * 2, index * 2 + 2)) {
        expect(bash[refusal]).toBe('deny');
      }
    });
  });

  it('handles single-run prefix/suffix coverage edge cases without entering the NFA walk', () => {
    // `aba` cannot satisfy `ab*ba` because the fixed prefix and suffix overlap.
    expect(
      narrowProfilePermission(
        { bash: { 'a*a': 'allow', aba: 'deny', abba: 'deny', abxba: 'deny', 'ab*ba': 'allow' } },
        { bash: { 'a*a': 'allow' } }
      )
    ).toEqual({ bash: { 'a*a': 'allow', aba: 'deny' } });

    const coveringAllow = 'git-abcdefghijklmnopqrstuvwxyz-*--0123456789';
    const sessionBash: Record<string, 'allow' | 'deny'> = { '*': 'allow' };
    for (let index = 0; index < 10; index++) {
      sessionBash[`git-abcdefghijklmnopqrstuvwxyz-sub-${index}--0123456789`] = 'deny';
    }
    sessionBash[coveringAllow] = 'allow';
    const popSpy = vi.spyOn(Array.prototype, 'pop');
    const setSpy = vi.spyOn(Map.prototype, 'set');
    let narrowed: ReturnType<typeof narrowProfilePermission>;
    let popCalls = 0;
    let mapSetCalls = 0;
    try {
      narrowed = narrowProfilePermission({ bash: sessionBash }, { bash: { '*': 'allow' } });
      popCalls = popSpy.mock.calls.length;
      mapSetCalls = setSpy.mock.calls.length;
    } finally {
      popSpy.mockRestore();
      setSpy.mockRestore();
    }
    expect(narrowed).toEqual({ bash: { '*': 'allow' } });
    // The single-run fast path decides coverage before entering the NFA walk,
    // so no search state is popped. Deleting only the fast path would walk each
    // of the 10 denials and pop two states apiece even though prefix/suffix
    // trimming keeps the literal-class Maps small.
    expect(popCalls).toBe(0);
    expect(mapSetCalls).toBeLessThan(100);
  });

  it('skips session deny-override analysis when an agent only writes denials', () => {
    const bashPolicy = buildCommandGuardBashPermissions(
      getCommandGuardPolicy('code-review', 'github')!
    );
    const session: PermissionMap = { bash: bashPolicy };
    const setSpy = vi.spyOn(Map.prototype, 'set');
    let narrowed: ReturnType<typeof narrowProfilePermission>;
    let mapSetCalls = 0;
    try {
      narrowed = narrowProfilePermission(session, { bash: { 'git push *': 'deny' } });
      mapSetCalls = setSpy.mock.calls.length;
    } finally {
      setSpy.mockRestore();
    }
    expect(narrowed).toEqual({ bash: { 'git push *': 'deny' } });
    expect(mapSetCalls).toBeLessThanOrEqual(Object.keys(bashPolicy).length + 10);
  });

  it('preserves session ask rules during multi-entry tool composition and glob fast path', () => {
    const multiEntrySession: PermissionMap = {
      '*': 'allow',
      bash: { '*': 'allow', 'rm *': 'ask' },
    };
    const multiEntryNarrowed = narrowProfilePermission(multiEntrySession, {
      bash: { '*': 'allow' },
    });
    expect(multiEntryNarrowed).toEqual({
      bash: { '*': 'allow', 'rm *': 'ask' },
    });

    const globSession: PermissionMap = {
      'mcp_*': 'allow',
      mcp_a: 'ask',
    };
    const globNarrowed = narrowProfilePermission(globSession, {
      'mcp_*': { '*': 'allow' },
    });
    expect(globNarrowed).toBeUndefined();

    // Later session allow overrides earlier session ask.
    const overriddenAskSession: PermissionMap = {
      bash: { '*': 'allow', 'git log *': 'ask', 'git *': 'allow' },
    };
    expect(narrowProfilePermission(overriddenAskSession, { bash: { '*': 'allow' } })).toEqual({
      bash: { '*': 'allow' },
    });

    // Carried session ask must not lift a later session deny or an earlier agent deny.
    const sessionDenyAfterAsk: PermissionMap = {
      bash: { '*': 'allow', 'git *': 'allow', '* --verbose': 'ask', 'rm *': 'deny' },
    };
    const narrowedSessionDeny = narrowProfilePermission(sessionDenyAfterAsk, {
      bash: { 'git *': 'allow' },
    });
    expect(narrowedSessionDeny).toEqual({
      bash: { 'git *': 'allow', '* --verbose': 'ask', 'rm *': 'deny' },
    });

    const agentDenyBeforeAllow: PermissionMap = {
      bash: { '*': 'allow', '* --force*': 'allow', 'git *': 'ask' },
    };
    const narrowedAgentDeny = narrowProfilePermission(agentDenyBeforeAllow, {
      bash: { 'git push *': 'deny', '* --force*': 'allow' },
    });
    expect(narrowedAgentDeny).toEqual({
      bash: { '* --force*': 'allow', 'git *': 'ask', 'git push *': 'deny' },
    });

    // Narrower allow exceptions under a broader agent deny must not be wiped out by covered asks.
    const defaultDenyAgentSession: PermissionMap = {
      bash: { 'find *': 'allow', 'find *-delete*': 'ask' },
    };
    expect(
      narrowProfilePermission(defaultDenyAgentSession, {
        bash: { '*': 'deny', 'find *': 'allow' },
      })
    ).toEqual({
      bash: { '*': 'deny', 'find *': 'allow', 'find *-delete*': 'ask' },
    });

    // Earlier carried session denies must not be replayed after later session asks or narrower allows.
    const sessionDenyThenAsk: PermissionMap = {
      bash: { '*': 'allow', 'git *': 'allow', 'git push *': 'deny', 'git push origin *': 'ask' },
    };
    expect(
      narrowProfilePermission(sessionDenyThenAsk, {
        bash: { '*': 'allow', 'git *': 'allow' },
      })
    ).toEqual({
      bash: { '*': 'allow', 'git *': 'allow', 'git push *': 'deny', 'git push origin *': 'ask' },
    });

    const sessionDenyThenNarrowAllow: PermissionMap = {
      bash: { '*': 'allow', 'git *': 'deny', 'git status *': 'allow', '* --verbose': 'ask' },
    };
    expect(
      narrowProfilePermission(sessionDenyThenNarrowAllow, {
        bash: { '*': 'allow', 'git status *': 'allow' },
      })
    ).toEqual({
      bash: { '*': 'allow', 'git *': 'deny', 'git status *': 'allow', '* --verbose': 'ask' },
    });
  });
});

describe('built-in agent overrides', () => {
  it('cannot carry a permission map, so the session policy governs a built-in agent', () => {
    const parsed = RuntimeBuiltinAgentsSchema.safeParse({
      explore: { model: 'kilo/test-model', permission: { bash: { '*': 'allow' } } },
    });
    expect(parsed.success).toBe(false);
    expect(
      buildBuiltinAgentEntries({ explore: { model: 'kilo/test-model', disable: false } }).explore
    ).toEqual({ model: 'kilo/test-model' });
  });
});
