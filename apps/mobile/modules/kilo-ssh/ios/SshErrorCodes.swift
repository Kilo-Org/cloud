// generated from ssh-error-codes.json; do not edit by hand.

enum SshErrorCodes {
  static let network = "Network"
  static let timeout = "Timeout"
  static let hostKeyRejected = "HostKeyRejected"
  static let authFailed = "AuthFailed"
  static let authCancelled = "AuthCancelled"
  static let unsupportedAlgorithm = "UnsupportedAlgorithm"
  static let keyParse = "KeyParse"
  static let wrongPassphrase = "WrongPassphrase"
  static let invalidExport = "InvalidExport"
  static let channelClosed = "ChannelClosed"
  static let `protocol` = "Protocol"
  static let outputLimit = "OutputLimit"
  static let keyGeneration = "KeyGeneration"
  static let notFound = "NotFound"
  static let permissionDenied = "PermissionDenied"
  static let cancelled = "Cancelled"
  static let forwarding = "Forwarding"
  static let localIo = "LocalIo"
}
