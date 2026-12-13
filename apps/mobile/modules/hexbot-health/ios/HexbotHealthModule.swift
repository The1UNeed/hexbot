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
  }
}
