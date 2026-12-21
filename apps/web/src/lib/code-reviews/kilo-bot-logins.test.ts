import { isKiloGitHubBotLogin, isKiloReviewBotAuthor } from './kilo-bot-logins';

const originalNodeEnv = process.env.NODE_ENV;

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = value;
}

afterEach(() => {
  setNodeEnv(originalNodeEnv);
});

describe('kilo-bot-logins', () => {
  it('recognizes production Kilo bots in all environments', () => {
    for (const env of ['production', 'development', 'test']) {
      setNodeEnv(env);
      expect(isKiloGitHubBotLogin('kilo-code-bot[bot]')).toBe(true);
      expect(isKiloReviewBotAuthor({ login: 'renamed-bot[bot]', type: 'Bot', id: 240665456 })).toBe(
        true
      );
      expect(
        isKiloReviewBotAuthor({ login: 'renamed-lite[bot]', type: 'Bot', id: 257753004 })
      ).toBe(true);
    }
  });

  it('rejects the dev GitHub App bot outside development', () => {
    for (const env of ['production', 'test']) {
      setNodeEnv(env);
      expect(isKiloGitHubBotLogin('kilo-code-local-dev[bot]')).toBe(false);
      expect(
        isKiloReviewBotAuthor({ login: 'kilo-code-local-dev[bot]', type: 'Bot', id: 367816113 })
      ).toBe(false);
      expect(isKiloReviewBotAuthor({ login: 'other[bot]', type: 'Bot', id: 367816113 })).toBe(
        false
      );
    }
  });

  it('recognizes the dev GitHub App bot in development', () => {
    setNodeEnv('development');
    expect(isKiloGitHubBotLogin('kilo-code-local-dev[bot]')).toBe(true);
    expect(
      isKiloReviewBotAuthor({ login: 'kilo-code-local-dev[bot]', type: 'Bot', id: 367816113 })
    ).toBe(true);
    expect(isKiloReviewBotAuthor({ login: 'other[bot]', type: 'Bot', id: 367816113 })).toBe(true);
    expect(
      isKiloReviewBotAuthor({ login: 'kilo-code-local-dev', type: 'User', id: 367816113 })
    ).toBe(false);
  });

  it('rejects the retired kiloconnect-development bot in all environments', () => {
    for (const env of ['production', 'development', 'test']) {
      setNodeEnv(env);
      expect(isKiloGitHubBotLogin('kiloconnect-development[bot]')).toBe(false);
      expect(
        isKiloReviewBotAuthor({
          login: 'kiloconnect-development[bot]',
          type: 'Bot',
          id: 242397087,
        })
      ).toBe(false);
    }
  });

  it('rejects the reassigned kiloconnect slug unless the immutable bot user id matches', () => {
    for (const env of ['production', 'development', 'test']) {
      setNodeEnv(env);
      expect(isKiloGitHubBotLogin('kiloconnect[bot]')).toBe(false);
      expect(isKiloReviewBotAuthor({ login: 'kiloconnect[bot]', type: 'Bot', id: 280893899 })).toBe(
        false
      );
      expect(isKiloReviewBotAuthor({ login: 'kiloconnect[bot]', type: 'Bot', id: null })).toBe(
        false
      );
      expect(isKiloReviewBotAuthor({ login: 'kiloconnect[bot]', type: 'Bot', id: 240665456 })).toBe(
        true
      );
    }
  });
});
