import 'dart:async';

import 'package:crypto/crypto.dart';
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
  String? _localName;
  DateTime? _promiseTime;
  DateTime? _holdDeadline;
  Timer? _expiry;
  Timer? _backgroundWindowEnd;
  bool _observing = false;
  bool _inBackground = false;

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

  /// Starts (or keeps) advertising [serviceUuid] and (re)starts the hold
  /// timer. Returns whether the platform reports the advertisement running.
  ///
  /// [promiseTime] is the server-stored promise time the stamp is for. It
  /// only decides whether the advertisement may stay on air in the iOS
  /// background; without it nothing stays on air there.
  Future<bool> hold({
    required SafetyStampBleTransport transport,
    required String serviceUuid,
    required String localName,
    DateTime? promiseTime,
    Duration duration = holdDuration,
  }) async {
    final sameIdentity = _serviceUuid == serviceUuid;
    _transport = transport;
    _serviceUuid = serviceUuid;
    _localName = localName;
    // The same promise held again without a time keeps the time it had.
    if (promiseTime != null || !sameIdentity) _promiseTime = promiseTime;
    _restartExpiry(duration);
    _startObserving();

    try {
      if (_inBackground && !_backgroundAdvertisingAllowed) {
        // RES-15: nothing is started from the background outside the window.
        await release();
        return false;
      }
      if (sameIdentity && await transport.isAdvertising()) return true;
      final advertising = await transport.startAdvertising(
        serviceUuid: serviceUuid,
        localName: localName,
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
    _transport = null;
    _serviceUuid = null;
    _localName = null;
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
    final localName = _localName;
    if (transport == null || serviceUuid == null || localName == null) return;
    // The hold timer may not have run while the app was suspended.
    if (_holdExpired(_now())) {
      await release();
      return;
    }
    if (_inBackground && !_backgroundAdvertisingAllowed) return;
    try {
      if (await transport.isAdvertising()) return;
      if (!await transport.hasPermission()) return;
      if (!await transport.isBluetoothOn()) return;
      if (_serviceUuid != serviceUuid) return;
      await transport.startAdvertising(
        serviceUuid: serviceUuid,
        localName: localName,
      );
    } catch (_) {
      // Best effort: the next attempt starts advertising again anyway.
    }
  }

  @visibleForTesting
  Future<void> resetForTest() => release();
}

class SafetyStampVerificationService {
  SafetyStampVerificationService({
    FlutterBlePeripheral? peripheral,
    SafetyStampBleTransport? transport,
    @visibleForTesting
    Future<SafetyStampVerificationResult> Function()? captureLocation,
    @visibleForTesting Duration scanTimeout = _defaultScanTimeout,
    @visibleForTesting SafetyStampPresence? presence,
  }) : _presence = presence ?? SafetyStampPresence.instance,
       _transport =
           transport ?? FlutterSafetyStampBleTransport(peripheral: peripheral),
       _captureLocationOverride = captureLocation,
       _scanTimeout = scanTimeout;

  final SafetyStampBleTransport _transport;
  final Future<SafetyStampVerificationResult> Function()?
  _captureLocationOverride;
  final Duration _scanTimeout;
  final SafetyStampPresence _presence;

  // Kept for devices that still run the previous fixed-UUID protocol.
  static const String _legacyServiceUuid =
      '9c836097-1f17-4ef8-9f0c-6b8d3f2f61a2';
  static const Duration _defaultScanTimeout = Duration(seconds: 8);
  static const int _nearbyRssiThreshold = -78;
  // flutter_ble_peripheral forwards this value to
  // CBAdvertisementDataLocalNameKey on iOS, where the plugin supports up to
  // 10 bytes. Keep the optional legacy name inside that limit for iOS; the
  // primary cross-platform identifier is the per-user service UUID below.
  static const int _advertisedNameLength = 10;
  // Accept the old Android identifier while users are upgrading the app.
  static const int _legacyAdvertisedNameLength = 26;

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
    required String promiseId,
    required String currentUserId,
    DateTime? promiseTime,
  }) async {
    if (kIsWeb || promiseId.isEmpty || currentUserId.isEmpty) return false;
    try {
      if (!await _transport.isSupported()) return false;
      if (!await _transport.hasPermission()) return false;
      if (!await _transport.isBluetoothOn()) return false;
      return await _presence.hold(
        transport: _transport,
        serviceUuid: _buildAdvertisedServiceUuid(
          promiseId: promiseId,
          userId: currentUserId,
        ),
        localName: _buildAdvertisedAlias(
          promiseId: promiseId,
          userId: currentUserId,
        ),
        promiseTime: promiseTime,
      );
    } catch (_) {
      return false;
    }
  }

  /// Tells the presence the promise time it is held for (it arrived with the
  /// room snapshot, or the promise was rescheduled).
  void updatePresenceSchedule({
    required String promiseId,
    required String currentUserId,
    required DateTime? promiseTime,
  }) {
    if (kIsWeb || promiseId.isEmpty || currentUserId.isEmpty) return;
    _presence.updateSchedule(
      serviceUuid: _buildAdvertisedServiceUuid(
        promiseId: promiseId,
        userId: currentUserId,
      ),
      promiseTime: promiseTime,
    );
  }

  /// The stamp phase is complete for BOTH sides (or the promise is gone):
  /// nobody needs to find this device any more, stop advertising now.
  Future<void> completePresence() => _presence.release();

  Future<SafetyStampVerificationResult> verifyNearbyAndCaptureLocation({
    required String promiseId,
    required String currentUserId,
    required String partnerUserId,
    bool preferGpsOnly = false,
    DateTime? promiseTime,
    Set<String> otherParticipantIds = const <String>{},
  }) async {
    if (kIsWeb || preferGpsOnly) {
      final location = await _captureLocation();
      if (!location.isSuccess) {
        return location;
      }

      return SafetyStampVerificationResult.success(
        message: preferGpsOnly
            ? '상대가 웹에서 접속 중이라 현재 위치를 기준으로 안전도장을 기록했어요.'
            : '웹에서는 현재 위치를 기준으로 안전도장을 기록했어요.',
        rssi: 0,
        location: location.location!,
      );
    }

    final bluetoothReady = await _ensureBluetoothReady();
    if (bluetoothReady != null) {
      return bluetoothReady;
    }

    final localServiceUuid = _buildAdvertisedServiceUuid(
      promiseId: promiseId,
      userId: currentUserId,
    );
    final partnerServiceUuid = _buildAdvertisedServiceUuid(
      promiseId: promiseId,
      userId: partnerUserId,
    );
    final localAlias = _buildAdvertisedAlias(
      promiseId: promiseId,
      userId: currentUserId,
    );
    // A group room (3:3 season meeting) has no single partner: any other
    // participant of the meeting who is nearby confirms the arrival.
    final otherPartnerIds = otherParticipantIds
        .where(
          (id) => id.isNotEmpty && id != currentUserId && id != partnerUserId,
        )
        .toSet();
    final otherPartnerServiceUuids = <String>{
      for (final id in otherPartnerIds)
        _buildAdvertisedServiceUuid(promiseId: promiseId, userId: id),
    };
    final partnerAliases = <String>{
      for (final id in <String>{partnerUserId, ...otherPartnerIds}) ...[
        _buildAdvertisedAlias(promiseId: promiseId, userId: id),
        // A recently built iOS app can still be paired with an older Android
        // build that is broadcasting the previous 26-byte identifier.
        _buildAdvertisedAlias(
          promiseId: promiseId,
          userId: id,
          maxLength: _legacyAdvertisedNameLength,
        ),
      ],
    };

    StreamSubscription<int>? scanSubscription;

    try {
      final isAdvertising = await _presence.hold(
        transport: _transport,
        serviceUuid: localServiceUuid,
        localName: localAlias,
        promiseTime: promiseTime,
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
      final nearby = Completer<int?>();
      scanSubscription = _transport
          .scanForPartner(
            partnerServiceUuid: partnerServiceUuid,
            legacyServiceUuid: _legacyServiceUuid,
            partnerNames: partnerAliases,
            timeout: _scanTimeout,
            otherPartnerServiceUuids: otherPartnerServiceUuids,
          )
          .listen(
            (rssi) {
              if (rssi >= _nearbyRssiThreshold && !nearby.isCompleted) {
                nearby.complete(rssi);
              }
            },
            onError: (Object error) {
              if (!nearby.isCompleted) nearby.completeError(error);
            },
          );

      final rssi = await nearby.future.timeout(
        _scanTimeout,
        onTimeout: () => null,
      );

      if (rssi == null) {
        return SafetyStampVerificationResult.failure(
          failure: SafetyStampVerificationFailure.partnerNotNearby,
          message: '상대방이 충분히 가까이 있어야 안전도장을 찍을 수 있어요. 휴대폰을 더 가까이 두고 다시 시도해주세요.',
        );
      }

      final location = await _captureLocation();
      if (!location.isSuccess) return location;

      return SafetyStampVerificationResult.success(
        message: '근처에서 상대방과 현재 위치가 확인되었어요.',
        rssi: rssi,
        location: location.location!,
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

  String _buildAdvertisedAlias({
    required String promiseId,
    required String userId,
    int maxLength = _advertisedNameLength,
  }) {
    final digest = sha1.convert('$promiseId::$userId'.codeUnits).toString();
    return 'SYN${digest.substring(0, maxLength - 3)}';
  }

  String _buildAdvertisedServiceUuid({
    required String promiseId,
    required String userId,
  }) {
    final digest = sha1.convert('$promiseId::$userId'.codeUnits).toString();
    final variantNibble =
        ((int.parse(digest.substring(16, 17), radix: 16) & 0x3) | 0x8)
            .toRadixString(16);

    // Turn the first 128 bits of the digest into a valid UUID. The version and
    // variant bits make the value acceptable to CoreBluetooth and Android's
    // UUID parser while retaining deterministic, promise-scoped identity.
    return '${digest.substring(0, 8)}-${digest.substring(8, 12)}-4${digest.substring(13, 16)}-$variantNibble${digest.substring(17, 20)}-${digest.substring(20, 32)}';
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
