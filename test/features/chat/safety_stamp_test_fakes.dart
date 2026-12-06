import 'dart:async';

import 'package:seolleyeon/features/chat/models/safety_stamp_verification.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_ble_transport.dart';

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
}

/// A fake radio. Nothing here is real Bluetooth: it only records what the
/// service asked for and lets two fakes "see" each other through [FakeAir].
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
  String? localName;

  /// RSSI this device measures for the partner.
  int measuredRssi = -60;

  int permissionPrompts = 0;
  int bluetoothPrompts = 0;
  int startCalls = 0;
  int stopCalls = 0;
  int scanStarts = 0;
  int activeScans = 0;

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
    required String localName,
  }) async {
    startCalls += 1;
    if (!bluetoothOn || !permissionGranted) return false;
    this.serviceUuid = serviceUuid;
    this.localName = localName;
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
  Stream<int> scanForPartner({
    required String partnerServiceUuid,
    required String legacyServiceUuid,
    required Set<String> partnerNames,
    required Duration timeout,
    Set<String> otherPartnerServiceUuids = const <String>{},
  }) {
    late final StreamController<int> controller;
    StreamSubscription<void>? airSubscription;
    final wanted = {partnerServiceUuid, ...otherPartnerServiceUuids};
    void report() {
      if (controller.isClosed || !wanted.any(_air.isOnAir)) return;
      controller.add(measuredRssi);
    }

    controller = StreamController<int>(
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
