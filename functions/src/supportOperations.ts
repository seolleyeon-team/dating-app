import { createHash } from "crypto";
import { FieldPath, FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";

import { isRestrictedAccountData } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import { kstDateKeyCompact } from "./shared/kstDate";

type AuthContext = {
  uid?: string;
  token?: Record<string, unknown>;
} | null | undefined;

type ResolvedAppUser = {
  userId: string;
  data: Record<string, unknown>;
  profileSnapshot: Record<string, unknown>;
};

type CallableRequestLike = {
  auth?: AuthContext;
  data?: unknown;
  rawRequest?: { body?: unknown } | null;
};

type SupportOperationsDependencies = {
  firestore: Firestore;
  resolveAppUser: (auth: AuthContext) => Promise<ResolvedAppUser>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown, maxLength = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function callableData(request: CallableRequestLike): Record<string, unknown> {
  if (request.data && typeof request.data === "object" && !Array.isArray(request.data)) {
    return request.data as Record<string, unknown>;
  }
  const body = request.rawRequest?.body;
  return body && typeof body === "object" && !Array.isArray(body)
    ? asRecord(asRecord(body).data)
    : {};
}

function isOperationsAccount(data: Record<string, unknown>): boolean {
  return data.accountType === "operations";
}

function userIsInactive(data: Record<string, unknown>): boolean {
  const status = asText(data.status, 80).toLowerCase();
  return data.isDeleted === true ||
    data.isWithdrawn === true ||
    data.loginDisabled === true ||
    data.isActive === false ||
    ["banned", "blocked", "deleted", "suspended", "withdrawn"].includes(status) ||
    isRestrictedAccountData(data);
}

function displayProfile(uid: string, data: Record<string, unknown>) {
  const onboarding = asRecord(data.onboarding);
  const nickname = asText(data.nickname, 80) || asText(onboarding.nickname, 80) || "이름 미설정";
  const university = asText(data.university, 100) || asText(onboarding.university, 100);
  // AUD-22 / B-07: onboarding.representativeImageUrl was client-writable.
  const avatar = asText(data.profileImageUrl, 2048);
  return {
    userId: uid,
    nickname,
    university,
    avatarUrl: avatar || null,
  };
}

export function buildSupportRoomId(operatorId: string, userId: string): string {
  return `support_${operatorId}_${userId}`;
}

async function requireOperations(
  firestore: Firestore,
  auth: AuthContext,
): Promise<string> {
  const uid = asText(auth?.uid, 128);
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  if (auth?.token?.operations !== true) {
    throw new HttpsError("permission-denied", "운영팀 권한이 필요해요.");
  }
  const adminSnap = await firestore.collection("admin").doc(uid).get();
  if (!adminSnap.exists || adminSnap.data()?.active !== true) {
    throw new HttpsError("permission-denied", "운영팀 계정을 확인할 수 없어요.");
  }
  return uid;
}

async function createOrReuseSupportRoom(params: {
  firestore: Firestore;
  operatorId: string;
  userId: string;
  userData: Record<string, unknown>;
  initialMessage?: Record<string, unknown>;
  latestCaseField?: "latestInquiryId" | "latestIssueReportId";
  latestCaseId?: string;
}): Promise<string> {
  const roomId = buildSupportRoomId(params.operatorId, params.userId);
  const roomRef = params.firestore.collection("chat_rooms").doc(roomId);
  const operatorRef = params.firestore.collection("users").doc(params.operatorId);

  await params.firestore.runTransaction(async (transaction) => {
    const [roomSnap, operatorSnap] = await Promise.all([
      transaction.get(roomRef),
      transaction.get(operatorRef),
    ]);
    if (!operatorSnap.exists || !isOperationsAccount(asRecord(operatorSnap.data()))) {
      throw new HttpsError("failed-precondition", "운영팀 프로필을 찾을 수 없어요.");
    }

    const participantIds = [params.operatorId, params.userId].sort();
    const roomBase = {
      roomId,
      roomType: "support",
      type: "support",
      status: "active",
      supportStatus: "open",
      participantIds,
      userId: params.userId,
      operatorId: params.operatorId,
      participantInfo: {
        [params.operatorId]: displayProfile(params.operatorId, asRecord(operatorSnap.data())),
        [params.userId]: displayProfile(params.userId, params.userData),
      },
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (!roomSnap.exists) {
      transaction.create(roomRef, {
        ...roomBase,
        createdAt: FieldValue.serverTimestamp(),
        lastMessage: "",
        lastMessageAt: null,
      });
    } else {
      const existingIds = roomSnap.data()?.participantIds;
      if (!Array.isArray(existingIds) || existingIds.join("|") !== participantIds.join("|")) {
        throw new HttpsError("failed-precondition", "지원 채팅방 정보가 올바르지 않아요.");
      }
      transaction.set(roomRef, roomBase, { merge: true });
    }

    if (params.initialMessage) {
      const messageRef = roomRef.collection("messages").doc();
      const text = asText(params.initialMessage.text, 4000);
      transaction.create(messageRef, {
        ...params.initialMessage,
        text,
        senderId: "system",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(roomRef, {
        lastMessage: text.slice(0, 180),
        lastMessageAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        ...(params.latestCaseField && params.latestCaseId
          ? { [params.latestCaseField]: params.latestCaseId }
          : {}),
      }, { merge: true });
    }
  });
  return roomId;
}

// ---------------------------------------------------------------------------
// Intake (AUD-13 / T05 / T06): one request = one receipt
// ---------------------------------------------------------------------------

export type SupportCaseKind = "inquiry" | "issue_report";
/**
 * app            submitInquiry / submitIssueReport of a verified, active account
 * rights_session the privacy / rights inquiry of a signed-in account in ANY
 *                account state (rightsAccess.ts)
 * rights_ticket  the same inquiry proven by a rights ticket (no session)
 */
export type SupportCaseChannel = "app" | "rights_session" | "rights_ticket";

/** The client's id of ONE request: a retry carries the same value. */
export const SUPPORT_CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** New cases one account can file per KST day (both kinds, every channel). */
export const SUPPORT_DAILY_CASE_LIMIT = 10;
const SUPPORT_CATEGORY_MAX = 100;
const SUPPORT_CONTENT_MAX = 4000;
/** More than one page is never needed: the decision is "none / one / several". */
const OPERATOR_PAGE = 3;

export type SupportCaseReceipt = {
  /** The receipt number. The same request always answers the same value. */
  caseId: string;
  receiptNumber: string;
  /** Set when the case was put into a support chat room. */
  supportRoomId: string | null;
  /** true: this request had been received before; nothing was created now. */
  duplicate: boolean;
  /**
   * assigned    exactly one active operator: the case is in that support room
   * unassigned  no operator, several operators, or no follow-up wanted: the
   *             case is stored for the operators and nothing else is created
   */
  assignment: "assigned" | "unassigned";
};

const SUPPORT_COLLECTION: Record<SupportCaseKind, string> = {
  inquiry: "app_inquiries",
  issue_report: "app_issue_reports",
};
const SUPPORT_OWNER_FIELD: Record<SupportCaseKind, string> = {
  inquiry: "inquirerId",
  issue_report: "reporterId",
};

export function supportRateLimitError(): HttpsError {
  return new HttpsError(
    "resource-exhausted",
    "오늘은 더 접수할 수 없어요. 내일 다시 시도해주세요.",
    { detail: "support_rate_limited" },
  );
}

/**
 * The receipt number of a request. Derived from who asks and the client's
 * request id, so a retry (lost response, double tap, another device replaying
 * the same request, a restarted server) addresses the SAME document: the
 * second create can never happen.
 */
export function supportCaseId(params: {
  kind: SupportCaseKind;
  subjectKey: string;
  clientRequestId: string;
}): string {
  const digest = createHash("sha256")
    .update(`support_case_v1\u0000${params.kind}\u0000${params.subjectKey}\u0000${params.clientRequestId}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `${params.kind === "inquiry" ? "inq" : "isr"}_${digest}`;
}

/** The active operators, at most OPERATOR_PAGE of them (query; run outside a transaction). */
async function activeOperatorIds(firestore: Firestore): Promise<string[]> {
  const snapshot = await firestore
    .collection("admin")
    .where("active", "==", true)
    .limit(OPERATOR_PAGE)
    .get();
  return snapshot.docs.map((doc) => doc.id);
}

type IntakeCounter = { dayKey: string; count: number };

function readIntakeCounter(userData: Record<string, unknown>, dayKey: string): IntakeCounter {
  const stored = asRecord(userData.supportIntake);
  const count = typeof stored.count === "number" && Number.isSafeInteger(stored.count) && stored.count > 0
    ? stored.count
    : 0;
  return stored.dayKey === dayKey ? { dayKey, count } : { dayKey, count: 0 };
}

/**
 * Stores one support case and answers its receipt.
 *
 * - The receipt comes first. The case document is created whatever the
 *   operator situation is: with no active operator, with several, or with an
 *   operator whose profile is not usable, the case is stored `unassigned`
 *   (nothing is lost, and nothing is fanned out to several rooms — who takes
 *   an unassigned case is not decided here).
 * - Exactly one active operator and follow-up wanted: the case is also put
 *   into that operator's support room as ONE message, in the same
 *   transaction as the case.
 * - The message is the filer's own message (`senderId` = the filer). The
 *   unread model counts a message for everybody but its sender, so the filer's
 *   own case never shows up as the filer's unread, and the operator is counted
 *   once (the message trigger is idempotent through `unreadAccountedAt`).
 * - A request id that was already received answers the stored receipt and
 *   writes nothing: no second case, room, message or counter step.
 * - Per-account bound: SUPPORT_DAILY_CASE_LIMIT new cases per KST day, kept
 *   on the account's own document (server-owned field; it goes with the
 *   account when it is deleted).
 *
 * The caller has already decided WHO may file (account state, verification,
 * or a rights ticket). One `getAll` inside the transaction, no query.
 */
export async function fileSupportCase(
  firestore: Firestore,
  params: {
    kind: SupportCaseKind;
    channel: SupportCaseChannel;
    /** The account the case belongs to; null for a ticket bound to an identity only. */
    uid: string | null;
    /** Server-only reference of a case without an account (safety identity id). */
    identityId?: string | null;
    clientRequestId: unknown;
    category: unknown;
    content: unknown;
    allowOperationsFollowUp: boolean;
    sourceScreen?: unknown;
    platform?: unknown;
  },
  options: { nowMs?: number } = {},
): Promise<SupportCaseReceipt> {
  const nowMs = options.nowMs ?? Date.now();
  const clientRequestId = typeof params.clientRequestId === "string" ? params.clientRequestId : "";
  if (!SUPPORT_CLIENT_REQUEST_ID.test(clientRequestId)) {
    throw new HttpsError("invalid-argument", "요청 정보를 확인해주세요.", {
      detail: "client_request_id_invalid",
    });
  }
  const category = asText(params.category, SUPPORT_CATEGORY_MAX);
  const content = asText(params.content, SUPPORT_CONTENT_MAX);
  if (!category || !content) {
    throw new HttpsError("invalid-argument", "문의 종류와 내용을 입력해주세요.");
  }
  const uid = params.uid;
  const identityId = uid ? null : params.identityId ?? null;
  const subjectKey = uid ? `uid:${uid}` : identityId ? `identity:${identityId}` : "";
  if (!subjectKey) {
    throw new HttpsError("failed-precondition", "요청을 처리할 수 없어요.");
  }
  const kind = params.kind;
  const caseId = supportCaseId({ kind, subjectKey, clientRequestId });
  const caseRef = firestore.collection(SUPPORT_COLLECTION[kind]).doc(caseId);
  const userRef = uid ? firestore.collection("users").doc(uid) : null;

  // A room is opened only on the app channel: a rights inquiry gives a
  // restricted account no chat surface.
  const wantsRoom = params.channel === "app" && params.allowOperationsFollowUp && uid !== null;
  const operators = wantsRoom ? await activeOperatorIds(firestore) : [];
  const operatorId = operators.length === 1 ? operators[0] : null;
  const roomId = operatorId && uid ? buildSupportRoomId(operatorId, uid) : null;
  const roomRef = roomId ? firestore.collection("chat_rooms").doc(roomId) : null;
  const operatorRef = operatorId ? firestore.collection("users").doc(operatorId) : null;
  const dayKey = kstDateKeyCompact(new Date(nowMs));

  // A case without an account has no document to keep a counter on: its bound
  // is counted from the stored cases of that identity (equality on one field;
  // a concurrent burst can pass it by its own width at most). A request that
  // is already stored is a retry and is never refused.
  if (!uid && identityId && !(await caseRef.get()).exists) {
    const stored = await firestore
      .collection(SUPPORT_COLLECTION[kind])
      .where("identityId", "==", identityId)
      .limit(SUPPORT_DAILY_CASE_LIMIT * 20)
      .get();
    const today = stored.docs.filter((doc) => {
      const createdAt: unknown = doc.get("createdAt");
      return createdAt instanceof Timestamp && kstDateKeyCompact(createdAt.toDate()) === dayKey;
    }).length;
    if (today >= SUPPORT_DAILY_CASE_LIMIT) throw supportRateLimitError();
  }

  return firestore.runTransaction(async (transaction) => {
    const refs = [
      caseRef,
      ...(userRef ? [userRef] : []),
      ...(operatorRef && roomRef ? [operatorRef, roomRef] : []),
    ];
    const snapshots = await transaction.getAll(...refs);
    const caseSnap = snapshots[0];
    const userSnap = userRef ? snapshots[1] : null;
    const operatorSnap = operatorRef && roomRef ? snapshots[userRef ? 2 : 1] : null;
    const roomSnap = operatorRef && roomRef ? snapshots[userRef ? 3 : 2] : null;

    if (caseSnap.exists) {
      const stored = asRecord(caseSnap.data());
      const storedRoomId = typeof stored.supportRoomId === "string" ? stored.supportRoomId : null;
      return {
        caseId,
        receiptNumber: caseId,
        supportRoomId: storedRoomId,
        duplicate: true,
        assignment: storedRoomId ? "assigned" : "unassigned",
      } satisfies SupportCaseReceipt;
    }

    let userData: Record<string, unknown> = {};
    if (userRef) {
      if (!userSnap?.exists) {
        throw new HttpsError("failed-precondition", "가입 정보를 찾을 수 없어요.");
      }
      userData = asRecord(userSnap.data());
      const counter = readIntakeCounter(userData, dayKey);
      if (counter.count >= SUPPORT_DAILY_CASE_LIMIT) throw supportRateLimitError();
      transaction.set(
        userRef,
        { supportIntake: { dayKey, count: counter.count + 1 } },
        { merge: true },
      );
    }

    // The room needs a usable operator profile and an intact room. Anything
    // else leaves the case unassigned instead of refusing the whole request.
    const participantIds = operatorId && uid ? [operatorId, uid].sort() : [];
    const existingIds = roomSnap?.exists ? roomSnap.data()?.participantIds : null;
    const roomUsable =
      operatorId !== null && uid !== null && roomRef !== null &&
      operatorSnap?.exists === true &&
      isOperationsAccount(asRecord(operatorSnap.data())) &&
      (!roomSnap?.exists ||
        (Array.isArray(existingIds) && existingIds.join("|") === participantIds.join("|")));
    const assignedRoomId = roomUsable ? roomId : null;

    transaction.create(caseRef, {
      [SUPPORT_OWNER_FIELD[kind]]: uid,
      ...(identityId ? { identityId } : {}),
      caseId,
      channel: params.channel,
      category,
      content,
      allowContact: params.allowOperationsFollowUp,
      allowOperationsFollowUp: params.allowOperationsFollowUp,
      sourceScreen: asText(params.sourceScreen, 100) || `settings_${kind}`,
      platform: asText(params.platform, 40) || "unknown",
      status: "pending",
      assignment: assignedRoomId ? "assigned" : "unassigned",
      supportRoomId: assignedRoomId,
      // Only a digest: enough to tell two requests apart in an incident.
      clientRequestIdHash: createHash("sha256").update(clientRequestId, "utf8").digest("hex").slice(0, 16),
      createdAt: Timestamp.fromMillis(nowMs),
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (!assignedRoomId || !roomRef || !operatorId || !uid || !operatorSnap) {
      return {
        caseId,
        receiptNumber: caseId,
        supportRoomId: null,
        duplicate: false,
        assignment: "unassigned",
      } satisfies SupportCaseReceipt;
    }

    const roomBase = {
      roomId: assignedRoomId,
      roomType: "support",
      type: "support",
      status: "active",
      supportStatus: "open",
      participantIds,
      userId: uid,
      operatorId,
      participantInfo: {
        [operatorId]: displayProfile(operatorId, asRecord(operatorSnap.data())),
        [uid]: displayProfile(uid, userData),
      },
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (!roomSnap?.exists) {
      transaction.create(roomRef, {
        ...roomBase,
        createdAt: FieldValue.serverTimestamp(),
        lastMessage: "",
        lastMessageAt: null,
      });
    } else {
      transaction.set(roomRef, roomBase, { merge: true });
    }

    const messageType = kind === "inquiry" ? "support_inquiry" : "support_issue_report";
    const messageText = kind === "inquiry"
      ? `[문의] ${category}\n${content}`
      : `[문제 신고] ${category}\n${content}`;
    // One message per case, addressed by the case id.
    transaction.create(roomRef.collection("messages").doc(`case_${caseId}`), {
      // T06: the filer's own message. It was "system", which the unread model
      // counts for every participant - the filer included.
      senderId: uid,
      type: messageType,
      messageType,
      text: messageText,
      supportCase: {
        caseId,
        kind,
        category,
        content,
        submittedBy: uid,
        submittedAt: FieldValue.serverTimestamp(),
      },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.set(roomRef, {
      lastMessage: messageText.slice(0, 180),
      lastMessageAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      [kind === "inquiry" ? "latestInquiryId" : "latestIssueReportId"]: caseId,
    }, { merge: true });

    return {
      caseId,
      receiptNumber: caseId,
      supportRoomId: assignedRoomId,
      duplicate: false,
      assignment: "assigned",
    } satisfies SupportCaseReceipt;
  });
}

export function createSupportOperationsCallables(deps: SupportOperationsDependencies) {
  const { firestore } = deps;

  const listSupportUsers = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const data = callableData(request);
    const pageSize = Math.min(Math.max(Number(data.pageSize) || 30, 1), 50);
    const pageToken = asText(data.pageToken, 256);
    const search = asText(data.search, 80).toLowerCase();
    const users: ReturnType<typeof displayProfile>[] = [];
    let cursor = pageToken;
    let exhausted = false;
    // Filtering is server-side because `users/{uid}` is private. Continue
    // scanning until a display page is full, so inactive/staff documents do
    // not make later users disappear from pagination.
    while (users.length < pageSize && !exhausted) {
      let query = firestore.collection("users").orderBy(FieldPath.documentId()).limit(200);
      if (cursor) query = query.startAfter(cursor);
      const snapshot = await query.get();
      if (snapshot.empty) {
        exhausted = true;
        break;
      }
      for (const doc of snapshot.docs) {
        const value = asRecord(doc.data());
        cursor = doc.id;
        if (isOperationsAccount(value) || userIsInactive(value)) continue;
        const profile = displayProfile(doc.id, value);
        if (search && !profile.nickname.toLowerCase().includes(search)) continue;
        users.push(profile);
        if (users.length >= pageSize) break;
      }
      exhausted = snapshot.size < 200;
    }
    return {
      users,
      nextPageToken: exhausted ? null : cursor || null,
    };
  });

  const openSupportChat = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const userId = asText(callableData(request).userId, 128);
    if (!userId || userId === operatorId) {
      throw new HttpsError("invalid-argument", "사용자 정보가 올바르지 않아요.");
    }
    const userSnap = await firestore.collection("users").doc(userId).get();
    if (!userSnap.exists || isOperationsAccount(asRecord(userSnap.data())) || userIsInactive(asRecord(userSnap.data()))) {
      throw new HttpsError("not-found", "채팅을 시작할 수 있는 사용자를 찾지 못했어요.");
    }
    const roomId = await createOrReuseSupportRoom({
      firestore,
      operatorId,
      userId,
      userData: asRecord(userSnap.data()),
    });
    return { roomId, user: displayProfile(userId, asRecord(userSnap.data())) };
  });

  async function submitSupportCase(
    request: CallableRequestLike,
    kind: SupportCaseKind,
  ) {
    const user = await deps.resolveAppUser(request.auth);
    const data = callableData(request);
    return fileSupportCase(firestore, {
      kind,
      channel: "app",
      uid: user.userId,
      clientRequestId: data.clientRequestId,
      category: data.category,
      content: data.content,
      allowOperationsFollowUp: data.allowOperationsFollowUp === true,
      sourceScreen: data.sourceScreen,
      platform: data.platform,
    });
  }

  const submitInquiry = onCall(withAppCheck(), (request) => submitSupportCase(request, "inquiry"));
  const submitIssueReport = onCall(withAppCheck(), (request) => submitSupportCase(request, "issue_report"));

  return { listSupportUsers, openSupportChat, submitInquiry, submitIssueReport };
}
