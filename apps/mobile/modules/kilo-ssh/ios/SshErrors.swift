import ExpoModulesCore

/**
 * Hands a Rust failure to JavaScript with the core's error category as `code`.
 *
 * The cases are the generated variants of `SshError`, so the category is
 * derived from the case name instead of a second table.
 */
extension SshError {
  var category: String {
    Mirror(reflecting: self).children.first?.label ?? String(describing: self)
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
