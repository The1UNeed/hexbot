import ExpoModulesCore
import ImageIO
import UniformTypeIdentifiers
import UserNotifications

struct AlertRecord: Record {
  @Field var bot = ""
  @Field var title = ""
  @Field var body = ""
  /// A bundled sound's file name, or nil for a silent alert.
  @Field var sound: String?
  @Field var conversation = ""
  @Field var device = ""
  /// What a tap opens (`notificationTarget`).
  @Field var data: [String: Any] = [:]
}

public final class HexbotAlertsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HexbotAlerts")

    /// The key the daemon seals this phone's alerts for.
    AsyncFunction("publicKey") { () throws -> String in
      try BotAlert.key().publicKey.rawRepresentation.base64EncodedString()
    }

    /// Keeps `image` (base64) as the bot's face, small enough for the extension's memory.
    AsyncFunction("saveFace") { (device: String, bot: String, image: String) throws in
      guard let data = Data(base64Encoded: image),
        let source = CGImageSourceCreateWithData(data as CFData, nil),
        let small = CGImageSourceCreateThumbnailAtIndex(source, 0, [
          kCGImageSourceCreateThumbnailFromImageAlways: true,
          kCGImageSourceCreateThumbnailWithTransform: true,
          kCGImageSourceThumbnailMaxPixelSize: 192
        ] as CFDictionary)
      else { throw FaceException() }
      let png = NSMutableData()
      guard let target = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil)
      else { throw FaceException() }
      CGImageDestinationAddImage(target, small, nil)
      guard CGImageDestinationFinalize(target) else { throw FaceException() }
      try BotAlert.saveFace(png as Data, of: bot, on: device)
    }

    /// Drops the faces of a daemon's bots that are not in `bots`.
    AsyncFunction("keepFaces") { (device: String, bots: [String]) throws in
      try BotAlert.keepFaces(of: bots, on: device)
    }

    /// Shows an alert now, while the app is open.
    AsyncFunction("present") { (alert: AlertRecord) async throws in
      let content = UNMutableNotificationContent()
      content.sound = alert.sound.map { UNNotificationSound(named: .init($0)) }
      content.userInfo = alert.data
      let dressed = await BotAlert.dress(
        content, .init(bot: alert.bot, title: alert.title, body: alert.body),
        conversation: alert.conversation, device: alert.device
      )
      try await UNUserNotificationCenter.current().add(
        UNNotificationRequest(identifier: UUID().uuidString, content: dressed, trigger: nil)
      )
    }
  }
}

final class FaceException: Exception {
  override var reason: String { "The face could not be saved." }
}
