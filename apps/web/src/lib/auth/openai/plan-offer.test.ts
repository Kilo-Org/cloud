import { consumeChatGptSignIn, markChatGptSignIn } from '@/lib/auth/openai/plan-offer';

function installSessionStorage() {
  const values = new Map<string, string>();
  Object.assign(globalThis, {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
}

describe('ChatGPT plan offer marker', () => {
  beforeEach(installSessionStorage);

  it('offers once after a ChatGPT sign-in', () => {
    markChatGptSignIn('openai');
    expect(consumeChatGptSignIn()).toBe(true);
    expect(consumeChatGptSignIn()).toBe(false);
  });

  it('does not offer after another provider', () => {
    markChatGptSignIn('google');
    expect(consumeChatGptSignIn()).toBe(false);
  });

  it('does not offer when storage is unavailable', () => {
    Object.assign(globalThis, {
      sessionStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
        removeItem: () => undefined,
      },
    });
    expect(() => markChatGptSignIn('openai')).not.toThrow();
    expect(consumeChatGptSignIn()).toBe(false);
  });
});
