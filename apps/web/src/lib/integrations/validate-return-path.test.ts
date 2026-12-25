import { STRICT_OAUTH_RETURN_PATH_OPTIONS, validateReturnPath } from './validate-return-path';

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

  describe('strict OAuth return-path profile', () => {
    const strict = (value: string) => validateReturnPath(value, STRICT_OAUTH_RETURN_PATH_OPTIONS);

    it('accepts a valid relative path with query params', () => {
      expect(strict('/integrations/google?step=connect')).toBe('/integrations/google?step=connect');
    });

    it('rejects fragments including a bare trailing hash', () => {
      expect(strict('/integrations/google#section')).toBeNull();
      expect(strict('/integrations/google#')).toBeNull();
    });

    it('rejects raw path traversal segments', () => {
      expect(strict('/foo/../admin')).toBeNull();
      expect(strict('/foo/./admin')).toBeNull();
    });

    it('rejects percent-encoded path traversal segments', () => {
      expect(strict('/foo/%2e%2e/admin')).toBeNull();
      expect(strict('/foo/%2E./admin')).toBeNull();
    });

    it('rejects malformed percent-encoding', () => {
      expect(strict('/foo?q=%')).toBeNull();
    });

    it('rejects protocol-relative paths targeting the validation origin', () => {
      expect(strict('//return-path.invalid/foo')).toBeNull();
      expect(strict('///return-path.invalid/foo')).toBeNull();
      expect(strict('//RETURN-PATH.INVALID/foo')).toBeNull();
    });

    it('rejects dot segments hidden behind percent-encoded query delimiters', () => {
      expect(strict('/foo%3F/../admin')).toBeNull();
      expect(strict('/foo%23/../admin')).toBeNull();
      expect(strict('/foo%3F/./admin')).toBeNull();
    });

    it('rejects values longer than 2048 characters', () => {
      expect(strict(`/${'a'.repeat(2048)}`)).toBeNull();
      expect(strict(`/${'a'.repeat(2047)}`)).toBe(`/${'a'.repeat(2047)}`);
    });

    it('still rejects unsafe origins and control characters', () => {
      expect(strict('//evil.com')).toBeNull();
      expect(strict('https://evil.com')).toBeNull();
      expect(strict('/\\evil.com')).toBeNull();
      expect(strict('/foo\nbar')).toBeNull();
    });
  });
});
