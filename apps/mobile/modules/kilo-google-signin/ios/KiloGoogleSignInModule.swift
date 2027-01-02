import ExpoModulesCore
import GoogleSignIn
import UIKit

private final class GoogleSignInFailure: Exception, @unchecked Sendable {
  private let failureDescription: String

  init(code: String, description: String) {
    failureDescription = description
    super.init(name: "GoogleSignInFailure", description: description, code: code)
  }

  override var reason: String { failureDescription }
}

/**
 * Native iOS Google Sign-In with explicit OpenID Connect `nonce` injection
 * via GoogleSignIn-iOS (`signIn(withPresenting:hint:additionalScopes:nonce:)`).
 */
public final class KiloGoogleSignInModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KiloGoogleSignIn")

    AsyncFunction("signIn") { (iosClientId: String, webClientId: String, nonce: String) async throws -> String in
      let trimmedIosId = iosClientId.trimmingCharacters(in: .whitespacesAndNewlines)
      let trimmedWebId = webClientId.trimmingCharacters(in: .whitespacesAndNewlines)
      let trimmedNonce = nonce.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedIosId.isEmpty, !trimmedWebId.isEmpty, !trimmedNonce.isEmpty else {
        throw GoogleSignInFailure(
          code: GoogleSignInErrorCodes.invalidArgument,
          description: "iOS client ID, web client ID, and nonce are required"
        )
      }

      return try await Self.presentSignIn(
        iosClientId: trimmedIosId,
        webClientId: trimmedWebId,
        nonce: trimmedNonce
      )
    }
  }

  @MainActor
  private static func presentSignIn(
    iosClientId: String,
    webClientId: String,
    nonce: String
  ) async throws -> String {
    guard let presenter = topViewController() else {
      throw GoogleSignInFailure(
        code: GoogleSignInErrorCodes.noPresenter,
        description: "No presenting view controller available"
      )
    }

    GIDSignIn.sharedInstance.configuration = GIDConfiguration(
      clientID: iosClientId,
      serverClientID: webClientId
    )

    return try await withCheckedThrowingContinuation { continuation in
      GIDSignIn.sharedInstance.signIn(
        withPresenting: presenter,
        hint: nil,
        additionalScopes: nil,
        nonce: nonce
      ) { result, error in
        if let error {
          let nsError = error as NSError
          if nsError.domain == kGIDSignInErrorDomain &&
            nsError.code == GIDSignInError.canceled.rawValue {
            continuation.resume(
              throwing: GoogleSignInFailure(
                code: GoogleSignInErrorCodes.canceled,
                description: "Google sign-in was canceled"
              )
            )
            return
          }
          continuation.resume(
            throwing: GoogleSignInFailure(
              code: GoogleSignInErrorCodes.failed,
              description: "Google sign-in failed"
            )
          )
          return
        }

        let tokenString = result?.user.idToken?.tokenString
        // Only the ID token is needed for UTS exchange; clear the GoogleSignIn Keychain session
        // immediately so Google OAuth tokens are never retained across Kilo sign-out.
        GIDSignIn.sharedInstance.signOut()
        guard let idToken = tokenString, !idToken.isEmpty else {
          continuation.resume(
            throwing: GoogleSignInFailure(
              code: GoogleSignInErrorCodes.missingToken,
              description: "Google sign-in returned no ID token"
            )
          )
          return
        }

        continuation.resume(returning: idToken)
      }
    }
  }

  @MainActor
  private static func topViewController() -> UIViewController? {
    let windowScenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let activeScene =
      windowScenes.first { $0.activationState == .foregroundActive } ?? windowScenes.first
    let root =
      activeScene?.windows.first(where: { $0.isKeyWindow })?.rootViewController ??
      activeScene?.windows.first?.rootViewController
    var current = root
    while let presented = current?.presentedViewController {
      current = presented
    }
    return current
  }
}
