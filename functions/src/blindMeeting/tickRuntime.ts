/**
 * RES-08 — bounded, resumable work for the two blind-meeting scheduler ticks.
 *
 * Before this module every lifecycle step loaded ALL meetings in a status set
 * with one unbounded `.get()`, worked through them one by one on the default
 * 60 s timeout, and a meeting that never left its status (a check-in that
 * never completes) was re-read every five minutes for ever. Several steps had
 * no per-meeting error isolation, so one bad document ended the step for all
 * the meetings behind it.
 *
 * Three pieces:
 *   - TickBudget: a wall-clock budget smaller than the function timeout. A
 *     step stops taking new work when it is spent; nothing is cut mid-write.
 *   - TickCheckpoints: one small document per tick holding a cursor per step.
 *     A step that stopped at its cap or at the budget resumes right after the
 *     last document it handled; a step that reached the end starts over.
 *   - runPagedStep: pages a query (page size, per-run cap), handles every
 *     document in isolation and reports what happened. A failed document is
 *     logged and counted, never rethrown: the documents after it proceed and
 *     it is seen again when the step next passes it (the handlers are
 *     idempotent state transitions, so a retry is safe).
 *
 * The checkpoint is a hint, not a lock: two overlapping runs may handle the
 * same document, which is why every handler has to be idempotent.
 */
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

export type TickBudget = {
  /** True once the budget is spent: take no new work. */
  exhausted(): boolean;
  remainingMs(): number;
};

export function createTickBudget(
  totalMs: number,
  now: () => number = Date.now
): TickBudget {
  const deadline = now() + Math.max(0, totalMs);
  return {
    exhausted: () => now() >= deadline,
    remainingMs: () => Math.max(0, deadline - now()),
  };
}

/** A budget that never runs out (callers outside the scheduler, tests). */
export const UNLIMITED_TICK_BUDGET: TickBudget = {
  exhausted: () => false,
  remainingMs: () => Number.MAX_SAFE_INTEGER,
};

/** Position of the last handled document: its id and, for a query ordered by a time field, that field. */
export type TickCursor = { id: string; atMs?: number };

export const BLIND_MEETING_TICK_STATE_COLLECTION = "blindMeetingTickState";

function readCursor(value: unknown): TickCursor | null {
  if (value == null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  return typeof raw.atMs === "number" && Number.isFinite(raw.atMs)
    ? { id: raw.id, atMs: raw.atMs }
    : { id: raw.id };
}

/**
 * Cursors of one tick, loaded once at its start and written once at its end
 * (only when something changed). A failed load starts every step from the
 * beginning; a failed save loses only the resume position.
 */
export class TickCheckpoints {
  private dirty = false;

  private constructor(
    private readonly firestore: Firestore | null,
    private readonly tickName: string,
    private readonly cursors: Map<string, TickCursor>
  ) {}

  /** Cursors kept in memory only (callers outside the scheduler, tests). */
  static inMemory(): TickCheckpoints {
    return new TickCheckpoints(null, "memory", new Map());
  }

  static async load(firestore: Firestore, tickName: string): Promise<TickCheckpoints> {
    const cursors = new Map<string, TickCursor>();
    try {
      const snap = await firestore
        .collection(BLIND_MEETING_TICK_STATE_COLLECTION)
        .doc(tickName)
        .get();
      const raw = snap.data()?.cursors;
      if (raw != null && typeof raw === "object") {
        for (const [step, value] of Object.entries(raw as Record<string, unknown>)) {
          const cursor = readCursor(value);
          if (cursor) cursors.set(step, cursor);
        }
      }
    } catch (error) {
      logger.warn("blindMeeting tick checkpoint load failed", { tickName, error });
    }
    return new TickCheckpoints(firestore, tickName, cursors);
  }

  get(step: string): TickCursor | null {
    return this.cursors.get(step) ?? null;
  }

  /** Steps that currently hold a cursor. */
  steps(): string[] {
    return [...this.cursors.keys()];
  }

  set(step: string, cursor: TickCursor | null): void {
    const previous = this.cursors.get(step) ?? null;
    if (
      (previous == null && cursor == null) ||
      (previous != null &&
        cursor != null &&
        previous.id === cursor.id &&
        previous.atMs === cursor.atMs)
    ) {
      return;
    }
    if (cursor == null) this.cursors.delete(step);
    else this.cursors.set(step, cursor);
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty || this.firestore == null) return;
    try {
      // The whole map is replaced: a cleared step must disappear.
      await this.firestore
        .collection(BLIND_MEETING_TICK_STATE_COLLECTION)
        .doc(this.tickName)
        .set({
          cursors: Object.fromEntries(this.cursors),
          updatedAt: FieldValue.serverTimestamp(),
        });
      this.dirty = false;
    } catch (error) {
      logger.warn("blindMeeting tick checkpoint save failed", {
        tickName: this.tickName,
        error,
      });
    }
  }
}

export type PagedStepResult = {
  /** Documents handed to the handler (including the ones that failed). */
  handled: number;
  failed: number;
  /** end: the query was exhausted; cap / budget: stopped early, resumes next run. */
  stoppedBy: "end" | "cap" | "budget";
};

/**
 * Runs `handle` over the documents of `query`, at most `maxDocs` per call,
 * `pageSize` per read, `concurrency` at a time, resuming from the step's
 * checkpoint.
 *
 * `query` carries only the filters. Without `orderField` it must use equality
 * filters only and is paged by document id (single-field indexes). With
 * `orderField` (the Timestamp field the query ranges on) it is paged by that
 * field and then by document id — the order every composite index ending in
 * that field already provides.
 */
export async function runPagedStep(params: {
  step: string;
  query: Query;
  orderField?: string;
  pageSize: number;
  maxDocs: number;
  concurrency?: number;
  budget: TickBudget;
  checkpoints: TickCheckpoints;
  /**
   * The document ids of this step are account ids (e.g. an application id is
   * the applicant's uid, possibly of an account that is gone): a failure is
   * logged with the step and the error code only — no id, and no error text
   * (a Firestore error message can carry the document path).
   */
  personalDocIds?: boolean;
  handle: (doc: QueryDocumentSnapshot) => Promise<void>;
}): Promise<PagedStepResult> {
  const { step, budget, checkpoints } = params;
  const pageSize = Math.max(1, Math.floor(params.pageSize));
  const maxDocs = Math.max(1, Math.floor(params.maxDocs));
  const concurrency = Math.max(1, Math.floor(params.concurrency ?? 1));
  const ordered =
    params.orderField != null
      ? params.query.orderBy(params.orderField).orderBy(FieldPath.documentId())
      : params.query.orderBy(FieldPath.documentId());

  const cursorOf = (doc: QueryDocumentSnapshot): TickCursor => {
    if (params.orderField == null) return { id: doc.id };
    const value = doc.get(params.orderField);
    return value instanceof Timestamp
      ? { id: doc.id, atMs: value.toMillis() }
      : { id: doc.id };
  };

  let cursor = checkpoints.get(step);
  // A cursor of the other paging mode (the step changed shape) is not usable.
  if (cursor != null && (params.orderField != null) !== (cursor.atMs != null)) {
    cursor = null;
  }
  let handled = 0;
  let failed = 0;
  let restarted = false;
  const finish = (stoppedBy: PagedStepResult["stoppedBy"]): PagedStepResult => {
    checkpoints.set(step, stoppedBy === "end" ? null : cursor);
    if (failed > 0 || stoppedBy !== "end") {
      logger.info("blindMeeting tick step bounded", { step, handled, failed, stoppedBy });
    }
    return { handled, failed, stoppedBy };
  };

  for (;;) {
    if (budget.exhausted()) return finish("budget");
    if (handled >= maxDocs) return finish("cap");
    const limit = Math.min(pageSize, maxDocs - handled);
    let page = ordered.limit(limit);
    if (cursor != null) {
      page =
        params.orderField != null
          ? page.startAfter(Timestamp.fromMillis(cursor.atMs ?? 0), cursor.id)
          : page.startAfter(cursor.id);
    }
    const snap = await page.get();
    for (let i = 0; i < snap.docs.length; i += concurrency) {
      if (budget.exhausted()) return finish("budget");
      const chunk = snap.docs.slice(i, i + concurrency);
      const outcomes = await Promise.allSettled(chunk.map((doc) => params.handle(doc)));
      outcomes.forEach((outcome, at) => {
        handled += 1;
        if (outcome.status === "rejected") {
          failed += 1;
          // One document must not stop the ones behind it.
          logger.error(
            "blindMeeting tick step failed for one document",
            params.personalDocIds === true
              ? {
                  step,
                  errorCode: String(
                    (outcome.reason as { code?: unknown } | null)?.code ?? "unknown"
                  ),
                }
              : { step, docId: chunk[at].id, error: outcome.reason }
          );
        }
      });
      cursor = cursorOf(chunk[chunk.length - 1]);
    }
    if (snap.docs.length < limit) {
      // A resumed run that finds nothing behind its cursor starts over once
      // instead of spending the whole run on an empty tail.
      if (handled === 0 && cursor != null && !restarted) {
        cursor = null;
        restarted = true;
        continue;
      }
      return finish("end");
    }
  }
}
