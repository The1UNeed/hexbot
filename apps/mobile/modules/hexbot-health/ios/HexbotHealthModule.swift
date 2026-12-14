import ExpoModulesCore

public final class HexbotHealthModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HexbotHealth")
    AsyncFunction("requestAccess") {
      try await HealthSummary().requestAccess()
    }
    AsyncFunction("today") {
      try await HealthSummary().today()
    }
    AsyncFunction("request") { (category: String) async throws in
      try await HealthReader(category).request()
    }
    AsyncFunction("read") { (category: String, start: Double, end: Double) async throws -> [String: Any] in
      try await HealthReader(category).read(start: start, end: end)
    }
  }
}
