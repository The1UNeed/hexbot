import ExpoModulesCore
import UIKit

public final class HexbotScrollEdgesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HexbotScrollEdges")

    View(ScrollSurface.self) {}
    View(TranscriptEdges.self) {}
    View(ScrollBar.self) {
      Prop("edge") { (bar, edge: String?) in
        bar.edge = edge
      }
    }
  }
}

// Inverting a UIScrollView also inverts UIKit's blur across its entire
// viewport. Draw just the edges in an upright view over the transcript.
private final class TranscriptEdges: ExpoView {
  private let effects = UIScrollView()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    effects.isUserInteractionEnabled = false
    effects.isScrollEnabled = false
    effects.scrollsToTop = false
    effects.showsVerticalScrollIndicator = false
    effects.contentInsetAdjustmentBehavior = .never
    addSubview(effects)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    effects.frame = bounds
    // UIKit turns off an edge at the end of a scroll range. Keep a viewport
    // on each side so both effects remain active, including during resizing.
    effects.contentSize = CGSize(width: bounds.width, height: 3 * bounds.height)
    effects.contentOffset = CGPoint(x: 0, y: bounds.height)
  }
}

// The screen owns one list and its floating bars. Keep the search local so a
// sheet, another column or the composer's text view can never supply the list.
private final class ScrollSurface: ExpoView {
  // A loading view, empty chat and transcript can all have the same frame.
  override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    setNeedsLayout()
  }

  override func willRemoveSubview(_ subview: UIView) {
    super.willRemoveSubview(subview)
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if #available(iOS 26.0, *) {
      // The inverted transcript has an upright, noninteractive effect layer
      // above it. Other screens use the list itself.
      let scroll = subviews.last(where: { !($0 is ScrollBar) }).flatMap(scrollView(in:))
      for case let bar as ScrollBar in subviews {
        bar.connect(to: scroll)
      }
    }
  }

  private func scrollView(in view: UIView) -> UIScrollView? {
    if let scroll = view as? UIScrollView { return scroll }
    for child in view.subviews {
      if let scroll = scrollView(in: child) { return scroll }
    }
    return nil
  }
}

private final class ScrollBar: ExpoView {
  var edge: String? {
    didSet { superview?.setNeedsLayout() }
  }

  @available(iOS 26.0, *)
  func connect(to scroll: UIScrollView?) {
    let current = interactions.compactMap { $0 as? UIScrollEdgeElementContainerInteraction }.first
    guard let scroll, let edge else {
      if let current { removeInteraction(current) }
      return
    }

    let side: UIRectEdge = edge == "top" ? .top : .bottom
    if current?.scrollView === scroll, current?.edge == side { return }
    let effect = side == .top ? scroll.topEdgeEffect : scroll.bottomEdgeEffect
    effect.style = .soft
    let interaction = current ?? UIScrollEdgeElementContainerInteraction()
    interaction.edge = side
    interaction.scrollView = scroll
    if current == nil { addInteraction(interaction) }
  }
}
