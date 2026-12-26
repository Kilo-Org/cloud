import {
  SSH_ERROR_CODES,
  type SshErrorCode as SshErrorCategory,
} from '../../../modules/kilo-ssh/src/ReactNativeSsh.types';

export const SSH_ERROR_POLICY = {
  Network: { key: 'ssh.session.reason.network' },
  Timeout: { key: 'ssh.session.reason.timeout' },
  ChannelClosed: { key: 'ssh.session.reason.channelClosed' },
  AuthFailed: { key: 'ssh.session.reason.authFailed' },
  AuthCancelled: { key: 'ssh.session.reason.authCancelled' },
  HostKeyRejected: { key: 'ssh.session.reason.hostKeyRejected' },
  UnsupportedAlgorithm: { key: 'ssh.session.reason.unsupportedAlgorithm' },
  KeyParse: { key: 'ssh.session.reason.keyParse' },
  WrongPassphrase: { key: 'ssh.session.reason.wrongPassphrase' },
  Protocol: { key: 'ssh.session.reason.protocol' },
  KeyGeneration: { key: 'ssh.session.reason.keyGeneration' },
  NotFound: { key: 'ssh.session.reason.notFound' },
  PermissionDenied: { key: 'ssh.files.errors.permission' },
  Cancelled: { key: 'ssh.session.reason.cancelled' },
  Forwarding: { key: 'ssh.session.reason.forwarding' },
  LocalIo: { key: 'ssh.session.reason.localIo' },
  InvalidExport: { key: 'ssh.session.reason.protocol' },
  OutputLimit: { key: 'ssh.errors.outputLimit' },
} satisfies Record<SshErrorCategory, { key: string }>;

export function isSshErrorCategory(code: string): code is SshErrorCategory {
  return SSH_ERROR_CODES.some(candidate => candidate === code);
}
