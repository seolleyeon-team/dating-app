/**
 * OWNER-Q-06 — the pure parts of the server-side exclusion filter. The
 * Firestore behaviour is in kakaoFriendExclusionServerSide.emulator-test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  isActiveRecommendationExclusion,
  isFeedUid,
  withoutExcludedItems,
  withoutExcludedRefreshCandidates,
} from "./recommendationFeedExclusion";
import { isExclusionActive } from "./recommendationRefresh";

test("one definition of an active exclusion: the feed filter and the paid refresh agree on every shape", () => {
  const cases: [Record<string, unknown> | null | undefined, boolean][] = [
    [null, false],
    [undefined, false],
    [{}, false],
    [{ active: true }, true],
    [{ active: false }, false],
    [{ active: "true" }, false],
    [{ active: 1 }, false],
    [{ enabledBy: { a: true, b: false } }, true],
    [{ enabledBy: { a: false, b: false } }, false],
    [{ enabledBy: { a: "true" } }, false],
    [{ enabledBy: [true] }, false],
    [{ enabledBy: null }, false],
    [{ active: false, enabledBy: { a: true } }, true],
    [{ source: "kakao_friend_pair" }, false],
  ];
  for (const [data, expected] of cases) {
    assert.equal(isActiveRecommendationExclusion(data), expected, JSON.stringify(data));
    assert.equal(isExclusionActive(data), expected, JSON.stringify(data));
  }
});

test("items: only the excluded accounts leave, order and every other field stay", () => {
  const items = [
    { uid: "a", rank: 1, score: 0.9 },
    { uid: " b ", rank: 2 },
    { uid: "c", rank: 3 },
    "not-an-item",
    { rank: 4 },
  ];
  assert.deepEqual(withoutExcludedItems(items, new Set(["b", "zzz"])), {
    kept: [items[0], items[2], items[3], items[4]],
    removed: 1,
  });
  assert.deepEqual(withoutExcludedItems(items, new Set()), { kept: items, removed: 0 });
  assert.equal(withoutExcludedItems(undefined, new Set(["a"])), null);
  assert.equal(withoutExcludedItems("a", new Set(["a"])), null);
});

test("paid refresh record: uid and rank lose the same positions; nothing to do means no write", () => {
  const record = { displayCandidateUids: ["a", "b", "c"], displayCandidateRanks: [4, 5, 6], algo: "rrf" };
  assert.deepEqual(withoutExcludedRefreshCandidates(record, new Set(["b"])), {
    displayCandidateUids: ["a", "c"],
    displayCandidateRanks: [4, 6],
  });
  assert.deepEqual(withoutExcludedRefreshCandidates(record, new Set(["a", "b", "c"])), {
    displayCandidateUids: [],
    displayCandidateRanks: [],
  });
  assert.equal(withoutExcludedRefreshCandidates(record, new Set(["x"])), null);
  assert.equal(withoutExcludedRefreshCandidates({ algo: "rrf" }, new Set(["a"])), null);
  // Ranks that do not line up with the uids are left alone rather than cut wrongly.
  assert.deepEqual(
    withoutExcludedRefreshCandidates({ displayCandidateUids: ["a", "b"], displayCandidateRanks: [4] }, new Set(["a"])),
    { displayCandidateUids: ["b"] },
  );
});

test("a uid that could not be a document id is never used to build a path", () => {
  for (const ok of ["u1", "A-b_9", "1234567890", "x".repeat(200)]) assert.equal(isFeedUid(ok), true, ok);
  for (const bad of ["", "a/b", "..", "a b", "x".repeat(201), "한글", null, undefined, 7, {}]) {
    assert.equal(isFeedUid(bad), false, String(bad));
  }
});

test("the module logs document counts only — never an id of a viewer or a target", () => {
  const source = readFileSync(resolve(__dirname, "../src/recommendationFeedExclusion.ts"), "utf8");
  const logCalls = source.match(/logger\.(info|warn|error)\([^;]*;/g) ?? [];
  assert.equal(logCalls.length, 2);
  for (const call of logCalls) {
    assert.doesNotMatch(call, /Uid|uid|params|target|viewer/);
    assert.match(call, /changedDocuments/);
  }
  assert.doesNotMatch(source, /console\./);
});
