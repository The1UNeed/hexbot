import Foundation
import HealthKit

/// Each request uses exactly one read type. No writes or background delivery.
struct HealthReader {
  private let store = HKHealthStore()
  private let type: HKSampleType
  private let unit: HKUnit?

  init(_ category: String) throws {
    guard HKHealthStore.isHealthDataAvailable() else {
      throw Failure("Apple Health is unavailable on this device.")
    }
    switch category {
    case "health_steps":
      type = HKQuantityType(.stepCount)
      unit = .count()
    case "health_sleep":
      type = HKCategoryType(.sleepAnalysis)
      unit = nil
    case "health_heart_rate":
      type = HKQuantityType(.heartRate)
      unit = HKUnit.count().unitDivided(by: .minute())
    case "health_workouts":
      type = HKObjectType.workoutType()
      unit = nil
    case "health_active_energy":
      type = HKQuantityType(.activeEnergyBurned)
      unit = .kilocalorie()
    case "health_distance":
      type = HKQuantityType(.distanceWalkingRunning)
      unit = .meter()
    case "health_weight":
      type = HKQuantityType(.bodyMass)
      unit = .gramUnit(with: .kilo)
    default:
      throw Failure("Unknown Health category.")
    }
  }

  func request() async throws {
    try await store.requestAuthorization(toShare: [], read: [type])
  }

  func read(start: Double, end: Double) async throws -> [String: Any] {
    guard start.isFinite, end.isFinite, start < end, end - start <= 31 * 86400000 else {
      throw Failure("Choose a time range of up to 31 days.")
    }
    let predicate = HKQuery.predicateForSamples(
      withStart: Date(timeIntervalSince1970: start / 1000),
      end: Date(timeIntervalSince1970: end / 1000), options: [.strictStartDate, .strictEndDate])
    let sort = NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: false)
    let samples: [HKSample] = try await withCheckedThrowingContinuation { continuation in
      let query = HKSampleQuery(sampleType: type, predicate: predicate, limit: 501, sortDescriptors: [sort]) {
        _, samples, error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume(returning: samples ?? [])
        }
      }
      store.execute(query)
    }
    let iso = ISO8601DateFormatter()
    let rows = samples.prefix(500).map { sample -> [String: Any] in
      var row: [String: Any] = ["start": iso.string(from: sample.startDate), "end": iso.string(from: sample.endDate)]
      if let sample = sample as? HKQuantitySample, let unit {
        row["value"] = sample.quantity.doubleValue(for: unit)
        row["unit"] = unit.unitString
      } else if let sleep = sample as? HKCategorySample {
        let stages = ["in bed", "asleep", "awake", "core", "deep", "REM"]
        row["stage"] = stages.indices.contains(sleep.value) ? stages[sleep.value] : "unknown"
      } else if let workout = sample as? HKWorkout {
        row["activity_type"] = workout.workoutActivityType.rawValue
        row["duration_seconds"] = workout.duration
      }
      return row
    }
    return ["samples": rows, "more": samples.count > rows.count, "read_at": iso.string(from: Date())]
  }

  private struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
  }
}
