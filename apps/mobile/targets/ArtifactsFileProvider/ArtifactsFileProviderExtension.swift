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
      guard let session = mirror.session(id: sessionId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      completionHandler(ArtifactItem(session: session), nil)
    case .file(let sessionId, let fileId):
      guard let file = mirror.file(sessionId: sessionId, fileId: fileId) else {
        completionHandler(nil, NSFileProviderError(.noSuchItem))
        return progress
      }
      let modified = mirror.fileAttributes(sessionId: sessionId, fileId: fileId)?.modified
      completionHandler(
        ArtifactItem(
          file: file,
          sessionId: sessionId,
          filename: resolvedFilename(file: file, sessionId: sessionId),
          contentModificationDate: modified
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
      let file = mirror.file(sessionId: sessionId, fileId: fileId),
      let source = mirror.fileURL(sessionId: sessionId, fileId: fileId),
      FileManager.default.fileExists(atPath: source.path)
    else {
      completionHandler(nil, nil, NSFileProviderError(.noSuchItem))
      return progress
    }
    let attributes = mirror.fileAttributes(sessionId: sessionId, fileId: fileId)
    let modified = attributes?.modified
    let item = ArtifactItem(
      file: file,
      sessionId: sessionId,
      filename: resolvedFilename(file: file, sessionId: sessionId),
      contentModificationDate: modified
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

  /**
   The safe, single-component filename this extension hands out for a manifest
   entry: sanitized, then deduplicated against the rest of the session's
   entries in the manifest's own order, exactly as enumeration resolves them,
   so the item's filename and the staged URL agree. The mirror resolves the
   whole session once per manifest stamp and serves both enumeration and
   per-item lookups from that cache.
   */
  private func resolvedFilename(file: ArtifactManifest.File, sessionId: String) -> String {
    mirror.resolvedFilename(for: file, inSession: sessionId)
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
    let stagedName = ArtifactPath.isSafeComponent(filename)
      ? filename
      : ArtifactFileName.sanitize(id: UUID().uuidString, name: "", mime: "")
    let root = Self.stagingRoot
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    reapStagedCopies(in: root)
    let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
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

  /**
   How long a staged copy may wait before the reaper removes it.

   The system takes a returned URL within moments of the completion handler, so
   this only bounds a copy the system never took, measured from the moment it
   was staged.
   */
  private static let stagedCopyLifetime: TimeInterval = 15 * 60

  /**
   Delete the staged copies the system has long since taken. Creation date is
   what ages a staging directory, so moving a copy out — which the system does
   when it takes one — cannot keep the directory alive.
   */
  private static func reapStagedCopies(in root: URL) {
    let manager = FileManager.default
    let cutoff = Date().addingTimeInterval(-Self.stagedCopyLifetime)
    let entries =
      (try? manager.contentsOfDirectory(
        at: root,
        includingPropertiesForKeys: [.creationDateKey]
      )) ?? []
    for entry in entries {
      let created =
        (try? entry.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date()
      if created < cutoff {
        try? manager.removeItem(at: entry)
      }
    }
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

  private let lock = NSLock()
  private var cachedManifest: ArtifactManifest?
  private var cachedStamp: ManifestStamp?
  private var filenameCache: [String: FilenameCacheEntry] = [:]
  private var filenameCacheOrder: [String] = []

  /**
   The manifest, or nil when there is none (signed out, or a first run that has
   not mirrored yet). An unreadable or unknown-version index reads as absent:
   the mirror is derived data, so a reader shows nothing rather than failing.

   The decoded index is memoized on the stamp of the file it was read from. A
   cache hit needs a stamp of its own, so an absent file — which has none — can
   never compare equal to the stamp a decode was stored under. Every path that
   does not end in a manifest that passed the version gate clears the entry, so
   a first run that has not mirrored yet never pins an empty location, and no
   decode is ever served for a file nothing backs.
   */
  func manifest() -> ArtifactManifest? {
    lock.lock()
    defer { lock.unlock() }
    return manifestWithStampLocked()?.manifest
  }

  /**
   The memoized manifest together with the stamp of the file it was decoded
   from, captured under the caller's held lock.

   A lookup that pairs decoded content with per-session cached filenames needs
   both from the same read: taking the session through `manifest()` and the
   stamp under a second lock acquisition could pair one rewrite's session with
   another rewrite's cached names.
   */
  private func manifestWithStampLocked() -> (manifest: ArtifactManifest, stamp: ManifestStamp?)? {
    if ArtifactLockState.isWithheld() {
      clearFilenameCacheLocked()
      cachedManifest = nil
      cachedStamp = nil
      return nil
    }
    guard let url = Self.manifestURL() else {
      clearFilenameCacheLocked()
      cachedManifest = nil
      cachedStamp = nil
      return nil
    }
    let stamp = Self.stamp(of: url)
    if let cached = cachedManifest, let stamp, cachedStamp == stamp {
      return (cached, stamp)
    }
    // A changed stamp means every resolved filename keyed to the old one is
    // stale, so drop it before decoding the new manifest.
    clearFilenameCacheLocked()
    guard let data = try? Data(contentsOf: url),
      let manifest = try? JSONDecoder().decode(ArtifactManifest.self, from: data),
      manifest.version == Self.supportedManifestVersion
    else {
      clearFilenameCacheLocked()
      cachedManifest = nil
      cachedStamp = nil
      return nil
    }
    cachedManifest = manifest
    cachedStamp = stamp
    return (manifest, stamp)
  }

  /**
   Drop every memoized decode and resolved filename set. Called from the
   extension's teardown and whenever the underlying manifest stops being
   readable.
   */
  func invalidateCache() {
    lock.lock()
    defer { lock.unlock() }
    cachedManifest = nil
    cachedStamp = nil
    clearFilenameCacheLocked()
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
        ArtifactFileName.sanitize(id: file.id, name: file.name, mime: file.mime),
        taken: &taken
      )
      ordered.append(name)
      byId[file.id] = name
    }
    return ResolvedFilenames(ordered: ordered, byId: byId)
  }

  /**
   One session's sanitized, deduplicated filenames in manifest order, cached
   against the manifest stamp that produced them.

   Both the cache hit and the store validate against the stamp the session was
   read under, so a session from one rewrite can never be paired with names
   cached for another. The hit path is checked under the lock and touched for
   LRU order. A miss computes outside the lock, then re-validates that the
   cached manifest is still non-nil and carries the snapshot stamp before
   storing, so a lock withholding, explicit invalidation, or manifest rewrite
   racing the computation can never publish stale names.
   */
  private func resolvedFilenames(
    for session: ArtifactManifest.Session,
    sessionId: String,
    stamp: ManifestStamp?,
    now: Date = Date()
  ) -> ResolvedFilenames {
    guard let stamp else {
      return Self.computeResolvedFilenames(files: session.files)
    }
    lock.lock()
    if cachedManifest != nil, cachedStamp == stamp,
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
    if cachedManifest != nil, cachedStamp == stamp {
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
    guard let snapshot = sessionWithStamp(id: sessionId) else {
      return ArtifactFileName.sanitize(id: file.id, name: file.name, mime: file.mime)
    }
    let filenames = resolvedFilenames(
      for: snapshot.session,
      sessionId: sessionId,
      stamp: snapshot.stamp
    )
    return filenames.byId[file.id]
      ?? ArtifactFileName.sanitize(id: file.id, name: file.name, mime: file.mime)
  }

  /**
   A session together with the manifest stamp it was read under, captured in
   one locked read so resolving its filenames never mixes rewrites.
   */
  private func sessionWithStamp(id: String) -> (session: ArtifactManifest.Session, stamp: ManifestStamp?)? {
    lock.lock()
    defer { lock.unlock() }
    guard let snapshot = manifestWithStampLocked(),
      let session = snapshot.manifest.sessions.first(where: { $0.id == id })
    else {
      return nil
    }
    return (session, snapshot.stamp)
  }

  func session(id: String) -> ArtifactManifest.Session? {
    manifest()?.sessions.first { $0.id == id }
  }

  func file(sessionId: String, fileId: String) -> ArtifactManifest.File? {
    session(id: sessionId)?.files.first { $0.id == fileId }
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
      return (manifest()?.sessions ?? []).map { ArtifactItem(session: $0) }
    case .session(let sessionId):
      guard let snapshot = sessionWithStamp(id: sessionId) else {
        return []
      }
      // Names are resolved once per session stamp, so the item the
      // enumeration hands out and the URL `fetchContents` stages agree on one
      // safe filename per entry without re-sanitizing every entry per lookup.
      let filenames = resolvedFilenames(
        for: snapshot.session,
        sessionId: sessionId,
        stamp: snapshot.stamp
      )
      return snapshot.session.files.enumerated().map { index, file in
        let modified = fileAttributes(sessionId: sessionId, fileId: file.id)?.modified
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
   The mirror file's size and modification date, or nil when the file is not
   on disk or its attributes cannot be read. The version fields and the
   Files-app timestamp both come from this.
   */
  func fileAttributes(sessionId: String, fileId: String) -> (size: Int?, modified: Date?)? {
    guard let url = fileURL(sessionId: sessionId, fileId: fileId),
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
 Manifest file names become item filenames and staging path components, so
 they are sanitized and disambiguated before either use — the same contract
 `safeArtifactDisplayName` and `uniqueArtifactDisplayNames` give the manifest
 the mirror writer writes, mirrored here so the extension cannot be undone by
 a stale or older index.
 */
enum ArtifactFileName {
  /** The longest display name this extension hands out, in UTF-8 bytes. */
  static let maxBytes = 200
  /** Stem used when a name has nothing usable in it at all. */
  static let fallbackStem = "artifact"
  /** Extension used when the MIME type yields no usable extension. */
  static let fallbackExtension = "bin"

  /**
   One safe, single-component filename for a manifest entry: the basename
   without directory components, control characters or Unicode bidi formatting
   characters, `.` and `..` rejected, falling back to the file id and then a
   fixed stem, and bounded to `maxBytes`. Mirrors the mirror writer's
   `sanitizeArtifactName` + `boundArtifactDisplayName`.
   */
  static func sanitize(id: String, name: String, mime: String) -> String {
    let fromName = sanitizeName(name)
    if !fromName.isEmpty {
      return fromName
    }
    let fromId = sanitizeName("\(id).\(extensionForMime(mime))")
    if !fromId.isEmpty {
      return fromId
    }
    let extension_ = sanitizeName(extensionForMime(mime))
    return extension_.isEmpty
      ? "\(fallbackStem).\(fallbackExtension)"
      : "\(fallbackStem).\(extension_)"
  }

  /**
   The first of `candidates` that is not taken yet, or the input when it is
   free. A collision takes a counter suffix before the extension, mirroring
   `uniqueArtifactDisplayNames`, so two entries that share a name never
   produce two items with the same filename in one parent.
   */
  static func unique(_ name: String, taken: inout Set<String>) -> String {
    guard taken.contains(name) else {
      taken.insert(name)
      return name
    }
    let (stem, extension_) = splitExtension(name)
    // The extension is capped at half the bound, mirroring the mirror
    // writer's budget, so a very long extension cannot push the collision
    // name past `maxBytes` or starve the stem entirely.
    let boundedExtension = truncateUtf8(extension_, maxBytes / 2)
    for index in 2...taken.count + 2 {
      let suffix = " (\(index))"
      // The suffix's bytes are budgeted against the same bound the base name
      // holds, so a colliding name never grows past `maxBytes`.
      let stemBudget = maxBytes - boundedExtension.utf8.count - suffix.utf8.count
      let candidate = "\(truncateUtf8(stem, stemBudget))\(suffix)\(boundedExtension)"
      if !taken.contains(candidate) {
        taken.insert(candidate)
        return candidate
      }
    }
    return name
  }

  /** One sanitized basename, or an empty string when nothing survives. */
  private static func sanitizeName(_ raw: String) -> String {
    // Split by scalar, not by `Character`: a slash fused with an extending
    // scalar is one grapheme that `lastIndex(of: "/")` never matches, so the
    // basename split must run over scalars and drop every slash wherever it
    // appears.
    var scalars = raw.unicodeScalars
    if let lastSlash = scalars.lastIndex(where: { $0 == "/" }) {
      scalars.removeSubrange(...lastSlash)
    }
    var withoutUnnameable = String.UnicodeScalarView()
    for scalar in scalars {
      if scalar == "/" || isUnnameableScalar(scalar.value) {
        continue
      }
      withoutUnnameable.append(scalar)
    }
    let collapsed = String(withoutUnnameable)
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
    if collapsed.isEmpty || collapsed == "." || collapsed == ".." {
      return ""
    }
    return bound(collapsed)
  }

  /// The scalars this extension never puts in a filename: C0, DEL and C1
  /// controls, and the Unicode bidi formatting characters a file browser would
  /// otherwise use to reorder the painted name. Soft hyphen and zero width
  /// space are dropped as well, because they paint nothing. Joiners stay,
  /// because they shape the letters of a name written in an RTL script. Mirrors
  /// the mirror writer's `isUnnameableCodePoint`.
  private static func isUnnameableScalar(_ value: UInt32) -> Bool {
    value <= 31
      || value == 127
      || (128...159).contains(value)
      || value == 173  // SOFT HYPHEN
      || value == 1564  // ARABIC LETTER MARK
      || value == 8203  // ZERO WIDTH SPACE
      || value == 8206  // LEFT-TO-RIGHT MARK
      || value == 8207  // RIGHT-TO-LEFT MARK
      || (8234...8238).contains(value)  // LEFT-TO-RIGHT EMBEDDING .. RIGHT-TO-LEFT OVERRIDE
      || (8294...8297).contains(value)  // LEFT-TO-RIGHT ISOLATE .. POP DIRECTIONAL ISOLATE
  }

  private static func splitExtension(_ name: String) -> (stem: String, extension_: String) {
    guard let start = name.lastIndex(of: "."), start != name.startIndex,
      start < name.index(before: name.endIndex)
    else {
      return (name, "")
    }
    return (String(name[..<start]), String(name[start...]))
  }

  private static func bound(_ name: String) -> String {
    guard name.utf8.count > maxBytes else {
      return name
    }
    if let start = name.lastIndex(of: "."), start != name.startIndex,
      start < name.index(before: name.endIndex)
    {
      let extension_ = String(name[start...])
      if extension_.utf8.count < maxBytes {
        let stemBudget = maxBytes - extension_.utf8.count
        let stem = truncateUtf8(String(name[..<start]), stemBudget)
        if !stem.isEmpty {
          return stem + extension_
        }
      }
    }
    return truncateUtf8(name, maxBytes)
  }

  /**
   Trim a string to at most `maxBytes` UTF-8 bytes without splitting a
   character, mirroring `truncateUtf8` in the mirror writer.
   */
  private static func truncateUtf8(_ raw: String, _ maxBytes: Int) -> String {
    guard raw.utf8.count > maxBytes else {
      return raw
    }
    var result = ""
    var used = 0
    for character in raw {
      let bytes = character.utf8.count
      if used + bytes > maxBytes {
        break
      }
      result.append(character)
      used += bytes
    }
    return result
  }

  private static func extensionForMime(_ mime: String) -> String {
    // Mirrors `extensionForMime` in `src/components/agents/tool-card-image-cache.ts`
    // so a fallback filename matches the manifest/Android name.
    guard let slash = mime.firstIndex(of: "/") else {
      return fallbackExtension
    }
    let subtype = mime[mime.index(after: slash)...].lowercased()
    if subtype == "jpeg" {
      return "jpg"
    }
    return subtype.isEmpty ? fallbackExtension : subtype
  }
}
