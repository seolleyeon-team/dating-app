import 'dart:convert';

import '../../../services/protected_local_store.dart';
import '../models/safety_stamp_log_entry.dart';

/// The user's own safety-stamp log (where and when, with whom).
///
/// RES-14: it holds coordinates and the counterpart's name, so it must not
/// leave the device. On iOS it used to live in user defaults, which are part
/// of every backup; it is now kept in the backup-excluded store
/// ([ProtectedLocalStore]), and a log still found under the old key is moved
/// there on first use. If that store cannot be written the entry is NOT
/// persisted anywhere - the stamp itself is on the server, this is only a
/// convenience copy.
class SafetyStampLogCacheService {
  SafetyStampLogCacheService({ProtectedLocalStore? store}) : _store = store;

  static const String _cacheKeyPrefix = 'safety_stamp_logs_';

  final ProtectedLocalStore? _store;

  ProtectedLocalStore get _protected => _store ?? ProtectedLocalStore.instance;

  Future<List<SafetyStampLogEntry>> getLogs(String userId) async {
    final raw = await _protected.read(_cacheKeyPrefix + userId);
    if (raw == null || raw.trim().isEmpty) {
      return const <SafetyStampLogEntry>[];
    }

    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List) {
        return const <SafetyStampLogEntry>[];
      }

      final logs = decoded
          .whereType<Map>()
          .map(
            (item) =>
                SafetyStampLogEntry.fromJson(Map<String, dynamic>.from(item)),
          )
          .toList();
      logs.sort((a, b) => b.stampedAt.compareTo(a.stampedAt));
      return logs;
    } catch (_) {
      return const <SafetyStampLogEntry>[];
    }
  }

  Future<void> saveLog(String userId, SafetyStampLogEntry log) async {
    final logs = await getLogs(userId);

    final nextLogs = [log, ...logs.where((item) => item.logId != log.logId)]
      ..sort((a, b) => b.stampedAt.compareTo(a.stampedAt));

    await _protected.write(
      _cacheKeyPrefix + userId,
      jsonEncode(nextLogs.map((item) => item.toJson()).toList()),
      // Coordinates never fall back into user defaults.
      fallbackToPreferences: false,
    );
  }
}
