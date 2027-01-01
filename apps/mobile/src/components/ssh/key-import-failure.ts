export type ImportMessageKey =
  | 'ssh.keys.unsupported'
  | 'ssh.keys.unreadable'
  | 'ssh.import.unreadableFile';

export type ImportFailure =
  | { readonly kind: 'wrongPassphrase' }
  | { readonly kind: 'unreadable'; readonly messageKey: ImportMessageKey };

export function failureMessageKey(failure: ImportFailure | null): string | null {
  if (failure === null || failure.kind === 'wrongPassphrase') {
    return null;
  }
  return failure.messageKey;
}
