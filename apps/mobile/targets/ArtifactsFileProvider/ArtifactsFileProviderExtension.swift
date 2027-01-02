import Darwin
import FileProvider
import UniformTypeIdentifiers

/**
 Read-only File Provider extension over the artifact mirror.

 The app process registers the domain (see
 `modules/artifacts-provider/ios/ArtifactsProviderModule.swift`) and writes the
 mirror (see `src/lib/artifacts/artifact-mirror.ts`): one folder per session
 under `artifacts/sessions/<sessionId>`, indexed by `artifacts/manifest.json` in
 the app group named by the extension's Info.plist. This extension only reads
 that container, so the Files app shows what an agent produced with no Kilo app
 in front.

 `NSFileProviderExtension` is deprecated; `NSFileProviderReplicatedExtension` is
 the shape iOS drives for a non-UI provider.

 Read-only by contract: `createItem`, `modifyItem` and `deleteItem` refuse with
 `Self.writeRefused`, and no item declares a writing, deleting or renaming
 capability, so the Files app offers no write action.
 */
final class ArtifactsFileProviderExtension: NSObject, NSFileProviderReplicatedExtension {
  private let mirror = ArtifactMirror.production()

  /**
   The refusal every write entry point returns.

   Foundation's `fileWriteNoPermission` is declared on every SDK this target
   builds against; there is no write to permit, and the capabilities below keep
   the system from asking in the first place.
   */
  private static var writeRefused: Error {
    CocoaError(.fileWriteNoPermission)
  }

  required init(domain: NSFileProviderDomain) {
    // The mirror lives in the shared app group, so the domain itself carries no
    // state this extension has to keep.
    super.init()
  }

  /**
   The app owns the domain; nothing here holds a system resource. The staged
   copies `fetchContents` handed to the system are this process's only
   temporary files, so teardown removes them instead of waiting for the reaper.
   */
  func invalidate() {
    mirror.invalidateCache()
    Self.staging.removeAll()
  }

  func item(
    for identifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    switch ArtifactItemIdentifier(identifier) {
    case .root:
      completionHandler(ArtifactItem.root, nil)
    case .session(let sessionId):
      guard let session = mirror.session(id: sessionId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      completionHandler(ArtifactItem(session: session), nil)
    case .file(let sessionId, let fileId):
      guard let resolved = mirror.fileItem(sessionId: sessionId, fileId: fileId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      completionHandler(
        ArtifactItem(
          file: resolved.file,
          sessionId: sessionId,
          filename: resolved.filename,
          contentModificationDate: resolved.metadata?.modified
        ),
        nil
      )
    case .unknown:
      completionHandler(nil, NSFileProviderError(.noSuchItem))
    }
    progress.completedUnitCount = 1
    return progress
  }

  func fetchContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion?,
    request: NSFileProviderRequest,
    completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    guard case .file(let sessionId, let fileId) = ArtifactItemIdentifier(itemIdentifier),
      let resolved = mirror.fileItem(sessionId: sessionId, fileId: fileId),
      let source = resolved.sourceURL,
      FileManager.default.fileExists(atPath: source.path)
    else {
      completionHandler(nil, nil, NSFileProviderError(.noSuchItem))
      return progress
    }
    let item = ArtifactItem(
      file: resolved.file,
      sessionId: sessionId,
      filename: resolved.filename,
      contentModificationDate: resolved.metadata?.modified
    )
    // The requested version is the system's pinned copy of this file: serving
    // different bytes against it would hand the Files app content that does
    // not match what it asked for, so a mismatch fails and the system
    // re-fetches the current state instead.
    if let requestedVersion, requestedVersion.contentVersion != item.itemVersion.contentVersion
    {
      completionHandler(nil, nil, NSError(
        domain: NSFileProviderErrorDomain,
        code: -2009, // NSFileProviderErrorVersionNoLongerAvailable, unavailable on iOS
        userInfo: nil
      ))
      return progress
    }
    do {
      let staged = try Self.stage(source: source, filename: item.filename)
      progress.completedUnitCount = 1
      completionHandler(staged, item, nil)
    } catch {
      completionHandler(nil, nil, error)
    }
    return progress
  }


  func createItem(
    basedOn itemTemplate: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents newContents: URL?,
    options: NSFileProviderCreateItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    completionHandler(nil, [], false, Self.writeRefused)
    return progress
  }

  func modifyItem(
    _ item: NSFileProviderItem,
    baseVersion version: NSFileProviderItemVersion,
    changedFields: NSFileProviderItemFields,
    contents newContents: URL?,
    options: NSFileProviderModifyItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    completionHandler(nil, [], false, Self.writeRefused)
    return progress
  }

  func deleteItem(
    identifier: NSFileProviderItemIdentifier,
    baseVersion version: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    completionHandler(Self.writeRefused)
    return progress
  }

  func enumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest
  ) throws -> NSFileProviderEnumerator {
    switch ArtifactItemIdentifier(containerItemIdentifier) {
    case .root:
      return ArtifactsEnumerator(container: .root, mirror: mirror)
    case .session(let sessionId):
      guard mirror.session(id: sessionId) != nil else {
        throw NSFileProviderError(.noSuchItem)
      }
      return ArtifactsEnumerator(container: .session(sessionId), mirror: mirror)
    case .file:
      throw NSFileProviderError(.noSuchItem)
    case .unknown:
      // The system asks for the working set and the trash on its own schedule;
      // this location has neither, so it enumerates nothing instead of failing.
      return ArtifactsEnumerator(container: .unknown, mirror: mirror)
    }
  }

  /**
   The system takes ownership of the URL it is handed and may move or delete
   it, so the mirrored bytes are copied out first: the mirror is read-only and
   has to survive a browse.

   Each fetch stages into its own subdirectory, because two fetches can be in
   flight at once and each hands its own URL to the system. A staged copy is
   temporary by construction: it is reaped once the system has had ample time
   to take it, so a browse cannot accumulate up to the per-file cap per open.
   */
  private static func stage(source: URL, filename: String) throws -> URL {
    // The staging store validates the manifest-derived filename again at the
    // path boundary, schedules a throttled sweep off this fetch path, and
    // registers the new directory as in-flight while the copy runs.
    try Self.staging.stage(source: source, filename: filename)
  }

  /**
   Where staged copies wait for the system to take them.

   The extension keeps no app-group state, so its temporary copies live under
   the process's own temporary directory and never touch the mirror.
   */
  private static var stagingRoot: URL {
    FileManager.default.temporaryDirectory
      .appendingPathComponent("ArtifactsFileProvider", isDirectory: true)
  }

  /** One shared staging store per extension process. */
  private static let staging = ArtifactStaging(root: stagingRoot)

}

/**
 One manifest entry as a File Provider item.

 Read-only: the capabilities never include writing, deleting or renaming, so the
 Files app offers no write action for the location. A folder additionally
 declares `.allowsContentEnumerating`, which is what lets iOS enumerate a
 directory — without it a session folder shows but does not open.
 */
final class ArtifactItem: NSObject, NSFileProviderItem {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType
  let documentSize: NSNumber?
  let contentModificationDate: Date?
  let version: NSFileProviderItemVersion
  let capabilities: NSFileProviderItemCapabilities

  /**
   The version the framework compares: the mirrored file's size and
   modification date as the content version, stamped as the metadata version.

   `NSFileProviderItem.itemVersion` is an `NSFileProviderItemVersion` whose
   `contentVersion` is `Data` — a `String` property is never read by the
   system — so the identity `fetchContents` compares against and the identity
   the system pins are the same bytes. The protocol requirement is
   non-optional, so folders carry the zero version.
   */
  var itemVersion: NSFileProviderItemVersion {
    version
  }

  /** The location's own root, which the Files app titles with the domain name. */
  static let root = ArtifactItem(
    itemIdentifier: .rootContainer,
    parentItemIdentifier: .rootContainer,
    filename: "Kilo",
    contentType: .folder,
    documentSize: nil,
    contentModificationDate: nil,
    itemVersion: ArtifactItem.zeroVersion,
    isDirectory: true
  )

  init(
    itemIdentifier: NSFileProviderItemIdentifier,
    parentItemIdentifier: NSFileProviderItemIdentifier,
    filename: String,
    contentType: UTType,
    documentSize: NSNumber?,
    contentModificationDate: Date?,
    itemVersion: NSFileProviderItemVersion,
    isDirectory: Bool
  ) {
    self.itemIdentifier = itemIdentifier
    self.parentItemIdentifier = parentItemIdentifier
    self.filename = filename
    self.contentType = contentType
    self.documentSize = documentSize
    self.contentModificationDate = contentModificationDate
    self.version = itemVersion
    // `.allowsReading` is the whole of it for a file. The root and a session
    // folder add `.allowsContentEnumerating`; nothing here ever adds a write
    // capability.
    self.capabilities =
      isDirectory ? [.allowsReading, .allowsContentEnumerating] : [.allowsReading]
    super.init()
  }

  /**
   A session folder; its name is the manifest label.

   The mirror writer sanitizes the title into one bounded, non-empty path
   component (`safeArtifactSessionName` in `src/lib/artifacts/artifact-mirror-manifest.ts`),
   which is exactly what `NSFileProviderItem.filename` requires and what Android's
   DocumentsProvider shows for the same folder — so it is taken as written here.
   */
  convenience init(session: ArtifactManifest.Session) {
    self.init(
      itemIdentifier: ArtifactItemIdentifier.encodeSession(session.id),
      parentItemIdentifier: .rootContainer,
      filename: session.title,
      contentType: .folder,
      documentSize: nil,
      contentModificationDate: nil,
      itemVersion: ArtifactItem.zeroVersion,
      isDirectory: true
    )
  }

  /**
   A mirrored file, typed from its manifest MIME type.

   `filename` is the safe single-component name the session resolved (see
   `ArtifactFileName`), never the raw manifest name, and the version fields
   carry the mirror file's own identity so the system can detect a rewrite.
   */
  convenience init(
    file: ArtifactManifest.File,
    sessionId: String,
    filename: String,
    contentModificationDate: Date?
  ) {
    self.init(
      itemIdentifier: ArtifactItemIdentifier.encodeFile(file.id, inSession: sessionId),
      parentItemIdentifier: ArtifactItemIdentifier.encodeSession(sessionId),
      filename: filename,
      contentType: UTType(mimeType: file.mime) ?? .data,
      documentSize: NSNumber(value: file.size),
      contentModificationDate: contentModificationDate,
      itemVersion: ArtifactItem.contentVersion(size: file.size, modified: contentModificationDate),
      isDirectory: false
    )
  }

  /** The zero version, what a folder (or a file with no readable stamp) carries. */
  static let zeroVersion = NSFileProviderItemVersion(
    contentVersion: Data(),
    metadataVersion: Data()
  )

  /**
   The content version of a mirrored file: its size and modification date.
   The mirror writer replaces a file wholesale, so both change with every
   rewrite; an equal pair means the bytes are unchanged. `contentVersion` is
   `Data` because that is what the framework compares. A file whose
   modification date cannot be read falls back to the zero version.
   */
  static func contentVersion(size: Int, modified: Date?) -> NSFileProviderItemVersion {
    guard let modified else {
      return zeroVersion
    }
    let content = Data("size:\(size) modified:\(modified.timeIntervalSince1970)".utf8)
    return NSFileProviderItemVersion(contentVersion: content, metadataVersion: content)
  }
}

/**
 Enumerates one container from the manifest.

 The mirror has no change log, so a change request reports the sync anchor as
 expired: the system discards the anchor and re-enumerates the container from
 scratch, which is exactly what the app's `signalEnumerator(for: .rootContainer)`
 asks for after a sync. An empty container is an empty enumeration, so a session
 with no artifacts is an empty folder in the Files app, never an error.
 */
final class ArtifactsEnumerator: NSObject, NSFileProviderEnumerator {
  private let mirror: ArtifactMirror
  private let container: ArtifactItemIdentifier

  init(container: ArtifactItemIdentifier, mirror: ArtifactMirror = ArtifactMirror.production()) {
    self.container = container
    self.mirror = mirror
    super.init()
  }

  func invalidate() {}

  func enumerateItems(
    for observer: NSFileProviderEnumerationObserver,
    startingAt page: NSFileProviderPage
  ) {
    observer.didEnumerate(mirror.items(in: container))
    observer.finishEnumerating(upTo: nil)
  }

  func enumerateChanges(
    for observer: NSFileProviderChangeObserver,
    from anchor: NSFileProviderSyncAnchor
  ) {
    // `syncAnchorExpired` is what tells the system to discard the anchor it
    // holds and re-enumerate; `pageExpired` only expires an enumeration page
    // and would leave the system asking for changes from the same anchor.
    observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
  }
}

/**
 Biometric App Lock terms for the Files-app location.

 The app process (`modules/artifacts-provider/ios/ArtifactsProviderModule.swift`)
 writes the keys declared by the shared `ArtifactLockTerms` into the shared app
 group defaults; this extension checks them before touching the mirror.
 Visibility is shared through the same suite because the Files app can query
 the extension process while the app is locked, terminated, or backgrounded
 past the lock interval.

 Fails closed: an unavailable suite or a lock switch the app has not yet
 written withholds the mirror, so an install that has never reported its
 settled terms cannot expose session titles or artifact bytes.
 */
enum ArtifactLockState {
  static func isWithheld(now: Date = Date()) -> Bool {
    guard
      let appGroupIdentifier = ArtifactMirror.appGroupIdentifier,
      let defaults = UserDefaults(suiteName: appGroupIdentifier)
    else {
      return true
    }
    // A failed clear fences the mirror regardless of the lock switch or
    // visibility until a complete snapshot replaces it.
    guard !defaults.bool(forKey: ArtifactLockTerms.clearFencedKey) else {
      return true
    }
    // An absent switch is unsettled, not disabled: withhold until the app has
    // pushed its settled terms.
    guard defaults.object(forKey: ArtifactLockTerms.lockEnabledKey) != nil else {
      return true
    }
    guard defaults.bool(forKey: ArtifactLockTerms.lockEnabledKey) else {
      return false
    }
    guard defaults.bool(forKey: ArtifactLockTerms.visibleKey) else {
      return true
    }
    // A background window is bounded by the lock interval, which is the
    // configured grace period after the app leaves the foreground. Both
    // timestamps must be present and consistent; a legacy wall-clock-only
    // window fails closed.
    if ArtifactLockTerms.hasBackgroundedWindow(in: defaults) {
      let backgroundedAtMs =
        (
          defaults.object(forKey: ArtifactLockTerms.backgroundedAtMsKey) as? NSNumber
        )?.doubleValue ?? .nan
      let backgroundedAtMonotonicMs = (
        defaults.object(forKey: ArtifactLockTerms.backgroundedAtMonotonicMsKey) as? NSNumber
      )?.doubleValue
      let backgroundedBootId = defaults.string(forKey: ArtifactLockTerms.backgroundedBootIdKey)
      return ArtifactLockTerms.isGracePeriodExpired(
        now: now,
        backgroundedAtMs: backgroundedAtMs,
        backgroundedAtMonotonicMs: backgroundedAtMonotonicMs,
        intervalMs: defaults.double(forKey: ArtifactLockTerms.lockIntervalMsKey),
        backgroundedBootId: backgroundedBootId
      )
    }
    // Without a background window, visibility only holds while the app process
    // is in the foreground. The flag can be left behind when that process ends
    // without a termination callback (a crash, force quit, or the system
    // reaping it while the Files app still browses). The app holds an exclusive
    // lock on this file only while foreground-visible, and the system releases
    // that lock when the app process ends, so a probe here detects a live
    // holder without relying on a termination hook having run.
    return !isVisibleLockHeld()
  }

  /**
   Whether the app process currently holds the foreground visibility lock.

   The extension probes with a shared lock so concurrent probes never exclude
   each other; only the app's exclusive hold makes the probe fail. The
   extension never creates the lock file: a missing container, missing file,
   or unreadable descriptor means no app process holds the lock, so the caller
   withholds the mirror.
   */
  private static func isVisibleLockHeld() -> Bool {
    guard
      let appGroupIdentifier = ArtifactMirror.appGroupIdentifier,
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupIdentifier
      )
    else {
      return false
    }
    let url = container.appendingPathComponent(
      ArtifactLockTerms.visibleLockFileName,
      isDirectory: false
    )
    let descriptor = open(url.path, O_RDONLY)
    guard descriptor >= 0 else {
      return false
    }
    defer { close(descriptor) }
    if flock(descriptor, LOCK_SH | LOCK_NB) == 0 {
      _ = flock(descriptor, LOCK_UN)
      return false
    }
    return errno == EWOULDBLOCK
  }
}

/**
 The item identifiers this extension hands out, and parses back.

 The root is the system's `.rootContainer`, a session is `session:<id>`, and a
 file is `file:<sessionId>/<fileId>`. The ids come from the manifest, so parsing
 never trusts them: a component that is not a plain path segment is rejected
 where it would become a file path or an item identifier.
 */
enum ArtifactItemIdentifier {
  case root
  case session(String)
  case file(sessionId: String, fileId: String)
  case unknown

  static let sessionPrefix = "session:"
  static let filePrefix = "file:"

  init(_ identifier: NSFileProviderItemIdentifier) {
    let raw = identifier.rawValue
    if identifier == .rootContainer {
      self = .root
      return
    }
    if raw.hasPrefix(Self.sessionPrefix) {
      let sessionId = String(raw.dropFirst(Self.sessionPrefix.count))
      self = ArtifactPath.isSafeComponent(sessionId) ? .session(sessionId) : .unknown
      return
    }
    if raw.hasPrefix(Self.filePrefix) {
      let rest = raw.dropFirst(Self.filePrefix.count)
      guard let separator = rest.firstIndex(of: "/") else {
        self = .unknown
        return
      }
      let sessionId = String(rest[rest.startIndex..<separator])
      let fileId = String(rest[rest.index(after: separator)...])
      if ArtifactPath.isSafePath(sessionId: sessionId, fileId: fileId) {
        self = .file(sessionId: sessionId, fileId: fileId)
      } else {
        self = .unknown
      }
      return
    }
    self = .unknown
  }

  static func encodeSession(_ sessionId: String) -> NSFileProviderItemIdentifier {
    NSFileProviderItemIdentifier(rawValue: sessionPrefix + sessionId)
  }

  static func encodeFile(
    _ fileId: String,
    inSession sessionId: String
  ) -> NSFileProviderItemIdentifier {
    NSFileProviderItemIdentifier(rawValue: filePrefix + sessionId + "/" + fileId)
  }
}

/** The production root and File Provider item adapter around the Foundation core. */
extension ArtifactMirror {
  static func productionRootURL() -> URL? {
    guard
      let appGroupIdentifier = Self.appGroupIdentifier,
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupIdentifier
      )
    else {
      return nil
    }
    return container.appendingPathComponent(directoryName, isDirectory: true)
  }

  static func production() -> ArtifactMirror {
    ArtifactMirror(
      rootURL: { Self.productionRootURL() },
      isWithheld: { ArtifactLockState.isWithheld(now: $0) }
    )
  }

  /** What one enumerated container holds, in the manifest's own order. */
  func items(in container: ArtifactItemIdentifier) -> [ArtifactItem] {
    switch container {
    case .root:
      return sessions().map { ArtifactItem(session: $0) }
    case .session(let sessionId):
      return sessionItems(sessionId: sessionId).map { resolved in
        ArtifactItem(
          file: resolved.file,
          sessionId: sessionId,
          filename: resolved.filename,
          contentModificationDate: resolved.metadata?.modified
        )
      }
    case .file, .unknown:
      return []
    }
  }
}
