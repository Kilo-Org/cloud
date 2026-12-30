import ExpoModulesCore
import GoogleSignIn
import UIKit

/**
 * Forwards OAuth redirect URLs back to GoogleSignIn-iOS so the native
 * sign-in ceremony settles when the user returns from Google authentication.
 */
public final class KiloGoogleSignInAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return GIDSignIn.sharedInstance.handle(url)
  }
}
