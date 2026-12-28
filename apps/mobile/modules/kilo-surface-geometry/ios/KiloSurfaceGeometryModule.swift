import ExpoModulesCore
import UIKit

public final class KiloSurfaceGeometryModule: Module {
  private var probes: [Int: WeakSurfaceGeometryProbe] = [:]
  private let lifecycleLock = NSLock()
  private var generation = 0
  private var destroyed = false

  public func definition() -> ModuleDefinition {
    Name("KiloSurfaceGeometry")
    Events("onSurfaceGeometryChange")

    AsyncFunction("observeSurface") { (tag: Int) -> [String: Any] in
      guard let generation = self.currentGeneration(),
            let root = self.appContext?.findView(withTag: tag, ofType: UIView.self) else {
        throw SurfaceViewNotFoundException()
      }
      let probe: SurfaceGeometryProbe
      if let existing = self.probes[tag]?.probe, existing.generation == generation, existing.observes(root) {
        probe = existing
      } else {
        self.probes.removeValue(forKey: tag)?.probe?.stop()
        probe = SurfaceGeometryProbe(root: root, tag: tag, generation: generation) { [weak self] geometry in
          guard let self, self.currentGeneration() == generation else { return }
          self.sendEvent("onSurfaceGeometryChange", geometry)
        } onStop: { [weak self] probe in
          if self?.probes[tag]?.probe === probe {
            self?.probes.removeValue(forKey: tag)
          }
        }
        self.probes[tag] = WeakSurfaceGeometryProbe(probe)
        probe.start()
      }
      let geometry = probe.snapshot()
      guard self.currentGeneration() == generation else {
        probe.stop()
        throw SurfaceViewNotFoundException()
      }
      return geometry
    }.runOnQueue(.main)

    AsyncFunction("unobserveSurface") { (tag: Int) in
      self.probes.removeValue(forKey: tag)?.probe?.stop()
    }.runOnQueue(.main)

    // Where the surface's own origin sits in its window, in points, or a
    // negative value when the view or its window is gone (no read rather than a
    // guessed one).
    //
    // A sheet's presentation is not part of the React tree: the platform slides
    // the presented controller down over the window, so every JS read of the
    // sheet's content (`measureInWindow`, `getBoundingClientRect`, the shadow
    // tree's root metrics) answers the surface's own origin and cannot see the
    // offset. This converts the surface's zero point into window coordinates
    // instead, which is what includes that offset, and it is the one read that
    // differs between a phone whose sheet presents at the window top and one
    // whose sheet presents below the status bar.
    AsyncFunction("presentedSurfaceOriginTop") { (tag: Int) -> Double in
      guard let view = self.appContext?.findView(withTag: tag, ofType: UIView.self),
            let window = view.window else {
        return -1
      }
      return Double(view.convert(CGPoint.zero, to: window).y)
    }.runOnQueue(.main)

    OnStopObserving {
      self.stopObserving()
    }
    OnDestroy {
      self.stopObserving(destroying: true)
    }
  }

  private func currentGeneration() -> Int? {
    lifecycleLock.withLock { destroyed ? nil : generation }
  }

  private func stopObserving(destroying: Bool = false) {
    let retiredGeneration = lifecycleLock.withLock {
      let retired = generation
      generation += 1
      destroyed = destroyed || destroying
      return retired
    }
    let cleanup = {
      let retired = self.probes.values.compactMap { $0.probe }.filter { $0.generation <= retiredGeneration }
      retired.forEach { $0.stop() }
      self.probes = self.probes.filter { $0.value.probe != nil }
    }
    if Thread.isMainThread {
      cleanup()
    } else {
      DispatchQueue.main.async(execute: cleanup)
    }
  }
}

private final class SurfaceViewNotFoundException: Exception, @unchecked Sendable {
  override var reason: String { "The native surface view is not mounted." }
}

private final class WeakSurfaceGeometryProbe {
  weak var probe: SurfaceGeometryProbe?

  init(_ probe: SurfaceGeometryProbe) {
    self.probe = probe
  }
}

private final class SurfaceGeometryProbe: UIView {
  let generation: Int
  private weak var root: UIView?
  private let observedTag: Int
  private let emit: ([String: Any]) -> Void
  private let onStop: (SurfaceGeometryProbe) -> Void
  private let keyboardEdge = UIView()
  private var observations: [NSKeyValueObservation] = []
  private var ancestorIDs: [ObjectIdentifier] = []
  private var notifications: [NSObjectProtocol] = []
  private var previous: [String: Double]?
  private var scheduled = false
  private var observingWindow = false
  private var attachmentGeneration = 0
  private var stopped = false

  init(root: UIView, tag: Int, generation: Int, emit: @escaping ([String: Any]) -> Void,
       onStop: @escaping (SurfaceGeometryProbe) -> Void) {
    self.root = root
    self.observedTag = tag
    self.generation = generation
    self.emit = emit
    self.onStop = onStop
    super.init(frame: root.bounds)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    backgroundColor = .clear
    autoresizingMask = [.flexibleWidth, .flexibleHeight]
    keyboardLayoutGuide.followsUndockedKeyboard = false
    if #available(iOS 17.0, *) {
      keyboardLayoutGuide.usesBottomSafeArea = false
    }
    keyboardEdge.translatesAutoresizingMaskIntoConstraints = false
    addSubview(keyboardEdge)
    NSLayoutConstraint.activate([
      keyboardEdge.leadingAnchor.constraint(equalTo: leadingAnchor),
      keyboardEdge.topAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
      keyboardEdge.widthAnchor.constraint(equalToConstant: 0),
      keyboardEdge.heightAnchor.constraint(equalToConstant: 0)
    ])
  }

  required init?(coder: NSCoder) {
    return nil
  }

  deinit {
    observations.forEach { $0.invalidate() }
    notifications.forEach { NotificationCenter.default.removeObserver($0) }
  }

  func start() {
    guard !stopped, let root else {
      stop()
      return
    }
    root.addSubview(self)
    updateAttachment()
  }

  private func updateAttachment() {
    guard !stopped, let root, superview === root else {
      stop()
      return
    }
    guard window != nil else {
      pause()
      _ = snapshot()
      return
    }
    if !observingWindow {
      observingWindow = true
      for name in [UIResponder.keyboardDidChangeFrameNotification, UIResponder.keyboardDidHideNotification,
                   UIApplication.didBecomeActiveNotification] {
        notifications.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) {
          [weak self] _ in self?.schedule()
        })
      }
    }
    observeAncestors()
    layoutIfNeeded()
    schedule()
  }

  private func pause() {
    observingWindow = false
    attachmentGeneration += 1
    scheduled = false
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    ancestorIDs.removeAll()
    notifications.forEach { NotificationCenter.default.removeObserver($0) }
    notifications.removeAll()
  }

  func observes(_ view: UIView) -> Bool {
    !stopped && root === view && superview === view
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    schedule()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    schedule()
  }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    if superview == nil || superview !== root {
      stop()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateAttachment()
  }

  private func schedule() {
    guard !stopped, observingWindow, window != nil, !scheduled else { return }
    scheduled = true
    let generation = attachmentGeneration
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped, self.observingWindow,
            self.attachmentGeneration == generation else { return }
      self.scheduled = false
      _ = self.snapshot()
    }
  }

  private func observeAncestors() {
    var ancestors: [UIView] = []
    var ancestor = root
    while let view = ancestor {
      ancestors.append(view)
      ancestor = view.superview
    }
    let ids = ancestors.map { ObjectIdentifier($0) }
    guard ids != ancestorIDs else { return }
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    ancestorIDs = ids
    for view in ancestors {
      let layer = view.layer
      observations.append(layer.observe(\.bounds) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.position) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.transform) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.sublayerTransform) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.masksToBounds) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.isHidden) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.opacity) { [weak self] _, _ in self?.schedule() })
      observations.append(layer.observe(\.superlayer) { [weak self] _, _ in self?.schedule() })
    }
  }

  func snapshot() -> [String: Any] {
    guard !stopped, let root, superview === root else {
      stop()
      return ["tag": observedTag, "visibleTop": 0.0, "visibleBottom": 0.0, "boundsHeight": 0.0,
              "safeAreaTop": 0.0, "safeAreaBottom": 0.0]
    }
    if observingWindow {
      observeAncestors()
      if frame != root.bounds {
        frame = root.bounds
        layoutIfNeeded()
      }
    }
    let geometry = measure(root)
    var event: [String: Any] = geometry
    event["tag"] = observedTag
    if previous != geometry {
      previous = geometry
      emit(event)
    }
    return event
  }

  private func measure(_ root: UIView) -> [String: Double] {
    let height = max(0, root.bounds.height)
    let safeTop = min(height, max(0, root.safeAreaInsets.top))
    let safeBottom = min(height, max(0, root.safeAreaInsets.bottom))
    let empty = ["visibleTop": 0.0, "visibleBottom": 0.0, "boundsHeight": Double(height),
                 "safeAreaTop": Double(safeTop), "safeAreaBottom": Double(safeBottom)]
    guard observingWindow, let window = root.window, height > 0 else { return empty }
    var visible = root.bounds.intersection(root.convert(window.bounds, from: window))
    var ancestor: UIView? = root
    // Maps the current view's coordinates into root coordinates. One walk up
    // the chain composes each single-level child-to-parent step, so every
    // clipping ancestor converts its bounds once instead of re-walking the
    // chain through UIKit. Becomes nil for 3D or singular steps, which fall
    // back to UIKit's own conversion.
    var toRoot: CGAffineTransform? = .identity
    var alpha: CGFloat = 1
    while let view = ancestor {
      alpha *= view.alpha
      if view.isHidden || alpha <= 0.01 { return empty }
      if view.clipsToBounds {
        if let toRoot {
          visible = visible.intersection(view.bounds.applying(toRoot))
        } else {
          visible = visible.intersection(root.convert(view.bounds, from: view))
        }
      }
      ancestor = view.superview
      if let parent = ancestor, let current = toRoot {
        if !CATransform3DIsAffine(view.layer.transform)
          || !CATransform3DIsAffine(parent.layer.sublayerTransform) {
          toRoot = nil
          continue
        }
        let origin = view.convert(CGPoint.zero, to: parent)
        let unitX = view.convert(CGPoint(x: 1, y: 0), to: parent)
        let unitY = view.convert(CGPoint(x: 0, y: 1), to: parent)
        let a = unitX.x - origin.x
        let b = unitX.y - origin.y
        let c = unitY.x - origin.x
        let d = unitY.y - origin.y
        guard a * d - b * c != 0 else {
          toRoot = nil
          continue
        }
        let step = CGAffineTransform(a: a, b: b, c: c, d: d, tx: origin.x, ty: origin.y)
        toRoot = step.inverted().concatenating(current)
      }
    }
    guard !visible.isNull, !visible.isEmpty else { return empty }
    let keyboard = root.convert(keyboardLayoutGuide.layoutFrame, from: self)
    let idleKeyboardHeight: CGFloat
    if #available(iOS 17.0, *) {
      idleKeyboardHeight = 0
    } else {
      idleKeyboardHeight = safeAreaInsets.bottom
    }
    let top = max(0, visible.minY - root.bounds.minY)
    let bottom = min(height, visible.maxY - root.bounds.minY)
    var visibleBottom = bottom
    if keyboard.height > idleKeyboardHeight, keyboard.intersects(visible), keyboard.maxY >= visible.maxY {
      visibleBottom = max(top, min(bottom, keyboard.minY - root.bounds.minY))
    }
    return [
      "visibleTop": Double(top),
      "visibleBottom": Double(visibleBottom),
      "boundsHeight": Double(height),
      "safeAreaTop": Double(safeTop),
      "safeAreaBottom": Double(safeBottom)
    ]
  }

  func stop() {
    guard !stopped else { return }
    stopped = true
    pause()
    removeFromSuperview()
    root = nil
    onStop(self)
  }
}
