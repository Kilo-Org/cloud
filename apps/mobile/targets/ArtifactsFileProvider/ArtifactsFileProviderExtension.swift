import Darwin
import Dispatch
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
typealias ArtifactFileAttributes = (size: Int?, modified: Date?)

final class ArtifactsFileProviderExtension: NSObject, NSFileProviderReplicatedExtension {
  private let mirror = ArtifactMirror()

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
    StagedCopyReaper.shared.reset()
    try? FileManager.default.removeItem(at: Self.stagingRoot)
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
      guard let session = mirror.sessionItem(id: sessionId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      completionHandler(ArtifactItem(session: session), nil)
    case .file(let sessionId, let fileId):
      guard let lookup = mirror.fileItem(sessionId: sessionId, fileId: fileId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      completionHandler(
        ArtifactItem(
          file: lookup.file,
          sessionId: sessionId,
          filename: lookup.filename,
          contentModificationDate: lookup.attributes?.modified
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
      let lookup = mirror.fetchItem(sessionId: sessionId, fileId: fileId),
      let source = lookup.source,
      FileManager.default.fileExists(atPath: source.path)
    else {
      completionHandler(nil, nil, NSFileProviderError(.noSuchItem))
      return progress
    }
    let item = ArtifactItem(
      file: lookup.file,
      sessionId: sessionId,
      filename: lookup.filename,
      contentModificationDate: lookup.attributes?.modified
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
    // Manifest-derived data must never reach the path API unsanitized: a name
    // that is not one plain component would trap here (or, without this
    // guard, resolve outside the per-fetch directory). The caller resolves
    // names through `ArtifactFileName`, so this is a last-resort fallback
    // that keeps the copy inside the staging directory.
    let stagedName = ArtifactFileName.resolve(filename)
    let root = Self.stagingRoot
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    StagedCopyReaper.shared.requestReap(in: root)
    let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    StagedCopyReaper.shared.markActive(directory)
    defer { StagedCopyReaper.shared.unmarkActive(directory) }
    let destination = directory.appendingPathComponent(stagedName, isDirectory: false)
    try FileManager.default.copyItem(at: source, to: destination)
    return destination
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

}

/**
 Removes staged copies the system never took, off the fetch path.

 `fetchContents` requests a reap on every fetch, but the directory scan runs on
 a background queue and is throttled: at most once per `reapInterval`, sooner
 after a failed cleanup, and never while a previously scheduled scan is still
 running. A scan skips directories an in-flight staging call still owns and
 keeps `stagedCopyLifetime` as the minimum age before removal. `reset` drops the
 throttle state and invalidates an older in-flight scan when the extension tears
 down.
 */
final class StagedCopyReaper: @unchecked Sendable {
  static let shared = StagedCopyReaper()
  static let stagedCopyLifetime: TimeInterval = 15 * 60
  static let reapInterval: TimeInterval = 60
  static let retryInterval: TimeInterval = 5

  private let lock = NSLock()
  private let queue = DispatchQueue(
    label: "com.kilocode.artifacts-file-provider.staging-reaper",
    qos: .utility
  )
  private var lastAttempt: Date?
  private var scheduled = false
  private var retryNeeded = false
  private var generation: UInt64 = 0
  private var activeDirectories: Set<URL> = []

  func markActive(_ directory: URL) {
    let key = directory.standardizedFileURL
    lock.lock()
    activeDirectories.insert(key)
    lock.unlock()
  }

  func unmarkActive(_ directory: URL) {
    let key = directory.standardizedFileURL
    lock.lock()
    activeDirectories.remove(key)
    lock.unlock()
  }

  func requestReap(in root: URL, now: Date = Date()) {
    lock.lock()
    if scheduled {
      lock.unlock()
      return
    }
    let interval = retryNeeded ? Self.retryInterval : Self.reapInterval
    if let lastAttempt, now.timeIntervalSince(lastAttempt) >= 0,
      now.timeIntervalSince(lastAttempt) < interval
    {
      lock.unlock()
      return
    }
    lastAttempt = now
    scheduled = true
    let generation = self.generation
    lock.unlock()
    queue.async { [weak self] in
      guard let self else {
        return
      }
      let failed = self.reap(root: root, generation: generation)
      self.lock.lock()
      if self.generation == generation {
        self.scheduled = false
        self.retryNeeded = failed
        if failed {
          self.lastAttempt = Date()
        }
      }
      self.lock.unlock()
    }
  }

  private func reap(root: URL, generation: UInt64) -> Bool {
    let manager = FileManager.default
    guard manager.fileExists(atPath: root.path) else {
      return false
    }
    let entries: [URL]
    do {
      entries = try manager.contentsOfDirectory(
        at: root,
        includingPropertiesForKeys: [.creationDateKey]
      )
    } catch {
      return true
    }
    let cutoff = Date().addingTimeInterval(-Self.stagedCopyLifetime)
    var failed = false
    for entry in entries {
      let created =
        (try? entry.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date()
      if created < cutoff {
        let standardized = entry.standardizedFileURL
        lock.lock()
        let active = activeDirectories.contains(standardized)
        let staleGeneration = self.generation != generation
        lock.unlock()
        if active || staleGeneration {
          continue
        }
        do {
          try manager.removeItem(at: entry)
        } catch {
          failed = true
        }
      }
    }
    return failed
  }

  func reset() {
    lock.lock()
    generation &+= 1
    lastAttempt = nil
    scheduled = false
    retryNeeded = false
    activeDirectories.removeAll()
    lock.unlock()
  }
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

  init(container: ArtifactItemIdentifier, mirror: ArtifactMirror = ArtifactMirror()) {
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
 writes these keys into the shared app group defaults; this extension checks
 them before touching the mirror. Visibility is shared through the same suite
 because the Files app can query the extension process while the app is locked,
 terminated, or backgrounded past the lock interval.

 Fails closed: an unavailable suite or a lock switch the app has not yet
 written withholds the mirror, so an install that has never reported its
 settled terms cannot expose session titles or artifact bytes.
 */
enum ArtifactLockState {
  static let lockEnabledKey = "artifactsLockEnabled"
  static let lockIntervalMsKey = "artifactsLockIntervalMs"
  static let backgroundedAtMsKey = "artifactsBackgroundedAtMs"
  static let visibleKey = "artifactsVisible"
  static let visibleLockFileName = "artifacts-provider-visible.lock"

  static func isWithheld(now: Date = Date()) -> Bool {
    guard
      let appGroupIdentifier = ArtifactMirror.appGroupIdentifier,
      let defaults = UserDefaults(suiteName: appGroupIdentifier)
    else {
      return true
    }
    // An absent switch is unsettled, not disabled: withhold until the app has
    // pushed its settled terms.
    guard defaults.object(forKey: lockEnabledKey) != nil else {
      return true
    }
    guard defaults.bool(forKey: lockEnabledKey) else {
      return false
    }
    guard defaults.bool(forKey: visibleKey) else {
      return true
    }
    // A background window is bounded by the lock interval, which is the
    // configured grace period after the app leaves the foreground.
    if defaults.object(forKey: backgroundedAtMsKey) != nil {
      let backgroundedAt = defaults.double(forKey: backgroundedAtMsKey)
      let intervalMs = max(0, defaults.double(forKey: lockIntervalMsKey))
      let elapsed = now.timeIntervalSince1970 * 1000 - backgroundedAt
      return elapsed < 0 || elapsed >= intervalMs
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
    let url = container.appendingPathComponent(visibleLockFileName, isDirectory: false)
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
 The mirror the app writes, read through the shared app group.

 Layout and keys mirror `src/lib/artifacts/artifact-mirror.ts` and
 `artifact-mirror-manifest.ts`: `artifacts/manifest.json` plus
 `artifacts/sessions/<sessionId>/<fileId>`. Move the three together.

 A reference type because the decoded index outlives one lookup: every lookup
 funnels through `manifest()`, and the system asks for one item at a time, so a
 session folder with N files would otherwise read and decode the whole index up
 to N times on the extension's main thread. The decode is memoized against the
 index file's own modification date and size, which change with every rewrite.

 Reading the shared app group is the capability iOS has and Android does not:
 Android has no app group. Android's counterpart,
 `ArtifactsDocumentsProvider.kt` (`modules/artifacts-provider`), serves the same
 index in-process from `filesDir` and memoizes the same decode on the same
 modification-date-and-size stamp, so one browse costs one parse on either
 platform.
 */
final class ArtifactMirror: @unchecked Sendable {
  /** App group shared with the app, read from the extension's Info.plist. */
  static let appGroupIdentifier: String? = {
    guard
      let extensionInfo = Bundle.main.infoDictionary?["NSExtension"] as? [String: Any],
      let identifier = extensionInfo["NSExtensionFileProviderDocumentGroup"] as? String,
      !identifier.isEmpty
    else {
      return nil
    }
    return identifier
  }()
  static let directoryName = "artifacts"
  static let sessionsDirectoryName = "sessions"
  static let manifestFileName = "manifest.json"
  static let supportedManifestVersion = 1

  /**
   The identity of the manifest file a cache entry was read from.

   The app rewrites the index wholesale (`.part` + rename), so the modification
   date and size together change whenever the content does: an equal stamp means
   the cached decode is still the file on disk.
   */
  private struct ManifestStamp: Equatable {
    let modified: Date?
    let size: Int?
  }

  /**
   The most sessions whose resolved filenames are kept at once. Bounded so a
   long-lived extension cannot retain names for every session it has ever
   listed; the least recently used session is evicted first.
   */
  static let maxCachedSessions = 64
  /** How long a resolved session filename set stays valid. */
  static let filenameCacheTTL: TimeInterval = 5 * 60

  /** One session's ordered filenames and the file-id dictionary beside them. */
  private struct ResolvedFilenames {
    let ordered: [String]
    let byId: [String: String]
  }

  private struct FilenameCacheEntry {
    let stamp: ManifestStamp
    let filenames: ResolvedFilenames
    let createdAt: Date
  }

  /** The session and file dictionaries built once for one manifest decode. */
  private struct ManifestIndexes {
    let sessionsById: [String: ArtifactManifest.Session]
    let filesBySessionId: [String: [String: ArtifactManifest.File]]

    init(manifest: ArtifactManifest) {
      var sessions: [String: ArtifactManifest.Session] = [:]
      var files: [String: [String: ArtifactManifest.File]] = [:]
      for session in manifest.sessions {
        guard sessions[session.id] == nil else {
          continue
        }
        sessions[session.id] = session
        var byId: [String: ArtifactManifest.File] = [:]
        for file in session.files where byId[file.id] == nil {
          byId[file.id] = file
        }
        files[session.id] = byId
      }
      self.sessionsById = sessions
      self.filesBySessionId = files
    }
  }

  /**
   One immutable manifest decode and its indexes.

   A lookup takes one snapshot and resolves session, file and filenames from
   it, so a rewrite between two steps can never mix entries from two manifests.
   The dictionaries preserve first-match behavior for duplicate session and
   file ids. `generation` identifies the published snapshot; nil marks an
   uncached read that must not seed any cache.
   */
  private struct ManifestSnapshot {
    let manifest: ArtifactManifest
    let stamp: ManifestStamp?
    let generation: UInt64?
    let createdAt: Date
    let indexes: ManifestIndexes

    init(
      manifest: ArtifactManifest,
      stamp: ManifestStamp?,
      generation: UInt64?,
      createdAt: Date,
      indexes: ManifestIndexes
    ) {
      self.manifest = manifest
      self.stamp = stamp
      self.generation = generation
      self.createdAt = createdAt
      self.indexes = indexes
    }

    init(manifest: ArtifactManifest, stamp: ManifestStamp?, generation: UInt64?, createdAt: Date) {
      self.init(
        manifest: manifest,
        stamp: stamp,
        generation: generation,
        createdAt: createdAt,
        indexes: ManifestIndexes(manifest: manifest)
      )
    }

    func withGeneration(_ generation: UInt64) -> ManifestSnapshot {
      ManifestSnapshot(
        manifest: manifest,
        stamp: stamp,
        generation: generation,
        createdAt: createdAt,
        indexes: indexes
      )
    }

    func sessionMatching(id: String) -> ArtifactManifest.Session? {
      indexes.sessionsById[id]
    }

    func fileMatching(sessionId: String, fileId: String) -> ArtifactManifest.File? {
      indexes.filesBySessionId[sessionId]?[fileId]
    }
  }

  /** How long one decoded snapshot may be served before its file is reread. */
  static let snapshotCacheTTL: TimeInterval = 5 * 60

  private let lock = NSLock()
  private var cachedSnapshot: ManifestSnapshot?
  /** Incremented on every publication, invalidation and cache clear. */
  private var cacheGeneration: UInt64 = 0
  private var filenameCache: [String: FilenameCacheEntry] = [:]
  private var filenameCacheOrder: [String] = []

  /**
   The manifest, or nil when there is none (signed out, or a first run that has
   not mirrored yet). An unreadable or unknown-version index reads as absent:
   the mirror is derived data, so a reader shows nothing rather than failing.

   The lock-state probe, file stamp, disk read, decode and index construction
   all run outside the mirror lock; only the cache check and publication are
   synchronized. A snapshot is published only when the generation captured
   before the read is still current, the file identity is unchanged across the
   read, and the lock state is still readable, so invalidation, lock withholding
   or a concurrent rewrite cannot be overwritten by an older read.
   */
  private func loadSnapshot() -> ManifestSnapshot? {
    if ArtifactLockState.isWithheld() {
      clearCache()
      return nil
    }
    guard let url = Self.manifestURL() else {
      clearCache()
      return nil
    }
    guard let stamp = Self.stamp(of: url) else {
      clearCache()
      return nil
    }
    let now = Date()
    lock.lock()
    if let cached = cachedSnapshot, cached.stamp == stamp,
      now.timeIntervalSince(cached.createdAt) >= 0,
      now.timeIntervalSince(cached.createdAt) < Self.snapshotCacheTTL
    {
      let result = cached
      lock.unlock()
      return result
    }
    let startGeneration = cacheGeneration
    lock.unlock()
    return readSnapshot(url: url, startGeneration: startGeneration, now: now)
  }

  private func readSnapshot(
    url: URL,
    startGeneration: UInt64,
    now: Date
  ) -> ManifestSnapshot? {
    var decoded: (manifest: ArtifactManifest, stamp: ManifestStamp)?
    for _ in 0..<2 {
      guard let before = Self.stamp(of: url) else {
        clearCache()
        return nil
      }
      guard let data = try? Data(contentsOf: url) else {
        clearCache()
        return nil
      }
      let after = Self.stamp(of: url)
      guard let after, after == before else {
        continue
      }
      guard let manifest = try? JSONDecoder().decode(ArtifactManifest.self, from: data),
        manifest.version == Self.supportedManifestVersion
      else {
        clearCache()
        return nil
      }
      decoded = (manifest, after)
      break
    }
    guard let decoded else {
      clearCache()
      return nil
    }
    if ArtifactLockState.isWithheld() {
      clearCache()
      return nil
    }
    let indexes = ManifestIndexes(manifest: decoded.manifest)
    let pending = ManifestSnapshot(
      manifest: decoded.manifest,
      stamp: decoded.stamp,
      generation: nil,
      createdAt: now,
      indexes: indexes
    )
    lock.lock()
    if cacheGeneration == startGeneration {
      cacheGeneration &+= 1
      let published = pending.withGeneration(cacheGeneration)
      cachedSnapshot = published
      clearFilenameCacheLocked()
      lock.unlock()
      return published
    }
    let current = cachedSnapshot
    lock.unlock()
    // A newer snapshot or an invalidation won the race; never overwrite it.
    if let current, current.stamp == decoded.stamp,
      now.timeIntervalSince(current.createdAt) >= 0,
      now.timeIntervalSince(current.createdAt) < Self.snapshotCacheTTL
    {
      return current
    }
    return pending
  }

  private func clearCache() {
    lock.lock()
    cacheGeneration &+= 1
    cachedSnapshot = nil
    clearFilenameCacheLocked()
    lock.unlock()
  }

  /**
   Drop every memoized decode and resolved filename set. Called from the
   extension's teardown and whenever the underlying manifest stops being
   readable.
   */
  func invalidateCache() {
    clearCache()
  }

  func manifest() -> ArtifactManifest? {
    loadSnapshot()?.manifest
  }

  private func clearFilenameCacheLocked() {
    filenameCache.removeAll()
    filenameCacheOrder.removeAll()
  }

  private func touchFilenameCacheLocked(_ sessionId: String) {
    if let index = filenameCacheOrder.firstIndex(of: sessionId) {
      filenameCacheOrder.remove(at: index)
    }
    filenameCacheOrder.append(sessionId)
  }

  private func storeFilenameCacheLocked(
    sessionId: String,
    stamp: ManifestStamp,
    filenames: ResolvedFilenames,
    now: Date
  ) {
    filenameCache[sessionId] = FilenameCacheEntry(
      stamp: stamp,
      filenames: filenames,
      createdAt: now
    )
    touchFilenameCacheLocked(sessionId)
    while filenameCache.count > Self.maxCachedSessions, let oldest = filenameCacheOrder.first {
      filenameCacheOrder.removeFirst()
      filenameCache.removeValue(forKey: oldest)
    }
  }

  private static func computeResolvedFilenames(files: [ArtifactManifest.File]) -> ResolvedFilenames {
    var taken = Set<String>()
    var ordered: [String] = []
    ordered.reserveCapacity(files.count)
    var byId: [String: String] = [:]
    for file in files {
      let name = ArtifactFileName.unique(
        ArtifactFileName.resolve(file.name),
        taken: &taken
      )
      ordered.append(name)
      byId[file.id] = name
    }
    return ResolvedFilenames(ordered: ordered, byId: byId)
  }

  /**
   One session's resolved filenames in manifest order, cached against the
   manifest stamp that produced them.

   Both the cache hit and the store validate that the snapshot generation the
   names were derived from is still the current published snapshot, so a lock
   withholding, explicit invalidation, or manifest replacement racing the
   computation can never publish stale names. The hit path is checked under
   the lock and touched for LRU order; a miss computes outside the lock.
   */
  private func resolvedFilenames(
    for session: ArtifactManifest.Session,
    sessionId: String,
    snapshot: ManifestSnapshot,
    now: Date = Date()
  ) -> ResolvedFilenames {
    guard let stamp = snapshot.stamp, let generation = snapshot.generation else {
      return Self.computeResolvedFilenames(files: session.files)
    }
    lock.lock()
    if cachedSnapshot?.generation == generation, cachedSnapshot?.stamp == stamp,
      let entry = filenameCache[sessionId], entry.stamp == stamp
    {
      let elapsed = now.timeIntervalSince(entry.createdAt)
      if elapsed >= 0 && elapsed < Self.filenameCacheTTL {
        touchFilenameCacheLocked(sessionId)
        lock.unlock()
        return entry.filenames
      }
      filenameCache.removeValue(forKey: sessionId)
      filenameCacheOrder.removeAll { $0 == sessionId }
    }
    lock.unlock()

    let resolved = Self.computeResolvedFilenames(files: session.files)
    lock.lock()
    defer { lock.unlock() }
    if cachedSnapshot?.generation == generation, cachedSnapshot?.stamp == stamp {
      storeFilenameCacheLocked(
        sessionId: sessionId,
        stamp: stamp,
        filenames: resolved,
        now: now
      )
    }
    return resolved
  }

  /**
   The safe, single-component filename for one manifest entry, using the
   session's cached resolution so per-item lookups stay O(1) after the first
   enumeration of a session.
   */
  func resolvedFilename(for file: ArtifactManifest.File, inSession sessionId: String) -> String {
    guard let snapshot = loadSnapshot(),
      let session = snapshot.sessionMatching(id: sessionId)
    else {
      return ArtifactFileName.resolve(file.name)
    }
    let filenames = resolvedFilenames(
      for: session,
      sessionId: sessionId,
      snapshot: snapshot
    )
    return filenames.byId[file.id] ?? ArtifactFileName.resolve(file.name)
  }

  func session(id: String) -> ArtifactManifest.Session? {
    loadSnapshot()?.sessionMatching(id: id)
  }

  func sessionItem(id: String) -> ArtifactManifest.Session? {
    loadSnapshot()?.sessionMatching(id: id)
  }

  func file(sessionId: String, fileId: String) -> ArtifactManifest.File? {
    loadSnapshot()?.fileMatching(sessionId: sessionId, fileId: fileId)
  }

  /**
   One item's file, resolved filename and attributes from a single manifest
   snapshot, so a rewrite between steps cannot pair metadata from one index
   with a filename from another.
   */
  func fileItem(
    sessionId: String,
    fileId: String
  ) -> (file: ArtifactManifest.File, filename: String, attributes: ArtifactFileAttributes?)? {
    guard let snapshot = loadSnapshot(),
      let session = snapshot.sessionMatching(id: sessionId),
      let file = snapshot.fileMatching(sessionId: sessionId, fileId: fileId)
    else {
      return nil
    }
    let filenames = resolvedFilenames(for: session, sessionId: sessionId, snapshot: snapshot)
    let filename = filenames.byId[file.id] ?? ArtifactFileName.resolve(file.name)
    let attributes = fileURL(sessionId: sessionId, fileId: fileId).flatMap {
      Self.attributes(at: $0)
    }
    return (file: file, filename: filename, attributes: attributes)
  }

  /**
   Everything `fetchContents` needs from one snapshot: the entry, its resolved
   filename, the source URL and the file attributes.
   */
  func fetchItem(
    sessionId: String,
    fileId: String
  ) -> (
    file: ArtifactManifest.File,
    filename: String,
    source: URL?,
    attributes: ArtifactFileAttributes?
  )? {
    guard let snapshot = loadSnapshot(),
      let session = snapshot.sessionMatching(id: sessionId),
      let file = snapshot.fileMatching(sessionId: sessionId, fileId: fileId)
    else {
      return nil
    }
    let filenames = resolvedFilenames(for: session, sessionId: sessionId, snapshot: snapshot)
    let filename = filenames.byId[file.id] ?? ArtifactFileName.resolve(file.name)
    let source = fileURL(sessionId: sessionId, fileId: fileId)
    let attributes = source.flatMap { Self.attributes(at: $0) }
    return (file: file, filename: filename, source: source, attributes: attributes)
  }

  /** The bytes a manifest entry addresses, or nil when they are not on disk. */
  func fileURL(sessionId: String, fileId: String) -> URL? {
    guard ArtifactPath.isSafePath(sessionId: sessionId, fileId: fileId),
      let root = Self.rootURL()
    else {
      return nil
    }
    var url = root
      .appendingPathComponent(Self.sessionsDirectoryName, isDirectory: true)
      .appendingPathComponent(sessionId, isDirectory: true)
    for segment in fileId.split(separator: "/") {
      url.appendPathComponent(String(segment), isDirectory: false)
    }
    return url
  }

  /** What one enumerated container holds, in the manifest's own order. */
  func items(in container: ArtifactItemIdentifier) -> [ArtifactItem] {
    switch container {
    case .root:
      guard let snapshot = loadSnapshot() else {
        return []
      }
      return snapshot.manifest.sessions.map { ArtifactItem(session: $0) }
    case .session(let sessionId):
      guard let snapshot = loadSnapshot(),
        let session = snapshot.sessionMatching(id: sessionId)
      else {
        return []
      }
      // Names are resolved once per session snapshot, so the item the
      // enumeration hands out and the URL `fetchContents` stages agree on one
      // safe filename per entry without re-sanitizing every entry per lookup.
      let filenames = resolvedFilenames(
        for: session,
        sessionId: sessionId,
        snapshot: snapshot
      )
      let root = Self.rootURL()
      let sessionDirectory = root.flatMap { root -> URL? in
        guard ArtifactPath.isSafeComponent(sessionId) else {
          return nil
        }
        return root
          .appendingPathComponent(Self.sessionsDirectoryName, isDirectory: true)
          .appendingPathComponent(sessionId, isDirectory: true)
      }
      let attributes = Self.bulkAttributes(
        sessionId: sessionId,
        files: session.files,
        sessionDirectory: sessionDirectory
      )
      return session.files.enumerated().map { index, file in
        let modified: Date? = attributes[file.id]?.modified
        return ArtifactItem(
          file: file,
          sessionId: sessionId,
          filename: filenames.ordered[index],
          contentModificationDate: modified
        )
      }
    case .file, .unknown:
      return []
    }
  }

  /**
   Batch one session's directory metadata by the parent directory each entry
   needs, listing each directory once with prefetched attributes. Safe paths
   are checked before any URL is built; a missing entry or a failed listing
   falls back to the per-file lookup so existing timestamps and nil behavior
   stay identical.
   */
  private static func bulkAttributes(
    sessionId: String,
    files: [ArtifactManifest.File],
    sessionDirectory: URL?
  ) -> [String: ArtifactFileAttributes] {
    var result: [String: ArtifactFileAttributes] = [:]
    guard let sessionDirectory else {
      return result
    }
    struct Pending {
      let fileId: String
      let url: URL
    }
    var seen = Set<String>()
    var byParent: [URL: [Pending]] = [:]
    for file in files where seen.insert(file.id).inserted {
      guard ArtifactPath.isSafePath(sessionId: sessionId, fileId: file.id) else {
        continue
      }
      var url = sessionDirectory
      for segment in file.id.split(separator: "/") {
        url.appendPathComponent(String(segment), isDirectory: false)
      }
      byParent[url.deletingLastPathComponent(), default: []].append(
        Pending(fileId: file.id, url: url)
      )
    }
    let manager = FileManager.default
    let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey]
    for (parent, pendingFiles) in byParent {
      var listed: [URL: ArtifactFileAttributes] = [:]
      var entriesByURL: [URL: URL] = [:]
      do {
        let entries = try manager.contentsOfDirectory(
          at: parent,
          includingPropertiesForKeys: Array(keys),
          options: []
        )
        for entry in entries {
          let standardized = entry.standardizedFileURL
          entriesByURL[standardized] = entry
          if let values = try? entry.resourceValues(forKeys: keys) {
            listed[standardized] = (values.fileSize, values.contentModificationDate)
          }
        }
      } catch {
        for pending in pendingFiles {
          if let attributes = Self.attributes(at: pending.url) {
            result[pending.fileId] = attributes
          }
        }
        continue
      }
      for pending in pendingFiles {
        let standardized = pending.url.standardizedFileURL
        if let attributes = listed[standardized] {
          result[pending.fileId] = attributes
        } else if let entry = entriesByURL[standardized],
          let values = try? entry.resourceValues(forKeys: keys)
        {
          result[pending.fileId] = (values.fileSize, values.contentModificationDate)
        } else if let attributes = Self.attributes(at: pending.url) {
          result[pending.fileId] = attributes
        }
      }
    }
    return result
  }

  /**
   The mirror file's size and modification date, or nil when the file is not
   on disk or its attributes cannot be read. The version fields and the
   Files-app timestamp both come from this.
   */
  func fileAttributes(sessionId: String, fileId: String) -> ArtifactFileAttributes? {
    guard let url = fileURL(sessionId: sessionId, fileId: fileId) else {
      return nil
    }
    return Self.attributes(at: url)
  }

  private static func attributes(at url: URL) -> ArtifactFileAttributes? {
    guard
      let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
    else {
      return nil
    }
    return (values.fileSize, values.contentModificationDate)
  }

  private static func rootURL() -> URL? {
    guard
      let appGroupIdentifier = appGroupIdentifier,
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupIdentifier
      )
    else {
      return nil
    }
    return container.appendingPathComponent(directoryName, isDirectory: true)
  }

  private static func manifestURL() -> URL? {
    rootURL()?.appendingPathComponent(manifestFileName, isDirectory: false)
  }

  /**
   The stamp of the manifest file, or nil when it cannot be read — including
   when it is not there, which is the signed-out and first-run case.
   */
  private static func stamp(of url: URL) -> ManifestStamp? {
    guard
      let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
    else {
      return nil
    }
    return ManifestStamp(modified: values.contentModificationDate, size: values.fileSize)
  }
}

/** The manifest `artifact-mirror-manifest.ts` writes. Unknown keys are ignored. */
struct ArtifactManifest: Decodable {
  struct File: Decodable {
    let id: String
    let name: String
    let mime: String
    let size: Int
  }

  struct Session: Decodable {
    let id: String
    let title: String
    let files: [File]
  }

  let version: Int
  let sessions: [Session]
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

/** Manifest ids become path components, so they are validated before either use. */
enum ArtifactPath {
  /** A session id is one folder name, never a path. */
  static func isSafeComponent(_ segment: String) -> Bool {
    !segment.isEmpty && segment != "." && segment != ".."
      && !segment.contains("/") && !segment.contains("\0")
  }

  /** A file id is one or more plain segments below the session folder. */
  static func isSafePath(sessionId: String, fileId: String) -> Bool {
    guard isSafeComponent(sessionId) else {
      return false
    }
    let segments = fileId.split(separator: "/", omittingEmptySubsequences: false)
    return !segments.isEmpty && segments.allSatisfy { isSafeComponent(String($0)) }
  }
}

/**
 Manifest file names become item filenames and staging path components. The
 manifest writer (`safeArtifactDisplayName` + `uniqueArtifactDisplayNames`)
 already produces the canonical, sanitized, unique display name that Android
 shows, so a valid single-component name is used verbatim here instead of
 duplicating the writer's sanitizer. A stale or malformed index entry still
 resolves to a deterministic safe component, and stale duplicates in one
 session still get a bounded counter suffix so no two items share a filename.
 */
enum ArtifactFileName {
  /** The longest display name this extension hands out, in UTF-8 bytes. */
  static let maxBytes = 200
  /** Safe single-component name used when a manifest name is unusable. */
  static let fallbackName = "artifact.bin"

  /**
   Whether a manifest-provided name is already a valid single filename
   component: non-empty, not `.` or `..`, one name that is not only whitespace,
   contains no path separators or NUL, carries none of the unnameable scalars a
   browser cannot paint, and fits within `maxBytes`.
   */
  static func isValid(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".."
      && !name.unicodeScalars.contains("/")
      && !name.unicodeScalars.contains("\\")
      && !name.unicodeScalars.contains("\0")
      && !name.unicodeScalars.contains(where: { Self.isUnnameable($0) })
      && name.unicodeScalars.contains(where: { !$0.properties.isWhitespace })
      && name.utf8.count <= maxBytes
  }

  /** The manifest name when valid, otherwise the safe fallback component. */
  static func resolve(_ name: String) -> String {
    isValid(name) ? name : fallbackName
  }

  /**
   The first of `name` or a counter-suffixed variant that is not in `taken`
   yet, inserting the winner. A stale manifest can carry duplicate names, and
   every unusable name resolves to the same fallback, so the resolver runs this
   over one session's entries to keep `NSFileProviderItem` filenames distinct in
   a parent. A suffix goes before the extension and is budgeted against
   `maxBytes` so a colliding name never grows past the bound.
   */
  static func unique(_ name: String, taken: inout Set<String>) -> String {
    if taken.insert(name).inserted {
      return name
    }
    let parts: (stem: String, extension_: String)
    if let start = name.lastIndex(of: "."), start != name.startIndex,
      start < name.index(before: name.endIndex)
    {
      parts = (String(name[..<start]), String(name[start...]))
    } else {
      parts = (name, "")
    }
    let boundedExtension = truncated(parts.extension_, toBytes: maxBytes / 2)
    for index in 2...(taken.count + 2) {
      let suffix = " (\(index))"
      let stemBudget = max(
        0,
        maxBytes - boundedExtension.utf8.count - suffix.utf8.count
      )
      let candidate = "\(truncated(parts.stem, toBytes: stemBudget))\(suffix)\(boundedExtension)"
      if taken.insert(candidate).inserted {
        return candidate
      }
    }
    return name
  }

  /**
   The scalars a file browser cannot paint safely or at all: C0, DEL and C1
   controls, soft hyphen, zero width space, and the Unicode bidi formatting
   characters. Mirrors the mirror writer's `isUnnameableCodePoint`; joiners stay
   because they shape the letters of a name written in an RTL script.
   */
  private static func isUnnameable(_ scalar: Unicode.Scalar) -> Bool {
    let value = scalar.value
    return value <= 31
      || value == 127
      || (128...159).contains(value)
      || value == 173
      || value == 1564
      || value == 8203
      || value == 8206
      || value == 8207
      || (8234...8238).contains(value)
      || (8294...8297).contains(value)
  }

  /** Trim a string to at most `limit` UTF-8 bytes without splitting a character. */
  private static func truncated(_ name: String, toBytes limit: Int) -> String {
    guard name.utf8.count > limit else {
      return name
    }
    var result = ""
    var used = 0
    for character in name {
      let bytes = character.utf8.count
      if used + bytes > limit {
        break
      }
      result.append(character)
      used += bytes
    }
    return result
  }
}
