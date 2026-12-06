/// RES-15 (owner decision): on iOS the safety-stamp advertisement may stay on
/// air while the app is in the BACKGROUND only as an auxiliary aid, and only
/// from ten minutes before to ten minutes after the promise time.
///
/// The window is defined on the promise INSTANT (the server-stored confirmed
/// time the client already reads). It does not depend on the device's time
/// zone: two `DateTime`s for the same instant give the same answer whether
/// they are UTC or local.
///
/// This is a policy for background advertising only. The foreground stamp
/// window (ten minutes before to one hour after, `canOpenSafetyStamp`) and the
/// server's own decision are separate and unchanged.
class SafetyStampBackgroundWindow {
  const SafetyStampBackgroundWindow._();

  static const Duration before = Duration(minutes: 10);
  static const Duration after = Duration(minutes: 10);

  /// First instant of the window, or null when the promise time is unknown.
  static DateTime? startOf(DateTime? promiseTime) =>
      promiseTime?.toUtc().subtract(before);

  /// Last instant of the window, or null when the promise time is unknown.
  static DateTime? endOf(DateTime? promiseTime) =>
      promiseTime?.toUtc().add(after);

  /// Whether [now] is inside the window (both ends included). An unknown
  /// promise time is never inside: without a time there is no background
  /// advertising.
  static bool contains(DateTime? promiseTime, DateTime now) {
    final start = startOf(promiseTime);
    final end = endOf(promiseTime);
    if (start == null || end == null) return false;
    return !now.isBefore(start) && !now.isAfter(end);
  }

  /// Time left until the window ends; zero when it is over or unknown.
  static Duration remaining(DateTime? promiseTime, DateTime now) {
    final end = endOf(promiseTime);
    if (end == null || !now.isBefore(end)) return Duration.zero;
    return end.difference(now);
  }
}
