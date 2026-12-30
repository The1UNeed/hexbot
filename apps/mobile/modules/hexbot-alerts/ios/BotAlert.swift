import CryptoKit
import Foundation
import Intents
import Security
import UserNotifications

/// One bot's alert, as a messaging app shows a person's: its name, its face
/// and a stack of its own. The app uses it for alerts while it is open, and
/// the notification extension for the daemon's pushes while it is closed, so
/// both compile this file (`plugins/notification-extension.cjs`).
enum BotAlert {
  /// The extension's own keychain group, which the app writes to as well: the
  /// key and the faces. The team's prefix comes from Info.plist.
  private static let group = (Bundle.main.infoDictionary?["AppIdentifierPrefix"] as? String ?? "")
    + "app.hexbot.mobile.alerts"

  // MARK: Words

  struct Words: Decodable {
    let bot: String
    let title: String
    let body: String
  }

  enum Failure: Error { case unreadable, keychain(OSStatus) }

  /// Opens what the daemon sealed for this phone. The format is
  /// `backend/hexbot-core/src/push_seal.rs`; change them together.
  static func open(_ sealed: String, with key: Curve25519.KeyAgreement.PrivateKey) throws -> Words {
    guard let data = Data(base64Encoded: sealed), data.count > 48 else { throw Failure.unreadable }
    let sender = data.prefix(32)
    let secret = try key.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: sender))
      .hkdfDerivedSymmetricKey(
        using: SHA256.self,
        salt: sender + key.publicKey.rawRepresentation,
        sharedInfo: Data("hexbot-alert-1".utf8),
        outputByteCount: 32
      )
    // Each alert has a key of its own, so the nonce is always zero.
    let box = try ChaChaPoly.SealedBox(
      nonce: .init(data: Data(count: 12)),
      ciphertext: data.dropFirst(32).dropLast(16),
      tag: data.suffix(16)
    )
    return try JSONDecoder().decode(Words.self, from: ChaChaPoly.open(box, using: secret))
  }

  // MARK: Keychain

  private static func item(_ service: String, _ account: String? = nil) -> [CFString: Any] {
    var item: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccessGroup: group
    ]
    item[kSecAttrAccount] = account
    return item
  }

  private static func read(_ item: [CFString: Any]) throws -> Data? {
    var found: CFTypeRef?
    let status = SecItemCopyMatching(item.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = found as? Data else { throw Failure.keychain(status) }
    return data
  }

  /// Never leaves this phone. Readable while the phone is locked, when most
  /// alerts arrive, but not before its first unlock.
  private static func add(_ data: Data, as item: [CFString: Any]) throws {
    let status = SecItemAdd(item.merging([
      kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    ]) { $1 } as CFDictionary, nil)
    guard status == errSecSuccess else { throw Failure.keychain(status) }
  }

  private static func delete(_ item: [CFString: Any]) throws {
    let status = SecItemDelete(item as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain(status) }
  }

  // MARK: Key

  private static let keyItem = item("app.hexbot.alerts", "key")

  /// This phone's key, or nil before the app made one.
  static func savedKey() throws -> Curve25519.KeyAgreement.PrivateKey? {
    try read(keyItem).map { try .init(rawRepresentation: $0) }
  }

  static func key() throws -> Curve25519.KeyAgreement.PrivateKey {
    if let saved = try savedKey() { return saved }
    let made = Curve25519.KeyAgreement.PrivateKey()
    try add(made.rawRepresentation, as: keyItem)
    return made
  }

  // MARK: Faces

  /// Two daemons can each have a bot of the same name; `device` is this
  /// phone's id on the daemon.
  private static func faceItem(_ device: String, _ bot: String? = nil) -> [CFString: Any] {
    item("app.hexbot.alerts.faces.\(device)", bot)
  }

  static func saveFace(_ image: Data, of bot: String, on device: String) throws {
    try delete(faceItem(device, bot))
    try add(image, as: faceItem(device, bot))
  }

  /// Drops the faces of a daemon's bots that are not in `bots`.
  static func keepFaces(of bots: [String], on device: String) throws {
    var found: CFTypeRef?
    let all = faceItem(device).merging([kSecReturnAttributes: true, kSecMatchLimit: kSecMatchLimitAll]) { $1 }
    let status = SecItemCopyMatching(all as CFDictionary, &found)
    if status == errSecItemNotFound { return }
    guard status == errSecSuccess, let faces = found as? [[CFString: Any]] else { throw Failure.keychain(status) }
    for case let bot as String in faces.map({ $0[kSecAttrAccount] }) where !bots.contains(bot) {
      try delete(faceItem(device, bot))
    }
  }

  // MARK: Alert

  /// `content` as a message from `words.bot` in `conversation`, the chat or
  /// room it opens. Each conversation is a stack of its own.
  static func dress(
    _ content: UNMutableNotificationContent, _ words: Words, conversation: String, device: String
  ) async -> UNNotificationContent {
    let thread = "\(device):\(conversation)"
    content.title = words.title
    content.body = words.body
    content.threadIdentifier = thread

    let image = (try? read(faceItem(device, words.bot))).map(INImage.init(imageData:))
    let sender = INPerson(
      personHandle: INPersonHandle(value: "\(device):\(words.bot)", type: .unknown),
      nameComponents: nil, displayName: words.title, image: image,
      contactIdentifier: nil, customIdentifier: "\(device):\(words.bot)"
    )
    let intent = INSendMessageIntent(
      recipients: nil, outgoingMessageType: .outgoingMessageText, content: words.body,
      speakableGroupName: nil, conversationIdentifier: thread, serviceName: nil,
      sender: sender, attachments: nil
    )
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    try? await interaction.donate()
    // Without the face, the name, words and stack still show.
    return (try? content.updating(from: intent)) ?? content
  }
}
