import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:uuid/uuid.dart';

import '../../../services/auth_service.dart';
import '../../../services/firebase_runtime.dart';
import '../utils/safety_stamp_availability.dart';

class ChatService {
  final FirebaseFirestore _firestore = FirebaseFirestore.instance;
  final FirebaseFunctions _functions = FirebaseFunctions.instanceFor(
    region: firebaseFunctionsRegion,
  );
  final AuthService _authService = AuthService();

  static Map<String, dynamic> _coerceStringMap(dynamic raw) {
    if (raw is Map) {
      return Map<String, dynamic>.from(raw as Map<Object?, Object?>);
    }
    return <String, dynamic>{};
  }

  static Map<String, dynamic> _promisePlaceExtras({
    String? placeId,
    String? placeAddress,
    double? placeLat,
    double? placeLng,
  }) {
    final m = <String, dynamic>{};
    if (placeId != null && placeId.isNotEmpty) m['placeId'] = placeId;
    if (placeAddress != null && placeAddress.isNotEmpty) {
      m['placeAddress'] = placeAddress;
    }
    if (placeLat != null) m['placeLat'] = placeLat;
    if (placeLng != null) m['placeLng'] = placeLng;
    return m;
  }

  String buildDirectRoomId(String userA, String userB) {
    final ids = [userA, userB]..sort();
    return 'dm_${ids[0]}_${ids[1]}';
  }

  Stream<QuerySnapshot<Map<String, dynamic>>> chatRoomsStream(String userId) {
    return _firestore
        .collection('chat_rooms')
        .where('participantIds', arrayContains: userId)
        .orderBy('updatedAt', descending: true)
        .snapshots();
  }

  /// P0-2: bounded message history.
  ///
  /// The room screen keeps ONE realtime listener on the newest page and loads
  /// older history with one-shot cursor queries ([olderMessagesPage]). The
  /// pre-existing unbounded `messagesStream` (every message, forever) is
  /// gone: a chat's cost no longer grows with its history.
  static const int messagePageSize = 50;

  Query<Map<String, dynamic>> _messagesNewestFirst(String roomId) {
    return _firestore
        .collection('chat_rooms')
        .doc(roomId)
        .collection('messages')
        .orderBy('createdAt', descending: true)
        .orderBy(FieldPath.documentId, descending: true);
  }

  Stream<QuerySnapshot<Map<String, dynamic>>> latestMessagesStream(
    String roomId, {
    int limit = messagePageSize,
  }) {
    return _messagesNewestFirst(roomId).limit(limit).snapshots();
  }

  Future<QuerySnapshot<Map<String, dynamic>>> olderMessagesPage(
    String roomId, {
    required DocumentSnapshot<Map<String, dynamic>> startAfter,
    int limit = messagePageSize,
  }) {
    return _messagesNewestFirst(
      roomId,
    ).startAfterDocument(startAfter).limit(limit).get();
  }

  /// Every message of one promise (request → confirmed / cancelled …) so a
  /// promise card whose request fell outside the loaded window renders whole.
  Future<QuerySnapshot<Map<String, dynamic>>> promiseMessages(
    String roomId,
    String promiseId,
  ) {
    return _firestore
        .collection('chat_rooms')
        .doc(roomId)
        .collection('messages')
        .where('promiseId', isEqualTo: promiseId)
        .limit(20)
        .get();
  }

  Stream<QuerySnapshot<Map<String, dynamic>>> promisesStream(String roomId) {
    return _firestore
        .collection('chat_rooms')
        .doc(roomId)
        .collection('promises')
        .orderBy('createdAt', descending: false)
        .snapshots();
  }

  Stream<DocumentSnapshot<Map<String, dynamic>>> roomStream(String roomId) {
    return _firestore.collection('chat_rooms').doc(roomId).snapshots();
  }

  /// 블라인드 3:3 미팅 전용 이탈. 멤버십과 대타 충원은 서버만 변경한다.
  Future<void> leaveBlindMeeting({required String meetingId}) async {
    await _functions.httpsCallable('blindMeetingAction').call<dynamic>({
      'action': 'leaveBlindMeeting',
      'meetingId': meetingId,
    });
  }

  Future<bool> cancelExpiredIncompleteSafetyStamp({
    required String roomId,
    required String promiseId,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc(promiseId);
    final now = DateTime.now();
    final cancelledMessageText = '약속이 취소되었어요 (${_formatKoreanDateTime(now)})';

    return _firestore.runTransaction((tx) async {
      final roomSnap = await tx.get(roomRef);
      if (!roomSnap.exists) return false;

      final roomData = roomSnap.data() ?? <String, dynamic>{};
      final activePromiseRaw = roomData['activePromise'];
      if (activePromiseRaw is! Map) return false;

      final activePromise = _coerceStringMap(activePromiseRaw);
      final activePromiseId = activePromise['promiseId']?.toString() ?? '';
      if (activePromiseId.isEmpty || activePromiseId != promiseId) {
        return false;
      }
      if (!isMeetupSafetyStampExpired(activePromise, now: now)) {
        return false;
      }

      final promiseSnap = await tx.get(promiseRef);
      if (!promiseSnap.exists) return false;

      final promiseData = promiseSnap.data() ?? <String, dynamic>{};
      final promiseStatus =
          promiseData['status']?.toString().toLowerCase() ?? '';
      if (promiseStatus == 'cancelled' || promiseStatus == 'completed') {
        return false;
      }

      tx.update(promiseRef, {
        'status': 'cancelled',
        'cancelledAt': FieldValue.serverTimestamp(),
        'cancelledReason': 'safety_stamp_timeout',
        'updatedAt': FieldValue.serverTimestamp(),
      });

      tx.set(roomRef, {
        'activePromise': FieldValue.delete(),
        'lastMessage': cancelledMessageText,
        'lastMessageAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));

      return true;
    });
  }

  static String _formatKoreanDateTime(DateTime dateTime) {
    final local = dateTime.toLocal();
    final hour12 = local.hour == 0
        ? 12
        : (local.hour > 12 ? local.hour - 12 : local.hour);
    final minute = local.minute.toString().padLeft(2, '0');
    final period = local.hour >= 12 ? '오후' : '오전';
    return '${local.month}월 ${local.day}일 $period $hour12:$minute';
  }

  /// 안전도장을 찍는다.
  ///
  /// 도장 주인은 서버가 인증 컨텍스트(auth.uid)에서 직접 정한다. 그래서 이
  /// 메서드는 uid 를 받지 않는다 (블라인드 미팅 쪽 markSafetyStamp 와 동일한
  /// 계약). 기존 도장 목록도 서버가 약속 문서에서 직접 읽으므로, 방 문서의
  /// activePromise 미러를 조작해 도장 상태를 흔들 수 없다.
  ///
  /// [verification] 은 단말이 만든 근접 검증 기록이다. 서버가 재현할 수 없으므로
  /// 호출자 본인 키 아래에 그대로 보관될 뿐, 대면 사실을 증명하지 않는다.
  ///
  /// [proximity] is the observed beacon of a participant of the other side
  /// (`{serviceUuid, token?}`). The server checks it against the beacons it
  /// issued for this promise and refuses the stamp without it.
  Future<void> markSafetyStamp({
    required String roomId,
    required String promiseId,
    required String phase,
    Map<String, dynamic>? verification,
    Map<String, dynamic>? proximity,
  }) async {
    await _functions.httpsCallable('submitSafetyStamp').call<dynamic>({
      'roomId': roomId,
      'promiseId': promiseId,
      'phase': phase,
      if (verification != null) 'verification': verification,
      if (proximity != null) 'proximity': proximity,
    });
  }

  /// P0-2: marks a room read with ONE room-level write of the caller's own
  /// keys (`unreadCounts.{uid} = 0`, `lastReadAt.{uid} = server time`).
  ///
  /// Replaces `markMessagesAsRead`, which read every message of the room and
  /// rewrote every unread one in a single batch (>500 unread failed outright).
  /// firestore.rules accepts exactly this shape and only for the caller's own
  /// keys; the counters themselves are incremented by the server.
  Future<void> markRoomRead({
    required String roomId,
    required String userId,
  }) async {
    await _firestore.collection('chat_rooms').doc(roomId).update({
      FieldPath(['unreadCounts', userId]): 0,
      FieldPath(['lastReadAt', userId]): FieldValue.serverTimestamp(),
    });
  }

  /// Room documents as the unread provider consumes them (id → data).
  Stream<List<MapEntry<String, Map<String, dynamic>?>>> roomsUnreadSource(
    String userId,
  ) {
    return chatRoomsStream(userId).map(
      (snapshot) => snapshot.docs
          .map((doc) => MapEntry(doc.id, doc.data()))
          .toList(growable: false),
    );
  }

  Future<void> ensureDirectRoom({
    String? roomId,
    required String currentUserId,
    required String partnerId,
    required String currentUserName,
    required String partnerName,
    String? currentUserAvatarUrl,
    String? partnerAvatarUrl,
  }) async {
    final ready = await _authService.ensureCanonicalAppSession();
    if (!ready) throw StateError('로그인 세션을 준비하지 못했어요.');
    await _functions.httpsCallable('unlockDirectChat').call<dynamic>({
      'partnerId': partnerId,
    });
  }

  /// Sends one text message through the `sendChatText` callable.
  ///
  /// [clientMessageId] is a sender-scoped idempotency key (P1-2 / P1-11): the
  /// server derives the message document id from it, so a retry after a
  /// timeout — when the first attempt may or may not have committed — lands
  /// on the same message instead of creating a duplicate. Callers that retry
  /// must pass the SAME id they used for the first attempt; a new message
  /// gets a new id (see [newClientMessageId]).
  Future<void> sendTextMessage({
    required String roomId,
    required String senderId,
    required String text,
    String? clientMessageId,
  }) async {
    await _functions.httpsCallable('sendChatText').call<dynamic>({
      'roomId': roomId,
      'text': text.trim(),
      if (clientMessageId != null && clientMessageId.isNotEmpty)
        'clientMessageId': clientMessageId,
    });
  }

  /// A fresh idempotency key for one logical message (matches the server's
  /// `^[A-Za-z0-9_-]{8,64}$` contract).
  static String newClientMessageId() => const Uuid().v4();

  Future<String> createPromise({
    required String roomId,
    required String requestedBy,
    required String requestedTo,
    required DateTime dateTime,
    required String place,
    required String placeCategory,
    String? placeId,
    String? placeAddress,
    double? placeLat,
    double? placeLng,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc();
    final messageRef = roomRef.collection('messages').doc();

    final batch = _firestore.batch();

    final extras = _promisePlaceExtras(
      placeId: placeId,
      placeAddress: placeAddress,
      placeLat: placeLat,
      placeLng: placeLng,
    );

    batch.set(promiseRef, {
      'promiseId': promiseRef.id,
      'messageId': messageRef.id,
      'requestedBy': requestedBy,
      'requestedTo': requestedTo,
      'dateTime': Timestamp.fromDate(dateTime),
      'place': place,
      'placeCategory': placeCategory,
      ...extras,
      'status': 'requested',
      'createdAt': FieldValue.serverTimestamp(),
      'updatedAt': FieldValue.serverTimestamp(),
      'isEdited': false,
      'editedAt': null,
      'acceptedAt': null,
    });

    batch.set(messageRef, {
      'senderId': requestedBy,
      'text': '약속 요청',
      'type': 'promise_request',
      'promiseId': promiseRef.id,
      'dateTime': Timestamp.fromDate(dateTime),
      'place': place,
      'placeCategory': placeCategory,
      ...extras,
      'status': 'requested',
      'isEdited': false,
      'editedAt': null,
      'createdAt': FieldValue.serverTimestamp(),
      'updatedAt': FieldValue.serverTimestamp(),
    });

    batch.set(roomRef, {
      'lastMessage': '약속 요청',
      'lastMessageAt': FieldValue.serverTimestamp(),
      'updatedAt': FieldValue.serverTimestamp(),
    }, SetOptions(merge: true));

    await batch.commit();
    return promiseRef.id;
  }

  Future<void> updatePromise({
    required String roomId,
    required String promiseId,
    required String editedBy,
    required DateTime dateTime,
    required String place,
    required String placeCategory,
    String? placeId,
    String? placeAddress,
    double? placeLat,
    double? placeLng,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc(promiseId);

    await _firestore.runTransaction((tx) async {
      final promiseSnap = await tx.get(promiseRef);
      if (!promiseSnap.exists) {
        throw Exception('약속이 존재하지 않습니다.');
      }

      final oldData = promiseSnap.data()!;
      final messageId = oldData['messageId']?.toString();
      final messageRef = messageId != null && messageId.isNotEmpty
          ? roomRef.collection('messages').doc(messageId)
          : null;

      final oldRequestedBy = oldData['requestedBy']?.toString() ?? '';
      final oldRequestedTo = oldData['requestedTo']?.toString() ?? '';

      String newRequestedTo;
      if (editedBy == oldRequestedBy) {
        newRequestedTo = oldRequestedTo;
      } else if (editedBy == oldRequestedTo) {
        newRequestedTo = oldRequestedBy;
      } else {
        throw Exception('수정 권한이 없는 사용자입니다.');
      }

      final extras = _promisePlaceExtras(
        placeId: placeId,
        placeAddress: placeAddress,
        placeLat: placeLat,
        placeLng: placeLng,
      );

      tx.update(promiseRef, {
        'requestedBy': editedBy,
        'requestedTo': newRequestedTo,
        'dateTime': Timestamp.fromDate(dateTime),
        'place': place,
        'placeCategory': placeCategory,
        ...extras,
        'status': 'requested',
        'acceptedAt': null,
        'updatedAt': FieldValue.serverTimestamp(),
        'isEdited': true,
        'editedAt': FieldValue.serverTimestamp(),
      });

      if (messageRef != null) {
        tx.update(messageRef, {
          'senderId': editedBy,
          'type': 'promise_request',
          'text': '약속 요청',
          'dateTime': Timestamp.fromDate(dateTime),
          'place': place,
          'placeCategory': placeCategory,
          ...extras,
          'status': 'requested',
          'updatedAt': FieldValue.serverTimestamp(),
          'isEdited': true,
          'editedAt': FieldValue.serverTimestamp(),
        });
      }

      tx.set(roomRef, {
        'activePromise': FieldValue.delete(),
        'lastMessage': '약속이 수정되었어요',
        'lastMessageAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));
    });
  }

  Future<void> acceptPromise({
    required String roomId,
    required String promiseId,
    required String acceptedBy,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc(promiseId);

    await _firestore.runTransaction((tx) async {
      final roomSnap = await tx.get(roomRef);
      final promiseSnap = await tx.get(promiseRef);
      if (!promiseSnap.exists) {
        throw Exception('약속이 존재하지 않습니다.');
      }

      final data = promiseSnap.data()!;
      // 약속을 받은 사람만 수락할 수 있다 (editPromise의 권한 검사와 대칭).
      final requestedTo = data['requestedTo']?.toString() ?? '';
      if (requestedTo.isNotEmpty && acceptedBy != requestedTo) {
        throw Exception('약속을 받은 사람만 수락할 수 있어요.');
      }
      final messageId = data['messageId']?.toString();
      final messageRef = messageId != null && messageId.isNotEmpty
          ? roomRef.collection('messages').doc(messageId)
          : null;

      final ts = data['dateTime'] as Timestamp?;

      tx.update(promiseRef, {
        'status': 'confirmed',
        'acceptedAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      });

      if (messageRef != null) {
        tx.update(messageRef, {
          'type': 'promise_confirmed',
          'text': '약속이 확정되었어요',
          'status': 'confirmed',
          'updatedAt': FieldValue.serverTimestamp(),
        });
      }

      final apExtras = _promisePlaceExtras(
        placeId: data['placeId']?.toString(),
        placeAddress: data['placeAddress']?.toString(),
        placeLat: (data['placeLat'] is num)
            ? (data['placeLat'] as num).toDouble()
            : double.tryParse(data['placeLat']?.toString() ?? ''),
        placeLng: (data['placeLng'] is num)
            ? (data['placeLng'] as num).toDouble()
            : double.tryParse(data['placeLng']?.toString() ?? ''),
      );

      final activePromise = <String, dynamic>{
        'promiseId': promiseId,
        'dateTime': ts,
        'place': data['place'],
        'placeCategory': data['placeCategory'],
        'status': 'confirmed',
        'participantIds': roomSnap.data()?['participantIds'],
        ...apExtras,
      };
      final legacyThumb = data['placeThumbnailUrl']?.toString();
      if (legacyThumb != null && legacyThumb.isNotEmpty) {
        activePromise['placeThumbnailUrl'] = legacyThumb;
      }

      tx.update(roomRef, {
        'activePromise': activePromise,
        'lastMessage': '약속이 확정되었어요',
        'lastMessageAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      });
    });
  }

  Future<void> rejectPromise({
    required String roomId,
    required String promiseId,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc(promiseId);

    await _firestore.runTransaction((tx) async {
      final promiseSnap = await tx.get(promiseRef);
      if (!promiseSnap.exists) {
        throw Exception('약속이 존재하지 않습니다.');
      }

      final data = promiseSnap.data()!;
      final messageId = data['messageId']?.toString();
      final messageRef = messageId != null && messageId.isNotEmpty
          ? roomRef.collection('messages').doc(messageId)
          : null;

      tx.update(promiseRef, {
        'status': 'rejected',
        'updatedAt': FieldValue.serverTimestamp(),
      });

      if (messageRef != null) {
        tx.update(messageRef, {
          'status': 'rejected',
          'updatedAt': FieldValue.serverTimestamp(),
        });
      }

      tx.set(roomRef, {
        'lastMessage': '약속 요청이 거절되었어요',
        'lastMessageAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));
    });
  }

  Future<void> cancelPromise({
    required String roomId,
    required String promiseId,
    required String cancelledBy,
  }) async {
    final roomRef = _firestore.collection('chat_rooms').doc(roomId);
    final promiseRef = roomRef.collection('promises').doc(promiseId);
    final deleteMessageRef = roomRef.collection('messages').doc();

    await _firestore.runTransaction((tx) async {
      final promiseSnap = await tx.get(promiseRef);
      if (!promiseSnap.exists) {
        throw Exception('약속이 존재하지 않습니다.');
      }

      final data = promiseSnap.data()!;
      final messageId = data['messageId']?.toString();
      final originalMessageRef = messageId != null && messageId.isNotEmpty
          ? roomRef.collection('messages').doc(messageId)
          : null;

      final requestedBy = data['requestedBy']?.toString() ?? '';
      final requestedTo = data['requestedTo']?.toString() ?? '';
      if (cancelledBy.isEmpty ||
          (cancelledBy != requestedBy && cancelledBy != requestedTo)) {
        throw Exception('약속 당사자만 삭제할 수 있어요.');
      }
      final promiseDateTime = data['dateTime'];
      final promisePlace = data['place'];
      final promiseCategory = data['placeCategory'];

      tx.update(promiseRef, {
        'status': 'cancelled',
        'updatedAt': FieldValue.serverTimestamp(),
      });

      if (originalMessageRef != null) {
        tx.update(originalMessageRef, {
          'status': 'cancelled',
          'updatedAt': FieldValue.serverTimestamp(),
        });
      }

      tx.set(roomRef, {
        'activePromise': FieldValue.delete(),
        'lastMessage': '약속이 삭제되었어요',
        'lastMessageAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));

      tx.set(deleteMessageRef, {
        'senderId': cancelledBy,
        'type': 'promise_deleted',
        'text': '약속이 삭제되었어요',
        'promiseId': promiseId,
        'dateTime': promiseDateTime,
        'place': promisePlace,
        'placeCategory': promiseCategory,
        'status': 'cancelled',
        'createdAt': FieldValue.serverTimestamp(),
        'updatedAt': FieldValue.serverTimestamp(),
      });
    });
  }

  Future<DocumentSnapshot<Map<String, dynamic>>?> getUserProfileDoc(
    String userId,
  ) async {
    try {
      // Cross-user surface is publicProfiles only (private users/{uid} is self-only).
      return await _firestore.collection('publicProfiles').doc(userId).get();
    } catch (_) {
      return null;
    }
  }
}
