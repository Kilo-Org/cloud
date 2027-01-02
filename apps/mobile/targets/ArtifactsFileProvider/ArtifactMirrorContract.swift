import Foundation

/// Generated from plugins/artifact-mirror-contract.json by withArtifactFileProvider.js.
/// Keep the checked-in copy in sync; prebuild rewrites the extension copy.
enum ArtifactMirrorContract {
  static let directoryName = "artifacts"
  static let sessionsDirectoryName = "sessions"
  static let manifestFileName = "manifest.json"
  static let supportedManifestVersion = 1

  enum ManifestKey: String, CodingKey {
    case version = "version"
    case updatedAt = "updatedAt"
    case sessions = "sessions"
    case id = "id"
    case title = "title"
    case files = "files"
    case name = "name"
    case mime = "mime"
    case size = "size"
  }
}
