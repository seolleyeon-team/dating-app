import 'dart:async';

import 'package:seolleyeon/features/chat/models/safety_stamp_verification.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_ble_transport.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';

/// What is currently on air, shared by the simulated devices.
class FakeAir {
  final Set<FakeStampTransport> _advertisers = {};
  final StreamController<void> _changed = StreamController<void>.broadcast(
    sync: true,
  );

  void update() => _changed.add(null);

  bool isOnAir(String serviceUuid) => _advertisers.any(
    (device) => device.advertising && device.serviceUuid == serviceUuid,
  );

  Iterable<FakeStampTransport> get onAir =>
      _advertisers.where((device) => device.advertising);
}

/// A fake radio. Nothing here is real Bluetooth: it only records what the
/// service asked for and lets fakes "see" each other through [FakeAir].
class FakeStampTransport implements SafetyStampBleTransport {
  FakeStampTransport(this._air) {
    _air._advertisers.add(this);
  }

  final FakeAir _air;
  bool supported = true;
  bool permissionGranted = true;
  bool grantOnRequest = true;
  bool bluetoothOn = true;
  bool advertising = false;
  String? serviceUuid;
  String? token;

  /// False simulates an iOS app advertising from the background: the service
  /// UUID is on air, the token (local name) is not.
  bool advertisesToken = true;

  /// A real radio does not hear itself. True makes this fake report its own
  /// advertisement too, to prove the service ignores it.
  bool hearsItself = false;

  /// RSSI this device measures for anybody it sees.
  int measuredRssi = -60;

  int permissionPrompts = 0;
  int bluetoothPrompts = 0;
  int startCalls = 0;
  int stopCalls = 0;
  int scanStarts = 0;
  int activeScans = 0;

  /// The service UUIDs of the last scan.
  Set<String> lastScanTargets = const <String>{};

  @override
  Future<bool> isSupported() async => supported;

  @override
  Future<bool> hasPermission() async => permissionGranted;

  @override
  Future<bool> requestPermission() async {
    permissionPrompts += 1;
    permissionGranted = grantOnRequest;
    return permissionGranted;
  }

  @override
  Future<bool> isBluetoothOn() async => bluetoothOn;

  @override
  Future<bool> ensureBluetoothOn() async {
    if (!bluetoothOn) bluetoothPrompts += 1;
    return bluetoothOn;
  }

  @override
  Future<bool> startAdvertising({
    required String serviceUuid,
    required String token,
  }) async {
    startCalls += 1;
    if (!bluetoothOn || !permissionGranted) return false;
    this.serviceUuid = serviceUuid;
    this.token = token;
    advertising = true;
    _air.update();
    return true;
  }

  @override
  Future<bool> isAdvertising() async => advertising;

  @override
  Future<void> stopAdvertising() async {
    stopCalls += 1;
    advertising = false;
    _air.update();
  }

  /// The OS silently drops the advertisement (suspension, radio reset).
  void dropAdvertisement() {
    advertising = false;
    _air.update();
  }

  @override
  Stream<SafetyStampSighting> scanForBeacons({
    required Set<String> serviceUuids,
    required Duration timeout,
  }) {
    late final StreamController<SafetyStampSighting> controller;
    StreamSubscription<void>? airSubscription;
    lastScanTargets = Set<String>.of(serviceUuids);
    void report() {
      if (controller.isClosed) return;
      // Like a real scan filter: only the asked-for service UUIDs.
      for (final device in _air.onAir.toList()) {
        if (identical(device, this) && !hearsItself) continue;
        final uuid = device.serviceUuid;
        if (uuid == null || !serviceUuids.contains(uuid)) continue;
        controller.add(
          SafetyStampSighting(
            serviceUuid: uuid,
            rssi: measuredRssi,
            token: device.advertisesToken ? device.token : null,
          ),
        );
      }
    }

    controller = StreamController<SafetyStampSighting>(
      onListen: () {
        scanStarts += 1;
        activeScans += 1;
        airSubscription = _air._changed.stream.listen((_) => report());
        report();
      },
      // `async` on purpose: the returned future must belong to the test's
      // fake-async zone (see safety_stamp_presence_lifecycle_test.dart).
      onCancel: () async {
        activeScans -= 1;
        unawaited(airSubscription?.cancel());
      },
    );
    return controller.stream;
  }

  @override
  Future<void> stopScan() async {}
}

/// Stands in for `prepareSafetyStampProximity`: it knows who is on which
/// side and hands every caller its own beacon plus the beacons of the OTHER
/// side. Not the real derivation (that is HMAC on the server, covered by
/// functions/src/safetyStampProximity.test.ts) - only its shape: a UUID per
/// (promise, participant), a token per (promise, participant, slot).
class FakeBeaconServer {
  FakeBeaconServer(this.sideByUserId);

  /// uid -> side label. Two participants are opposed when the labels differ.
  final Map<String, String> sideByUserId;

  /// Advancing the slot changes every token, as the server clock does.
  int slot = 0;
  int prepareCalls = 0;
  bool failing = false;
  Duration refreshAfter = const Duration(minutes: 4);

  static int _fnv(String input) {
    var hash = 0x811c9dc5;
    for (final unit in input.codeUnits) {
      hash = ((hash ^ unit) * 0x01000193) & 0xFFFFFFFF;
    }
    return hash;
  }

  static String _hex(String input, int digits) {
    final buffer = StringBuffer();
    for (var i = 0; buffer.length < digits; i++) {
      buffer.write(_fnv('$i|$input').toRadixString(16).padLeft(8, '0'));
    }
    return buffer.toString().substring(0, digits);
  }

  String uuidOf(String promiseId, String userId) {
    final h = _hex('uuid|$promiseId|$userId', 32);
    // Same shape as the server's (a version-4 style UUID).
    return '${h.substring(0, 8)}-${h.substring(8, 12)}-'
        '4${h.substring(13, 16)}-8${h.substring(17, 20)}-${h.substring(20)}';
  }

  String tokenOf(String promiseId, String userId, [int? atSlot]) =>
      _hex('token|$promiseId|$userId|${atSlot ?? slot}', 7);

  /// Whether [token] is what [userId]'s beacon shows now.
  bool isCurrentToken(String promiseId, String userId, String? token) =>
      token == tokenOf(promiseId, userId);

  SafetyStampBeaconPlan planFor(String promiseId, String userId) {
    final side = sideByUserId[userId];
    return SafetyStampBeaconPlan(
      selfServiceUuid: uuidOf(promiseId, userId),
      selfToken: tokenOf(promiseId, userId),
      targetServiceUuids: {
        for (final entry in sideByUserId.entries)
          if (entry.key != userId && side != null && entry.value != side)
            uuidOf(promiseId, entry.key),
      },
      refreshAfter: refreshAfter,
    );
  }

  SafetyStampBeaconSource sourceFor(String userId) {
    return ({required String roomId, required String promiseId}) async {
      prepareCalls += 1;
      if (failing) throw StateError('prepare failed');
      return planFor(promiseId, userId);
    };
  }
}

SafetyStampVerificationResult fakeLocationFix() =>
    SafetyStampVerificationResult.success(
      message: 'ok',
      rssi: 0,
      location: SafetyStampLocationSnapshot(
        latitude: 37.56,
        longitude: 126.93,
        accuracyMeters: 5,
        capturedAt: DateTime.utc(2026, 12, 5, 9),
      ),
    );
