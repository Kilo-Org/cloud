package ai.kilo.reactnativessh

import ai.kilo.reactnativessh.uniffi.SshException
import expo.modules.kotlin.exception.CodedException

/**
 * Hands a Rust failure to JavaScript with the core's error category as `code`.
 *
 * Each generated [SshException] subclass is named after its Rust variant, and
 * `consumer-rules.pro` keeps those class names through minification, so the
 * category follows the Rust declaration without a second table.
 */
internal fun SshException.toCodedException(): CodedException =
  CodedException(code(), message.orEmpty(), this)

private fun SshException.code(): String = javaClass.simpleName
