package expo.modules.kilogooglesignin

import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException
import androidx.credentials.exceptions.GetCredentialUnsupportedException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.android.libraries.identity.googleid.GoogleIdTokenParsingException
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Native Android Google Sign-In with explicit OpenID Connect `nonce` injection
 * via Jetpack Credential Manager (`GetSignInWithGoogleOption`).
 */
class KiloGoogleSignInModule : Module() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  override fun definition() = ModuleDefinition {
    Name("KiloGoogleSignIn")

    AsyncFunction("signIn") { webClientId: String, nonce: String, promise: Promise ->
      val trimmedWebClientId = webClientId.trim()
      val trimmedNonce = nonce.trim()
      if (trimmedWebClientId.isEmpty() || trimmedNonce.isEmpty()) {
        promise.reject(
          GoogleSignInErrorCodes.INVALID_ARGUMENT,
          "Web client ID and nonce are required",
          null
        )
        return@AsyncFunction
      }

      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject(GoogleSignInErrorCodes.NO_ACTIVITY, "No active Activity available", null)
        return@AsyncFunction
      }

      if (!scope.isActive) {
        promise.reject(GoogleSignInErrorCodes.CANCELED, "Google sign-in was canceled", null)
        return@AsyncFunction
      }

      scope.launch {
        try {
          val option = GetSignInWithGoogleOption.Builder(trimmedWebClientId)
            .setNonce(trimmedNonce)
            .build()
          val request = GetCredentialRequest.Builder()
            .addCredentialOption(option)
            .build()
          val response = CredentialManager.create(activity).getCredential(
            context = activity,
            request = request
          )
          val credential = response.credential
          if (credential is CustomCredential &&
            credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
          ) {
            val googleCredential = GoogleIdTokenCredential.createFrom(credential.data)
            val idToken = googleCredential.idToken
            if (idToken.isBlank()) {
              promise.reject(
                GoogleSignInErrorCodes.MISSING_TOKEN,
                "Google sign-in returned no ID token",
                null
              )
            } else {
              promise.resolve(idToken)
            }
          } else {
            promise.reject(
              GoogleSignInErrorCodes.FAILED,
              "Unexpected credential type returned by Credential Manager",
              null
            )
          }
        } catch (e: CancellationException) {
          promise.reject(GoogleSignInErrorCodes.CANCELED, "Google sign-in was canceled", e)
          throw e
        } catch (e: GetCredentialCancellationException) {
          // Play Services reports `[16] Account reauth failed.` as TYPE_USER_CANCELED when account
          // reauth or signing-fingerprint verification fails; surface that as a failure instead of
          // silently dropping it like a user dismissal.
          if (e.message?.contains("Account reauth failed", ignoreCase = true) == true) {
            promise.reject(GoogleSignInErrorCodes.FAILED, "Google account reauthentication failed", e)
          } else {
            promise.reject(GoogleSignInErrorCodes.CANCELED, "Google sign-in was canceled", e)
          }
        } catch (e: GetCredentialProviderConfigurationException) {
          promise.reject(
            GoogleSignInErrorCodes.UNAVAILABLE,
            "Google Credential Manager provider is unavailable",
            e
          )
        } catch (e: NoCredentialException) {
          promise.reject(
            GoogleSignInErrorCodes.UNAVAILABLE,
            "No Google credential provider or account is available",
            e
          )
        } catch (e: GetCredentialUnsupportedException) {
          promise.reject(
            GoogleSignInErrorCodes.UNAVAILABLE,
            "Credential Manager is unsupported on this device",
            e
          )
        } catch (e: GoogleIdTokenParsingException) {
          promise.reject(
            GoogleSignInErrorCodes.FAILED,
            "Failed to parse Google ID token credential",
            e
          )
        } catch (e: GetCredentialException) {
          promise.reject(GoogleSignInErrorCodes.FAILED, "Google sign-in failed", e)
        } catch (e: Exception) {
          promise.reject(GoogleSignInErrorCodes.FAILED, "Google sign-in failed", e)
        }
      }
    }

    OnDestroy {
      scope.cancel()
    }
  }
}
