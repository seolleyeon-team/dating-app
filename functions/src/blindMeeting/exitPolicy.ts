/**
 * 3:3 blind meeting — no exit after the meeting chat room is open.
 *
 * Owner decision 2026-12-22 (AUD-02 / AUD-04): once the chat room of a
 * meeting is open, a participant can neither cancel the application, nor
 * leave the meeting or its room, nor declare absence. A no-show is never
 * self-declared: it is only ever an input recorded after the attendance
 * deadline (noShowClosure.ts).
 *
 * The room is opened by the transaction that creates the meeting
 * (orchestrator.createMeetingFromProposal writes the room and `groupChatId`
 * together with the six seats), so "matched" and "room open" are the same
 * moment and every request that arrives for a seat of an existing meeting is
 * after it. A meeting without a room exists only as a legacy document
 * (`awaiting_acceptance`); the only thing a cancellation request did there was
 * enter the legacy replacement-OFFER flow, which no client can complete, so it
 * is refused the same way.
 *
 * What stays possible after the room is open is not routed through here:
 * account withdrawal (the deletion cleanup releases the seat,
 * seatRelease.ts), block, safety report, the operator actions (ops.ts) and
 * the system's own closure (scheduled.ts).
 *
 * ONE stable code for every refused exit request: the code the application
 * cancel has used since the no-acceptance design (`CANCEL_ALREADY_MATCHED_CODE`,
 * in the message and in `details.code`). The app already recovers from it by
 * showing the current meeting / room.
 */
import { HttpsError } from "firebase-functions/v2/https";

import { loadMeeting } from "./store";
import { CANCEL_ALREADY_MATCHED_CODE } from "./types";

/** What the caller asked for (logged by the caller; never a product branch). */
export type MeetingExitRequestKind =
  | "cancellation_request"
  | "leave"
  | "declared_absence";

export function meetingExitRefusal(meetingId: string | null): HttpsError {
  return new HttpsError(
    "failed-precondition",
    `미팅 채팅방이 열린 뒤에는 신청 취소, 미팅 나가기, 불참 선언을 할 수 없어요. (${CANCEL_ALREADY_MATCHED_CODE})`,
    { code: CANCEL_ALREADY_MATCHED_CODE, meetingId, reason: "meeting_room_open" }
  );
}

/**
 * Refuses an exit request of `userId` for `meetingId`. Always throws:
 *  - `not-found` when the meeting does not exist (loadMeeting),
 *  - `permission-denied` when the caller holds no seat in it (an outsider
 *    learns nothing about the meeting),
 *  - the stable refusal otherwise.
 * Reads the meeting document once and writes nothing.
 */
export async function refuseMeetingExit(params: {
  meetingId: string;
  userId: string;
}): Promise<never> {
  const meeting = await loadMeeting(params.meetingId);
  if (!meeting.participantIds.includes(params.userId)) {
    throw new HttpsError("permission-denied", "참가 중인 미팅이 아니에요.");
  }
  throw meetingExitRefusal(params.meetingId);
}
