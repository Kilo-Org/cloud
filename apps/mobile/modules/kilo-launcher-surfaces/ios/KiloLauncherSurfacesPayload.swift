import Foundation

/**
 * One launcher action: the deep-link url a tap opens, with the label that names
 * it. They travel together because a shortcut needs both — JS translates the
 * label — so a url with no label has no title to show.
 */
struct LauncherSurfacesAction: Equatable {
  let url: String
  let label: String
}

/**
 * The launcher surfaces payload frozen by the JS side
 * (`src/lib/native-launcher-surfaces.ts`): the Home Screen Quick Actions to
 * publish.
 *
 * New agent is required because it is the one action sign-out keeps: clearing
 * the dynamic surfaces rebuilds the launcher from the cached payload's New agent
 * action alone. JS always sends it, so a payload without it is not one this
 * module can honour, and `init?(json:)` rejects it before anything is cached.
 *
 * Needs input and Open last session are dynamic — Needs input exists only while
 * an agent waits — so each is present only when both its url and label arrive.
 */
/** The single declaration of the payload keys shared with JS and Android. */
private enum LauncherPayloadKey {
  static let newAgentUrl = "newAgentUrl"
  static let newAgentLabel = "newAgentLabel"
  static let needsInputUrl = "needsInputUrl"
  static let needsInputLabel = "needsInputLabel"
  static let openLastSessionUrl = "openLastSessionUrl"
  static let openLastSessionLabel = "openLastSessionLabel"
}

struct KiloLauncherSurfacesPayload: Equatable {
  let newAgent: LauncherSurfacesAction
  let needsInput: LauncherSurfacesAction?
  let openLastSession: LauncherSurfacesAction?

  init?(json: String) {
    guard let data = json.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data),
          let object = parsed as? [String: Any] else {
      return nil
    }
    guard let newAgent = Self.action(
      object,
      urlKey: LauncherPayloadKey.newAgentUrl,
      labelKey: LauncherPayloadKey.newAgentLabel
    ) else {
      return nil
    }
    self.newAgent = newAgent
    needsInput = Self.action(
      object,
      urlKey: LauncherPayloadKey.needsInputUrl,
      labelKey: LauncherPayloadKey.needsInputLabel
    )
    openLastSession = Self.action(
      object,
      urlKey: LauncherPayloadKey.openLastSessionUrl,
      labelKey: LauncherPayloadKey.openLastSessionLabel
    )
  }

  /** Serializes only the neutral New agent action, omitting account-scoped dynamic links. */
  var neutralOnlyJson: String? {
    let object: [String: String] = [
      LauncherPayloadKey.newAgentUrl: newAgent.url,
      LauncherPayloadKey.newAgentLabel: newAgent.label,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let json = String(data: data, encoding: .utf8) else {
      return nil
    }
    return json
  }

  private static func action(
    _ object: [String: Any],
    urlKey: String,
    labelKey: String
  ) -> LauncherSurfacesAction? {
    guard let url = payloadString(object, urlKey),
          let label = payloadString(object, labelKey) else {
      return nil
    }
    return LauncherSurfacesAction(url: url, label: label)
  }
}

/** Reads a payload string, treating an explicit JSON null or an empty string as absent. */
private func payloadString(_ object: [String: Any], _ key: String) -> String? {
  guard let value = object[key] as? String, !value.isEmpty else {
    return nil
  }
  return value
}
