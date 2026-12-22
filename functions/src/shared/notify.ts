/**
 * 알림 공용 모듈
 * 경로: functions/src/shared/notify.ts
 *
 * FCM 푸시와 인앱 알림 생성을 한 곳에서 관리한다.
 * index.ts와 blindMeeting 모듈이 같은 구현을 공유하므로
 * 알림 설정(users/{uid}.notificationSettings)과 idempotency 규칙이 어긋나지 않는다.
 */

import { createHash } from "node:crypto";

import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  getMessaging,
  type AndroidConfig,
  type ApnsConfig,
} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";

import { forgetToken, tokenFingerprint, verifyTokenOwnership } from "../pushTokenOwnership";

/**
 * 기본 알림 채널 (소리 + 진동 + heads-up).
 *
 * 앱의 PushNotificationService가 같은 id로 채널을 만든다.
 */
export const DEFAULT_PUSH_CHANNEL_ID = "seolleyeon_high_importance";

/**
 * 조용한 알림 채널 (소리·진동 없음, 낮은 우선순위).
 *
 * 미팅 아이스브레이킹 룰렛처럼 15분마다 반복되는 안내에 사용한다.
 * 알림 센터에는 문구가 남지만 소리·진동·강한 heads-up은 발생하지 않는다.
 * 중요 채팅·안전 알림 채널과 분리되어 있어 사용자가 따로 끌 수 있다.
 */
export const QUIET_PUSH_CHANNEL_ID = "meeting_icebreaker_quiet";

/**
 * 푸시 전달 방식.
 *
 *  - default: 기존 알림 (소리 + 진동 + 높은 우선순위)
 *  - quiet:   소리·진동 없음, 낮은 우선순위, 같은 collapseKey는 알림을 교체
 */
export type PushDeliveryStyle = "default" | "quiet";

function db() {
  return getFirestore();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asString(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

/** 알림 타입 → 사용자 알림 설정 카테고리 */
export function notificationCategoryForType(type: string): string | null {
  switch (type) {
    case "chat":
    case "chat_digest":
    case "promise_reminder":
      return "chat";
    case "profile_like":
      return "matching";
    case "community_post_like":
    case "community_comment":
    case "community_reply":
      return "community";
    case "ask_received":
      return "asks";
    case "event_team_invite":
      return "events";
    case "meeting_icebreaker_roulette":
      // 3:3 미팅 진행 중 아이스브레이킹 안내. 이벤트 카테고리를 따른다.
      return "events";
    case "safety_stamp_follow_up":
      return "safety";
    default:
      if (type.startsWith("blind_meeting_")) {
        // 블라인드 취향 미팅 알림은 이벤트 카테고리를 따른다.
        return "events";
      }
      return null;
  }
}

export function isPushEnabledForType(
  settingsRaw: unknown,
  notificationType: string
): boolean {
  if (!isRecord(settingsRaw)) return true;
  if (settingsRaw.all === false) return false;

  const category = notificationCategoryForType(notificationType);
  if (category == null) return true;
  return settingsRaw[category] !== false;
}

/**
 * OWNER-Q-09 (b) / P0-3 — notification types whose RECIPIENT must not appear
 * in a log line.
 *
 *  - Bamboo (`community_*`): the recipient is the anonymous author of the
 *    post or comment. A line `{userId, deeplinkId: postId}` — or the uid next
 *    to the trigger's other lines of the same execution — is a copy of the
 *    private ownership mapping in Cloud Logging.
 *  - Blind meeting (`blind_meeting_*`): the dispatch record of these pushes
 *    stores no recipient (FND-BLINDX-8); the log must not bring the
 *    uid <-> meeting pair back.
 *
 * Every other type may log the recipient uid (incident analysis and support,
 * 30-day log bucket).
 */
export function isRecipientConfidentialNotificationType(type: string): boolean {
  return isAnonymousCommunityNotificationType(type) || type.startsWith("blind_meeting_");
}

/** The recipient part of a log line: empty for a confidential type. */
export function recipientLogFields(
  userId: string,
  notificationType: string
): { userId?: string } {
  return isRecipientConfidentialNotificationType(notificationType) ? {} : { userId };
}

/** What a failed step may say about its error: the class name, never the message. */
function errorTypeForLog(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export async function fetchUserTokens(
  userId: string,
  notificationType: string
): Promise<string[]> {
  const records = await fetchUserTokenRecords(userId, notificationType);
  return records.map((record) => record.token);
}

export type PushTokenRecord = {
  token: string;
  deliveryContext: Record<string, unknown> | null;
};

/**
 * Device-token records eligible for this notification category.
 *
 * Delivery context is kept per device: if the chat list is open on one device,
 * another backgrounded signed-in device can still receive the message.
 */
export async function fetchUserTokenRecords(
  userId: string,
  notificationType: string
): Promise<PushTokenRecord[]> {
  const userRef = db().collection("users").doc(userId);
  const userSnap = await userRef.get();
  const userSettings = userSnap.data()?.notificationSettings;

  if (!isPushEnabledForType(userSettings, notificationType)) {
    return [];
  }

  const snap = await userRef.collection("deviceTokens").get();

  const eligible = snap.docs
    .filter((doc) => {
      const data = doc.data();
      if (data.notificationsEnabled === false) return false;
      const tokenSettings = data.notificationSettings ?? userSettings;
      return isPushEnabledForType(tokenSettings, notificationType);
    })
    .map((doc) => {
      const data = doc.data();
      return {
        token: doc.id,
        deliveryContext: isRecord(data.deliveryContext)
          ? data.deliveryContext
          : null,
      };
    })
    .filter((record) => record.token.length > 0);
  if (eligible.length === 0) return eligible;

  // P1-3: a registration is only a claim; the private registry says who the
  // token currently belongs to. A token another account registered later is
  // never delivered to this user and the stale registration is removed.
  const verdict = await verifyTokenOwnership(
    db(),
    userId,
    eligible.map((record) => record.token)
  );
  if (verdict.stale.length > 0) {
    logger.warn("Stale device-token registrations skipped", {
      ...recipientLogFields(userId, notificationType),
      staleCount: verdict.stale.length,
    });
    await Promise.all(verdict.stale.map((token) => forgetToken(db(), userId, token).catch((error) => {
      logger.warn("Stale device-token cleanup failed", {
        ...recipientLogFields(userId, notificationType),
        errorType: errorTypeForLog(error),
      });
    })));
  }
  if (verdict.unregistered.length > 0) {
    // Fail closed: without a registry record nothing proves the token still
    // belongs to this account (it may be another account's device). The
    // rollout deploys onDeviceTokenWritten and completes the backfill before
    // this code, so a missing record only means the registration's trigger
    // event has not run yet (it retries); the next push after it is delivered.
    logger.warn("Device tokens without an ownership record not delivered", {
      ...recipientLogFields(userId, notificationType),
      unregisteredCount: verdict.unregistered.length,
    });
  }
  const deliverable = new Set(verdict.owned);
  return eligible.filter((record) => deliverable.has(record.token));
}

const CHAT_DELIVERY_CONTEXT_MAX_AGE_MS = 90 * 1000;

function contextUpdatedAtMs(context: Record<string, unknown>): number | null {
  const value = context.updatedAt;
  if (value && typeof value === "object" && "toMillis" in value) {
    const toMillis = (value as { toMillis?: unknown }).toMillis;
    if (typeof toMillis === "function") {
      const millis = toMillis.call(value);
      return typeof millis === "number" && Number.isFinite(millis)
        ? millis
        : null;
    }
  }
  return null;
}

/** Whether a device already showing relevant chat UI should skip this push. */
export function shouldSuppressPushForDevice(params: {
  notificationType: string;
  roomId?: string;
  deliveryContext: Record<string, unknown> | null;
  nowMs?: number;
}): boolean {
  if (params.notificationType !== "chat" || !params.deliveryContext) {
    return false;
  }
  const context = params.deliveryContext;
  if (context.appState !== "foreground") return false;

  const updatedAtMs = contextUpdatedAtMs(context);
  const nowMs = params.nowMs ?? Date.now();
  if (
    updatedAtMs == null ||
    updatedAtMs > nowMs + 10 * 1000 ||
    nowMs - updatedAtMs > CHAT_DELIVERY_CONTEXT_MAX_AGE_MS
  ) {
    return false;
  }

  const screen = asString(context.screen, "");
  if (screen === "chat_list") return true;
  return (
    screen === "chat_room" &&
    !!params.roomId &&
    asString(context.chatRoomId, "") === params.roomId
  );
}

export type InAppNotificationType =
  | "chat_digest"
  | "community_post_like"
  | "community_comment"
  | "community_reply"
  | "profile_like"
  | "ask_received"
  | "safety_stamp_follow_up"
  | "event_team_invite"
  | "blind_meeting_party_invite"
  | "blind_meeting_party_joined"
  | "blind_meeting_party_locked"
  | "blind_meeting_party_member_completed"
  | "blind_meeting_party_ready"
  | "blind_meeting_matched"
  | "blind_meeting_confirmed"
  | "blind_meeting_chat_created"
  | "blind_meeting_schedule_vote"
  | "blind_meeting_schedule_confirmed"
  | "blind_meeting_attendance_check"
  | "blind_meeting_replacement_offer"
  | "blind_meeting_replacement_confirmed"
  | "blind_meeting_checkin"
  | "blind_meeting_checkout"
  | "blind_meeting_follow_up"
  | "blind_meeting_follow_up_reminder"
  | "blind_meeting_mutual_match"
  | "blind_meeting_cancelled"
  | "meeting_icebreaker_roulette";

export type InAppNotificationDeeplinkType =
  | "chat"
  | "community_post"
  | "received_like"
  | "asks_inbox"
  | "safety_stamp_follow_up"
  | "event_team_invite"
  | "blind_meeting_party"
  | "blind_meeting"
  | "blind_meeting_follow_up"
  | "meeting_icebreaker_roulette";

export type InAppNotificationPayload = {
  type: InAppNotificationType;
  title: string;
  body: string;
  deeplinkType: InAppNotificationDeeplinkType;
  deeplinkId?: string;
  actorId?: string;
  actorName?: string;
  postId?: string;
  commentId?: string;
  roomId?: string;
  digestDate?: string;
  teamSetupId?: string;
  partyId?: string;
  inviteId?: string;
  meetingId?: string;
  /** 미팅 아이스브레이킹 세션 식별자 (서버 검증용) */
  sessionId?: string;
};

/** 행위자가 익명이어야 하는 알림 종류 (대나무숲). */
export const ANONYMOUS_COMMUNITY_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  "community_post_like",
  "community_comment",
  "community_reply",
]);
export const ANONYMOUS_COMMUNITY_ACTOR_NAME = "익명";

export function isAnonymousCommunityNotificationType(type: string): boolean {
  return ANONYMOUS_COMMUNITY_NOTIFICATION_TYPES.has(type);
}

/**
 * Log fields of one in-app notification. A confidential type (Bamboo, blind
 * meeting) logs what happened to WHICH content and never to whom: no uid and
 * no notification id (a Bamboo id is `<kind>_<postId>_<commentId>_<authorUid>`;
 * a generated id is a document under the recipient's own collection).
 */
function inAppNotificationLogFields(
  userId: string,
  type: string,
  notificationDocId: string
): Record<string, string> {
  return isRecipientConfidentialNotificationType(type)
    ? { type }
    : { ...recipientLogFields(userId, type), type, notificationDocId };
}

/**
 * 인앱 알림 생성.
 *
 * [notificationId]를 주면 같은 id로 두 번 만들지 않는다 (idempotent).
 */
export async function createInAppNotification(
  userId: string,
  payload: InAppNotificationPayload,
  notificationId?: string
): Promise<boolean> {
  if (!userId) return false;

  // P0-3: 대나무숲(익명 게시판) 알림은 받는 사람이 읽는 문서다. 행위자 UID 나
  // 닉네임이 들어가면 익명 작성자가 특정된다. 호출부가 무엇을 넘기든 여기서
  // 다시 지운다 — 공용 writer 가 실수로 되살리지 못하게 하는 마지막 관문이다.
  const anonymousActor = isAnonymousCommunityNotificationType(payload.type);
  const actorId = anonymousActor ? null : payload.actorId ?? null;
  const actorName = anonymousActor
    ? ANONYMOUS_COMMUNITY_ACTOR_NAME
    : payload.actorName ?? null;

  const collection = db()
    .collection("users")
    .doc(userId)
    .collection("notifications");
  const notifRef = notificationId
    ? collection.doc(notificationId)
    : collection.doc();

  if (notificationId) {
    const existing = await notifRef.get();
    if (existing.exists) {
      logger.info(
        "Notification already exists, skipping (idempotent)",
        inAppNotificationLogFields(userId, payload.type, notifRef.id)
      );
      return false;
    }
  }

  await notifRef.set({
    type: payload.type,
    title: payload.title,
    body: payload.body,
    isRead: false,
    createdAt: FieldValue.serverTimestamp(),

    actorId,
    actorName,
    postId: payload.postId ?? null,
    commentId: payload.commentId ?? null,
    roomId: payload.roomId ?? null,
    deeplinkType: payload.deeplinkType,
    deeplinkId: payload.deeplinkId ?? null,
    digestDate: payload.digestDate ?? null,
    teamSetupId: payload.teamSetupId ?? null,
    inviteId: payload.inviteId ?? null,
    meetingId: payload.meetingId ?? null,
    sessionId: payload.sessionId ?? null,
  });

  logger.info("In-app notification created", {
    ...inAppNotificationLogFields(userId, payload.type, notifRef.id),
    deeplinkType: payload.deeplinkType,
    // profile_like / ask: the deeplink id is the other account's uid, and
    // the line already names the recipient — a pair, as before. For a
    // confidential type it is the post / meeting id and no uid is next to it.
    deeplinkId: payload.deeplinkId ?? null,
  });

  return true;
}

function buildAndroidConfig(
  style: PushDeliveryStyle,
  collapseKey?: string
): AndroidConfig {
  if (style === "quiet") {
    return {
      priority: "normal",
      ...(collapseKey ? { collapseKey } : {}),
      notification: {
        channelId: QUIET_PUSH_CHANNEL_ID,
        // defaultSound=false + sound 미지정 → 소리 없음
        defaultSound: false,
        // defaultVibrateTimings=false + vibrateTimings 미지정 → 진동 없음
        defaultVibrateTimings: false,
        // 알림 자체의 우선순위도 낮춘다 (heads-up 방지).
        priority: "low",
        // 같은 tag는 알림을 쌓지 않고 교체한다 (같은 미팅 알림 누적 방지).
        ...(collapseKey ? { tag: collapseKey } : {}),
      },
    };
  }

  return {
    priority: "high",
    notification: {
      channelId: DEFAULT_PUSH_CHANNEL_ID,
    },
  };
}

function buildApnsConfig(
  style: PushDeliveryStyle,
  collapseKey?: string
): ApnsConfig {
  if (style === "quiet") {
    const headers: Record<string, string> = {
      // 5 = throttled. 즉시 깨우지 않는다.
      "apns-priority": "5",
    };
    if (collapseKey) headers["apns-collapse-id"] = collapseKey;

    // sound를 지정하지 않아 무음이고, badge도 올리지 않는다.
    // interruption-level=passive는 iOS 15+에서 heads-up 배너 없이
    // 알림 센터에만 조용히 표시되게 한다.
    // admin SDK의 Aps 타입에 명시되지 않은 키라서 캐스팅해서 넣는다.
    return {
      headers,
      payload: {
        aps: { "interruption-level": "passive" },
      },
    } as unknown as ApnsConfig;
  }

  return {
    headers: {
      "apns-priority": "10",
    },
    payload: {
      aps: {
        sound: "default",
      },
    },
  };
}

/** 여러 사용자에게 FCM 푸시 발송. 실패한 토큰은 정리한다. */
export async function sendPushToUsers(
  userIds: string[],
  payload: {
    title: string;
    body: string;
    data: Record<string, string>;
    /** 기본값 default. quiet는 소리·진동 없는 조용한 알림. */
    style?: PushDeliveryStyle;
    /** 같은 키의 알림을 교체한다 (Android tag / apns-collapse-id). */
    collapseKey?: string;
  }
): Promise<void> {
  const uniqueUserIds = [...new Set(userIds.filter((u) => u.length > 0))];
  if (uniqueUserIds.length === 0) return;

  const notificationType = asString(payload.data.type, "");
  const tokenLists = await Promise.all(
    uniqueUserIds.map((uid) => fetchUserTokenRecords(uid, notificationType))
  );
  const roomId = asString(payload.data.roomId, "");
  const tokenRecords = tokenLists.flat();
  const suppressedTokens = tokenRecords.filter((record) =>
    shouldSuppressPushForDevice({
      notificationType,
      roomId,
      deliveryContext: record.deliveryContext,
    })
  );
  const tokens = tokenRecords
    .filter(
      (record) =>
        !shouldSuppressPushForDevice({
          notificationType,
          roomId,
          deliveryContext: record.deliveryContext,
        })
    )
    .map((record) => record.token);

  if (suppressedTokens.length > 0) {
    logger.info("Suppressed redundant foreground chat pushes", {
      notificationType,
      roomId,
      suppressedDeviceCount: suppressedTokens.length,
    });
  }

  if (tokens.length === 0) {
    logger.info("No device tokens found for users", {
      notificationType,
      recipientCount: uniqueUserIds.length,
      ...(isRecipientConfidentialNotificationType(notificationType)
        ? {}
        : { recipients: uniqueUserIds.slice(0, 20) }),
    });
    return;
  }

  const style: PushDeliveryStyle = payload.style ?? "default";
  const response = await getMessaging().sendEachForMulticast({
    tokens,
    notification: {
      title: payload.title,
      body: payload.body,
    },
    data: payload.data,
    android: buildAndroidConfig(style, payload.collapseKey),
    apns: buildApnsConfig(style, payload.collapseKey),
  });

  const failures = classifyPushSendFailures(tokens, response.responses);
  for (const failure of failures) {
    // The token itself is a delivery credential: log a fingerprint, never it.
    logger.warn("Push send failed", {
      tokenFingerprint: tokenFingerprint(failure.token).slice(0, 12),
      errorCode: failure.errorCode,
      tokenDropped: failure.permanent,
    });
  }
  const invalidTokens = failures
    .filter((failure) => failure.permanent)
    .map((failure) => failure.token);

  if (invalidTokens.length > 0) {
    // P1-3: an invalid token is removed from every addressed registration
    // and released from the ownership registry.
    for (const uid of uniqueUserIds) {
      for (const token of invalidTokens) {
        await forgetToken(db(), uid, token).catch((error) => {
          logger.warn("Invalid device-token cleanup failed", {
            ...recipientLogFields(uid, notificationType),
            errorType: errorTypeForLog(error),
          });
        });
      }
    }
  }
}

/**
 * FCM error codes that mean the token itself is dead. Everything else
 * (internal error, server unavailable, quota, an APNs credential problem) says
 * nothing about the token: deleting the registration for those silenced the
 * user's pushes until the app next re-registered, and an APNs key outage
 * would have erased every iOS registration it touched.
 */
export function isUnregisteredPushTokenError(code: string | null | undefined): boolean {
  return (
    code === "messaging/registration-token-not-registered" ||
    code === "messaging/invalid-registration-token"
  );
}

export interface PushSendFailure {
  token: string;
  errorCode: string | null;
  /** true only when the token is permanently unusable and must be forgotten. */
  permanent: boolean;
}

/** Pairs each failed multicast response with its token (same index order). */
export function classifyPushSendFailures(
  tokens: readonly string[],
  responses: readonly { success: boolean; error?: { code?: string } }[]
): PushSendFailure[] {
  const failures: PushSendFailure[] = [];
  responses.forEach((response, index) => {
    const token = tokens[index];
    if (response.success || !token) return;
    const errorCode = response.error?.code ?? null;
    failures.push({ token, errorCode, permanent: isUnregisteredPushTokenError(errorCode) });
  });
  return failures;
}

/**
 * 알림 중복 발송을 막는 idempotency key.
 *
 * 같은 이벤트에 대해 같은 key가 만들어지므로 재시도해도 한 번만 발송된다.
 */
export function buildNotificationIdempotencyKey(
  parts: (string | number | null | undefined)[]
): string {
  return parts
    .filter((p) => p !== null && p !== undefined && `${p}`.length > 0)
    .join("_");
}

/**
 * How long a notificationDispatchLog record must outlive its push. It only
 * has to cover a redelivery of the same event (Eventarc retries for at most
 * 24 h, Cloud Tasks for the queue retry window) and the same-day digest
 * re-run; 90 days leaves a wide margin and keeps the ops dispatch view useful.
 */
export const NOTIFICATION_DISPATCH_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const NOTIFICATION_DISPATCH_LOG_COLLECTION = "notificationDispatchLog";

/**
 * What a caller may add to the dispatch record of one push. None of it
 * changes who receives the push.
 */
export type PushDispatchOptions = {
  /**
   * Blind-meeting pushes: stored as `meetingId` so the ops view can query the
   * records of one meeting (FND-SCHED2-1) instead of filtering the newest N
   * records of every kind in memory.
   */
  meetingId?: string;
  /**
   * Uids that are part of the key WITHOUT being recipients (a de-dup suffix
   * naming the member who left, ...). Stored as `relatedUserIds` so the
   * account deletion can find the record (FND-SCHED2-3).
   */
  relatedUserIds?: string[];
  /**
   * P0-3 / FND-SCHED2-2: the record stores no recipient uid (`userIds: []`
   * and a `recipientCount`). For Bamboo pushes the recipient is the anonymous
   * author; `{type: "community_comment", userIds: [author]}` next to a key or
   * a timestamp that identifies the post was a second, never-cleaned copy of
   * the private ownership mapping.
   */
  anonymousRecipients?: boolean;
  /**
   * Keys an earlier build wrote for the same event. One that exists
   * suppresses the push exactly like the current key; they are never written.
   */
  legacyKeys?: string[];
  /**
   * Default true: also honour the id the account deletion moves a record to
   * when its key embeds a deleted uid and other recipients remain
   * (redactedDispatchLogId) — chat keys carry the room id, which for a direct
   * room is made of both uids. One more document read in the same getAll.
   * Pass false only for keys that can never embed a uid.
   */
  checkRedactedAlias?: boolean;
};

/**
 * Where the account deletion moves a record whose id embeds the deleted uid
 * while other recipients remain: a digest of the old key, so the key still
 * suppresses a duplicate for them without the id naming anybody.
 */
export function redactedDispatchLogId(key: string): string {
  return `rd_${createHash("sha256")
    .update(`notification_dispatch_log:${key}`, "utf8")
    .digest("hex")}`;
}

/**
 * The stored dispatch record. No title, body, payload or device token.
 * (Pure; pinned by notificationDispatchLogRetention.test.ts.)
 */
export function buildDispatchLogRecord(params: {
  key: string;
  type: string;
  userIds: string[];
  nowMs: number;
  options?: PushDispatchOptions;
}): Record<string, unknown> {
  const options = params.options ?? {};
  const related = [
    ...new Set((options.relatedUserIds ?? []).filter((uid) => uid.length > 0)),
  ];
  return {
    key: params.key,
    type: params.type,
    userIds: options.anonymousRecipients ? [] : params.userIds,
    ...(options.anonymousRecipients
      ? { recipientCount: params.userIds.length }
      : {}),
    ...(options.meetingId ? { meetingId: options.meetingId } : {}),
    ...(related.length > 0 && !options.anonymousRecipients
      ? { relatedUserIds: related }
      : {}),
    createdAt: FieldValue.serverTimestamp(),
    // AUD-25: nothing ever removed these records. `expireAt` lets a Firestore
    // TTL policy on this field (not configured from source) drop them once
    // the dedupe window is long past.
    expireAt: Timestamp.fromMillis(
      params.nowMs + NOTIFICATION_DISPATCH_LOG_RETENTION_MS
    ),
  };
}

/**
 * idempotency key 기준으로 한 번만 푸시를 보낸다.
 *
 * 발송 기록은 notificationDispatchLog/{key} 에 남기고, 이미 있으면 건너뛴다.
 */
export async function sendPushOnce(
  userIds: string[],
  payload: {
    title: string;
    body: string;
    data: Record<string, string>;
    style?: PushDeliveryStyle;
    collapseKey?: string;
  },
  idempotencyKey: string,
  options: PushDispatchOptions = {}
): Promise<boolean> {
  if (!idempotencyKey) {
    await sendPushToUsers(userIds, payload);
    return true;
  }

  const log = db().collection(NOTIFICATION_DISPATCH_LOG_COLLECTION);
  const ref = log.doc(idempotencyKey);
  // Other ids under which this very dispatch may already be recorded: point
  // lookups, read together with the key (one tx.getAll), never written.
  const alsoSuppressedBy = [
    ...new Set([
      ...(options.legacyKeys ?? []),
      ...(options.checkRedactedAlias === false
        ? []
        : [redactedDispatchLogId(idempotencyKey)]),
    ]),
  ]
    .filter((key) => key.length > 0 && key !== idempotencyKey)
    .map((key) => log.doc(key));
  const created = await db().runTransaction(async (tx) => {
    const [snap, ...others] = await tx.getAll(ref, ...alsoSuppressedBy);
    if (snap.exists) return false;
    if (others.some((other) => other.exists)) return false;
    tx.set(
      ref,
      buildDispatchLogRecord({
        key: idempotencyKey,
        type: asString(payload.data.type, ""),
        userIds,
        nowMs: Date.now(),
        options,
      })
    );
    return true;
  });

  if (!created) {
    // The key is not logged: several key shapes embed uids.
    logger.info("Push already dispatched, skipping (idempotent)", {
      type: asString(payload.data.type, ""),
    });
    return false;
  }

  await sendPushToUsers(userIds, payload);
  return true;
}

/**
 * P0-3 / FND-SCHED2-2 — a push to the anonymous author of a Bamboo post or
 * comment. The dispatch record carries no uid at all: `key` is built by the
 * caller from public ids only (post, comment, or a digest of the event id)
 * and the recipient is not stored. De-duplication stays exact because the
 * recipient is a function of those ids (a post has one author, a reply one
 * parent author), so the uid never added information to the key.
 *
 * `legacyKey` is the key the previous build wrote for the same event (it
 * ended in the author's uid). It is only looked up: an event first handled by
 * that build and redelivered to this one is still not pushed twice. It can be
 * dropped once no such redelivery is possible (Eventarc retries for 24 h).
 */
export async function sendBambooPushOnce(
  ownerUid: string,
  payload: Parameters<typeof sendPushOnce>[1],
  dispatch: { key: string; legacyKey?: string }
): Promise<boolean> {
  return sendPushOnce([ownerUid], payload, dispatch.key, {
    anonymousRecipients: true,
    // The key names a post / comment / event digest, never a uid.
    checkRedactedAlias: false,
    legacyKeys: dispatch.legacyKey ? [dispatch.legacyKey] : [],
  });
}
