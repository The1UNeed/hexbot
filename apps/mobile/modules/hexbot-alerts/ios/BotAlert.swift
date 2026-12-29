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
  /// Shared by the app and its extension: the faces, and the keychain item.
  static let group = "group.app.hexbot.mobile"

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

  // MARK: Key

  private static let item: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: "app.hexbot.alerts",
    kSecAttrAccount: "key",
    kSecAttrAccessGroup: group
  ]

  /// This phone's key, or nil before the app made one.
  static func savedKey() throws -> Curve25519.KeyAgreement.PrivateKey? {
    var query = item
    query[kSecReturnData] = true
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = found as? Data else { throw Failure.keychain(status) }
    return try .init(rawRepresentation: data)
  }

  /// Made once, never leaves this phone. Readable while the phone is locked,
  /// when most alerts arrive, but not before its first unlock.
  static func key() throws -> Curve25519.KeyAgreement.PrivateKey {
    if let saved = try savedKey() { return saved }
    let made = Curve25519.KeyAgreement.PrivateKey()
    var query = item
    query[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    query[kSecValueData] = made.rawRepresentation
    let status = SecItemAdd(query as CFDictionary, nil)
    guard status == errSecSuccess else { throw Failure.keychain(status) }
    return made
  }

  // MARK: Faces

  /// Where a daemon's faces are. Two daemons can each have a bot of the same
  /// name; `device` is this phone's id on the daemon.
  static func faces(_ device: String) -> URL? {
    guard plain(device) else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("faces/\(device)", isDirectory: true)
  }

  static func face(_ bot: String, _ device: String) -> URL? {
    guard plain(bot) else { return nil }
    return faces(device)?.appendingPathComponent("\(bot).png")
  }

  /// A handle or an id, never a path.
  private static func plain(_ name: String) -> Bool {
    !name.isEmpty && name.unicodeScalars.allSatisfy {
      ("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_"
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

    let image = face(words.bot, device).flatMap { try? Data(contentsOf: $0) }.map(INImage.init(imageData:))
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
