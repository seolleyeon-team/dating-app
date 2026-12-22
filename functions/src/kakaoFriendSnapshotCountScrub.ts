/**
 * OWNER-Q-06 — removes the pair count an older build stored on the member's
 * own (client-readable) document: `users/{uid}.kakaoFriendSnapshot.pairCount`
 * is the number of the member's Kakao friends who are members. The current
 * code neither writes nor reads it (kakaoFriendPairs.ts); this clears what is
 * already there.
 *
 * Dry run by default. Counts only: no account id leaves this module.
 */
import { FieldPath, FieldValue, type Firestore } from "firebase-admin/firestore";

export type KakaoFriendCountScrubResult = {
  usersScanned: number;
  /** Documents that carry `kakaoFriendSnapshot.pairCount` (any value). */
  usersWithCount: number;
  /** Documents the field was removed from (0 in a dry run). */
  usersScrubbed: number;
  /** Documents that disappeared between the read and the write. */
  usersGone: number;
};

const COUNT_FIELD = new FieldPath("kakaoFriendSnapshot", "pairCount");

function hasStoredCount(snapshotState: unknown): boolean {
  return (
    typeof snapshotState === "object" &&
    snapshotState !== null &&
    !Array.isArray(snapshotState) &&
    "pairCount" in (snapshotState as Record<string, unknown>)
  );
}

export async function scrubKakaoFriendSnapshotCounts(
  db: Firestore,
  options: { apply?: boolean; pageSize?: number } = {}
): Promise<KakaoFriendCountScrubResult> {
  const apply = options.apply === true;
  const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? 300), 1), 500);
  const result: KakaoFriendCountScrubResult = {
    usersScanned: 0,
    usersWithCount: 0,
    usersScrubbed: 0,
    usersGone: 0,
  };
  let cursor: string | null = null;
  for (;;) {
    let query = db
      .collection("users")
      .orderBy(FieldPath.documentId())
      .select("kakaoFriendSnapshot")
      .limit(pageSize);
    if (cursor !== null) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      result.usersScanned++;
      if (!hasStoredCount(doc.get("kakaoFriendSnapshot"))) continue;
      result.usersWithCount++;
      if (!apply) continue;
      try {
        // Only this one nested field; the snapshot state itself is kept.
        await doc.ref.update(COUNT_FIELD, FieldValue.delete());
        result.usersScrubbed++;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 5) throw error;
        result.usersGone++; // NOT_FOUND: the account was deleted meanwhile
      }
    }
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < pageSize) break;
  }
  return result;
}
