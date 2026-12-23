/**
 * AUD-02 / AUD-04 — no self-service exit once a meeting chat room is open.
 *
 * Owner decision (2026-12-22): after the meeting chat room is open a
 * participant cannot cancel that application, leave the meeting or leave the
 * room. Account withdrawal, privacy rights, block, safety report, emergency
 * support, operator safety action and the system's own normal closure are not
 * exits in this sense and are untouched by this module.
 *
 * How the server tells a meeting room from an ordinary one. Only fields that
 * the server writes and that the rules keep out of every client write
 * (`chat_rooms` create is denied; `roomType`, `eventType` and the meeting link
 * fields are outside the client-mutable key list):
 *
 *   season / team meeting  roomType in SEASON_MEETING_ROOM_TYPES, or
 *                          eventType == "season_meeting", or one of the
 *                          3:3 match link fields is set
 *   blind meeting          roomType in BLIND_MEETING_ROOM_TYPES
 *   support                roomType == "support"
 *   ordinary               everything else (mutual-like / paid direct 1:1)
 *
 * This is the same classification as `isSeasonMeetingRoomData` /
 * `isBlindMeetingRoomData` in firestore.rules. An ordinary 1:1 room keeps its
 * present behaviour: ending the match (`matches/{id}.status -> unmatched`)
 * closes it.
 *
 * One stable refusal for every non-blind exit attempt after the room opened:
 * HttpsError("failed-precondition", MEETING_ROOM_EXIT_FORBIDDEN) with
 * `details.reason == MEETING_ROOM_EXIT_FORBIDDEN`. A refusal writes nothing.
 */
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

/** Stable error code (message and details.reason) of a refused exit. */
export const MEETING_ROOM_EXIT_FORBIDDEN = "meeting_room_open_exit_forbidden";

export const SEASON_MEETING_ROOM_TYPES: ReadonlySet<string> = new Set([
  "season_meeting_group",
  "event_season_meeting_group",
  "three_vs_three_group",
]);
export const BLIND_MEETING_ROOM_TYPES: ReadonlySet<string> = new Set([
  "blind_meeting_group",
  "blind_meeting_direct",
]);
const SEASON_MEETING_LINK_FIELDS = [
  "threeVsThreeMatchId",
  "seasonMeetingMatchId",
  "eventThreeVsThreeMatchId",
] as const;

export type ChatRoomKind = "season_meeting" | "blind_meeting" | "support" | "ordinary";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Pure classification of a `chat_rooms` document (server-owned fields only). */
export function classifyChatRoomKind(
  room: Record<string, unknown> | null | undefined,
): ChatRoomKind {
  if (!room) return "ordinary";
  const roomType = text(room.roomType);
  if (BLIND_MEETING_ROOM_TYPES.has(roomType)) return "blind_meeting";
  if (
    SEASON_MEETING_ROOM_TYPES.has(roomType) ||
    text(room.eventType) === "season_meeting" ||
    SEASON_MEETING_LINK_FIELDS.some((field) => text(room[field]).length > 0)
  ) {
    return "season_meeting";
  }
  if (roomType === "support") return "support";
  return "ordinary";
}

/** A room of a meeting (season / team / blind). Never true for a 1:1 match room. */
export function isMeetingChatRoom(room: Record<string, unknown> | null | undefined): boolean {
  const kind = classifyChatRoomKind(room);
  return kind === "season_meeting" || kind === "blind_meeting";
}

export function meetingRoomExitForbiddenError(): HttpsError {
  return new HttpsError("failed-precondition", MEETING_ROOM_EXIT_FORBIDDEN, {
    reason: MEETING_ROOM_EXIT_FORBIDDEN,
  });
}

export type UnmatchRoomClosure =
  | "closed"
  | "no_room"
  | "room_missing"
  | "already_closed"
  /** The match names a meeting / support room: an unmatch never closes it. */
  | "refused_not_ordinary_room";

const UNMATCH_SYSTEM_MESSAGE = "매칭이 해제되었습니다.";

/**
 * Body of `onMatchUpdated` (active -> unmatched): closes the ORDINARY 1:1 room
 * the match names. `matches/{id}.chatRoomId` is server-written, but the
 * trigger used to close whatever it named; a meeting or support room is now
 * never closed from here (an unmatch is a participant's own action).
 *
 * The decision and the writes are one transaction, and the system message has
 * a deterministic id, so a redelivered event closes once and posts once.
 */
export async function closeOrdinaryRoomForUnmatch(
  firestore: Firestore,
  params: { matchId: string; chatRoomId: string },
): Promise<UnmatchRoomClosure> {
  const chatRoomId = params.chatRoomId.trim();
  if (!chatRoomId || chatRoomId.includes("/")) return "no_room";
  const roomRef = firestore.collection("chat_rooms").doc(chatRoomId);
  const messageRef = roomRef
    .collection("messages")
    .doc(`system_unmatch_${params.matchId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200)}`);

  return firestore.runTransaction<UnmatchRoomClosure>(async (tx) => {
    const [roomSnap, messageSnap] = await tx.getAll(roomRef, messageRef);
    if (!roomSnap.exists) return "room_missing";
    const room = (roomSnap.data() ?? {}) as Record<string, unknown>;
    if (classifyChatRoomKind(room) !== "ordinary") return "refused_not_ordinary_room";
    if (text(room.status) === "closed" && messageSnap.exists) return "already_closed";
    tx.set(
      roomRef,
      {
        status: "closed",
        closedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    if (!messageSnap.exists) {
      tx.set(messageRef, {
        senderId: "system",
        text: UNMATCH_SYSTEM_MESSAGE,
        content: UNMATCH_SYSTEM_MESSAGE,
        type: "system",
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    return "closed";
  });
}
