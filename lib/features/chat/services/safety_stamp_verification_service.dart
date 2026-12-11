import 'dart:async';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_ble_peripheral/flutter_ble_peripheral.dart';
import 'package:geolocator/geolocator.dart';

import '../models/safety_stamp_verification.dart';
import '../utils/safety_stamp_background_window.dart';
import 'safety_stamp_ble_transport.dart';

/// Keeps this device discoverable for the safety-stamp proximity check.
///
/// AUD-06: a device used to advertise only while its OWN stamp attempt ran
/// (about eight seconds) and stopped in that attempt's `finally`. Each side
/// scans for the other side's advertisement, so once A had stamped (or had
/// simply failed once) A was silent, and B could never find A: the phase
/// could only complete when both taps overlapped by chance, and a retry
/// after a one-sided success could never succeed.
///
/// The advertisement is now a "presence" with its own lifetime, independent
/// of the local attempt: it starts when the stamp screen opens or an attempt
/// begins, survives the attempt (success or failure), and ends when the
/// phase is reported complete for both sides or [holdDuration] passes
/// without activity. That bound is the battery / privacy limit.
///
/// There is one radio, so this is process-wide state: a new screen (and its
/// new service instance) takes over the same presence instead of fighting a
/// stale one.
///
/// RES-15 - iOS background (owner decision). The iOS app declares the
/// `bluetooth-peripheral` background mode, so an advertisement that is on
/// air when the app leaves the foreground is no longer stopped by the system.
/// It is therefore limited here: on iOS the advertisement may stay on air in
/// the background only inside [SafetyStampBackgroundWindow] (ten minutes
/// before to ten minutes after the promise time), and it is never STARTED
/// from the background outside that window.
///
/// What this cannot promise - iOS limits, not ours:
///  * A suspended app runs no code. The stop at the end of the window is a
///    timer while the process still runs plus a re-check on every lifecycle
///    callback; if iOS suspends the app inside the window and never runs it
///    again, the system may keep the advertisement until it terminates the
///    app or the user comes back (the plugin uses no state restoration, so a
///    terminated app advertises nothing).
///  * A background advertisement carries no local name and its service UUID
///    moves to the "overflow area": only an iOS device that is scanning for
///    exactly that UUID in the foreground finds it. An Android scanner may
///    not see it at all.
/// So the background advertisement is an aid for the partner's foreground
/// attempt and nothing more: it never submits a stamp, attendance never
/// depends on it, and nobody is marked absent because it did not work. The
/// foreground attempt and its manual retry are the stamp path.
///
/// Android is deliberately left as it was: there is no foreground service,
/// the advertisement is not stopped on backgrounding, and it stays bounded by
/// [holdDuration] (the OS may reclaim it earlier).
class SafetyStampPresence with WidgetsBindingObserver {
  SafetyStampPresence._() : _now = DateTime.now, _platformOverride = null;

  /// A second, independent presence. Tests use one per simulated device,
  /// with their own clock and platform.
  @visibleForTesting
  SafetyStampPresence.detached({
    DateTime Function()? now,
    TargetPlatform? platform,
  }) : _now = now ?? DateTime.now,
       _platformOverride = platform;

  static final SafetyStampPresence instance = SafetyStampPresence._();

  /// How long the device stays discoverable after the last activity (screen
  /// opened, attempt started or finished).
  static const Duration holdDuration = Duration(minutes: 10);

  // The window timer fires just after the window end, so the re-check it
  // runs sees an instant that is outside the window.
  static const Duration _windowEndSlack = Duration(seconds: 1);

  final DateTime Function() _now;
  final TargetPlatform? _platformOverride;

  SafetyStampBleTransport? _transport;
  String? _serviceUuid;
  String? _token;
  DateTime? _promiseTime;
  DateTime? _holdDeadline;
  Timer? _expiry;
  Timer? _backgroundWindowEnd;
  bool _observing = false;
  bool _inBackground = false;

  // The advertised token is short-lived (the server accepts it for a few
  // minutes). While the presence is held it is replaced after
  // [_refreshAfter], which is a DURATION counted by a timer: the device
  // clock is never consulted, so changing it changes nothing.
  Future<String?> Function()? _refresh;
  Duration? _refreshAfter;
  Timer? _refreshTimer;
  bool _refreshDue = false;

  /// The token on air while a presence is held, else null.
  @visibleForTesting
  String? get heldToken => _token;

  /// The advertised service UUID while a presence is held, else null.
  @visibleForTesting
  String? get heldServiceUuid => _serviceUuid;

  /// The promise instant the background window is computed from.
  @visibleForTesting
  DateTime? get heldPromiseTime => _promiseTime;

  bool get isHeld => _serviceUuid != null;

  /// RES-15 applies to iOS only (see the class comment for Android).
  bool get _limitsBackgroundToWindow =>
      (_platformOverride ?? defaultTargetPlatform) == TargetPlatform.iOS;

  bool get _backgroundAdvertisingAllowed =>
      !_limitsBackgroundToWindow ||
      SafetyStampBackgroundWindow.contains(_promiseTime, _now());

  bool _holdExpired(DateTime now) {
    final deadline = _holdDeadline;
    return deadline != null && !now.isBefore(deadline);
  }

  /// Starts (or keeps) advertising the beacon ([serviceUuid], [token]) and
  /// (re)starts the hold timer. Returns whether the platform reports the
  /// advertisement running.
  ///
  /// [promiseTime] is the server-stored promise time the stamp is for. It
  /// only decides whether the advertisement may stay on air in the iOS
  /// background; without it nothing stays on air there.
  ///
  /// [refresh] fetches a new token for the same beacon; it is called
  /// [refreshAfter] after the token went on air, while the presence is held
  /// and the app is in the foreground.
  Future<bool> hold({
    required SafetyStampBleTransport transport,
    required String serviceUuid,
    required String token,
    DateTime? promiseTime,
    Duration duration = holdDuration,
    Future<String?> Function()? refresh,
    Duration? refreshAfter,
  }) async {
    final sameIdentity = _serviceUuid == serviceUuid;
    final sameBeacon = sameIdentity && _token == token;
    _transport = transport;
    _serviceUuid = serviceUuid;
    _token = token;
    // The same promise held again without a time keeps the time it had.
    if (promiseTime != null || !sameIdentity) _promiseTime = promiseTime;
    if (refresh != null || !sameIdentity) {
      _refresh = refresh;
      _refreshAfter = refreshAfter;
    }
    _restartExpiry(duration);
    _startObserving();

    try {
      if (_inBackground && !_backgroundAdvertisingAllowed) {
        // RES-15: nothing is started from the background outside the window.
        await release();
        return false;
      }
      if (sameBeacon && await transport.isAdvertising()) return true;
      _armRefresh();
      final advertising = await transport.startAdvertising(
        serviceUuid: serviceUuid,
        token: token,
      );
      if (!advertising && _serviceUuid == serviceUuid) {
        // Nothing is on air: do not pretend a presence exists.
        await release();
      }
      return advertising;
    } catch (_) {
      if (_serviceUuid == serviceUuid) await release();
      rethrow;
    }
  }

  /// Extends the hold without touching the radio (an attempt just finished).
  void extend({Duration duration = holdDuration}) {
    if (!isHeld) return;
    _restartExpiry(duration);
  }

  /// The promise time of the held presence became known or changed (the
  /// room snapshot arrived, the promise was rescheduled). Ignored when
  /// another identity is held.
  void updateSchedule({
    required String serviceUuid,
    required DateTime? promiseTime,
  }) {
    if (_serviceUuid != serviceUuid) return;
    _promiseTime = promiseTime;
    if (_inBackground) unawaited(enforceBackgroundPolicy());
  }

  /// Stops advertising now: the phase is complete for both sides, or the
  /// hold expired.
  Future<void> release() async {
    final transport = _transport;
    _expiry?.cancel();
    _expiry = null;
    _backgroundWindowEnd?.cancel();
    _backgroundWindowEnd = null;
    _refreshTimer?.cancel();
    _refreshTimer = null;
    _refresh = null;
    _refreshAfter = null;
    _refreshDue = false;
    _transport = null;
    _serviceUuid = null;
    _token = null;
    _promiseTime = null;
    _holdDeadline = null;
    _stopObserving();
    if (transport == null) return;
    await _stopRadio(transport);
  }

  Future<void> _stopRadio(SafetyStampBleTransport transport) async {
    try {
      await transport.stopAdvertising();
    } catch (_) {
      // 광고 중지가 실패해도 다음 시도를 막지 않도록 무시한다.
    }
  }

  void _armRefresh() {
    _refreshTimer?.cancel();
    _refreshTimer = null;
    _refreshDue = false;
    final after = _refreshAfter;
    if (_refresh == null || after == null || after <= Duration.zero) return;
    _refreshTimer = Timer(after, () {
      _refreshTimer = null;
      unawaited(refreshBeacon());
    });
  }

  /// Replaces the token on air with a new one from the server. In the
  /// background nothing is fetched or restarted: the token that is on air
  /// stays, and the refresh runs when the app returns.
  @visibleForTesting
  Future<void> refreshBeacon() async {
    final transport = _transport;
    final serviceUuid = _serviceUuid;
    final refresh = _refresh;
    if (transport == null || serviceUuid == null || refresh == null) return;
    if (_inBackground) {
      _refreshDue = true;
      return;
    }
    String? token;
    try {
      token = await refresh();
    } catch (_) {
      token = null;
    }
    // Released, or another beacon took over, while the request was running.
    if (_serviceUuid != serviceUuid || !identical(_transport, transport)) {
      return;
    }
    if (token != null && token != _token) {
      _token = token;
      try {
        await transport.startAdvertising(
          serviceUuid: serviceUuid,
          token: token,
        );
      } catch (_) {
        // Best effort: the next attempt asks for a beacon again anyway.
      }
    }
    if (_serviceUuid == serviceUuid) _armRefresh();
  }

  void _restartExpiry(Duration duration) {
    _expiry?.cancel();
    // The deadline is also kept as a wall-clock instant: a timer does not
    // run while iOS has the app suspended, so every lifecycle callback
    // re-checks it.
    _holdDeadline = _now().add(duration);
    _expiry = Timer(duration, () {
      _expiry = null;
      if (_inBackground && _limitsBackgroundToWindow) {
        // iOS background: the window end governs, by the clock as it is now
        // (the timer counted elapsed time; the device clock may have been
        // corrected since it was set).
        final now = _now();
        if (SafetyStampBackgroundWindow.contains(_promiseTime, now)) {
          _restartExpiry(
            SafetyStampBackgroundWindow.remaining(_promiseTime, now) +
                _windowEndSlack,
          );
          return;
        }
      }
      unawaited(release());
    });
  }

  void _startObserving() {
    if (_observing) return;
    _observing = true;
    final binding = WidgetsBinding.instance;
    _inBackground = _isBackgroundState(binding.lifecycleState);
    binding.addObserver(this);
  }

  void _stopObserving() {
    if (!_observing) return;
    _observing = false;
    WidgetsBinding.instance.removeObserver(this);
  }

  static bool _isBackgroundState(AppLifecycleState? state) =>
      state == AppLifecycleState.hidden || state == AppLifecycleState.paused;

  /// The OS may stop an advertisement while the app is in the background
  /// (Android may reclaim it, iOS may too). On Android the presence is not
  /// dropped on backgrounding - the partner may be stamping right now. On
  /// iOS it stays on air only inside the background window (RES-15). Either
  /// way it is put back on air when the app returns, if the hold is still
  /// running.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.resumed:
        _inBackground = false;
        _backgroundWindowEnd?.cancel();
        _backgroundWindowEnd = null;
        unawaited(reassert());
      case AppLifecycleState.hidden:
      case AppLifecycleState.paused:
        _inBackground = true;
        unawaited(enforceBackgroundPolicy());
      case AppLifecycleState.inactive:
      case AppLifecycleState.detached:
        // `inactive` alone is still on screen. While in the background every
        // callback is a chance to re-check the clock (timers are not
        // guaranteed there).
        if (_inBackground) unawaited(enforceBackgroundPolicy());
    }
  }

  /// RES-15: applies the iOS background window to the held presence.
  ///
  /// Outside the window (or with an unknown promise time) the radio is
  /// stopped; the hold itself survives until its own deadline so that a
  /// return to the foreground can put the advertisement back. Inside the
  /// window the advertisement stays and is arranged to stop at the window
  /// end. No-op on Android and in the foreground.
  @visibleForTesting
  Future<void> enforceBackgroundPolicy() async {
    _backgroundWindowEnd?.cancel();
    _backgroundWindowEnd = null;
    final transport = _transport;
    if (transport == null || !_inBackground) return;
    if (!_limitsBackgroundToWindow) return;

    final now = _now();
    if (!SafetyStampBackgroundWindow.contains(_promiseTime, now)) {
      if (_holdExpired(now)) {
        await release();
      } else {
        await _stopRadio(transport);
      }
      return;
    }

    // Inside the window: stay discoverable until it ends, even if the idle
    // hold would have ended earlier, and re-check when it ends. The re-check
    // reads the clock again, so a changed device clock is followed.
    final remaining = SafetyStampBackgroundWindow.remaining(_promiseTime, now);
    final deadline = _holdDeadline;
    if (deadline == null || deadline.isBefore(now.add(remaining))) {
      _restartExpiry(remaining + _windowEndSlack);
    }
    _backgroundWindowEnd = Timer(remaining + _windowEndSlack, () {
      _backgroundWindowEnd = null;
      unawaited(enforceBackgroundPolicy());
    });
  }

  /// Puts a dropped advertisement back on air (the app returned to the
  /// foreground). Never prompts: it only restarts when Bluetooth is already
  /// permitted and on, and never after the hold ended.
  @visibleForTesting
  Future<void> reassert() async {
    final transport = _transport;
    final serviceUuid = _serviceUuid;
    final token = _token;
    if (transport == null || serviceUuid == null || token == null) return;
    // The hold timer may not have run while the app was suspended.
    if (_holdExpired(_now())) {
      await release();
      return;
    }
    if (_inBackground && !_backgroundAdvertisingAllowed) return;
    try {
      if (!await transport.isAdvertising()) {
        if (!await transport.hasPermission()) return;
        if (!await transport.isBluetoothOn()) return;
        if (_serviceUuid != serviceUuid) return;
        await transport.startAdvertising(
          serviceUuid: serviceUuid,
          token: _token ?? token,
        );
      }
    } catch (_) {
      // Best effort: the next attempt starts advertising again anyway.
    }
    // A token refresh that fell due in the background runs now.
    if (_refreshDue && !_inBackground && _serviceUuid == serviceUuid) {
      await refreshBeacon();
    }
  }

  @visibleForTesting
  Future<void> resetForTest() => release();
}

/// What the server issued for one promise (prepareSafetyStampProximity):
/// this device's own beacon and the beacons to look for.
@immutable
class SafetyStampBeaconPlan {
  const SafetyStampBeaconPlan({
    required this.selfServiceUuid,
    required this.selfToken,
    required this.targetServiceUuids,
    this.refreshAfter = const Duration(minutes: 4),
  });

  final String selfServiceUuid;
  final String selfToken;

  /// The service UUIDs of the eligible participants of the OTHER side: the
  /// counterpart in a 1:1 meeting, the opposing team in a team meeting. The
  /// server decides the sides; a teammate is never in this set.
  final Set<String> targetServiceUuids;
  final Duration refreshAfter;

  /// Null when the answer is not a well-formed plan.
  static SafetyStampBeaconPlan? fromServer(Object? data) {
    if (data is! Map) return null;
    final self = data['self'];
    if (self is! Map) return null;
    final serviceUuid = self['serviceUuid']?.toString().toLowerCase() ?? '';
    final token = self['token']?.toString().toLowerCase() ?? '';
    if (!SafetyStampBeaconFormat.isServiceUuid(serviceUuid) ||
        !SafetyStampBeaconFormat.isToken(token)) {
      return null;
    }
    final rawTargets = data['targets'];
    final targets = <String>{
      if (rawTargets is List)
        for (final target in rawTargets)
          if (SafetyStampBeaconFormat.isServiceUuid(
            target.toString().toLowerCase(),
          ))
            target.toString().toLowerCase(),
    }..remove(serviceUuid);
    final refreshMs = data['refreshAfterMs'];
    return SafetyStampBeaconPlan(
      selfServiceUuid: serviceUuid,
      selfToken: token,
      targetServiceUuids: targets,
      refreshAfter: refreshMs is num && refreshMs > 0
          ? Duration(milliseconds: refreshMs.toInt())
          : const Duration(minutes: 4),
    );
  }
}

/// Asks the server for the beacon plan of a promise.
typedef SafetyStampBeaconSource =
    Future<SafetyStampBeaconPlan> Function({
      required String roomId,
      required String promiseId,
    });

Future<SafetyStampBeaconPlan> _prepareOnServer({
  required String roomId,
  required String promiseId,
}) async {
  final result = await FirebaseFunctions.instanceFor(region: 'asia-northeast3')
      .httpsCallable('prepareSafetyStampProximity')
      .call<dynamic>({
        'roomId': roomId,
        'promiseId': promiseId,
        // Only tells the server whether this device can end up advertising
        // without its token (iOS background).
        'platform': defaultTargetPlatform == TargetPlatform.iOS
            ? 'ios'
            : 'android',
      });
  final plan = SafetyStampBeaconPlan.fromServer(result.data);
  if (plan == null) throw StateError('invalid safety stamp beacon plan');
  return plan;
}

/// The proximity check of the safety stamp.
///
/// Owner policy: a participant may stamp when at least one participant of
/// the OTHER side is nearby - the counterpart in a 1:1 meeting, a member of
/// the opposing team in a team meeting. A teammate nearby never counts.
///
/// The device does not decide who the other side is. The server issues this
/// device's beacon and the list of beacons to look for
/// ([SafetyStampBeaconPlan]); the scan reports only those, and what was
/// observed (service UUID + token) is sent with the stamp for the server to
/// check. A sighting is not proof of distance: see
/// functions/src/safetyStampProximity.ts for what the server can and cannot
/// conclude from it.
class SafetyStampVerificationService {
  SafetyStampVerificationService({
    FlutterBlePeripheral? peripheral,
    SafetyStampBleTransport? transport,
    SafetyStampBeaconSource? beaconSource,
    @visibleForTesting
    Future<SafetyStampVerificationResult> Function()? captureLocation,
    @visibleForTesting Duration scanTimeout = _defaultScanTimeout,
    @visibleForTesting SafetyStampPresence? presence,
  }) : _presence = presence ?? SafetyStampPresence.instance,
       _transport =
           transport ?? FlutterSafetyStampBleTransport(peripheral: peripheral),
       _beaconSource = beaconSource ?? _prepareOnServer,
       _captureLocationOverride = captureLocation,
       _scanTimeout = scanTimeout;

  final SafetyStampBleTransport _transport;
  final SafetyStampBeaconSource _beaconSource;
  final Future<SafetyStampVerificationResult> Function()?
  _captureLocationOverride;
  final Duration _scanTimeout;
  final SafetyStampPresence _presence;

  static const Duration _defaultScanTimeout = Duration(seconds: 8);
  static const int _nearbyRssiThreshold = -78;

  /// The beacon this service last put on air, and the newest promise time it
  /// was told (it may arrive before the server answered).
  String? _heldServiceUuid;
  DateTime? _promiseTime;

  Future<bool> _holdPlan({
    required String roomId,
    required String promiseId,
    required SafetyStampBeaconPlan plan,
  }) async {
    _heldServiceUuid = plan.selfServiceUuid;
    return _presence.hold(
      transport: _transport,
      serviceUuid: plan.selfServiceUuid,
      token: plan.selfToken,
      promiseTime: _promiseTime,
      refreshAfter: plan.refreshAfter,
      refresh: () async {
        final next = await _beaconSource(roomId: roomId, promiseId: promiseId);
        // A different UUID would be a different beacon: keep what is held.
        return next.selfServiceUuid == plan.selfServiceUuid
            ? next.selfToken
            : null;
      },
    );
  }

  /// Makes this device discoverable for [promiseId] WITHOUT asking for
  /// anything: it only starts when Bluetooth is supported, already permitted
  /// and already on. Call it when the stamp screen opens, so the partner's
  /// attempt can succeed before the local user has tapped. A later
  /// [verifyNearbyAndCaptureLocation] does the prompting.
  ///
  /// [promiseTime] is the server-stored time the stamp is for; it bounds the
  /// iOS background advertisement (RES-15) and nothing else.
  ///
  /// Returns whether the device is advertising.
  Future<bool> startPresence({
    required String roomId,
    required String promiseId,
    required String currentUserId,
    DateTime? promiseTime,
  }) async {
    if (kIsWeb || roomId.isEmpty || promiseId.isEmpty) return false;
    if (currentUserId.isEmpty) return false;
    if (promiseTime != null) _promiseTime = promiseTime;
    try {
      if (!await _transport.isSupported()) return false;
      if (!await _transport.hasPermission()) return false;
      if (!await _transport.isBluetoothOn()) return false;
      final plan = await _beaconSource(roomId: roomId, promiseId: promiseId);
      return await _holdPlan(roomId: roomId, promiseId: promiseId, plan: plan);
    } catch (_) {
      return false;
    }
  }

  /// Tells the presence the promise time it is held for (it arrived with the
  /// room snapshot, or the promise was rescheduled).
  void updatePresenceSchedule({required DateTime? promiseTime}) {
    if (kIsWeb) return;
    _promiseTime = promiseTime;
    final serviceUuid = _heldServiceUuid;
    if (serviceUuid == null) return;
    _presence.updateSchedule(
      serviceUuid: serviceUuid,
      promiseTime: promiseTime,
    );
  }

  /// The stamp phase is complete for BOTH sides (or the promise is gone):
  /// nobody needs to find this device any more, stop advertising now.
  Future<void> completePresence() => _presence.release();

  Future<SafetyStampVerificationResult> verifyNearbyAndCaptureLocation({
    required String roomId,
    required String promiseId,
    required String currentUserId,
    DateTime? promiseTime,
  }) async {
    if (kIsWeb) {
      // No Bluetooth, so nobody of the other side can be observed: there is
      // no location-only stamp any more (the server refuses a stamp without
      // proximity evidence).
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.bluetoothUnsupported,
        message: '이 기기에서는 블루투스를 사용할 수 없어 안전도장을 진행할 수 없어요.',
      );
    }
    if (promiseTime != null) _promiseTime = promiseTime;

    final bluetoothReady = await _ensureBluetoothReady();
    if (bluetoothReady != null) {
      return bluetoothReady;
    }

    StreamSubscription<SafetyStampSighting>? scanSubscription;

    try {
      // The server says which beacon this device shows and which ones count:
      // the OPPOSING side's, never a teammate's.
      final plan = await _beaconSource(roomId: roomId, promiseId: promiseId);
      final isAdvertising = await _holdPlan(
        roomId: roomId,
        promiseId: promiseId,
        plan: plan,
      );
      if (!isAdvertising) {
        return SafetyStampVerificationResult.failure(
          failure: SafetyStampVerificationFailure.bluetoothOff,
          message: '블루투스 광고를 시작하지 못했어요. 블루투스를 켠 뒤 다시 시도해주세요.',
        );
      }

      // The first sighting can be a weak outlier. Keep listening until one
      // is close enough or the scan window ends, instead of failing the
      // whole attempt on a single sample.
      //
      // A sighting WITH a token ends the scan at once. One without a token
      // (an iOS app in the background) is kept as a fallback until the scan
      // window ends, in case the token still arrives.
      final nearby = Completer<SafetyStampSighting?>();
      SafetyStampSighting? nameless;
      final targets = plan.targetServiceUuids;
      if (targets.isNotEmpty) {
        scanSubscription = _transport
            .scanForBeacons(serviceUuids: targets, timeout: _scanTimeout)
            .listen(
              (sighting) {
                if (nearby.isCompleted) return;
                if (sighting.rssi < _nearbyRssiThreshold) return;
                // Defence in depth: only a beacon the server listed.
                if (!targets.contains(sighting.serviceUuid)) return;
                if (sighting.serviceUuid == plan.selfServiceUuid) return;
                if (sighting.token != null) {
                  nearby.complete(sighting);
                } else {
                  nameless ??= sighting;
                }
              },
              onError: (Object error) {
                if (!nearby.isCompleted) nearby.completeError(error);
              },
            );
      } else {
        nearby.complete(null);
      }

      final sighting =
          await nearby.future.timeout(_scanTimeout, onTimeout: () => null) ??
          nameless;

      if (sighting == null) {
        return SafetyStampVerificationResult.failure(
          failure: SafetyStampVerificationFailure.partnerNotNearby,
          message: '상대방이 충분히 가까이 있어야 안전도장을 찍을 수 있어요. 휴대폰을 더 가까이 두고 다시 시도해주세요.',
        );
      }

      final location = await _captureLocation();
      if (!location.isSuccess) return location;

      return SafetyStampVerificationResult.success(
        message: '근처에서 상대방과 현재 위치가 확인되었어요.',
        rssi: sighting.rssi,
        location: location.location!,
        proximity: SafetyStampProximityEvidence(
          serviceUuid: sighting.serviceUuid,
          token: sighting.token,
        ),
      );
    } catch (_) {
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.unknown,
        message: '근처 기기 확인 중 문제가 발생했어요. 잠시 후 다시 시도해주세요.',
      );
    } finally {
      await scanSubscription?.cancel();
      try {
        await _transport.stopScan();
      } catch (_) {
        // 스캔 중지가 실패해도 다음 시도를 막지 않도록 무시한다.
      }
      // AUD-06: the advertisement is NOT stopped here. Whether this attempt
      // succeeded or not, the partner may still need to find this device;
      // the presence ends by completePresence() or by its own timeout.
      _presence.extend();
    }
  }

  Future<SafetyStampVerificationResult?> _ensureBluetoothReady() async {
    if (!await _transport.isSupported()) {
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.bluetoothUnsupported,
        message: '이 기기에서는 블루투스를 사용할 수 없어 안전도장을 진행할 수 없어요.',
      );
    }

    if (!await _transport.hasPermission()) {
      if (!await _transport.requestPermission()) {
        return SafetyStampVerificationResult.failure(
          failure: SafetyStampVerificationFailure.bluetoothPermissionDenied,
          message: '블루투스 권한이 필요해요. 권한을 허용한 뒤 다시 시도해주세요.',
        );
      }
    }

    if (await _transport.ensureBluetoothOn()) {
      return null;
    }

    return SafetyStampVerificationResult.failure(
      failure: SafetyStampVerificationFailure.bluetoothOff,
      message: '블루투스를 켜야 안전도장을 찍을 수 있어요. 블루투스를 켠 뒤 다시 시도해주세요.',
    );
  }

  Future<SafetyStampVerificationResult> _captureLocation() async {
    final override = _captureLocationOverride;
    if (override != null) return override();

    final serviceEnabled = await Geolocator.isLocationServiceEnabled();
    if (!serviceEnabled) {
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.locationServiceDisabled,
        message: '위치 서비스를 켜야 안전도장 위치를 저장할 수 있어요.',
      );
    }

    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied) {
      permission = await Geolocator.requestPermission();
    }

    if (permission == LocationPermission.denied ||
        permission == LocationPermission.deniedForever) {
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.locationPermissionDenied,
        message: '위치 권한이 필요해요. 권한을 허용한 뒤 다시 시도해주세요.',
      );
    }

    try {
      final position = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(
          accuracy: LocationAccuracy.high,
        ),
      );

      return SafetyStampVerificationResult.success(
        message: '위치까지 함께 확인했어요.',
        rssi: 0,
        location: SafetyStampLocationSnapshot(
          latitude: position.latitude,
          longitude: position.longitude,
          accuracyMeters: position.accuracy,
          capturedAt: position.timestamp.toLocal(),
        ),
      );
    } catch (_) {
      return SafetyStampVerificationResult.failure(
        failure: SafetyStampVerificationFailure.locationUnavailable,
        message: '현재 위치를 가져오지 못했어요. 잠시 후 다시 시도해주세요.',
      );
    }
  }
}
