/**
 * OWNER-Q-09 (b) / P0-3 — what `shared/notify.ts` writes to the function log.
 *
 * The shared notification writer runs inside the Bamboo triggers and the
 * blind-meeting dispatch. A log line that names the recipient next to the
 * post / comment / meeting id (or a notification id that embeds both) is a
 * second copy of the private ownership mapping: for a Bamboo notification the
 * recipient IS the anonymous author. The dispatch records were already
 * stripped of it (FND-SCHED2-2, FND-BLINDX-8); the log lines were not.
 *
 * Other notification types may keep the recipient uid (incident analysis,
 * owner decision of 2026-12-22); no line may carry a raw error object (a
 * Firestore error message can quote a `users/<uid>/...` path), a device token
 * or notification text.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  isRecipientConfidentialNotificationType,
  recipientLogFields,
} from "./shared/notify";

const SOURCE = readFileSync(join(__dirname, "..", "src", "shared", "notify.ts"), "utf8").replace(
  /\r\n/g,
  "\n"
);

function loggerCalls(source: string): string[] {
  const calls: string[] = [];
  const start = /\blogger\.(?:info|warn|error|debug|log)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = start.exec(source))) {
    let depth = 0;
    let quote: string | null = null;
    for (let i = match.index + match[0].length - 1; i < source.length; i += 1) {
      const c = source[i];
      if (quote) {
        if (c === "\\") i += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth += 1;
      else if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          calls.push(source.slice(match.index, i + 1).replace(/\s+/g, " "));
          break;
        }
      }
    }
  }
  return calls;
}

test("Bamboo and blind-meeting notification types never name the recipient in a log line", () => {
  for (const type of ["community_post_like", "community_comment", "community_reply"]) {
    assert.equal(isRecipientConfidentialNotificationType(type), true, type);
    assert.deepEqual(recipientLogFields("author_uid", type), {}, type);
  }
  for (const type of [
    "blind_meeting_matched",
    "blind_meeting_cancelled",
    "blind_meeting_party_invite",
    "blind_meeting_follow_up_reminder",
  ]) {
    assert.equal(isRecipientConfidentialNotificationType(type), true, type);
    assert.deepEqual(recipientLogFields("seat_uid", type), {}, type);
  }
  // Incident analysis keeps the uid for every other type.
  for (const type of ["chat", "chat_digest", "profile_like", "ask_received", "event_team_invite", ""]) {
    assert.equal(isRecipientConfidentialNotificationType(type), false, type);
    assert.deepEqual(recipientLogFields("u1", type), { userId: "u1" }, type);
  }
});

test("every log call of shared/notify.ts names a recipient only through recipientLogFields", () => {
  const calls = loggerCalls(SOURCE);
  assert.ok(calls.length >= 8, `expected the log calls of the module, saw ${calls.length}`);
  for (const call of calls) {
    // A uid, a uid list or a notification id (Bamboo ids embed post, comment
    // and author) as a direct log field.
    assert.doesNotMatch(
      call,
      /[{,]\s*(?:userId|uid|userIds|notificationId)\s*(?:[,}]|:)/,
      `direct recipient field: ${call}`
    );
    // A uid list only behind the confidential-type guard (and bounded).
    if (/uniqueUserIds(?!\.length)/.test(call)) {
      assert.match(
        call,
        /isRecipientConfidentialNotificationType\(notificationType\) \? \{\} : \{ recipients: uniqueUserIds\.slice\(0, 20\) \}/,
        `uid list: ${call}`
      );
    }
    // A raw error object or message.
    assert.doesNotMatch(call, /[{,]\s*error\s*[,}]|error\.message|String\(error\)/, `raw error: ${call}`);
    // Notification text or a device token.
    assert.doesNotMatch(call, /payload\.(?:title|body)|\btitle\b|\bbody\b|[{,]\s*token\s*[,}:]/, call);
  }
});

test("the recipient helper is the only place that puts a uid into a log field", () => {
  const start = SOURCE.indexOf("export function recipientLogFields(");
  assert.notEqual(start, -1);
  const body = SOURCE.slice(start, SOURCE.indexOf("\n}\n", start));
  assert.match(body, /isRecipientConfidentialNotificationType\(notificationType\)\s*\?\s*\{\}\s*:\s*\{ userId \}/);
  // In-app notification lines: the type decides, and the notification id is
  // logged only together with the uid (never for a confidential type).
  assert.match(SOURCE, /function inAppNotificationLogFields\(/);
});
