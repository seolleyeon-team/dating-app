#!/usr/bin/env node
// Refuses to publish the public policy pages while the privacy notice has no
// effective date.
//
// `public/privacy.html` carries the effective date of its current revision
// twice: a machine-readable <meta name="seolleyeon-policy-effective-date">
// and the visible "시행일" line. A revision that the owner has not dated yet
// says PENDING / "게시 전 확정". Firebase Hosting publishes the whole `public`
// directory at once, so a pending revision must stop every Hosting deploy —
// that is what `hosting.predeploy` in firebase.json runs this for.
//
//   node scripts/check_policy_pages_publishable.mjs            source check
//   node scripts/check_policy_pages_publishable.mjs --deploy   deploy gate
//
// The source check accepts a pending revision (it only rejects a page whose
// two date fields are missing or disagree). The deploy gate rejects both.
//
// Both modes also reject: a required policy page that is missing from
// `public`, and any other policy page whose visible
// <span data-policy-effective-date> differs from the notice's date.
//
// This is not a review of the wording and not a legal check. The date is the
// owner's decision; nothing here chooses one.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PENDING_VALUE = "PENDING";
export const PENDING_LABEL = "게시 전 확정";
// The revision in force before this marker existed. A new revision cannot
// take effect on or before it.
export const PREVIOUS_EFFECTIVE_DATE = "2026-05-10";
export const REFUSED_EXIT_CODE = 2;

// Pages that must be in `public` for a Hosting release (served paths in
// firebase.json point at them; the app and the stores link to them).
export const REQUIRED_POLICY_PAGES = [
  "privacy.html",
  "account-deletion.html",
  "legal/terms.html",
  "support.html",
];
// Pages that may show the effective date of the current revision. When they
// do, the visible date must be the notice's date.
export const DATED_COMPANION_PAGES = ["legal/terms.html", "signup-guide.html"];

const META_RE =
  /<meta\s+name="seolleyeon-policy-effective-date"\s+content="([^"]*)"\s*\/?>/g;
const LABEL_RE = /<span\s+data-policy-effective-date>([^<]*)<\/span>/g;

function isCalendarDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
  );
}

export function koreanDateLabel(iso) {
  const [y, mo, d] = iso.split("-").map(Number);
  return `${y}년 ${mo}월 ${d}일`;
}

/**
 * @param {string} privacyHtml contents of public/privacy.html
 * @returns {{state: "pending" | "dated" | "invalid", effectiveDate: string | null, problems: string[]}}
 */
export function inspectPrivacyPage(privacyHtml) {
  const metas = [...privacyHtml.matchAll(META_RE)].map((m) => m[1]);
  const labels = [...privacyHtml.matchAll(LABEL_RE)].map((m) => m[1].trim());
  const problems = [];

  if (metas.length !== 1) {
    problems.push(
      `expected exactly one <meta name="seolleyeon-policy-effective-date">, found ${metas.length}`,
    );
  }
  if (labels.length !== 1) {
    problems.push(
      `expected exactly one <span data-policy-effective-date>, found ${labels.length}`,
    );
  }
  if (problems.length > 0) {
    return { state: "invalid", effectiveDate: null, problems };
  }

  const [meta] = metas;
  const [label] = labels;

  if (meta === PENDING_VALUE || label === PENDING_LABEL) {
    if (meta === PENDING_VALUE && label === PENDING_LABEL) {
      return { state: "pending", effectiveDate: null, problems: [] };
    }
    return {
      state: "invalid",
      effectiveDate: null,
      problems: [
        `the two date fields disagree: meta is "${meta}", visible line is "${label}"`,
      ],
    };
  }

  if (!isCalendarDate(meta)) {
    problems.push(`meta content "${meta}" is not a calendar date (YYYY-MM-DD)`);
  } else {
    if (meta <= PREVIOUS_EFFECTIVE_DATE) {
      problems.push(
        `effective date ${meta} is not after the previous revision (${PREVIOUS_EFFECTIVE_DATE})`,
      );
    }
    const expected = koreanDateLabel(meta);
    if (label !== expected) {
      problems.push(
        `visible line says "${label}" but the meta date ${meta} reads "${expected}"`,
      );
    }
  }
  if (problems.length > 0) {
    return { state: "invalid", effectiveDate: null, problems };
  }
  return { state: "dated", effectiveDate: meta, problems: [] };
}

/**
 * Checks the pages around the notice: required pages exist, and a companion
 * page that shows an effective date shows the notice's one.
 *
 * @param {{state: string, effectiveDate: string | null}} inspection of privacy.html
 * @param {(relativePath: string) => string | null} readPage contents, or null when the page is missing
 * @returns {string[]} problems (empty when consistent)
 */
export function inspectCompanionPages(inspection, readPage) {
  const problems = [];
  for (const page of REQUIRED_POLICY_PAGES) {
    if (readPage(page) === null) {
      problems.push(`required policy page is missing: public/${page}`);
    }
  }
  if (inspection.state === "invalid") return problems;
  const expected =
    inspection.state === "dated"
      ? koreanDateLabel(inspection.effectiveDate)
      : PENDING_LABEL;
  for (const page of DATED_COMPANION_PAGES) {
    const html = readPage(page);
    if (html === null) continue;
    for (const match of html.matchAll(LABEL_RE)) {
      const label = match[1].trim();
      if (label !== expected) {
        problems.push(
          `public/${page} shows "${label}" but the privacy notice says "${expected}"`,
        );
      }
    }
  }
  return problems;
}

/**
 * @param {{state: string, problems: string[]}} inspection
 * @param {{deploy: boolean}} options
 * @returns {{ok: boolean, lines: string[]}}
 */
export function verdict(inspection, { deploy }) {
  if (inspection.state === "invalid") {
    return {
      ok: false,
      lines: [
        "POLICY_PAGE_DATE_INVALID: public/privacy.html",
        ...inspection.problems.map((p) => `  - ${p}`),
      ],
    };
  }
  if (inspection.state === "pending") {
    if (!deploy) {
      return {
        ok: true,
        lines: [
          "policy pages: revision is not dated yet (PENDING). Source check passes; a Hosting deploy is refused.",
        ],
      };
    }
    return {
      ok: false,
      lines: [
        "POLICY_REVISION_NOT_DATED: public/privacy.html is a revision without an effective date.",
        "  Hosting publishes all of `public`, so this deploy is refused.",
        "  The owner approves the wording and decides the date. Then, in public/privacy.html:",
        '    <meta name="seolleyeon-policy-effective-date" content="YYYY-MM-DD" />',
        "    <span data-policy-effective-date>YYYY년 M월 D일</span>",
      ],
    };
  }
  return {
    ok: true,
    lines: [`policy pages: effective date ${inspection.effectiveDate}.`],
  };
}

function main(argv) {
  const deploy = argv.includes("--deploy");
  const rootFlag = argv.indexOf("--root");
  const root =
    rootFlag >= 0
      ? resolve(argv[rootFlag + 1])
      : resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const readPage = (relativePath) => {
    const file = join(root, "public", ...relativePath.split("/"));
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  const privacyHtml = readPage("privacy.html");
  const inspection =
    privacyHtml === null
      ? { state: "invalid", effectiveDate: null, problems: [] }
      : inspectPrivacyPage(privacyHtml);
  const companionProblems = inspectCompanionPages(inspection, readPage);
  const result =
    companionProblems.length > 0
      ? {
          ok: false,
          lines: [
            "POLICY_PAGES_INCONSISTENT:",
            ...inspection.problems.map((p) => `  - public/privacy.html: ${p}`),
            ...companionProblems.map((p) => `  - ${p}`),
          ],
        }
      : verdict(inspection, { deploy });
  for (const line of result.lines) {
    (result.ok ? console.log : console.error)(line);
  }
  // Not 1: firebase-tools runs hooks through cross-spawn, which on Windows
  // reports any exit code 1 as "spawn … ENOENT" and buries the message above.
  process.exitCode = result.ok ? 0 : REFUSED_EXIT_CODE;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
