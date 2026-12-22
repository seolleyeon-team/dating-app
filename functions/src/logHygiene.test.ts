/**
 * OWNER-Q-09 (b) — what the Functions may write to the log (static scan).
 *
 * Decision of 2026-12-22: an operational log line may carry the minimal
 * account id that incident analysis and support need (30-day bucket). It
 * never carries an e-mail address, a phone number, an identity / mailbox /
 * phone hash or a prefix of one, a token, an operator memo, message or
 * notification text; never the raw uid of a withdrawn account; never
 * anything that ties a Bamboo post / comment (or a blind-meeting record that
 * was stripped of it) back to its author.
 *
 * The scan reads every `logger.*` / `console.*` call of the production
 * sources, drops the string literals (a message may SAY "email") and looks at
 * the identifiers that are logged.
 *
 *  1. Forbidden everywhere: identity material, tokens, free text, author ids.
 *  2. Forbidden in the modules that handle withdrawn accounts: a raw uid.
 *  3. Ratchets (exact, per file): log calls that pass a raw error object or
 *     message, and log calls that name a raw uid. A count can only go down
 *     without touching this file; a new one has to be justified here.
 *
 * A new log line that trips this test is not fixed by adding an exception:
 * log a count, a code, `error.name`, or a keyed-free digest such as the
 * existing `uidHash` helpers.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const SRC = resolve(__dirname, "../src");

type LogCall = { file: string; line: number; text: string; code: string; tokens: string[] };

function productionFiles(dir = SRC): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "testing") continue;
      out.push(...productionFiles(full));
    } else if (
      entry.endsWith(".ts") &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".emulator-test.ts") &&
      !entry.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

/** End index of the call whose "(" is at `open`; string and template literals are skipped. */
function callEnd(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The call without comments and without the CONTENT of plain string literals. */
function codeOnly(call: string): string {
  let out = "";
  let i = 0;
  while (i < call.length) {
    const c = call[i];
    if (c === "/" && call[i + 1] === "/") {
      while (i < call.length && call[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && call[i + 1] === "*") {
      i = call.indexOf("*/", i + 2);
      i = i === -1 ? call.length : i + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i += 1;
      while (i < call.length && call[i] !== c) i += call[i] === "\\" ? 2 : 1;
      i += 1;
      out += '""';
      continue;
    }
    if (c === "`") {
      // Keep the interpolated expressions of a template literal: they are logged.
      i += 1;
      out += "`";
      while (i < call.length && call[i] !== "`") {
        if (call[i] === "\\") {
          i += 2;
        } else if (call[i] === "$" && call[i + 1] === "{") {
          let depth = 0;
          const start = i;
          for (; i < call.length; i += 1) {
            if (call[i] === "{") depth += 1;
            else if (call[i] === "}") {
              depth -= 1;
              if (depth === 0) break;
            }
          }
          out += ` ${call.slice(start + 2, i)} `;
          i += 1;
        } else {
          i += 1;
        }
      }
      i += 1;
      out += "`";
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Replaces the expressions that log a digest, a flag, a count or a code
 * (never the value itself), so that the identifiers inside them are not
 * mistaken for logged values.
 */
function neutralise(code: string): string {
  const path = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*`;
  let out = code;
  let before = "";
  while (before !== out) {
    before = out;
    out = out
      // Log pseudonyms: a digest of the argument.
      .replace(
        /\b(?:uidHashForLog|uidHash|sha256Hex|shortHash|digest|tokenFingerprint|logIdentifier|roomIdForLog)\((?:[^()]|\([^()]*\))*\)/g,
        "DIGEST"
      )
      .replace(/\bcreateHash\(""\)\s*\.update\((?:[^()]|\([^()]*\))*\)/g, "DIGEST")
      // Helpers that decide themselves what may be logged (each has its own test).
      .replace(
        /\b(?:recipientLogFields|inAppNotificationLogFields|errorTypeForLog|safeErrorLogFields|safeAvatarMediaErrorLogFields|buildReplaceCompletionLog|buildReplaceRejectionLog|avatarSourceRetentionLogFields)\((?:[^()]|\([^()]*\))*\)/g,
        "GUARDED"
      )
      // error.name or a type name.
      .replace(
        new RegExp(String.raw`(${path}) instanceof Error \? \1\.name : (?:typeof \1|"")`, "g"),
        "ERRTYPE"
      )
      // Flags and counts.
      .replace(new RegExp(String.raw`!!\s*${path}`, "g"), "FLAG")
      .replace(new RegExp(String.raw`${path}\s*(?:!==|===)\s*null`, "g"), "FLAG")
      .replace(new RegExp(String.raw`${path}\.(?:length|size)\b`, "g"), "COUNT")
      // A choice between two literals.
      .replace(new RegExp(String.raw`${path}(?:\.\w+)?\s*\?\s*""\s*:\s*""`, "g"), "CODE");
  }
  // A field whose VALUE is one of the above: its name says nothing about what is logged.
  return out.replace(
    /[A-Za-z_$][\w$]*\s*:\s*(?:DIGEST|FLAG|COUNT|CODE|ERRTYPE)(?:\s*\.slice\([^()]*\))?(?=\s*[,}])/g,
    "SAFEFIELD"
  );
}

function logCalls(): LogCall[] {
  const calls: LogCall[] = [];
  for (const full of productionFiles()) {
    const text = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
    const file = relative(SRC, full).replace(/\\/g, "/");
    const start = /\b(?:logger|console)\.(?:info|warn|error|debug|log)\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = start.exec(text))) {
      const open = match.index + match[0].length - 1;
      const end = callEnd(text, open);
      if (end < 0) continue;
      const raw = text.slice(match.index, end + 1);
      const code = neutralise(codeOnly(raw).replace(/\s+/g, " "));
      calls.push({
        file,
        line: text.slice(0, match.index).split("\n").length,
        text: raw.replace(/\s+/g, " "),
        code,
        tokens: code.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [],
      });
    }
  }
  return calls;
}

const CALLS = logCalls();

function offenders(test: (call: LogCall) => boolean): string[] {
  return CALLS.filter(test).map((call) => `${call.file}:${call.line}: ${call.text.slice(0, 160)}`);
}

function countByFile(test: (call: LogCall) => boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const call of CALLS) if (test(call)) out[call.file] = (out[call.file] ?? 0) + 1;
  return out;
}

test("the scan sees the log calls of the code base", () => {
  assert.ok(CALLS.length >= 300, `saw ${CALLS.length} log calls`);
  assert.ok(new Set(CALLS.map((call) => call.file)).size >= 60);
});

// ---------------------------------------------------------------------------
// 1. Forbidden everywhere
// ---------------------------------------------------------------------------

/** Digests of NON-identity values that exist as log pseudonyms. */
const ALLOWED_HASH_TOKENS = new Set([
  "uidHash",
  "callerUidHash",
  "appUserIdHash",
  "jobIdHash",
  "requestIdHash",
  "transactionIdHash",
  "errorHash",
  "uidHashForLog",
  "createHash",
  "sha256Hex",
  "shortHash",
]);

const ALLOWED_TOKEN_TOKENS = new Set([
  "tokenFingerprint",
  "hasToken",
  "tokenDropped",
  "maxTokens",
  "previewInviteToken",
]);

test("no log call carries an e-mail address, a mailbox, a phone number or a contact", () => {
  const bad = offenders((call) =>
    call.tokens.some((token) => /e?mail|mailbox|phone|contactHash|kakaoId\b/i.test(token))
  );
  assert.deepEqual(bad, []);
});

test("no log call carries an identity / mailbox / phone hash, a hash prefix or an identity id", () => {
  const bad = offenders((call) =>
    call.tokens.some(
      (token) =>
        (/hash/i.test(token) && !ALLOWED_HASH_TOKENS.has(token)) ||
        /^(?:identityId|identityKey|identityIds|ownershipKey|ci|di|ciHash|diHash)$/.test(token)
    )
  );
  assert.deepEqual(bad, []);
});

test("no log call carries a token, a secret or a credential", () => {
  const bad = offenders((call) =>
    call.tokens.some(
      (token) =>
        (/token/i.test(token) && !ALLOWED_TOKEN_TOKENS.has(token)) ||
        /secret|password|credential|apiKey|privateKey|hmacKey|authorization/i.test(token)
    )
  );
  assert.deepEqual(bad, []);
});

test("no log call carries an operator memo, a reason text, message text or notification text", () => {
  const bad = offenders((call) =>
    call.tokens.some((token) =>
      /^(?:memo|note|notes|operatorNote|operatorMemo|internalReason|reasonText|freeText|text|content|body|title|nickname|displayName|previewText|lastMessage)$/i.test(
        token
      )
    )
  );
  assert.deepEqual(bad, []);
});

test("no log call names the author of anonymous content", () => {
  // Bamboo: owner / author / commenter / liker ids exist only in the private
  // ownership mapping. A log line with one of them next to a post or comment
  // id (or in the same execution as one) is a copy of that mapping.
  const bad = offenders((call) =>
    call.tokens.some((token) =>
      /^(?:post|comment|parent)?(?:owner|author|commenter|liker)(?:Uid|Id|UserId|Uids|Ids)$/i.test(token)
    )
  );
  assert.deepEqual(bad, []);
  // The Bamboo triggers and the bulk hide log content ids only.
  const bamboo = CALLS.filter(
    (call) =>
      /bamboo|communityContentHide/i.test(call.file) ||
      /Bamboo|Community (?:comment|reply|post like)/.test(call.text)
  );
  assert.ok(bamboo.length >= 6, `saw ${bamboo.length} Bamboo log calls`);
  for (const call of bamboo) {
    assert.equal(
      call.tokens.some((token) => RAW_UID_TOKEN.test(token)),
      false,
      `${call.file}:${call.line} names an account next to Bamboo content`
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Withdrawn accounts
// ---------------------------------------------------------------------------

/** An identifier that holds an account id (not a digest, a count or a flag). */
const RAW_UID_TOKEN =
  /^(?:uid|uids|userId|userIds|uniqueUserIds|targetUserIds|recipients|participantIds|memberIds|memberUids|\w+(?:Uid|Uids|UserId|UserIds))$/;
const NOT_A_UID = new Set(["hasAuthUid"]);

function namesRawUid(call: LogCall): boolean {
  return call.tokens.some((token) => RAW_UID_TOKEN.test(token) && !NOT_A_UID.has(token));
}

const WITHDRAWN_ACCOUNT_MODULES = [
  /^avatarCleanup\.ts$/,
  /^accountDeletion\w*\.ts$/,
  /^notificationDispatchLogAccountDeletion\.ts$/,
  /^notificationDispatchLogExpiryBackfill\w*\.ts$/,
  /^blindMeeting\/withdrawnApplicant\.ts$/,
  /^safety\/(?:identity|blockCarryover|retentionEngine|retentionPolicy|reportClosure|store)\.ts$/,
  /^sanctionIdentityRegistry\.ts$/,
  /^rightsAccess\.ts$/,
  /^emailLinkTokenPurge\.ts$/,
  /^primaryEmailAuthRequestPurge\.ts$/,
];

test("the modules that handle withdrawn accounts never log a raw uid", () => {
  const present = WITHDRAWN_ACCOUNT_MODULES.filter((pattern) =>
    productionFiles().some((full) => pattern.test(relative(SRC, full).replace(/\\/g, "/")))
  );
  assert.equal(present.length, WITHDRAWN_ACCOUNT_MODULES.length, "a listed module was renamed");
  const bad = offenders(
    (call) => WITHDRAWN_ACCOUNT_MODULES.some((pattern) => pattern.test(call.file)) && namesRawUid(call)
  );
  assert.deepEqual(bad, []);
});

// ---------------------------------------------------------------------------
// 3. Ratchets
// ---------------------------------------------------------------------------

/**
 * A raw error object / message in a log line. A Firestore or provider error
 * message can quote a document path (`users/<uid>/...`) or echo request
 * data. New code logs `error.name` or a code. The counts below are what
 * exists today in modules outside this round's ownership (reported as
 * FND-RETAIN-1); they may only go down.
 */
function logsRawError(call: LogCall): boolean {
  return (
    /[{,]\s*(?:error|err|e)\s*[,}]/.test(call.code) ||
    /[(,]\s*(?:error|err|e)\s*\)$/.test(call.code) ||
    /\b\w*(?:error|Error|err)\s*:\s*(?:error|err|e|\w+Error)\s*[,}]/.test(call.code) ||
    /\.message\b/.test(call.code) ||
    /String\(\s*\w*(?:error|Error|err|e)\s*\)/.test(call.code) ||
    /error:\s*outcome\.reason\b/.test(call.code)
  );
}

const RAW_ERROR_LOG_CALLS: Record<string, number> = {
  "applePurchaseVerification.ts": 1,
  "avatarApproval.ts": 2,
  "avatarSourceSetAdmission.ts": 2,
  "blindMeeting/automaticReplacement.ts": 2,
  "blindMeeting/legacyAcceptance.ts": 1,
  "blindMeeting/legacyDepositNormalizer.ts": 1,
  "blindMeeting/noShowClosure.ts": 2,
  "blindMeeting/orchestrator.ts": 5,
  "blindMeeting/scheduled.ts": 2,
  "blindMeeting/store.ts": 1,
  "blindMeeting/tickRuntime.ts": 3,
  "chatRoomParticipantInfoResidueCli.ts": 1,
  "chatUnreadBackfillCli.ts": 1,
  "communityModeration.ts": 5,
  "communityModerationSafety.ts": 1,
  "index.ts": 8,
  "meetingIcebreaker/blindMeetingHooks.ts": 3,
  "meetingIcebreaker/functions.ts": 1,
  "meetingIcebreaker/reconcile.ts": 1,
  "meetingIcebreaker/session.ts": 1,
  "meetingIcebreaker/store.ts": 1,
  "pushTokenOwnershipBackfillCli.ts": 1,
  "seasonMeetingAttendance.ts": 1,
};

/** Every file at or below its recorded count, and no file that is not recorded. */
function assertRatchet(actual: Record<string, number>, recorded: Record<string, number>, what: string): void {
  const grown = Object.entries(actual)
    .filter(([file, count]) => count > (recorded[file] ?? 0))
    .map(([file, count]) => `${file}: ${count} (recorded ${recorded[file] ?? 0})`);
  assert.deepEqual(grown, [], `${what}: new log calls`);
}

test("ratchet: log calls that pass a raw error object or message", () => {
  assertRatchet(countByFile(logsRawError), RAW_ERROR_LOG_CALLS, "raw error");
  // The modules of the retention / notification / Bamboo-hide round are clean and stay clean.
  for (const file of [
    "shared/notify.ts",
    "communityContentHideJob.ts",
    "accountDeletionRetentionPurge.ts",
    "safety/retentionEngine.ts",
    "safety/reportClosure.ts",
    "notificationDispatchLogExpiryBackfillCli.ts",
  ]) {
    assert.equal(RAW_ERROR_LOG_CALLS[file], undefined, file);
  }
});

/**
 * Log calls that name a raw account id (allowed for incident analysis by the
 * decision of 2026-12-22, but every one of them is a decision). They may
 * only go down; a new one is added here with the reason it is needed.
 */
const RAW_UID_LOG_CALLS: Record<string, number> = {
  // Chat real-photo URL issue: requester and target of one room (abuse analysis).
  "chatRealPhoto.ts": 1,
  // Operator CLI output, not a function log.
  "chatUnreadBackfillCli.ts": 1,
  // Friend / team invites, recommendation events, likes, asks, chat push, daily digest, purchases.
  "index.ts": 16,
  // Store-review fixture account.
  "playReviewAccess.ts": 1,
  // Device-token ownership change of one account.
  "pushTokenOwnership.ts": 1,
  // Daily recommendation refresh of the caller.
  "recommendationRefresh.ts": 2,
  // "No device tokens" for a non-confidential type (bounded list, guarded by the type).
  "shared/notify.ts": 1,
};

test("ratchet: log calls that name a raw account id", () => {
  assertRatchet(countByFile(namesRawUid), RAW_UID_LOG_CALLS, "raw uid");
});
