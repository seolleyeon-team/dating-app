import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_ble_peripheral/flutter_ble_peripheral.dart';
import 'package:flutter_blue_plus/flutter_blue_plus.dart';

/// The beacon format of the safety stamp (server contract:
/// functions/src/safetyStampProximity.ts).
///
/// A beacon is a promise-scoped service UUID plus a short-lived token of
/// seven lowercase hex characters, both issued by the server. The token is
/// what an observer reports back; it is carried differently per platform
/// because of what each radio API can advertise:
///  * iOS (CoreBluetooth) can only advertise a local name next to the UUID:
///    `SYN<token>`, exactly 10 bytes.
///  * Android has no room for a 10-byte name next to a 128-bit UUID in a
///    legacy advertisement and the plugin does not set one: the token goes
///    into four bytes of manufacturer data under [manufacturerId].
/// A scanner on either platform reads both forms into the same token.
abstract final class SafetyStampBeaconFormat {
  /// 0xFFFF: the Bluetooth SIG "no company" id (internal use, not shipped
  /// as anybody's product id).
  static const int manufacturerId = 0xFFFF;
  static const String localNamePrefix = 'SYN';
  static final RegExp _token = RegExp(r'^[0-9a-f]{7}$');
  static final RegExp _serviceUuid = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  );

  static bool isToken(String value) => _token.hasMatch(value);

  static bool isServiceUuid(String value) => _serviceUuid.hasMatch(value);

  static String localName(String token) => '$localNamePrefix$token';

  /// The 28-bit token as four big-endian bytes.
  static Uint8List manufacturerData(String token) {
    final value = int.parse(token, radix: 16);
    return Uint8List.fromList(<int>[
      (value >> 24) & 0xFF,
      (value >> 16) & 0xFF,
      (value >> 8) & 0xFF,
      value & 0xFF,
    ]);
  }

  static String? tokenFromLocalName(String? name) {
    final trimmed = (name ?? '').trim();
    if (!trimmed.startsWith(localNamePrefix)) return null;
    final token = trimmed.substring(localNamePrefix.length).toLowerCase();
    return isToken(token) ? token : null;
  }

  static String? tokenFromManufacturerData(List<int>? bytes) {
    if (bytes == null || bytes.length != 4) return null;
    final value =
        (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    if (value < 0 || value > 0x0FFFFFFF) return null;
    return value.toRadixString(16).padLeft(7, '0');
  }

  /// The token of an observed advertisement, whichever form carried it.
  static String? tokenOf({
    String? localName,
    Map<int, List<int>> manufacturerData = const <int, List<int>>{},
  }) {
    return tokenFromLocalName(localName) ??
        tokenFromManufacturerData(manufacturerData[manufacturerId]);
  }
}

/// One observed advertisement of a beacon the scan was looking for.
@immutable
class SafetyStampSighting {
  const SafetyStampSighting({
    required this.serviceUuid,
    required this.rssi,
    this.token,
  });

  /// Lowercase 128-bit form of the service UUID that matched.
  final String serviceUuid;
  final int rssi;

  /// Null when the advertisement carried none (an iOS app advertising from
  /// the background drops its local name).
  final String? token;
}

/// The platform Bluetooth LE operations the safety-stamp proximity check
/// needs. The service owns the lifecycle (who advertises, for how long);
/// this seam only talks to the radio, so the lifecycle is unit-testable.
abstract class SafetyStampBleTransport {
  Future<bool> isSupported();

  /// Whether the Bluetooth permissions are already granted. Never prompts.
  Future<bool> hasPermission();

  /// Asks the user for the Bluetooth permissions.
  Future<bool> requestPermission();

  /// Whether the adapter is on right now. Never prompts.
  Future<bool> isBluetoothOn();

  /// Waits for the adapter and, on Android, asks the user to turn it on.
  Future<bool> ensureBluetoothOn();

  /// Starts (or replaces) the advertisement of the beacon
  /// ([serviceUuid], [token]). Returns whether the platform reports it as
  /// running.
  Future<bool> startAdvertising({
    required String serviceUuid,
    required String token,
  });

  Future<bool> isAdvertising();
  Future<void> stopAdvertising();

  /// Scans for the beacons [serviceUuids] — the OPPOSING side's, as issued
  /// by the server — and emits every matching sighting until [timeout] or
  /// [stopScan]. Nothing else on the air is reported: not the user's own
  /// advertisement, not a teammate's, not another meeting's.
  Stream<SafetyStampSighting> scanForBeacons({
    required Set<String> serviceUuids,
    required Duration timeout,
  });

  Future<void> stopScan();
}

/// FND-C3-3 - when iOS may be made to ask for the Bluetooth permission.
///
/// flutter_ble_peripheral creates its CBPeripheralManager when the native
/// plugin is registered, and creating a Bluetooth manager is what makes iOS
/// show the permission prompt. Registered at launch, the plugin could make a
/// new user see that prompt on first run, before any safety stamp. The iOS
/// runner (ios/Runner/AppDelegate.swift) therefore holds that registration
/// back and performs it when this gate asks.
///
/// The rule: the plugin is not touched - so nothing is registered and iOS
/// asks nothing - until either the permission is already granted
/// ([usable]) or the user pressed the stamp button ([requestAccess]).
///
/// On Android, and on an iOS runner without the channel (an older native
/// side: the plugin was registered at launch), the gate is always open.
class SafetyStampIosPeripheralGate {
  SafetyStampIosPeripheralGate({
    MethodChannel channel = const MethodChannel(channelName),
    @visibleForTesting bool? isIos,
    @visibleForTesting this.pollInterval = const Duration(milliseconds: 300),
    @visibleForTesting this.maxPolls = 100,
  }) : _channel = channel,
       _isIosOverride = isIos;

  static const String channelName = 'com.seolleyeon.app/safety_stamp_bluetooth';

  /// CBManagerAuthorization raw values.
  static const int notDetermined = 0;
  static const int allowedAlways = 3;

  final MethodChannel _channel;
  final bool? _isIosOverride;
  final Duration pollInterval;
  final int maxPolls;
  bool _registered = false;

  bool get _isIos =>
      _isIosOverride ??
      (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS);

  /// The current authorization, or null when the runner has no such channel.
  Future<int?> _authorization() async {
    try {
      return await _channel.invokeMethod<int>('authorization');
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  Future<void> _register() async {
    try {
      await _channel.invokeMethod<Object?>('ensurePeripheralPlugin');
    } on MissingPluginException {
      // An older runner: the plugin was registered at launch.
    } on PlatformException {
      // Same: fall through to the plugin, which reports its own state.
    }
    _registered = true;
  }

  /// Whether the peripheral plugin may be used right now WITHOUT making iOS
  /// ask. False means: not permitted yet, leave the plugin alone.
  Future<bool> usable() async {
    if (!_isIos || _registered) return true;
    final authorization = await _authorization();
    if (authorization != null && authorization != allowedAlways) return false;
    await _register();
    return true;
  }

  /// The user asked for a stamp: registers the plugin, which is the moment
  /// iOS shows its prompt when nothing was decided yet, and then waits for
  /// the user's answer (bounded) so the caller reads the decided state.
  Future<void> requestAccess() async {
    if (!_isIos || _registered) return;
    final before = await _authorization();
    await _register();
    if (before != notDetermined) return;
    for (var i = 0; i < maxPolls; i++) {
      if (await _authorization() != notDetermined) return;
      await Future<void>.delayed(pollInterval);
    }
  }
}

/// flutter_ble_peripheral (advertising) + flutter_blue_plus (scanning).
class FlutterSafetyStampBleTransport implements SafetyStampBleTransport {
  FlutterSafetyStampBleTransport({
    FlutterBlePeripheral? peripheral,
    SafetyStampIosPeripheralGate? iosGate,
  }) : _peripheral = peripheral ?? FlutterBlePeripheral(),
       _iosGate = iosGate ?? SafetyStampIosPeripheralGate();

  final FlutterBlePeripheral _peripheral;

  // FND-C3-3: every use of [_peripheral] goes through this gate first.
  final SafetyStampIosPeripheralGate _iosGate;

  static const Duration _advertisingReadyTimeout = Duration(seconds: 3);
  static const Duration _peripheralReadyTimeout = Duration(seconds: 5);

  @override
  Future<bool> isSupported() async {
    // FND-C3-3: the first call into flutter_blue_plus creates its
    // CBCentralManager, which makes iOS ask as well. Every iPhone this app
    // runs on has Bluetooth LE, so the plugin is not asked before the
    // permission exists; the permission check that follows says "no".
    if (!await _iosGate.usable()) return true;
    return FlutterBluePlus.isSupported;
  }

  bool _isGrantedPermissionState(BluetoothPeripheralState state) {
    return state == BluetoothPeripheralState.granted ||
        state == BluetoothPeripheralState.ready ||
        state == BluetoothPeripheralState.limited;
  }

  @override
  Future<bool> hasPermission() async {
    if (!await _iosGate.usable()) return false;
    return _isGrantedPermissionState(await _peripheral.hasPermission());
  }

  @override
  Future<bool> requestPermission() async {
    await _iosGate.requestAccess();
    return _isGrantedPermissionState(await _peripheral.requestPermission());
  }

  @override
  Future<bool> isBluetoothOn() async {
    if (!await _iosGate.usable()) return false;
    return _peripheral.isBluetoothOn;
  }

  @override
  Future<bool> ensureBluetoothOn() async {
    if (!await _iosGate.usable()) return false;
    final adapterState = await FlutterBluePlus.adapterState
        .where((state) => state != BluetoothAdapterState.unknown)
        .first;
    if (adapterState != BluetoothAdapterState.on &&
        defaultTargetPlatform == TargetPlatform.android) {
      final enabled = await _peripheral.enableBluetooth();
      if (enabled) {
        await FlutterBluePlus.adapterState
            .where((state) => state == BluetoothAdapterState.on)
            .first
            .timeout(
              const Duration(seconds: 5),
              onTimeout: () {
                return BluetoothAdapterState.off;
              },
            );
      }
    }

    final deadline = DateTime.now().add(_peripheralReadyTimeout);
    while (DateTime.now().isBefore(deadline)) {
      if (await _peripheral.isBluetoothOn) return true;
      await Future<void>.delayed(const Duration(milliseconds: 200));
    }
    return false;
  }

  @override
  Future<bool> startAdvertising({
    required String serviceUuid,
    required String token,
  }) async {
    // Both carriers are always set; each platform uses the one it supports
    // (see SafetyStampBeaconFormat).
    final advertiseData = AdvertiseData(
      serviceUuid: serviceUuid,
      localName: SafetyStampBeaconFormat.localName(token),
      manufacturerId: SafetyStampBeaconFormat.manufacturerId,
      manufacturerData: SafetyStampBeaconFormat.manufacturerData(token),
    );

    if (!await _iosGate.usable()) return false;
    await _peripheral.stop();
    await _peripheral.start(advertiseData: advertiseData);
    final deadline = DateTime.now().add(_advertisingReadyTimeout);
    while (DateTime.now().isBefore(deadline)) {
      if (await _peripheral.isAdvertising) return true;
      await Future<void>.delayed(const Duration(milliseconds: 150));
    }
    return false;
  }

  @override
  Future<bool> isAdvertising() async {
    if (!await _iosGate.usable()) return false;
    return _peripheral.isAdvertising;
  }

  @override
  Future<void> stopAdvertising() async {
    // Never registered means never advertised: nothing to stop.
    if (!await _iosGate.usable()) return;
    await _peripheral.stop();
  }

  @override
  Stream<SafetyStampSighting> scanForBeacons({
    required Set<String> serviceUuids,
    required Duration timeout,
  }) {
    final wanted = <String>{
      for (final uuid in serviceUuids) uuid.toLowerCase(),
    };
    late final StreamController<SafetyStampSighting> controller;
    StreamSubscription<List<ScanResult>>? subscription;

    controller = StreamController<SafetyStampSighting>(
      onListen: () async {
        if (wanted.isEmpty) {
          await controller.close();
          return;
        }
        subscription = FlutterBluePlus.onScanResults.listen((results) {
          for (final result in results) {
            final advertisement = result.advertisementData;
            String? matched;
            for (final guid in advertisement.serviceUuids) {
              final uuid = guid.str128.toLowerCase();
              if (wanted.contains(uuid)) {
                matched = uuid;
                break;
              }
            }
            // Only an advertisement that carries one of the wanted UUIDs is
            // a sighting. There is no name-only match any more.
            if (matched == null) continue;
            if (controller.isClosed) continue;
            controller.add(
              SafetyStampSighting(
                serviceUuid: matched,
                rssi: result.rssi,
                token: SafetyStampBeaconFormat.tokenOf(
                  localName: advertisement.advName,
                  manufacturerData: advertisement.manufacturerData,
                ),
              ),
            );
          }
        }, onError: controller.addError);
        try {
          await FlutterBluePlus.startScan(
            // Filtering by service UUID is also what lets a foreground iOS
            // scanner find an iOS advertisement that is in the background.
            withServices: [for (final uuid in wanted) Guid(uuid)],
            timeout: timeout,
            androidUsesFineLocation: true,
          );
        } catch (error, stackTrace) {
          if (!controller.isClosed) controller.addError(error, stackTrace);
        }
      },
      onCancel: () async {
        await subscription?.cancel();
      },
    );
    return controller.stream;
  }

  @override
  Future<void> stopScan() async {
    if (FlutterBluePlus.isScanningNow) {
      await FlutterBluePlus.stopScan();
    }
  }
}
