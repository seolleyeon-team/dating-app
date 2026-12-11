enum SafetyStampVerificationFailure {
  bluetoothUnsupported,
  bluetoothPermissionDenied,
  bluetoothOff,
  locationServiceDisabled,
  locationPermissionDenied,
  locationUnavailable,
  partnerNotNearby,
  unknown,
}

class SafetyStampLocationSnapshot {
  const SafetyStampLocationSnapshot({
    required this.latitude,
    required this.longitude,
    required this.accuracyMeters,
    required this.capturedAt,
  });

  final double latitude;
  final double longitude;
  final double accuracyMeters;
  final DateTime capturedAt;

  Map<String, dynamic> toMap() {
    return {
      'latitude': latitude,
      'longitude': longitude,
      'accuracyMeters': accuracyMeters,
      'capturedAt': capturedAt.toIso8601String(),
    };
  }
}

/// The advertisement this device observed: a beacon the server issued to a
/// participant of the other side. It is sent with the stamp as `proximity`
/// and checked by the server; it is never stored with the stamp record
/// (the token is a short-lived secret of the observed device).
class SafetyStampProximityEvidence {
  const SafetyStampProximityEvidence({required this.serviceUuid, this.token});

  final String serviceUuid;

  /// Null for a sighting without a token (iOS background advertisement).
  final String? token;

  Map<String, dynamic> toRequestMap() {
    return {'serviceUuid': serviceUuid, if (token != null) 'token': token};
  }
}

class SafetyStampVerificationResult {
  const SafetyStampVerificationResult._({
    required this.isSuccess,
    required this.message,
    this.failure,
    this.rssi,
    this.location,
    this.proximity,
  });

  final bool isSuccess;
  final String message;
  final SafetyStampVerificationFailure? failure;
  final int? rssi;
  final SafetyStampLocationSnapshot? location;
  final SafetyStampProximityEvidence? proximity;

  factory SafetyStampVerificationResult.success({
    required String message,
    required int rssi,
    required SafetyStampLocationSnapshot location,
    SafetyStampProximityEvidence? proximity,
  }) {
    return SafetyStampVerificationResult._(
      isSuccess: true,
      message: message,
      rssi: rssi,
      location: location,
      proximity: proximity,
    );
  }

  factory SafetyStampVerificationResult.failure({
    required SafetyStampVerificationFailure failure,
    required String message,
  }) {
    return SafetyStampVerificationResult._(
      isSuccess: false,
      message: message,
      failure: failure,
    );
  }

  Map<String, dynamic> toFirestoreMap({
    required String phase,
    required String verifierUserId,
  }) {
    return {
      'phase': phase,
      'verifierUserId': verifierUserId,
      'verifiedAt': DateTime.now().toIso8601String(),
      'rssi': rssi,
      'location': location?.toMap(),
    };
  }
}
