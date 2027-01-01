export const IMPORT_MESSAGE_KEYS = [
  'ssh.keys.unsupported',
  'ssh.keys.unreadable',
  'ssh.import.unreadableFile',
] as const;

type ImportMessageKey = (typeof IMPORT_MESSAGE_KEYS)[number];

export type ImportFailure =
  | { readonly kind: 'wrongPassphrase' }
  | { readonly kind: 'unreadable'; readonly messageKey: ImportMessageKey };

export function failureMessageKey(failure: ImportFailure | null): ImportMessageKey | null {
  if (failure === null || failure.kind === 'wrongPassphrase') {
    return null;
  }
  return failure.messageKey;
}
