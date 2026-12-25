import Foundation
import WidgetKit
internal import ExpoWidgets

struct HomeWidgetTimelineProvider: TimelineProvider {
  let name: String
  private var base: WidgetsTimelineProvider { WidgetsTimelineProvider(name: name) }
  func placeholder(in context: Context) -> WidgetsTimelineEntry { base.placeholder(in: context) }
  func getSnapshot(in context: Context, completion: @escaping @Sendable (WidgetsTimelineEntry) -> Void) {
    guard context.isPreview else {
      base.getSnapshot(in: context, completion: completion)
      return
    }
    // The gallery draws the app-written sample (`WIDGET_GALLERY_PREVIEW_NAME`
    // in active-agents-widget.tsx); before the app has written it, the placed
    // widget's own entry.
    let base = self.base
    WidgetsTimelineProvider(name: "\(name)Preview").getSnapshot(in: context) { entry in
      if entry.props == nil {
        base.getSnapshot(in: context, completion: completion)
      } else {
        completion(entry)
      }
    }
  }
  func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<WidgetsTimelineEntry>) -> Void) {
    Task {
      await HomeWidgetRefreshStore.refresh()
      base.getTimeline(in: context) { timeline in
        // One locked snapshot decides whether to wake and when; WidgetKit budgets
        // requests, so the requested wake is not an exact alarm.
        switch HomeWidgetRefreshStore.timelinePolicy(now: Date()) {
        case .never:
          completion(Timeline(entries: timeline.entries, policy: .never))
        case .after(let wake):
          completion(Timeline(entries: timeline.entries, policy: .after(wake)))
        }
      }
    }
  }
}

@available(iOS 26.0, *)
struct HomeWidgetPushHandler: WidgetPushHandler {
  func pushTokenDidChange(_ pushInfo: WidgetPushInfo, widgets: [WidgetInfo]) {
    Task { await HomeWidgetRefreshStore.pushToken(pushInfo.token, widgets: widgets) }
  }
}
