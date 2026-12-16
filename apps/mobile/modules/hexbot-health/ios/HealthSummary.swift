import Foundation
import HealthKit

struct HealthSummary {
  private let store = HKHealthStore()
  private let metrics: [(String, HKQuantityType, HKUnit, HKStatisticsOptions)] = [
    ("steps", HKQuantityType(.stepCount), .count(), .cumulativeSum),
    ("active_kcal", HKQuantityType(.activeEnergyBurned), .kilocalorie(), .cumulativeSum),
    ("average_heart_rate_bpm", HKQuantityType(.heartRate), HKUnit.count().unitDivided(by: .minute()), .discreteAverage)
  ]

  func requestAccess() async throws {
    guard HKHealthStore.isHealthDataAvailable() else {
      throw NSError(domain: "HexbotHealth", code: 1, userInfo: [
        NSLocalizedDescriptionKey: "Apple Health is unavailable on this device."
      ])
    }
    try await store.requestAuthorization(toShare: [], read: Set(metrics.map { $0.1 }))
  }

  // Query across sources so HealthKit can reconcile overlapping Watch and
  // phone samples. A withheld reading looks like missing data. Omit both.
  func today() async throws -> [String: Double] {
    let end = Date()
    let start = Calendar.current.startOfDay(for: end)
    let range = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
    var result: [String: Double] = [:]
    for (key, type, unit, options) in metrics {
      let query = HKStatisticsQueryDescriptor(
        predicate: .quantitySample(type: type, predicate: range),
        options: options
      )
      do {
        let stats = try await query.result(for: store)
        let quantity = options == .cumulativeSum ? stats?.sumQuantity() : stats?.averageQuantity()
        result[key] = quantity?.doubleValue(for: unit).rounded()
      } catch let error as HKError where error.code == .errorNoData {
        continue
      }
    }
    return result
  }
}
