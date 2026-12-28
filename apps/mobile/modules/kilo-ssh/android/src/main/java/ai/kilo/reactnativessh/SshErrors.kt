package ai.kilo.reactnativessh

import ai.kilo.reactnativessh.uniffi.SshException
import expo.modules.kotlin.exception.CodedException

/**
 * Hands a Rust failure to JavaScript with the core's error category as `code`.
 *
 * The categories are the generated variants of [SshException], so this `when`
 * stays exhaustive: a new Rust category breaks the build here instead of
 * reaching JavaScript as `Protocol`.
 */
internal fun SshException.toCodedException(): CodedException =
  CodedException(code(), message.orEmpty(), this)

private fun SshException.code(): String = when (this) {
  is SshException.Network -> SshErrorCodes.NETWORK
  is SshException.Timeout -> SshErrorCodes.TIMEOUT
  is SshException.HostKeyRejected -> SshErrorCodes.HOST_KEY_REJECTED
  is SshException.AuthFailed -> SshErrorCodes.AUTH_FAILED
  is SshException.AuthCancelled -> SshErrorCodes.AUTH_CANCELLED
  is SshException.UnsupportedAlgorithm -> SshErrorCodes.UNSUPPORTED_ALGORITHM
  is SshException.KeyParse -> SshErrorCodes.KEY_PARSE
  is SshException.WrongPassphrase -> SshErrorCodes.WRONG_PASSPHRASE
  is SshException.InvalidExport -> SshErrorCodes.INVALID_EXPORT
  is SshException.ChannelClosed -> SshErrorCodes.CHANNEL_CLOSED
  is SshException.Protocol -> SshErrorCodes.PROTOCOL
  is SshException.OutputLimit -> SshErrorCodes.OUTPUT_LIMIT
  is SshException.KeyGeneration -> SshErrorCodes.KEY_GENERATION
  is SshException.NotFound -> SshErrorCodes.NOT_FOUND
  is SshException.PermissionDenied -> SshErrorCodes.PERMISSION_DENIED
  is SshException.Cancelled -> SshErrorCodes.CANCELLED
  is SshException.Forwarding -> SshErrorCodes.FORWARDING
  is SshException.LocalIo -> SshErrorCodes.LOCAL_IO
}
