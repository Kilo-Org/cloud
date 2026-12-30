import FileProvider
import Foundation

/**
 Deterministic checks for the pure provider logic shared by the iOS extension.

 The extension target compiles these checks alongside
 `targets/ArtifactsFileProvider/ArtifactsFileProviderExtension.swift`. They avoid
 wall-clock assertions and cover identifiers, safe-path validation, filename
 disambiguation, versions and cache bounds.
 */
@main
struct ArtifactFileProviderNativeTests {
  static func main() {
    checkIdentifierGrammar()
    checkSafePaths()
    checkResolvedFilenames()
    checkItemVersions()
    checkCacheBounds()
    checkStagingReaperConstants()
    print("ArtifactFileProviderNativeTests: all checks passed")
  }

  private static func checkIdentifierGrammar() {
    precondition(ArtifactItemIdentifier(.rootContainer) == .root)
    precondition(ArtifactItemIdentifier(ArtifactItemIdentifier.encodeSession("sess_01")) == .session("sess_01"))
    precondition(
      ArtifactItemIdentifier(
        ArtifactItemIdentifier.encodeFile("part/child.txt", inSession: "sess_01")
      ) == .file(sessionId: "sess_01", fileId: "part/child.txt")
    )
    precondition(ArtifactItemIdentifier(NSFileProviderItemIdentifier(rawValue: "session:../etc")) == .unknown)
    precondition(ArtifactItemIdentifier(NSFileProviderItemIdentifier(rawValue: "file:sess_01/../escape")) == .unknown)
    precondition(ArtifactItemIdentifier(NSFileProviderItemIdentifier(rawValue: "other")) == .unknown)
  }

  private static func checkSafePaths() {
    precondition(ArtifactPath.isSafeComponent("sess_01"))
    precondition(!ArtifactPath.isSafeComponent(""))
    precondition(!ArtifactPath.isSafeComponent("."))
    precondition(!ArtifactPath.isSafeComponent(".."))
    precondition(!ArtifactPath.isSafeComponent("a/b"))
    precondition(!ArtifactPath.isSafeComponent("a\0b"))
    precondition(ArtifactPath.isSafePath(sessionId: "sess_01", fileId: "part/nested.txt"))
    precondition(!ArtifactPath.isSafePath(sessionId: "sess_01", fileId: "part/.."))
    precondition(!ArtifactPath.isSafePath(sessionId: "../etc", fileId: "passwd"))
    precondition(!ArtifactPath.isSafePath(sessionId: "sess_01", fileId: ""))
  }

  private static func checkResolvedFilenames() {
    let names = [
      "report.md",
      "report.md",
      "dir\\report.csv",
      "../escape.txt",
      "artifact.bin",
      "",
      "   ",
      "control\u{01}name.txt",
      "bidi\u{202E}name.txt",
      String(repeating: "a", count: 201) + ".txt",
    ]
    var taken = Set<String>()
    let resolved = names.map { ArtifactFileName.unique(ArtifactFileName.resolve($0), taken: &taken) }
    precondition(Set(resolved).count == resolved.count, "resolved filenames must stay unique")
    precondition(resolved[0] == "report.md")
    precondition(resolved[1] == "report (2).md")
    precondition(resolved[2] == ArtifactFileName.fallbackName)
    precondition(resolved[3] == "artifact (2).bin")
    precondition(resolved[4] == "artifact (3).bin")
    precondition(resolved[5] == "artifact (4).bin")
    precondition(resolved[9] == "artifact (8).bin")
    for name in resolved {
      precondition(ArtifactFileName.isValid(name), "every resolved name must be a valid component")
    }
  }

  private static func checkItemVersions() {
    let modified = Date(timeIntervalSince1970: 1_700_000_000)
    let first = ArtifactItem.contentVersion(size: 12, modified: modified)
    let same = ArtifactItem.contentVersion(size: 12, modified: modified)
    let rewritten = ArtifactItem.contentVersion(size: 13, modified: modified)
    precondition(first.contentVersion == same.contentVersion)
    precondition(first.contentVersion != rewritten.contentVersion)
    precondition(ArtifactItem.contentVersion(size: 12, modified: nil) == ArtifactItem.zeroVersion)
    precondition(String(data: first.contentVersion, encoding: .utf8) == "size:12 modified:1700000000.0")
  }

  private static func checkCacheBounds() {
    precondition(ArtifactMirror.maxCachedSessions == 64)
    precondition(ArtifactMirror.filenameCacheTTL > 0)
    precondition(ArtifactMirror.snapshotCacheTTL > 0)
    precondition(StagedCopyReaper.stagedCopyLifetime == 15 * 60)
    precondition(StagedCopyReaper.reapInterval >= StagedCopyReaper.retryInterval)
    precondition(StagedCopyReaper.retryInterval > 0)
  }

  private static func checkStagingReaperConstants() {
    StagedCopyReaper.shared.reset()
    let reaper = StagedCopyReaper.shared
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("ArtifactFileProviderNativeTests-\(UUID().uuidString)", isDirectory: true)
    reaper.markActive(directory)
    reaper.unmarkActive(directory)
    reaper.requestReap(in: directory, now: Date())
    reaper.reset()
  }
}
