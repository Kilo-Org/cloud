import ExpoModulesCore

/**
 * Hands a Rust failure to JavaScript with the core's error category as `code`.
 *
 * The cases are the generated variants of `SshError`, so this switch stays
 * exhaustive.
 */
extension SshError {
  var category: String {
    switch self {
    case .Network:
      return SshErrorCodes.network
    case .Timeout:
      return SshErrorCodes.timeout
    case .HostKeyRejected:
      return SshErrorCodes.hostKeyRejected
    case .AuthFailed:
      return SshErrorCodes.authFailed
    case .AuthCancelled:
      return SshErrorCodes.authCancelled
    case .UnsupportedAlgorithm:
      return SshErrorCodes.unsupportedAlgorithm
    case .KeyParse:
      return SshErrorCodes.keyParse
    case .WrongPassphrase:
      return SshErrorCodes.wrongPassphrase
    case .InvalidExport:
      return SshErrorCodes.invalidExport
    case .ChannelClosed:
      return SshErrorCodes.channelClosed
    case .Protocol:
      return SshErrorCodes.`protocol`
    case .OutputLimit:
      return SshErrorCodes.outputLimit
    case .KeyGeneration:
      return SshErrorCodes.keyGeneration
    case .NotFound:
      return SshErrorCodes.notFound
    case .PermissionDenied:
      return SshErrorCodes.permissionDenied
    case .Cancelled:
      return SshErrorCodes.cancelled
    case .Forwarding:
      return SshErrorCodes.forwarding
    case .LocalIo:
      return SshErrorCodes.localIo
    }
  }

  var detail: String {
    switch self {
    case .Network(let message),
      .Timeout(let message),
      .AuthFailed(let message),
      .UnsupportedAlgorithm(let message),
      .KeyParse(let message),
      .InvalidExport(let message),
      .ChannelClosed(let message),
      .Protocol(let message),
      .OutputLimit(let message),
      .KeyGeneration(let message),
      .Forwarding(let message),
      .LocalIo(let message):
      return message
    case .NotFound(let path), .PermissionDenied(let path):
      return path
    case .HostKeyRejected:
      return "The host key was rejected"
    case .AuthCancelled:
      return "Authentication was cancelled"
    case .WrongPassphrase:
      return "Wrong or missing passphrase"
    case .Cancelled:
      return "The transfer was cancelled"
    }
  }

  var codedException: Exception {
    Exception(name: "SshError", description: detail, code: category)
  }
}
