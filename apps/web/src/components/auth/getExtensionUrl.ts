import { EDITOR_OPTIONS, DEFAULT_EDITOR, formatEditorUrl } from '@/lib/editorOptions';
import { EDITOR_SOURCE_COOKIE_NAME } from '@/lib/editorSource.client';

type Cookies = {
  get: (name: string) => { value: string } | undefined;
};

export function getExtensionUrl(searchParams: NextAppSearchParams, cookies: Cookies) {
  const sourceParam = searchParams?.source;
  const urlParam =
    (Array.isArray(searchParams.path) ? searchParams.path[0] : searchParams.path) || '';
  const path = urlParam ? `/${encodeURIComponent(urlParam)}` : '';
  const source =
    (Array.isArray(sourceParam) ? sourceParam[0] : sourceParam) ||
    cookies?.get(EDITOR_SOURCE_COOKIE_NAME)?.value ||
    DEFAULT_EDITOR.source;

  if (source === 'web') {
    return {
      urlScheme: 'web',
      ideName: 'Web',
      extensionUrl: '',
      logoSrc: undefined,
      editor: DEFAULT_EDITOR,
    };
  }

  const editor = EDITOR_OPTIONS.find(editor => editor.source === source) ?? DEFAULT_EDITOR;

  return {
    urlScheme: editor.scheme,
    ideName: editor.name,
    extensionUrl: formatEditorUrl(editor, path),
    logoSrc: editor.logoSrc,
    editor,
  };
}
