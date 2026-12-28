import {
  EDITOR_SOURCE_COOKIE_MAX_AGE,
  EDITOR_SOURCE_COOKIE_NAME,
  decodeEditorSource,
  encodeEditorSource,
  getEditorSourceCookieOptions,
  getEditorSourceSnapshot,
  readEditorSourceCookie,
  serializeEditorSourceCookie,
  subscribeEditorSource,
  writeEditorSourceCookie,
} from './editorSource.client';

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

function installCookieJar() {
  let cookie = '';
  const documentStub = {
    get cookie() {
      return cookie;
    },
    set cookie(value: string) {
      cookie = value;
    },
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: documentStub,
  });
  return {
    get cookie() {
      return cookie;
    },
  };
}

afterEach(() => {
  if (originalDocument) {
    Object.defineProperty(globalThis, 'document', originalDocument);
  } else {
    Reflect.deleteProperty(globalThis, 'document');
  }
});

describe('editorSource cookie contract', () => {
  test('encodes and decodes source values and rejects malformed encodings', () => {
    expect(encodeEditorSource('visual studio')).toBe('visual%20studio');
    expect(decodeEditorSource('visual%20studio')).toBe('visual studio');
    expect(decodeEditorSource('%E0%A4%A')).toBeUndefined();
  });

  test('defines canonical cookie options in one place', () => {
    expect(getEditorSourceCookieOptions(false)).toEqual({
      httpOnly: false,
      secure: false,
      path: '/',
      maxAge: EDITOR_SOURCE_COOKIE_MAX_AGE,
      sameSite: 'lax',
    });
    expect(getEditorSourceCookieOptions(true).secure).toBe(true);
  });

  test('serializes canonical attributes and encoding', () => {
    expect(serializeEditorSourceCookie('visual studio', getEditorSourceCookieOptions(false))).toBe(
      `${EDITOR_SOURCE_COOKIE_NAME}=visual%20studio; Path=/; Max-Age=31536000; SameSite=Lax`
    );
    expect(serializeEditorSourceCookie('vscode', getEditorSourceCookieOptions(true))).toContain(
      '; Secure'
    );
    expect(serializeEditorSourceCookie('vscode')).not.toContain('HttpOnly');
  });

  test('reads the encoded cookie from a cookie header', () => {
    expect(
      readEditorSourceCookie(`other=1; ${EDITOR_SOURCE_COOKIE_NAME}=visual%20studio; third=3`)
    ).toBe('visual studio');
    expect(readEditorSourceCookie('other=1')).toBeUndefined();
    expect(readEditorSourceCookie(`${EDITOR_SOURCE_COOKIE_NAME}=%E0%A4%A`)).toBeUndefined();
  });

  test('writes the canonical cookie attributes through document.cookie', () => {
    const jar = installCookieJar();

    writeEditorSourceCookie('cursor', getEditorSourceCookieOptions(false));

    expect(jar.cookie).toContain(`${EDITOR_SOURCE_COOKIE_NAME}=cursor`);
    expect(jar.cookie).toContain('Path=/');
    expect(jar.cookie).toContain('Max-Age=31536000');
    expect(jar.cookie).toContain('SameSite=Lax');
    expect(jar.cookie).not.toContain('HttpOnly');
    expect(readEditorSourceCookie()).toBe('cursor');
  });

  test('notifies subscribers on writes and stops after unsubscribe', () => {
    installCookieJar();
    const listener = jest.fn();
    const unsubscribe = subscribeEditorSource(listener);

    writeEditorSourceCookie('windsurf', getEditorSourceCookieOptions(false));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getEditorSourceSnapshot()).toBe('windsurf');

    unsubscribe();
    writeEditorSourceCookie('cursor', getEditorSourceCookieOptions(false));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('returns a null snapshot when the document or cookie is absent', () => {
    Reflect.deleteProperty(globalThis, 'document');
    expect(getEditorSourceSnapshot()).toBeNull();
    expect(readEditorSourceCookie()).toBeUndefined();
  });
});
