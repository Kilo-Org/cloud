import { STRICT_RETURN_PATH_OPTIONS, validateReturnPath } from './validate-return-path';

describe('validateReturnPath', () => {
  it('accepts a simple internal path', () => {
    expect(validateReturnPath('/integrations/github')).toBe('/integrations/github');
  });

  it('accepts a path with query params', () => {
    expect(validateReturnPath('/integrations/github?step=repo&orgId=123')).toBe(
      '/integrations/github?step=repo&orgId=123'
    );
  });

  it('rejects protocol-relative URLs', () => {
    expect(validateReturnPath('//evil.com')).toBeNull();
  });

  it('rejects absolute URLs', () => {
    expect(validateReturnPath('https://evil.com')).toBeNull();
  });

  it('rejects backslash-prefixed paths', () => {
    expect(validateReturnPath('/\\evil.com')).toBeNull();
  });

  it('rejects paths with carriage return', () => {
    expect(validateReturnPath('/foo\rbar')).toBeNull();
  });

  it('rejects paths with newline', () => {
    expect(validateReturnPath('/foo\nbar')).toBeNull();
  });

  it('rejects paths with tabs that URL parsing would treat as an external redirect', () => {
    expect(validateReturnPath('/\t/evil.example/path')).toBeNull();
  });

  it('rejects paths that normalize to a protocol-relative URL', () => {
    expect(validateReturnPath('/..//evil.example/path')).toBeNull();
  });

  it('rejects paths without leading slash', () => {
    expect(validateReturnPath('foo/bar')).toBeNull();
  });

  it('rejects empty string', () => {
    expect(validateReturnPath('')).toBeNull();
  });

  it('accepts root path', () => {
    expect(validateReturnPath('/')).toBe('/');
  });

  it('accepts the C13 /cloud/sessions universal-link route', () => {
    expect(validateReturnPath('/cloud/sessions')).toBe('/cloud/sessions');
  });

  it('accepts /cloud/sessions with query params (C13 return-outcome payload)', () => {
    expect(validateReturnPath('/cloud/sessions?github_install=success')).toBe(
      '/cloud/sessions?github_install=success'
    );
  });

  it('accepts /cloud/sessions with error query param', () => {
    expect(validateReturnPath('/cloud/sessions?error=install_state_user_mismatch')).toBe(
      '/cloud/sessions?error=install_state_user_mismatch'
    );
  });

  it('rejects a crafted returnTo that mimics /cloud/ but redirects externally', () => {
    expect(validateReturnPath('/cloud/\nhttps://evil.com')).toBeNull();
  });

  it('rejects triple-slash paths', () => {
    expect(validateReturnPath('///foo')).toBeNull();
  });

  describe('strict profile', () => {
    it('rejects paths longer than maxLength', () => {
      const longPath = `/${'a'.repeat(2048)}`;
      expect(validateReturnPath(longPath)).toBe(longPath);
      expect(validateReturnPath(longPath, STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('rejects URI fragments', () => {
      expect(validateReturnPath('/claw/new#section')).toBe('/claw/new#section');
      expect(validateReturnPath('/claw/new#section', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('rejects raw and percent-encoded dot segments', () => {
      expect(validateReturnPath('/claw/../admin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
      expect(validateReturnPath('/claw/%2e%2e/admin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
      expect(validateReturnPath('/claw/%2E/admin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('rejects malformed percent-encoding', () => {
      expect(validateReturnPath('/claw/%E0%A4%A', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('splits the raw path before decoding so an encoded question mark cannot hide traversal', () => {
      expect(validateReturnPath('/claw%3F/../admin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('rejects dot segments hidden behind percent-encoded slashes', () => {
      expect(validateReturnPath('/claw/%2e%2e%2fadmin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
      expect(validateReturnPath('/claw%2F..%2Fadmin', STRICT_RETURN_PATH_OPTIONS)).toBeNull();
    });

    it('accepts a normal path with query params', () => {
      expect(validateReturnPath('/claw/new?step=calendar', STRICT_RETURN_PATH_OPTIONS)).toBe(
        '/claw/new?step=calendar'
      );
    });
  });
});
