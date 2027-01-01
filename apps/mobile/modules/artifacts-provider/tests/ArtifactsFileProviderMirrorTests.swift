import Dispatch
import Foundation

final class TestWorkRecorder {
  private let lock = NSLock()
  private var events: [ArtifactWorkEvent] = []

  func record(_ event: ArtifactWorkEvent) {
    lock.lock()
    events.append(event)
    lock.unlock()
  }

  func reset() {
    lock.lock()
    events.removeAll()
    lock.unlock()
  }

  func count(_ event: ArtifactWorkEvent) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return events.filter { $0 == event }.count
  }
}

final class LockedBool {
  private let lock = NSLock()
  private var value: Bool

  init(_ value: Bool) {
    self.value = value
  }

  func get() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return value
  }

  func set(_ next: Bool) {
    lock.lock()
    value = next
    lock.unlock()
  }
}

final class LockedDate {
  private let lock = NSLock()
  private var value: Date

  init(_ value: Date) {
    self.value = value
  }

  func get() -> Date {
    lock.lock()
    defer { lock.unlock() }
    return value
  }

  func set(_ next: Date) {
    lock.lock()
    value = next
    lock.unlock()
  }

  func advance(_ seconds: TimeInterval) {
    lock.lock()
    value = value.addingTimeInterval(seconds)
    lock.unlock()
  }
}

final class ManualScheduler {
  private let lock = NSLock()
  private var blocks: [() -> Void] = []

  func schedule(_ block: @escaping () -> Void) {
    lock.lock()
    blocks.append(block)
    lock.unlock()
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return blocks.count
  }

  func runNext() -> Bool {
    lock.lock()
    let block = blocks.isEmpty ? nil : blocks.removeFirst()
    lock.unlock()
    block?()
    return block != nil
  }
}

final class CreationDates {
  private let lock = NSLock()
  private var dates: [String: Date] = [:]
  private let fallback: Date

  init(fallback: Date) {
    self.fallback = fallback
  }

  func set(_ name: String, _ date: Date) {
    lock.lock()
    dates[name] = date
    lock.unlock()
  }

  func get(_ url: URL) -> Date? {
    lock.lock()
    defer { lock.unlock() }
    return dates[url.lastPathComponent] ?? fallback
  }
}

func makeTempDirectory(_ prefix: String) -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
  try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

func manifestData(_ sessions: [[String: Any]]) -> Data {
  let object: [String: Any] = [
    "version": 1,
    "sessions": sessions,
  ]
  return try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
}

func writeManifest(_ data: Data, to root: URL) {
  let mirrorRoot = root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true)
  try! FileManager.default.createDirectory(at: mirrorRoot, withIntermediateDirectories: true)
  try! data.write(
    to: mirrorRoot.appendingPathComponent(ArtifactMirror.manifestFileName, isDirectory: false)
  )
}

func makeSession(_ id: String, title: String, files: [(id: String, name: String)]) -> [String: Any] {
  let fileObjects: [[String: Any]] = files.map { file in
    [
      "id": file.id,
      "name": file.name,
      "mime": "text/plain",
      "size": 12,
    ]
  }
  return [
    "id": id,
    "title": title,
    "files": fileObjects,
  ]
}

@main struct ArtifactsFileProviderMirrorTests {
  static func main() {
    testRepeatedLookupsAndEnumerationWorkCounts()
    testDuplicateLookupAndFilenameSemantics()
    testSnapshotCacheTTLAndInvalidation()
    testOlderLoadCannotOverwriteNewerSnapshot()
    testFailedOlderLoadCannotAbortNewerLoad()
    testStalePrelockStampDoesNotWipeNewerSnapshot()
    testNegativeElapsedReusesFreshSnapshot()
    testNegativeElapsedReusesFreshFilenameCache()
    testInvalidatedLoadCannotRepopulateCache()
    testVisibilityRevalidationDuringLoad()
    testBulkMetadataAndFallback()
    testStagingSkipsActiveCopiesAndLifetime()
    testStagingThrottleCoalesceAndTeardown()
    testArtifactLockTermsMonotonicGracePeriod()
    testArtifactLockTermsPersistedWindow()
    print("ArtifactsFileProviderMirror: all checks passed")
  }

  private static func testRepeatedLookupsAndEnumerationWorkCounts() {
    let root = makeTempDirectory("artifact-mirror-lookups")
    defer { try? FileManager.default.removeItem(at: root) }
    let sessionDirectory = root.appendingPathComponent(
      "\(ArtifactMirror.directoryName)/\(ArtifactMirror.sessionsDirectoryName)/s0",
      isDirectory: true
    )
    try! FileManager.default.createDirectory(at: sessionDirectory, withIntermediateDirectories: true)

    let fileCount = 200
    var files: [(id: String, name: String)] = []
    for index in 0..<fileCount {
      let id = "f\(index)"
      files.append((id: id, name: "file-\(index).txt"))
      let bytes = index == fileCount - 1 ? "hello world\n" : "x"
      try! bytes.write(to: sessionDirectory.appendingPathComponent(id), atomically: true, encoding: .utf8)
    }
    writeManifest(manifestData([makeSession("s0", title: "Session", files: files)]), to: root)

    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      workObserver: { recorder.record($0) }
    )

    let lookupCount = 100
    for _ in 0..<lookupCount {
      let item = mirror.fileItem(sessionId: "s0", fileId: "f\(fileCount - 1)")
      precondition(item != nil, "indexed file lookup returns an item")
      precondition(item?.file.name == "file-\(fileCount - 1).txt", "lookup returns the file")
      precondition(item?.filename == "file-\(fileCount - 1).txt", "lookup resolves the filename")
      precondition(item?.metadata?.size == 12, "lookup reads the file metadata")
    }

    // Indexed lookup visits one file element per lookup; a linear scan of the
    // 200 files would visit about 20,000.
    precondition(
      recorder.count(.fileElement) <= lookupCount + 10,
      "repeated lookups stay indexed (visited \(recorder.count(.fileElement)) elements)"
    )
    precondition(recorder.count(.manifestRead) == 1, "one manifest read warms the snapshot")
    precondition(recorder.count(.manifestDecode) == 1, "one manifest decode warms the snapshot")
    precondition(recorder.count(.snapshotIndex) == 1, "indexes build once per snapshot")
    precondition(recorder.count(.lockProbe) >= lookupCount, "App Lock is probed on every request")

    recorder.reset()
    let items = mirror.sessionItems(sessionId: "s0")
    precondition(items.count == fileCount, "enumeration preserves every manifest entry")
    for (index, item) in items.enumerated() {
      precondition(item.file.id == "f\(index)", "enumeration preserves manifest order")
      precondition(item.filename == "file-\(index).txt", "enumeration keeps resolved filenames")
      precondition(item.metadata != nil, "enumeration collects file metadata")
      precondition(item.sourceURL?.lastPathComponent == "f\(index)", "source URLs match entries")
    }
    precondition(recorder.count(.directoryEnumeration) == 1, "enumeration traverses once")
    precondition(recorder.count(.sessionDirectoryResolve) == 1, "session directory resolves once")
    precondition(recorder.count(.fallbackFileAttribute) == 0, "bulk traversal needs no fallback")
    precondition(recorder.count(.fileAttributeLookup) == 0, "bulk traversal reads prefetched metadata")
    precondition(recorder.count(.manifestRead) == 0, "enumeration reuses the snapshot cache")
  }

  private static func testDuplicateLookupAndFilenameSemantics() {
    let root = makeTempDirectory("artifact-mirror-duplicates")
    defer { try? FileManager.default.removeItem(at: root) }
    let firstSession = makeSession("dup", title: "First", files: [
      (id: "same", name: "report.txt"),
      (id: "same", name: "ignored.txt"),
    ])
    let secondSession = makeSession("dup", title: "Second", files: [
      (id: "only", name: "second.txt"),
    ])
    let namesSession = makeSession("names", title: "Names", files: [
      (id: "a", name: "report.txt"),
      (id: "b", name: "report.txt"),
      (id: "c", name: "report.txt"),
      (id: "d", name: "report.txt"),
    ])
    writeManifest(manifestData([firstSession, secondSession, namesSession]), to: root)

    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now }
    )
    precondition(mirror.session(id: "dup")?.title == "First", "first duplicate session wins")
    let file = mirror.file(sessionId: "dup", fileId: "same")
    precondition(file?.name == "report.txt", "first duplicate file wins")
    let item = mirror.fileItem(sessionId: "dup", fileId: "same")
    precondition(item?.file.name == "report.txt", "combined lookup keeps first duplicate file")
    precondition(item?.filename != nil, "combined lookup resolves a filename")

    let items = mirror.sessionItems(sessionId: "dup")
    precondition(items.count == 2, "duplicate-id files stay listed")
    precondition(mirror.sessions().count == 3, "root keeps duplicate sessions in order")

    let namedItems = mirror.sessionItems(sessionId: "names")
    precondition(
      namedItems.map { $0.filename }
        == ["report.txt", "report (2).txt", "report (3).txt", "report (4).txt"],
      "duplicate filenames disambiguate in manifest order"
    )
    precondition(
      namedItems.map { $0.file.id } == ["a", "b", "c", "d"],
      "all uniquely identified files stay listed"
    )
  }

  private static func testSnapshotCacheTTLAndInvalidation() {
    let root = makeTempDirectory("artifact-mirror-ttl")
    defer { try? FileManager.default.removeItem(at: root) }
    let sessionA = makeSession("session-a", title: "A", files: [])
    writeManifest(manifestData([sessionA]), to: root)

    let recorder = TestWorkRecorder()
    let clock = LockedDate(Date(timeIntervalSince1970: 1_700_000_000))
    let withheld = LockedBool(false)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in withheld.get() },
      clock: { clock.get() },
      workObserver: { recorder.record($0) }
    )

    precondition(mirror.session(id: "session-a") != nil, "initial manifest loads")
    precondition(recorder.count(.manifestRead) == 1, "first load reads the manifest")
    clock.advance(ArtifactMirror.snapshotCacheTTL / 2)
    precondition(mirror.session(id: "session-a") != nil, "fresh snapshot answers")
    precondition(recorder.count(.manifestRead) == 1, "TTL hit reuses the snapshot")
    precondition(recorder.count(.lockProbe) >= 2, "every cache hit still probes App Lock")

    clock.advance(ArtifactMirror.snapshotCacheTTL)
    precondition(mirror.session(id: "session-a") != nil, "expired snapshot reloads")
    precondition(recorder.count(.manifestRead) == 2, "TTL expiry reads the manifest again")

    let sessionB = makeSession("session-b", title: "B", files: [])
    writeManifest(manifestData([sessionB]), to: root)
    precondition(mirror.session(id: "session-b") != nil, "manifest change is picked up")
    precondition(mirror.session(id: "session-a") == nil, "old session disappears after change")
    precondition(recorder.count(.manifestRead) == 3, "stamp change reads the new manifest")

    mirror.invalidateCache()
    precondition(mirror.session(id: "session-b") != nil, "teardown invalidation reloads")
    precondition(recorder.count(.manifestRead) == 4, "explicit invalidation drops the snapshot")

    withheld.set(true)
    precondition(mirror.session(id: "session-b") == nil, "App Lock withholds the mirror")
    precondition(mirror.fileURL(sessionId: "session-b", fileId: "x") == nil, "locked file URL is withheld")
    precondition(recorder.count(.manifestRead) == 4, "withheld request does not read the manifest")
    withheld.set(false)
    precondition(mirror.session(id: "session-b") != nil, "unlocking reloads the mirror")
    precondition(recorder.count(.manifestRead) == 5, "withholding cleared the cache")

    try! Data("{ not json".utf8).write(
      to: root.appendingPathComponent("\(ArtifactMirror.directoryName)/\(ArtifactMirror.manifestFileName)")
    )
    precondition(mirror.session(id: "session-b") == nil, "unreadable manifest reads as absent")
    writeManifest(manifestData([sessionB]), to: root)
    precondition(mirror.session(id: "session-b") != nil, "restored manifest loads again")
    let unsupported: [String: Any] = ["version": ArtifactMirror.supportedManifestVersion + 1, "sessions": [sessionB]]
    writeManifest(try! JSONSerialization.data(withJSONObject: unsupported), to: root)
    precondition(mirror.session(id: "session-b") == nil, "unsupported manifest reads as absent")
  }

  private static func testOlderLoadCannotOverwriteNewerSnapshot() {
    let root = makeTempDirectory("artifact-mirror-race")
    defer { try? FileManager.default.removeItem(at: root) }
    let oldManifest = manifestData([makeSession("old", title: "Old", files: [])])
    let newManifest = manifestData([
      makeSession("new", title: "New", files: [("one", "one.txt"), ("two", "two.txt")]),
    ])
    writeManifest(oldManifest, to: root)

    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let firstCallLock = NSLock()
    var firstCall = true
    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      manifestDataLoader: { url in
        firstCallLock.lock()
        let isFirst = firstCall
        firstCall = false
        firstCallLock.unlock()
        if isFirst {
          entered.signal()
          release.wait()
          return oldManifest
        }
        return try? Data(contentsOf: url)
      },
      workObserver: { recorder.record($0) }
    )

    let done = DispatchSemaphore(value: 0)
    var olderResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      olderResult = mirror.session(id: "old")
      done.signal()
    }
    entered.wait()
    writeManifest(newManifest, to: root)
    precondition(mirror.session(id: "new") != nil, "newer snapshot publishes while older is loading")
    release.signal()
    done.wait()
    precondition(olderResult == nil, "stale load is rejected on stamp change")
    precondition(mirror.session(id: "new") != nil, "newer snapshot remains cached")
    precondition(mirror.session(id: "old") == nil, "older snapshot never overwrites newer")
  }

  private static func testFailedOlderLoadCannotAbortNewerLoad() {
    let root = makeTempDirectory("artifact-mirror-failed-older-load")
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = manifestData([makeSession("s1", title: "One", files: [])])
    writeManifest(manifest, to: root)

    let olderEntered = DispatchSemaphore(value: 0)
    let olderRelease = DispatchSemaphore(value: 0)
    let newerEntered = DispatchSemaphore(value: 0)
    let newerRelease = DispatchSemaphore(value: 0)
    let callLock = NSLock()
    var callCount = 0
    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      manifestDataLoader: { url in
        callLock.lock()
        callCount += 1
        let call = callCount
        callLock.unlock()
        if call == 1 {
          olderEntered.signal()
          olderRelease.wait()
          return nil
        }
        newerEntered.signal()
        newerRelease.wait()
        return try? Data(contentsOf: url)
      },
      workObserver: { recorder.record($0) }
    )

    let olderDone = DispatchSemaphore(value: 0)
    var olderResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      olderResult = mirror.session(id: "s1")
      olderDone.signal()
    }
    olderEntered.wait()
    let newerDone = DispatchSemaphore(value: 0)
    var newerResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      newerResult = mirror.session(id: "s1")
      newerDone.signal()
    }
    newerEntered.wait()
    olderRelease.signal()
    olderDone.wait()
    newerRelease.signal()
    newerDone.wait()

    precondition(olderResult == nil, "older failed load returns nil")
    precondition(newerResult?.id == "s1", "older failure does not abort the newer load")
    precondition(recorder.count(.manifestRead) == 2, "both in-flight loads read once")
    precondition(mirror.session(id: "s1") != nil, "newer snapshot is published and reusable")
    precondition(recorder.count(.manifestRead) == 2, "older failure did not clear the newer snapshot")
  }

  private static func testStalePrelockStampDoesNotWipeNewerSnapshot() {
    let root = makeTempDirectory("artifact-mirror-stale-stamp")
    defer { try? FileManager.default.removeItem(at: root) }
    let oldManifest = manifestData([makeSession("old", title: "Old", files: [])])
    let newManifest = manifestData([
      makeSession("new", title: "New", files: [("one", "one.txt")]),
    ])
    writeManifest(oldManifest, to: root)

    let staleCaptured = DispatchSemaphore(value: 0)
    let staleRelease = DispatchSemaphore(value: 0)
    let stampCallLock = NSLock()
    var firstStampCall = true
    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      stampProvider: { url in
        let values = try? url.resourceValues(forKeys: [
          .contentModificationDateKey, .fileSizeKey,
        ])
        let stamp = ArtifactManifestStamp(
          modified: values?.contentModificationDate,
          size: values?.fileSize
        )
        stampCallLock.lock()
        let isFirst = firstStampCall
        if isFirst {
          firstStampCall = false
        }
        stampCallLock.unlock()
        if isFirst {
          staleCaptured.signal()
          staleRelease.wait()
        }
        return stamp
      },
      workObserver: { recorder.record($0) }
    )

    let staleDone = DispatchSemaphore(value: 0)
    var staleResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      staleResult = mirror.session(id: "old")
      staleDone.signal()
    }
    staleCaptured.wait()
    writeManifest(newManifest, to: root)
    precondition(
      mirror.session(id: "new") != nil,
      "newer snapshot publishes while the older stat is paused"
    )
    let readsAfterNewer = recorder.count(.manifestRead)
    staleRelease.signal()
    staleDone.wait()

    precondition(staleResult == nil, "stale pre-lock load returns nil")
    precondition(mirror.session(id: "new") != nil, "newer snapshot survives the stale stamp")
    precondition(
      recorder.count(.manifestRead) == readsAfterNewer,
      "stale pre-lock stamp does not clear the newer snapshot"
    )
  }

  private static func testNegativeElapsedReusesFreshSnapshot() {
    let root = makeTempDirectory("artifact-mirror-negative-elapsed")
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = manifestData([makeSession("s1", title: "One", files: [])])
    writeManifest(manifest, to: root)

    let staleCaptured = DispatchSemaphore(value: 0)
    let staleRelease = DispatchSemaphore(value: 0)
    let stampCallLock = NSLock()
    var firstStampCall = true
    let clockLock = NSLock()
    var clockCalls = 0
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let later = base.addingTimeInterval(10)
    let recorder = TestWorkRecorder()
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: {
        clockLock.lock()
        clockCalls += 1
        let call = clockCalls
        clockLock.unlock()
        return call == 1 ? base : later
      },
      stampProvider: { url in
        let values = try? url.resourceValues(forKeys: [
          .contentModificationDateKey, .fileSizeKey,
        ])
        let stamp = ArtifactManifestStamp(
          modified: values?.contentModificationDate,
          size: values?.fileSize
        )
        stampCallLock.lock()
        let isFirst = firstStampCall
        if isFirst {
          firstStampCall = false
        }
        stampCallLock.unlock()
        if isFirst {
          staleCaptured.signal()
          staleRelease.wait()
        }
        return stamp
      },
      workObserver: { recorder.record($0) }
    )

    let staleDone = DispatchSemaphore(value: 0)
    var staleResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      staleResult = mirror.session(id: "s1")
      staleDone.signal()
    }
    staleCaptured.wait()
    precondition(mirror.session(id: "s1") != nil, "later request warms the snapshot cache")
    precondition(recorder.count(.manifestRead) == 1, "later request reads the manifest once")
    staleRelease.signal()
    staleDone.wait()

    precondition(staleResult?.id == "s1", "earlier request reuses the fresh snapshot")
    precondition(
      recorder.count(.manifestRead) == 1,
      "negative elapsed time does not discard a fresh snapshot"
    )
  }

  private static func testNegativeElapsedReusesFreshFilenameCache() {
    let root = makeTempDirectory("artifact-mirror-negative-elapsed-filenames")
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = manifestData([
      makeSession("s1", title: "One", files: [("f1", "file.txt")]),
    ])
    writeManifest(manifest, to: root)

    let staleCaptured = DispatchSemaphore(value: 0)
    let staleRelease = DispatchSemaphore(value: 0)
    let lockCallLock = NSLock()
    var firstLockCall = true
    let clockLock = NSLock()
    var clockCalls = 0
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let later = base.addingTimeInterval(10)
    let recorder = TestWorkRecorder()
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in
        lockCallLock.lock()
        let isFirst = firstLockCall
        if isFirst {
          firstLockCall = false
        }
        lockCallLock.unlock()
        if isFirst {
          staleCaptured.signal()
          staleRelease.wait()
        }
        return false
      },
      clock: {
        clockLock.lock()
        clockCalls += 1
        let call = clockCalls
        clockLock.unlock()
        return call == 1 ? base : later
      },
      workObserver: { recorder.record($0) }
    )

    let staleDone = DispatchSemaphore(value: 0)
    var staleItems: [ArtifactMirrorFileItem] = []
    DispatchQueue.global().async {
      staleItems = mirror.sessionItems(sessionId: "s1")
      staleDone.signal()
    }
    staleCaptured.wait()
    let freshItems = mirror.sessionItems(sessionId: "s1")
    precondition(freshItems.map { $0.filename } == ["file.txt"], "later request resolves filenames")
    precondition(recorder.count(.filenameCompute) == 1, "later request computes filenames once")
    precondition(recorder.count(.manifestRead) == 1, "later request reads the manifest once")
    staleRelease.signal()
    staleDone.wait()

    precondition(staleItems.map { $0.filename } == ["file.txt"], "earlier request reuses filenames")
    precondition(
      recorder.count(.filenameCompute) == 1,
      "negative elapsed time does not discard a fresh filename cache entry"
    )
    precondition(
      recorder.count(.manifestRead) == 1,
      "earlier request reuses the fresh snapshot"
    )
  }

  private static func testInvalidatedLoadCannotRepopulateCache() {
    let root = makeTempDirectory("artifact-mirror-invalidation-race")
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = manifestData([makeSession("s1", title: "One", files: [])])
    writeManifest(manifest, to: root)

    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let firstCallLock = NSLock()
    var firstCall = true
    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      manifestDataLoader: { url in
        firstCallLock.lock()
        let isFirst = firstCall
        firstCall = false
        firstCallLock.unlock()
        if isFirst {
          entered.signal()
          release.wait()
          return manifest
        }
        return try? Data(contentsOf: url)
      },
      workObserver: { recorder.record($0) }
    )

    let done = DispatchSemaphore(value: 0)
    var racedResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      racedResult = mirror.session(id: "s1")
      done.signal()
    }
    entered.wait()
    mirror.invalidateCache()
    release.signal()
    done.wait()
    precondition(racedResult == nil, "invalidated load does not publish")
    precondition(
      mirror.session(id: "s1") != nil,
      "next request reloads instead of reading a repopulated cache"
    )
    precondition(recorder.count(.manifestRead) == 2, "invalidated load did not repopulate the cache")
  }

  private static func testVisibilityRevalidationDuringLoad() {
    let root = makeTempDirectory("artifact-mirror-visibility-race")
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = manifestData([makeSession("s1", title: "One", files: [])])
    writeManifest(manifest, to: root)

    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let firstCallLock = NSLock()
    var firstCall = true
    let withheld = LockedBool(false)
    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in withheld.get() },
      clock: { now },
      manifestDataLoader: { url in
        firstCallLock.lock()
        let isFirst = firstCall
        firstCall = false
        firstCallLock.unlock()
        if isFirst {
          entered.signal()
          release.wait()
          return manifest
        }
        return try? Data(contentsOf: url)
      },
      workObserver: { recorder.record($0) }
    )

    let done = DispatchSemaphore(value: 0)
    var racedResult: ArtifactManifest.Session?
    DispatchQueue.global().async {
      racedResult = mirror.session(id: "s1")
      done.signal()
    }
    entered.wait()
    withheld.set(true)
    release.signal()
    done.wait()
    precondition(racedResult == nil, "App Lock engaged during a load fails closed")
    withheld.set(false)
    precondition(mirror.session(id: "s1") != nil, "later request reloads after unlock")
    precondition(recorder.count(.manifestRead) == 2, "unpublished load was not cached")
  }

  private static func testBulkMetadataAndFallback() {
    let root = makeTempDirectory("artifact-mirror-metadata")
    defer { try? FileManager.default.removeItem(at: root) }
    let sessionDirectory = root.appendingPathComponent(
      "\(ArtifactMirror.directoryName)/\(ArtifactMirror.sessionsDirectoryName)/s0",
      isDirectory: true
    )
    try! FileManager.default.createDirectory(
      at: sessionDirectory.appendingPathComponent("nested", isDirectory: true),
      withIntermediateDirectories: true
    )
    try! "alpha".write(
      to: sessionDirectory.appendingPathComponent("a.txt"),
      atomically: true,
      encoding: .utf8
    )
    try! "bravo-bytes".write(
      to: sessionDirectory.appendingPathComponent("nested/b.txt"),
      atomically: true,
      encoding: .utf8
    )
    let files = [
      (id: "a.txt", name: "a.txt"),
      (id: "nested/b.txt", name: "b.txt"),
      (id: "missing.bin", name: "missing.bin"),
    ]
    writeManifest(manifestData([makeSession("s0", title: "Session", files: files)]), to: root)

    let recorder = TestWorkRecorder()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let mirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      workObserver: { recorder.record($0) }
    )
    let items = mirror.sessionItems(sessionId: "s0")
    precondition(items.map { $0.file.id } == ["a.txt", "nested/b.txt", "missing.bin"], "manifest order")
    precondition(items[0].metadata?.size == 5, "top-level metadata comes from traversal")
    precondition(items[1].metadata?.size == 11, "nested file metadata comes from traversal")
    precondition(items[0].metadata?.modified != nil, "modification date is collected")
    precondition(items[2].metadata == nil, "missing file reports nil metadata")
    precondition(items[1].sourceURL?.lastPathComponent == "b.txt", "nested source URL resolves")
    precondition(recorder.count(.directoryEnumeration) == 1, "one traversal covers the session")
    precondition(recorder.count(.sessionDirectoryResolve) == 1, "session directory resolved once")
    precondition(recorder.count(.fallbackFileAttribute) == 0, "working traversal skips fallback")

    recorder.reset()
    let fallbackMirror = ArtifactMirror(
      rootURL: { root.appendingPathComponent(ArtifactMirror.directoryName, isDirectory: true) },
      isWithheld: { _ in false },
      clock: { now },
      directoryEnumeratorProvider: { _, _ in nil },
      workObserver: { recorder.record($0) }
    )
    let fallbackItems = fallbackMirror.sessionItems(sessionId: "s0")
    precondition(fallbackItems.count == 3, "fallback keeps every manifest entry")
    precondition(fallbackItems[0].metadata?.size == 5, "fallback reads top-level metadata")
    precondition(fallbackItems[1].metadata?.size == 11, "fallback reads nested metadata")
    precondition(fallbackItems[2].metadata == nil, "fallback keeps missing metadata nil")
    precondition(recorder.count(.fallbackFileAttribute) == 3, "fallback probes each file once")
    precondition(recorder.count(.fileAttributeLookup) == 3, "fallback reads per-file attributes")
  }

  private static func testStagingSkipsActiveCopiesAndLifetime() {
    let root = makeTempDirectory("artifact-staging-lifetime")
    defer { try? FileManager.default.removeItem(at: root) }
    let source = makeTempDirectory("artifact-staging-source")
    defer { try? FileManager.default.removeItem(at: source) }
    let sourceFile = source.appendingPathComponent("source.txt")
    try! "payload".write(to: sourceFile, atomically: true, encoding: .utf8)

    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let clock = LockedDate(now)
    let scheduler = ManualScheduler()
    let dates = CreationDates(fallback: now)
    let stager = ArtifactStaging(
      root: root,
      clock: { clock.get() },
      scheduler: { scheduler.schedule($0) },
      creationDateProvider: { dates.get($0) }
    )

    let oldDirectory = root.appendingPathComponent("old", isDirectory: true)
    let boundaryDirectory = root.appendingPathComponent("boundary", isDirectory: true)
    try! FileManager.default.createDirectory(at: oldDirectory, withIntermediateDirectories: true)
    try! FileManager.default.createDirectory(at: boundaryDirectory, withIntermediateDirectories: true)
    dates.set("old", now.addingTimeInterval(-ArtifactStaging.stagedCopyLifetime - 1))
    dates.set("boundary", now.addingTimeInterval(-ArtifactStaging.stagedCopyLifetime))

    let staged = try! stager.stage(source: sourceFile, filename: "../unsafe")
    precondition(FileManager.default.fileExists(atPath: staged.path), "staged copy exists")
    precondition(staged.lastPathComponent == "artifact.bin", "unsafe filename falls back safely")
    let stagedDirectoryName = staged.deletingLastPathComponent().lastPathComponent
    dates.set(stagedDirectoryName, now)
    precondition(scheduler.count == 1, "stage schedules exactly one coalesced sweep")
    precondition(FileManager.default.fileExists(atPath: oldDirectory.path), "sweep is off the fetch path")

    precondition(scheduler.runNext(), "scheduled sweep runs")
    precondition(!FileManager.default.fileExists(atPath: oldDirectory.path), "old copy is reaped")
    precondition(
      FileManager.default.fileExists(atPath: boundaryDirectory.path),
      "copy at the lifetime boundary is kept"
    )
    precondition(
      FileManager.default.fileExists(atPath: staged.path),
      "young staged copy survives the sweep"
    )

    // A copy still filling its directory is skipped even when its creation date
    // is already old.
    let copyEntered = DispatchSemaphore(value: 0)
    let copyRelease = DispatchSemaphore(value: 0)
    let activeScheduler = ManualScheduler()
    let activeStager = ArtifactStaging(
      root: root,
      clock: { clock.get() },
      scheduler: { activeScheduler.schedule($0) },
      copyItem: { src, dst in
        copyEntered.signal()
        copyRelease.wait()
        try FileManager.default.copyItem(at: src, to: dst)
      },
      creationDateProvider: { url in
        let name = url.lastPathComponent
        if name == "boundary" || name == stagedDirectoryName {
          return now
        }
        return now.addingTimeInterval(-ArtifactStaging.stagedCopyLifetime - 1)
      }
    )
    let entriesBeforeActive =
      (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
    let stageDone = DispatchSemaphore(value: 0)
    var activeStaged: URL?
    DispatchQueue.global().async {
      activeStaged = try? activeStager.stage(source: sourceFile, filename: "active.txt")
      stageDone.signal()
    }
    copyEntered.wait()
    precondition(activeScheduler.count == 1, "in-flight copy scheduled its sweep")
    let entriesBeforeSweep =
      (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
    precondition(entriesBeforeSweep.count >= 3, "in-flight directory exists before sweep")
    let inFlightNames = entriesBeforeSweep.filter { !entriesBeforeActive.contains($0) }
    activeScheduler.runNext()
    let entriesAfterSweep =
      (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
    precondition(
      entriesAfterSweep.count == entriesBeforeSweep.count,
      "sweep skips the directory whose copy is still in flight"
    )
    for name in inFlightNames {
      precondition(
        entriesAfterSweep.contains(name),
        "in-flight directory survives the sweep"
      )
    }
    copyRelease.signal()
    stageDone.wait()
    precondition(activeStaged != nil, "in-flight copy completes")
    stager.removeAll()
    activeStager.removeAll()
  }

  private static func testArtifactLockTermsMonotonicGracePeriod() {
    if let reading = ArtifactLockTerms.monotonicNowMs() {
      precondition(
        reading.isFinite && reading >= 0,
        "monotonic clock reading is finite and non-negative"
      )
    }

    let wall = Date(timeIntervalSince1970: 1_700_000_000)
    let wallMs = ArtifactLockTerms.nowMs(wall)
    let monotonic = 50_000.0
    let bootTime = wallMs - monotonic
    let interval = 30_000.0

    precondition(
      !ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic + 1_000
      ),
      "elapsed time within the interval is not expired"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic + interval
      ),
      "elapsed time at the interval boundary is expired"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: 0,
        currentMonotonicMs: monotonic
      ),
      "zero interval expires immediately"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: -5_000,
        currentMonotonicMs: monotonic
      ),
      "negative interval expires immediately"
    )

    // A small backward wall-clock adjustment is tolerated but cannot extend
    // the grace period: elapsed time still comes from the monotonic clock.
    let smallBackward = wall.addingTimeInterval(-1)
    precondition(
      !ArtifactLockTerms.isGracePeriodExpired(
        now: smallBackward,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic + 29_000
      ),
      "small wall-clock drift within tolerance does not falsely expire"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: smallBackward,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic + interval
      ),
      "small wall-clock drift does not extend the grace period"
    )

    // Wall-clock changes beyond the boot-time tolerance fail closed.
    for drift in [-5.0, 5.0] {
      precondition(
        ArtifactLockTerms.isGracePeriodExpired(
          now: wall.addingTimeInterval(drift),
          backgroundedAtMs: wallMs,
          backgroundedAtMonotonicMs: monotonic,
          backgroundedAtBootTimeMs: bootTime,
          intervalMs: interval,
          currentMonotonicMs: monotonic + 1_000
        ),
        "large wall-clock drift fails closed"
      )
    }

    // Monotonic rollback (a reboot) fails closed.
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic - 1_000
      ),
      "monotonic clock moving backward fails closed"
    )

    // Missing, legacy wall-clock-only, or non-finite inputs fail closed.
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: nil,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: monotonic + 1_000
      ),
      "missing monotonic anchor fails closed"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: nil,
        intervalMs: interval,
        currentMonotonicMs: monotonic + 1_000
      ),
      "missing boot-time anchor fails closed"
    )
    precondition(
      ArtifactLockTerms.isGracePeriodExpired(
        now: wall,
        backgroundedAtMs: wallMs,
        backgroundedAtMonotonicMs: monotonic,
        backgroundedAtBootTimeMs: bootTime,
        intervalMs: interval,
        currentMonotonicMs: nil
      ),
      "unreadable monotonic clock fails closed"
    )
    for invalidWall in [Double.nan, Double.infinity] {
      precondition(
        ArtifactLockTerms.isGracePeriodExpired(
          now: wall,
          backgroundedAtMs: invalidWall,
          backgroundedAtMonotonicMs: monotonic,
          backgroundedAtBootTimeMs: bootTime,
          intervalMs: interval,
          currentMonotonicMs: monotonic + 1_000
        ),
        "non-finite wall anchor fails closed"
      )
    }
  }

  private static func testArtifactLockTermsPersistedWindow() {
    let suiteName = "ArtifactLockTermsTests-\(UUID().uuidString)"
    guard let defaults = UserDefaults(suiteName: suiteName) else {
      preconditionFailure("test defaults suite unavailable")
    }
    defaults.removePersistentDomain(forName: suiteName)
    defer { defaults.removePersistentDomain(forName: suiteName) }

    precondition(
      !ArtifactLockTerms.hasBackgroundWindow(in: defaults),
      "fresh defaults carry no background window"
    )
    do {
      let wall = Date(timeIntervalSince1970: 1_700_000_000)
      ArtifactLockTerms.recordBackgroundWindow(in: defaults, now: wall)
      precondition(
        ArtifactLockTerms.hasBackgroundWindow(in: defaults),
        "recording writes a background window"
      )
      let wallMs = (defaults.object(forKey: ArtifactLockTerms.backgroundedAtMsKey) as? NSNumber)?
        .doubleValue
      let monotonicMs =
        (defaults.object(forKey: ArtifactLockTerms.backgroundedAtMonotonicMsKey) as? NSNumber)?
        .doubleValue
      let bootTimeMs =
        (defaults.object(forKey: ArtifactLockTerms.backgroundedAtBootTimeMsKey) as? NSNumber)?
        .doubleValue
      precondition(wallMs == ArtifactLockTerms.nowMs(wall), "wall anchor records the wall time")
      if let monotonicMs, let bootTimeMs, let wallMs {
        precondition(monotonicMs.isFinite && monotonicMs >= 0, "monotonic anchor is valid")
        precondition(
          abs((wallMs - monotonicMs) - bootTimeMs) < 1.0,
          "boot-time anchor is derived from the wall and monotonic anchors"
        )
        let recordedMonotonic = monotonicMs
        // Re-recording must never reset an existing (even expired) window.
        ArtifactLockTerms.recordBackgroundWindow(in: defaults, now: wall.addingTimeInterval(60))
        let after =
          (defaults.object(forKey: ArtifactLockTerms.backgroundedAtMonotonicMsKey) as? NSNumber)?
          .doubleValue
        precondition(after == recordedMonotonic, "existing background window is not overwritten")
        precondition(
          !ArtifactLockTerms.isGracePeriodExpired(
            in: defaults,
            now: wall,
            intervalMs: 30_000,
            currentMonotonicMs: recordedMonotonic + 1_000
          ),
          "persisted window within interval stays unexpired"
        )
        precondition(
          ArtifactLockTerms.isGracePeriodExpired(
            in: defaults,
            now: wall,
            intervalMs: 30_000,
            currentMonotonicMs: recordedMonotonic + 30_000
          ),
          "persisted window reaches expiry at the interval"
        )
      } else {
        // A host without a readable monotonic clock still persists the wall
        // marker and fails closed instead of writing a partial anchor pair.
        precondition(
          ArtifactLockTerms.isGracePeriodExpired(
            in: defaults,
            now: wall,
            intervalMs: 30_000,
            currentMonotonicMs: wallMs.map { $0 + 1_000 }
          ),
          "incomplete persisted anchors fail closed"
        )
      }
      ArtifactLockTerms.clearBackgroundWindow(in: defaults)
      precondition(
        !ArtifactLockTerms.hasBackgroundWindow(in: defaults),
        "clearing removes every background window key"
      )
      precondition(
        defaults.object(forKey: ArtifactLockTerms.backgroundedAtMsKey) == nil,
        "clearing removes the wall anchor"
      )
      precondition(
        defaults.object(forKey: ArtifactLockTerms.backgroundedAtMonotonicMsKey) == nil,
        "clearing removes the monotonic anchor"
      )
      precondition(
        defaults.object(forKey: ArtifactLockTerms.backgroundedAtBootTimeMsKey) == nil,
        "clearing removes the boot-time anchor"
      )

      // Legacy wall-clock-only windows fail closed instead of trusting the
      // wall clock, and are recognized as an existing window.
      defaults.set(ArtifactLockTerms.nowMs(wall), forKey: ArtifactLockTerms.backgroundedAtMsKey)
      precondition(
        ArtifactLockTerms.hasBackgroundWindow(in: defaults),
        "legacy wall-clock-only window is recognized"
      )
      precondition(
        ArtifactLockTerms.isGracePeriodExpired(
          in: defaults,
          now: wall.addingTimeInterval(1),
          intervalMs: 30_000,
          currentMonotonicMs: 1_000
        ),
        "legacy wall-clock-only window fails closed"
      )
    }
  }

  private static func testStagingThrottleCoalesceAndTeardown() {
    let root = makeTempDirectory("artifact-staging-throttle")
    defer { try? FileManager.default.removeItem(at: root) }
    let sourceDirectory = makeTempDirectory("artifact-staging-throttle-source")
    defer { try? FileManager.default.removeItem(at: sourceDirectory) }
    let sourceFile = sourceDirectory.appendingPathComponent("source.txt")
    try! "bytes".write(to: sourceFile, atomically: true, encoding: .utf8)

    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let clock = LockedDate(now)
    let scheduler = ManualScheduler()
    let dates = CreationDates(fallback: now)
    let stager = ArtifactStaging(
      root: root,
      clock: { clock.get() },
      scheduler: { scheduler.schedule($0) },
      creationDateProvider: { dates.get($0) }
    )

    _ = try! stager.stage(source: sourceFile, filename: "one.txt")
    _ = try! stager.stage(source: sourceFile, filename: "two.txt")
    precondition(scheduler.count == 1, "concurrent fetches coalesce into one sweep")
    precondition(scheduler.runNext(), "coalesced sweep runs")
    precondition(scheduler.count == 0, "throttled follow-up does not dispatch immediately")
    _ = try! stager.stage(source: sourceFile, filename: "three.txt")
    precondition(scheduler.count == 0, "sweeps are throttled within the interval")
    clock.advance(ArtifactStaging.sweepInterval + 1)
    _ = try! stager.stage(source: sourceFile, filename: "four.txt")
    precondition(scheduler.count == 1, "later activity schedules another sweep")
    precondition(scheduler.runNext(), "later sweep runs")

    // Teardown bumps the generation so a sweep queued before teardown cannot
    // touch the recreated root, and later activity still reaps abandoned copies.
    let teardownScheduler = ManualScheduler()
    let teardownStager = ArtifactStaging(
      root: root,
      clock: { clock.get() },
      scheduler: { teardownScheduler.schedule($0) },
      creationDateProvider: { dates.get($0) }
    )
    clock.advance(ArtifactStaging.sweepInterval + 1)
    _ = try! teardownStager.stage(source: sourceFile, filename: "five.txt")
    precondition(teardownScheduler.count == 1, "pre-teardown sweep is queued")
    teardownStager.removeAll()
    precondition(!FileManager.default.fileExists(atPath: root.path), "teardown removes the root")

    try! FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let abandoned = root.appendingPathComponent("abandoned", isDirectory: true)
    let fresh = root.appendingPathComponent("fresh", isDirectory: true)
    try! FileManager.default.createDirectory(at: abandoned, withIntermediateDirectories: true)
    try! FileManager.default.createDirectory(at: fresh, withIntermediateDirectories: true)
    dates.set("abandoned", clock.get().addingTimeInterval(-ArtifactStaging.stagedCopyLifetime - 1))
    dates.set("fresh", clock.get())

    precondition(teardownScheduler.runNext(), "pre-teardown sweep runs safely")
    precondition(
      FileManager.default.fileExists(atPath: fresh.path),
      "pre-teardown sweep does not delete post-teardown content"
    )
    precondition(teardownScheduler.count == 1, "teardown reschedules a sweep for later activity")
    precondition(teardownScheduler.runNext(), "rescheduled sweep runs")
    precondition(
      !FileManager.default.fileExists(atPath: abandoned.path),
      "later activity reaps abandoned copies"
    )
    precondition(
      FileManager.default.fileExists(atPath: fresh.path),
      "fresh directory survives the later sweep"
    )
  }
}
