import UserNotifications

/// Runs when a push arrives, before it shows. Hex Connect's push says only
/// that some bot wrote; this puts in the bot's name, face and words. Whatever
/// it cannot open shows as it came.
final class NotificationService: UNNotificationServiceExtension {
  private var deliver: ((UNNotificationContent) -> Void)?
  private var arrived: UNNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest, withContentHandler handler: @escaping (UNNotificationContent) -> Void
  ) {
    deliver = handler
    arrived = request.content
    // Expo puts a push's data under `body`.
    guard let data = request.content.userInfo["body"] as? [String: Any],
      let sealed = data["sealed"] as? String, let device = data["device"] as? String,
      let conversation = (data["section"] ?? data["room"]) as? String,
      let content = request.content.mutableCopy() as? UNMutableNotificationContent,
      let key = try? BotAlert.savedKey(), let words = try? BotAlert.open(sealed, with: key)
    else { return finish(request.content) }
    Task {
      finish(await BotAlert.dress(content, words, conversation: conversation, device: device))
    }
  }

  override func serviceExtensionTimeWillExpire() {
    if let arrived { finish(arrived) }
  }

  private func finish(_ content: UNNotificationContent) {
    DispatchQueue.main.async {
      self.deliver?(content)
      self.deliver = nil
    }
  }
}
