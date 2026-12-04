import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// RES-14: local values that must not travel in a device backup.
///
/// On iOS `SharedPreferences` is `NSUserDefaults`, a plist that is part of
/// every iCloud / Finder backup and that cannot be excluded key by key. The
/// values kept here are personal (the safety-stamp location log, the
/// onboarding draft, the student e-mail, the pending adult-verification
/// result, the pending invite token), so on iOS they are stored as files in
/// a directory the app marks "excluded from backup"
/// (`Application Support/SeolleyeonProtected`, see `AppDelegate.swift`).
///
/// Android needs nothing: the app sets `allowBackup=false`
/// (test/android_backup_contract_test.dart), so there, and on every other
/// platform, the values stay in `SharedPreferences` as before.
///
/// Migration: a value still found in user defaults is copied to the
/// protected directory the first time it is read or rewritten, and the old
/// key is removed. It is idempotent - a leftover old key is removed again
/// whenever it is seen.
class ProtectedLocalStore {
  ProtectedLocalStore({ProtectedStorageBackend? backend})
    : _backendOverride = backend,
      _useDefaultBackend = false;

  ProtectedLocalStore._platform()
    : _backendOverride = null,
      _useDefaultBackend = true;

  /// The store the app uses. Tests may replace it.
  static ProtectedLocalStore instance = ProtectedLocalStore._platform();

  @visibleForTesting
  static void resetInstance() {
    instance = ProtectedLocalStore._platform();
  }

  final ProtectedStorageBackend? _backendOverride;
  final bool _useDefaultBackend;

  static const ProtectedStorageBackend _iosBackend =
      MethodChannelProtectedStorageBackend();

  /// The backup-excluded file store, or null where user defaults are not
  /// backed up (everything but iOS).
  ProtectedStorageBackend? get _backend {
    if (!_useDefaultBackend) return _backendOverride;
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.iOS) return null;
    return _iosBackend;
  }

  /// Reads [key], migrating a value that is still in user defaults.
  Future<String?> read(String key) async {
    final prefs = await SharedPreferences.getInstance();
    final backend = _backend;
    if (backend == null) return prefs.getString(key);

    final legacy = prefs.getString(key);
    try {
      final stored = await backend.read(key);
      if (stored != null) {
        // A migration that was interrupted after the copy: finish it.
        if (legacy != null) await prefs.remove(key);
        return stored;
      }
      if (legacy == null) return null;
      await backend.write(key, legacy);
      await prefs.remove(key);
      return legacy;
    } on PlatformException {
      return legacy;
    } on MissingPluginException {
      return legacy;
    }
  }

  /// Writes [key] to the protected directory and removes the old key.
  ///
  /// When the protected directory cannot be used: with
  /// [fallbackToPreferences] the value is kept in user defaults so the flow
  /// that needs it still works (sign-in, onboarding); without it the value
  /// is not persisted at all and false is returned (the stamp location log
  /// is a convenience copy - it is better lost than backed up).
  Future<bool> write(
    String key,
    String value, {
    bool fallbackToPreferences = true,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    final backend = _backend;
    if (backend == null) {
      await prefs.setString(key, value);
      return true;
    }
    try {
      await backend.write(key, value);
      await prefs.remove(key);
      return true;
    } on PlatformException {
      return _writeFallback(prefs, key, value, fallbackToPreferences);
    } on MissingPluginException {
      return _writeFallback(prefs, key, value, fallbackToPreferences);
    }
  }

  Future<bool> _writeFallback(
    SharedPreferences prefs,
    String key,
    String value,
    bool fallbackToPreferences,
  ) async {
    // Not persisted. A value that is still under the old key is left as it
    // is (no worse than before, and nothing the user had is lost); it moves
    // as soon as the protected directory works.
    if (!fallbackToPreferences) return false;
    await prefs.setString(key, value);
    return true;
  }

  /// Removes [key] from both places.
  Future<void> delete(String key) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(key);
    final backend = _backend;
    if (backend == null) return;
    try {
      await backend.delete(key);
    } on PlatformException {
      // Nothing to remove, or the directory is unavailable.
    } on MissingPluginException {
      // No native side (not iOS).
    }
  }

  /// Removes every protected file. User defaults are the caller's business.
  Future<void> deleteAll() async {
    final backend = _backend;
    if (backend == null) return;
    try {
      await backend.deleteAll();
    } on PlatformException {
      // See [delete].
    } on MissingPluginException {
      // See [delete].
    }
  }
}

/// Where protected values are stored when user defaults are backed up.
abstract class ProtectedStorageBackend {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
  Future<void> deleteAll();
}

/// The iOS implementation: `AppDelegate.swift` keeps one file per key in a
/// directory it marks `isExcludedFromBackup` on every use.
class MethodChannelProtectedStorageBackend implements ProtectedStorageBackend {
  const MethodChannelProtectedStorageBackend();

  static const String channelName = 'com.seolleyeon.app/protected_storage';
  static const MethodChannel _channel = MethodChannel(channelName);

  @override
  Future<String?> read(String key) =>
      _channel.invokeMethod<String>('read', {'key': key});

  @override
  Future<void> write(String key, String value) =>
      _channel.invokeMethod<void>('write', {'key': key, 'value': value});

  @override
  Future<void> delete(String key) =>
      _channel.invokeMethod<void>('delete', {'key': key});

  @override
  Future<void> deleteAll() => _channel.invokeMethod<void>('deleteAll');
}
