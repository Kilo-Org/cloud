import Foundation

/**
 Foundation-only core of the artifact mirror reader.

 The File Provider extension supplies the app-group root, the Biometric App Lock
 state and the File Provider item wrapper; everything that decides what a lookup
 returns lives here so host Swift checks can exercise the production logic
 without Xcode. Manifest reads and JSON decoding happen outside the state lock;
 a short lock only publishes or reads an immutable indexed snapshot.
 */
struct ArtifactManifest: Decodable {
  struct File: Decodable {
    let id: String
    let name: String
    let mime: String
    let size: Int

    init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: ArtifactMirrorContract.ManifestKey.self)
      id = try container.decode(String.self, forKey: .id)
      name = try container.decode(String.self, forKey: .name)
      mime = try container.decode(String.self, forKey: .mime)
      size = try container.decode(Int.self, forKey: .size)
    }
  }

  struct Session: Decodable {
    let id: String
    let title: String
    let files: ArtifactFileArray

    init(id: String, title: String, files: ArtifactFileArray) {
      self.id = id
      self.title = title
      self.files = files
    }

    init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: ArtifactMirrorContract.ManifestKey.self)
      id = try container.decode(String.self, forKey: .id)
      title = try container.decode(String.self, forKey: .title)
      files = try container.decode(ArtifactFileArray.self, forKey: .files)
    }
  }

  let version: Int
  let sessions: [Session]

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: ArtifactMirrorContract.ManifestKey.self)
    version = try container.decode(Int.self, forKey: .version)
    sessions = try container.decode([Session].self, forKey: .sessions)
  }
}

/**
 The file list of one session. Decoding produces the plain manifest order;
 snapshot construction wraps the same storage with the work observer so a linear
 scan of the session's files is measurable from the native tests while an
 indexed lookup visits a single element.
 */
struct ArtifactFileArray: RandomAccessCollection, Decodable {
  typealias Element = ArtifactManifest.File
  typealias Index = Int

  private let storage: [ArtifactManifest.File]
  private let observer: ((ArtifactWorkEvent) -> Void)?

  init(_ storage: [ArtifactManifest.File], observer: ((ArtifactWorkEvent) -> Void)? = nil) {
    self.storage = storage
    self.observer = observer
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    self.storage = try container.decode([ArtifactManifest.File].self)
    self.observer = nil
  }

  var rawValues: [ArtifactManifest.File] { storage }
  var startIndex: Int { storage.startIndex }
  var endIndex: Int { storage.endIndex }

  func index(after index: Int) -> Int { index + 1 }
  func index(before index: Int) -> Int { index - 1 }

  subscript(position: Int) -> ArtifactManifest.File {
    observer?(.fileElement)
    return storage[position]
  }

  func makeIterator() -> AnyIterator<ArtifactManifest.File> {
    let files = storage
    let access = observer
    var nextIndex = 0
    return AnyIterator<ArtifactManifest.File> {
      guard nextIndex < files.count else {
        return nil
      }
      let file = files[nextIndex]
      nextIndex += 1
      access?(.fileElement)
      return file
    }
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
   over one session's entries to keep File Provider item filenames distinct in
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

/** Identity of the manifest file a snapshot was read from. */
struct ArtifactManifestStamp: Equatable {
  let modified: Date?
  let size: Int?
}

struct ArtifactMirrorFileMetadata {
  let size: Int?
  let modified: Date?
}

/** One mirrored file together with everything a File Provider item needs. */
struct ArtifactMirrorFileItem {
  let file: ArtifactManifest.File
  let filename: String
  let sourceURL: URL?
  let metadata: ArtifactMirrorFileMetadata?
}

/** Deterministic operation marks for structural work-count checks. */
enum ArtifactWorkEvent: Equatable {
  case lockProbe
  case rootResolve
  case manifestStat
  case manifestRead
  case manifestDecode
  case snapshotIndex
  case fileElement
  case filenameCompute
  case sessionDirectoryResolve
  case directoryEnumeration
  case prefetchedMetadata
  case fileAttributeLookup
  case fallbackFileAttribute
}

private final class IndexedArtifactSession {
  let session: ArtifactManifest.Session
  let files: ArtifactFileArray
  let firstFileIndexById: [String: Int]

  init(session: ArtifactManifest.Session, observer: ((ArtifactWorkEvent) -> Void)?) {
    let rawFiles = session.files.rawValues
    let observedFiles = ArtifactFileArray(rawFiles, observer: observer)
    self.session = ArtifactManifest.Session(
      id: session.id,
      title: session.title,
      files: observedFiles
    )
    self.files = observedFiles
    var first: [String: Int] = [:]
    for (index, file) in rawFiles.enumerated() where first[file.id] == nil {
      first[file.id] = index
    }
    self.firstFileIndexById = first
  }

  func fileIndex(id: String) -> Int? {
    firstFileIndexById[id]
  }

  func file(at index: Int) -> ArtifactManifest.File {
    files[index]
  }
}

private final class ArtifactManifestSnapshot {
  let manifest: ArtifactManifest
  let stamp: ArtifactManifestStamp?
  let rootURL: URL
  let sessions: [ArtifactManifest.Session]
  let indexedSessions: [IndexedArtifactSession]
  let firstSessionIndexById: [String: Int]

  init(
    manifest: ArtifactManifest,
    stamp: ArtifactManifestStamp?,
    rootURL: URL,
    observer: ((ArtifactWorkEvent) -> Void)?
  ) {
    self.manifest = manifest
    self.stamp = stamp
    self.rootURL = rootURL
    self.sessions = manifest.sessions
    var first: [String: Int] = [:]
    for (index, session) in manifest.sessions.enumerated() where first[session.id] == nil {
      first[session.id] = index
    }
    self.firstSessionIndexById = first
    self.indexedSessions = manifest.sessions.map {
      IndexedArtifactSession(session: $0, observer: observer)
    }
    observer?(.snapshotIndex)
  }

  func sessionIndex(id: String) -> Int? {
    firstSessionIndexById[id]
  }

  func indexedSession(at index: Int) -> IndexedArtifactSession {
    indexedSessions[index]
  }
}

/**
 The mirror the app writes, read through the shared app group.

 Layout and keys come from the generated `ArtifactMirrorContract`, which is
 derived from `plugins/artifact-mirror-contract.json`; the JS mirror and the
 native readers share that one contract.

 A reference type because the decoded index outlives one lookup. Every request
 probes App Lock, stats the manifest and checks the cached snapshot without
 holding the lock across those probes; a cache miss reads and decodes the file
 and builds the immutable id indexes off-lock before a short validated
 publication. The indexed snapshot cache holds one manifest with a finite TTL,
 and the bounded expiring per-session filename cache keeps its invalidation
 rules.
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
  static let directoryName = ArtifactMirrorContract.directoryName
  static let sessionsDirectoryName = ArtifactMirrorContract.sessionsDirectoryName
  static let manifestFileName = ArtifactMirrorContract.manifestFileName
  static let supportedManifestVersion = ArtifactMirrorContract.supportedManifestVersion

  /** How long one immutable manifest snapshot may be reused before a reload. */
  static let snapshotCacheTTL: TimeInterval = 60

  /**
   The most sessions whose resolved filenames are kept at once. Bounded so a
   long-lived extension cannot retain names for every session it has ever
   listed; the least recently used session is evicted first.
   */
  static let maxCachedSessions = 64
  /** How long a resolved session filename set stays valid. */
  static let filenameCacheTTL: TimeInterval = 5 * 60

  private struct ResolvedFilenames {
    let ordered: [String]
    let byId: [String: String]
  }

  private struct FilenameCacheEntry {
    let stamp: ArtifactManifestStamp
    let filenames: ResolvedFilenames
    let createdAt: Date
  }

  private let lock = NSLock()
  private let rootURLProvider: () -> URL?
  private let isWithheld: (Date) -> Bool
  private let clock: () -> Date
  private let manifestDataLoader: (URL) -> Data?
  private let stampProvider: (URL) -> ArtifactManifestStamp?
  private let directoryEnumeratorProvider: (URL, [URLResourceKey]) -> FileManager.DirectoryEnumerator?
  private let workObserver: ((ArtifactWorkEvent) -> Void)?

  private var cachedSnapshot: ArtifactManifestSnapshot?
  private var cachedStamp: ArtifactManifestStamp?
  private var cachedAt: Date?
  private var filenameCache: [String: FilenameCacheEntry] = [:]
  private var filenameCacheOrder: [String] = []
  private var invalidationGeneration: UInt64 = 0
  private var nextLoadTicket: UInt64 = 0
  private var lastPublishedTicket: UInt64 = 0

  init(
    rootURL: @escaping () -> URL? = { nil },
    isWithheld: @escaping (Date) -> Bool = { _ in true },
    clock: @escaping () -> Date = { Date() },
    manifestDataLoader: ((URL) -> Data?)? = nil,
    stampProvider: ((URL) -> ArtifactManifestStamp?)? = nil,
    directoryEnumeratorProvider: ((URL, [URLResourceKey]) -> FileManager.DirectoryEnumerator?)? = nil,
    workObserver: ((ArtifactWorkEvent) -> Void)? = nil
  ) {
    self.rootURLProvider = rootURL
    self.isWithheld = isWithheld
    self.clock = clock
    self.manifestDataLoader = manifestDataLoader ?? { url in try? Data(contentsOf: url) }
    self.stampProvider = stampProvider ?? { url in Self.stamp(of: url) }
    self.directoryEnumeratorProvider =
      directoryEnumeratorProvider ?? { url, keys in
        FileManager.default.enumerator(
          at: url,
          includingPropertiesForKeys: keys,
          options: [],
          errorHandler: { _, _ in true }
        )
      }
    self.workObserver = workObserver
  }

  private func resolveRoot() -> URL? {
    workObserver?(.rootResolve)
    return rootURLProvider()
  }

  private func probeLock(now: Date) -> Bool {
    workObserver?(.lockProbe)
    if isWithheld(now) {
      invalidateCache()
      return false
    }
    return true
  }

  private func captureState() -> (generation: UInt64, published: UInt64) {
    lock.lock()
    defer { lock.unlock() }
    return (invalidationGeneration, lastPublishedTicket)
  }

  private func clearIfCurrent(_ state: (generation: UInt64, published: UInt64)) {
    lock.lock()
    defer { lock.unlock() }
    guard invalidationGeneration == state.generation,
      lastPublishedTicket == state.published
    else {
      return
    }
    invalidationGeneration &+= 1
    cachedSnapshot = nil
    cachedStamp = nil
    cachedAt = nil
    clearFilenameCacheLocked()
  }

  private func invalidateFailedLoad(generation: UInt64, ticket: UInt64) {
    lock.lock()
    defer { lock.unlock() }
    // Only the newest started load may invalidate; an older failure must not
    // cancel a newer load that is still decoding a valid manifest.
    guard invalidationGeneration == generation, ticket == nextLoadTicket else {
      return
    }
    invalidationGeneration &+= 1
    cachedSnapshot = nil
    cachedStamp = nil
    cachedAt = nil
    clearFilenameCacheLocked()
  }

  private func snapshot(now: Date) -> ArtifactManifestSnapshot? {
    guard probeLock(now: now) else {
      return nil
    }
    guard let root = resolveRoot() else {
      invalidateCache()
      return nil
    }
    let manifestURL = root.appendingPathComponent(Self.manifestFileName, isDirectory: false)
    let startState = captureState()
    workObserver?(.manifestStat)
    guard let stamp = stampProvider(manifestURL) else {
      clearIfCurrent(startState)
      return nil
    }

    lock.lock()
    if let cached = cachedSnapshot, let cachedStamp, cachedStamp == stamp, let cachedAt {
      let elapsed = now.timeIntervalSince(cachedAt)
      if elapsed < Self.snapshotCacheTTL {
        lock.unlock()
        return cached
      }
      cachedSnapshot = nil
      self.cachedStamp = nil
      self.cachedAt = nil
    } else if let existingStamp = self.cachedStamp, existingStamp != stamp {
      guard lastPublishedTicket == startState.published else {
        // A newer load published after this request read its stamp, so this
        // request's stamp is stale. Leave the newer snapshot and in-flight
        // loads alone; the publish-time stamp check rejects this load.
        lock.unlock()
        return nil
      }
      invalidationGeneration &+= 1
      cachedSnapshot = nil
      cachedStamp = nil
      cachedAt = nil
      clearFilenameCacheLocked()
    }
    let generationForLoad = invalidationGeneration
    nextLoadTicket &+= 1
    let ticket = nextLoadTicket
    lock.unlock()

    workObserver?(.manifestRead)
    guard let data = manifestDataLoader(manifestURL) else {
      invalidateFailedLoad(generation: generationForLoad, ticket: ticket)
      return nil
    }
    workObserver?(.manifestDecode)
    guard let manifest = try? JSONDecoder().decode(ArtifactManifest.self, from: data),
      manifest.version == Self.supportedManifestVersion
    else {
      invalidateFailedLoad(generation: generationForLoad, ticket: ticket)
      return nil
    }
    let loaded = ArtifactManifestSnapshot(
      manifest: manifest,
      stamp: stamp,
      rootURL: root,
      observer: workObserver
    )

    let publishNow = clock()
    guard probeLock(now: publishNow) else {
      return nil
    }
    workObserver?(.manifestStat)
    guard let publishedStamp = stampProvider(manifestURL), publishedStamp == stamp else {
      return nil
    }

    lock.lock()
    if invalidationGeneration != generationForLoad {
      lock.unlock()
      return nil
    }
    if ticket < lastPublishedTicket {
      let newer: ArtifactManifestSnapshot? =
        (cachedSnapshot != nil && cachedStamp == stamp) ? cachedSnapshot : nil
      lock.unlock()
      return newer
    }
    lastPublishedTicket = ticket
    cachedSnapshot = loaded
    cachedStamp = stamp
    cachedAt = publishNow
    lock.unlock()
    return loaded
  }

  /**
   Drop every memoized decode and resolved filename set. Called from the
   extension's teardown and whenever the underlying manifest stops being
   readable.
   */
  func invalidateCache() {
    lock.lock()
    defer { lock.unlock() }
    invalidationGeneration &+= 1
    cachedSnapshot = nil
    cachedStamp = nil
    cachedAt = nil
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
    stamp: ArtifactManifestStamp,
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

  private static func computeResolvedFilenames(
    files: [ArtifactManifest.File]
  ) -> ResolvedFilenames {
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

  private func resolvedFilenames(
    for session: IndexedArtifactSession,
    sessionId: String,
    snapshot: ArtifactManifestSnapshot,
    now: Date
  ) -> ResolvedFilenames {
    guard let stamp = snapshot.stamp else {
      workObserver?(.filenameCompute)
      return Self.computeResolvedFilenames(files: session.files.rawValues)
    }
    lock.lock()
    if cachedSnapshot != nil, cachedStamp == stamp,
      let entry = filenameCache[sessionId], entry.stamp == stamp
    {
      let elapsed = now.timeIntervalSince(entry.createdAt)
      if elapsed < Self.filenameCacheTTL {
        touchFilenameCacheLocked(sessionId)
        let filenames = entry.filenames
        lock.unlock()
        return filenames
      }
      filenameCache.removeValue(forKey: sessionId)
      filenameCacheOrder.removeAll { $0 == sessionId }
    }
    let generationBefore = invalidationGeneration
    lock.unlock()

    workObserver?(.filenameCompute)
    let resolved = Self.computeResolvedFilenames(files: session.files.rawValues)
    guard probeLock(now: now) else {
      return resolved
    }
    lock.lock()
    defer { lock.unlock() }
    if invalidationGeneration == generationBefore, cachedSnapshot != nil, cachedStamp == stamp {
      storeFilenameCacheLocked(
        sessionId: sessionId,
        stamp: stamp,
        filenames: resolved,
        now: now
      )
    }
    return resolved
  }

  private func sessionDirectoryURL(sessionId: String, rootURL: URL) -> URL? {
    guard ArtifactPath.isSafeComponent(sessionId) else {
      return nil
    }
    workObserver?(.sessionDirectoryResolve)
    return rootURL
      .appendingPathComponent(Self.sessionsDirectoryName, isDirectory: true)
      .appendingPathComponent(sessionId, isDirectory: true)
  }

  private func fileURL(sessionId: String, fileId: String, sessionDirectory: URL) -> URL? {
    guard ArtifactPath.isSafePath(sessionId: sessionId, fileId: fileId) else {
      return nil
    }
    var url = sessionDirectory
    for segment in fileId.split(separator: "/") {
      url.appendPathComponent(String(segment), isDirectory: false)
    }
    return url
  }

  private static func directFileMetadata(
    at url: URL,
    observer: ((ArtifactWorkEvent) -> Void)?
  ) -> ArtifactMirrorFileMetadata? {
    observer?(.fileAttributeLookup)
    guard
      let values = try? url.resourceValues(forKeys: [
        .contentModificationDateKey, .fileSizeKey,
      ])
    else {
      return nil
    }
    return ArtifactMirrorFileMetadata(
      size: values.fileSize,
      modified: values.contentModificationDate
    )
  }

  private func collectSessionMetadata(
    in sessionDirectory: URL
  ) -> [String: ArtifactMirrorFileMetadata]? {
    workObserver?(.directoryEnumeration)
    let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
    guard let enumerator = directoryEnumeratorProvider(sessionDirectory, keys) else {
      return nil
    }
    let directoryPath = sessionDirectory.standardizedFileURL.path
    let prefix = directoryPath.hasSuffix("/") ? directoryPath : directoryPath + "/"
    var metadata: [String: ArtifactMirrorFileMetadata] = [:]
    for case let entry as URL in enumerator {
      let path = entry.standardizedFileURL.path
      guard path.hasPrefix(prefix) else {
        continue
      }
      let relative = String(path.dropFirst(prefix.count))
      if relative.isEmpty {
        continue
      }
      workObserver?(.prefetchedMetadata)
      guard
        let values = try? entry.resourceValues(forKeys: [
          .contentModificationDateKey, .fileSizeKey,
        ])
      else {
        continue
      }
      metadata[relative] = ArtifactMirrorFileMetadata(
        size: values.fileSize,
        modified: values.contentModificationDate
      )
    }
    return metadata
  }

  /**
   The safe, single-component filename for one manifest entry, using the
   session's cached resolution so per-item lookups stay indexed after the first
   resolution of a session.
   */
  func resolvedFilename(for file: ArtifactManifest.File, inSession sessionId: String) -> String {
    let now = clock()
    guard let snapshot = snapshot(now: now),
      let sessionIndex = snapshot.sessionIndex(id: sessionId)
    else {
      return ArtifactFileName.resolve(file.name)
    }
    let indexed = snapshot.indexedSession(at: sessionIndex)
    let filenames = resolvedFilenames(
      for: indexed,
      sessionId: sessionId,
      snapshot: snapshot,
      now: now
    )
    return filenames.byId[file.id] ?? ArtifactFileName.resolve(file.name)
  }

  /** All sessions in manifest order, or empty when there is no readable index. */
  func sessions() -> [ArtifactManifest.Session] {
    let now = clock()
    guard let snapshot = snapshot(now: now) else {
      return []
    }
    return snapshot.sessions
  }

  func session(id: String) -> ArtifactManifest.Session? {
    let now = clock()
    guard let snapshot = snapshot(now: now),
      let index = snapshot.sessionIndex(id: id)
    else {
      return nil
    }
    return snapshot.indexedSession(at: index).session
  }

  func file(sessionId: String, fileId: String) -> ArtifactManifest.File? {
    let now = clock()
    guard let snapshot = snapshot(now: now),
      let sessionIndex = snapshot.sessionIndex(id: sessionId)
    else {
      return nil
    }
    let indexed = snapshot.indexedSession(at: sessionIndex)
    guard let fileIndex = indexed.fileIndex(id: fileId) else {
      return nil
    }
    return indexed.file(at: fileIndex)
  }

  /**
   One manifest entry with its resolved filename, source path and metadata,
   read from a single immutable snapshot.
   */
  func fileItem(sessionId: String, fileId: String) -> ArtifactMirrorFileItem? {
    let now = clock()
    guard let snapshot = snapshot(now: now),
      let sessionIndex = snapshot.sessionIndex(id: sessionId)
    else {
      return nil
    }
    let indexed = snapshot.indexedSession(at: sessionIndex)
    guard let fileIndex = indexed.fileIndex(id: fileId) else {
      return nil
    }
    let file = indexed.file(at: fileIndex)
    let filenames = resolvedFilenames(
      for: indexed,
      sessionId: sessionId,
      snapshot: snapshot,
      now: now
    )
    let filename = filenames.byId[file.id] ?? ArtifactFileName.resolve(file.name)
    let sessionDirectory = sessionDirectoryURL(
      sessionId: sessionId,
      rootURL: snapshot.rootURL
    )
    let sourceURL = sessionDirectory.flatMap {
      fileURL(sessionId: sessionId, fileId: fileId, sessionDirectory: $0)
    }
    let metadata = sourceURL.flatMap {
      Self.directFileMetadata(at: $0, observer: workObserver)
    }
    return ArtifactMirrorFileItem(
      file: file,
      filename: filename,
      sourceURL: sourceURL,
      metadata: metadata
    )
  }

  /**
   Every file in a session in manifest order, with filenames from the session
   cache and metadata collected in one prefetched traversal of the session
   directory. When traversal is unavailable, per-file metadata lookups preserve
   the missing-item behavior; missing entries always report nil metadata.
   */
  func sessionItems(sessionId: String) -> [ArtifactMirrorFileItem] {
    let now = clock()
    guard let snapshot = snapshot(now: now),
      let sessionIndex = snapshot.sessionIndex(id: sessionId)
    else {
      return []
    }
    let indexed = snapshot.indexedSession(at: sessionIndex)
    let filenames = resolvedFilenames(
      for: indexed,
      sessionId: sessionId,
      snapshot: snapshot,
      now: now
    )
    let sessionDirectory = sessionDirectoryURL(
      sessionId: sessionId,
      rootURL: snapshot.rootURL
    )
    let bulkMetadata = sessionDirectory.flatMap { collectSessionMetadata(in: $0) }
    let files = indexed.files.rawValues
    var items: [ArtifactMirrorFileItem] = []
    items.reserveCapacity(files.count)
    for (index, file) in files.enumerated() {
      let filename =
        index < filenames.ordered.count
        ? filenames.ordered[index]
        : ArtifactFileName.resolve(file.name)
      let sourceURL = sessionDirectory.flatMap {
        fileURL(sessionId: sessionId, fileId: file.id, sessionDirectory: $0)
      }
      let metadata: ArtifactMirrorFileMetadata?
      if let bulkMetadata {
        metadata = sourceURL == nil ? nil : bulkMetadata[file.id]
      } else if let sourceURL {
        workObserver?(.fallbackFileAttribute)
        metadata = Self.directFileMetadata(at: sourceURL, observer: workObserver)
      } else {
        metadata = nil
      }
      items.append(
        ArtifactMirrorFileItem(
          file: file,
          filename: filename,
          sourceURL: sourceURL,
          metadata: metadata
        )
      )
    }
    return items
  }

  /** The bytes a manifest entry addresses, or nil when they are not on disk. */
  func fileURL(sessionId: String, fileId: String) -> URL? {
    let now = clock()
    guard probeLock(now: now) else {
      return nil
    }
    guard let root = resolveRoot(),
      let sessionDirectory = sessionDirectoryURL(sessionId: sessionId, rootURL: root)
    else {
      return nil
    }
    return fileURL(sessionId: sessionId, fileId: fileId, sessionDirectory: sessionDirectory)
  }

  /**
   The mirror file's size and modification date, or nil when the file is not
   on disk or its attributes cannot be read. The version fields and the
   Files-app timestamp both come from this.
   */
  func fileAttributes(sessionId: String, fileId: String) -> (size: Int?, modified: Date?)? {
    let now = clock()
    guard probeLock(now: now) else {
      return nil
    }
    guard let root = resolveRoot(),
      let sessionDirectory = sessionDirectoryURL(sessionId: sessionId, rootURL: root),
      let url = fileURL(sessionId: sessionId, fileId: fileId, sessionDirectory: sessionDirectory)
    else {
      return nil
    }
    guard let metadata = Self.directFileMetadata(at: url, observer: workObserver) else {
      return nil
    }
    return (metadata.size, metadata.modified)
  }

  /**
   The stamp of the manifest file, or nil when it cannot be read — including
   when it is not there, which is the signed-out and first-run case.
   */
  private static func stamp(of url: URL) -> ArtifactManifestStamp? {
    guard
      let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
    else {
      return nil
    }
    return ArtifactManifestStamp(
      modified: values.contentModificationDate,
      size: values.fileSize
    )
  }
}

/**
 Staged copy lifecycle for fetched artifacts.

 Fetch setup never enumerates the staging root synchronously: stage() registers
 the directory as in-flight and asks for a throttled, coalesced background
 sweep. A sweep never removes anything younger than the minimum lifetime or any
 directory a copy is still filling, and teardown generations keep a queued sweep
 from touching copies created after teardown.
 */
final class ArtifactStaging {
  /** How long a staged copy may wait before the reaper removes it. */
  static let stagedCopyLifetime: TimeInterval = 15 * 60
  /** Minimum time between background sweeps. */
  static let sweepInterval: TimeInterval = 60

  private static let sweepQueue = DispatchQueue(
    label: "artifacts-file-provider-staging-sweep",
    qos: .utility
  )

  private let root: URL
  private let stagedCopyLifetime: TimeInterval
  private let sweepInterval: TimeInterval
  private let clock: () -> Date
  private let scheduler: (@escaping () -> Void) -> Void
  private let copyItem: (URL, URL) throws -> Void
  private let creationDateProvider: (URL) -> Date?
  private let fileManager: FileManager
  private let lock = NSLock()
  private var activeDirectories = Set<String>()
  private var lastSweepAt: Date?
  private var sweepInFlight = false
  private var sweepPending = false
  private var generation: UInt64 = 0

  init(
    root: URL,
    stagedCopyLifetime: TimeInterval = ArtifactStaging.stagedCopyLifetime,
    sweepInterval: TimeInterval = ArtifactStaging.sweepInterval,
    clock: @escaping () -> Date = { Date() },
    scheduler: ((@escaping () -> Void) -> Void)? = nil,
    copyItem: ((URL, URL) throws -> Void)? = nil,
    creationDateProvider: ((URL) -> Date?)? = nil,
    fileManager: FileManager = .default
  ) {
    self.root = root
    self.stagedCopyLifetime = stagedCopyLifetime
    self.sweepInterval = sweepInterval
    self.clock = clock
    self.scheduler = scheduler ?? { block in ArtifactStaging.sweepQueue.async(execute: block) }
    self.copyItem =
      copyItem ?? { source, destination in try fileManager.copyItem(at: source, to: destination) }
    self.creationDateProvider =
      creationDateProvider ?? { url in
        (try? url.resourceValues(forKeys: [.creationDateKey]))?.creationDate
      }
    self.fileManager = fileManager
  }

  /**
   Copy one mirrored file into its own per-fetch directory. Sweeping is
   scheduled off this path and coalesced with other fetch activity.
   */
  func stage(source: URL, filename: String) throws -> URL {
    let stagedName = ArtifactFileName.resolve(filename)
    try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
    let directoryName = UUID().uuidString
    let directory = root.appendingPathComponent(directoryName, isDirectory: true)
    lock.lock()
    activeDirectories.insert(directoryName)
    lock.unlock()
    defer {
      lock.lock()
      activeDirectories.remove(directoryName)
      lock.unlock()
    }
    scheduleSweep()
    try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
    let destination = directory.appendingPathComponent(stagedName, isDirectory: false)
    try copyItem(source, destination)
    return destination
  }

  /** Remove every staged copy and cancel what an older queued sweep would do. */
  func removeAll() {
    lock.lock()
    generation &+= 1
    lastSweepAt = nil
    if sweepInFlight {
      sweepPending = true
    }
    lock.unlock()
    try? fileManager.removeItem(at: root)
  }

  private func scheduleSweep() {
    let now = clock()
    lock.lock()
    if sweepInFlight {
      sweepPending = true
      lock.unlock()
      return
    }
    if let lastSweepAt {
      let elapsed = now.timeIntervalSince(lastSweepAt)
      if elapsed >= 0 && elapsed < sweepInterval {
        lock.unlock()
        return
      }
    }
    lastSweepAt = now
    sweepInFlight = true
    let sweepGeneration = generation
    lock.unlock()
    scheduler { [weak self] in
      self?.performSweep(generation: sweepGeneration)
    }
  }

  private func performSweep(generation sweepGeneration: UInt64) {
    defer {
      lock.lock()
      sweepInFlight = false
      let shouldReschedule = sweepPending
      sweepPending = false
      lock.unlock()
      if shouldReschedule {
        scheduleSweep()
      }
    }
    lock.lock()
    let currentGeneration = generation
    lock.unlock()
    guard currentGeneration == sweepGeneration else {
      return
    }
    let cutoff = clock().addingTimeInterval(-stagedCopyLifetime)
    let entries =
      (try? fileManager.contentsOfDirectory(
        at: root,
        includingPropertiesForKeys: [.creationDateKey]
      )) ?? []
    for entry in entries {
      let name = entry.lastPathComponent
      lock.lock()
      let isActive = activeDirectories.contains(name)
      let generationStillCurrent = generation == sweepGeneration
      lock.unlock()
      if isActive || !generationStillCurrent {
        continue
      }
      guard let created = creationDateProvider(entry) else {
        continue
      }
      if created < cutoff {
        try? fileManager.removeItem(at: entry)
      }
    }
  }
}
