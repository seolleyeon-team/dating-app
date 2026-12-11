import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PENDING_LABEL,
  PENDING_VALUE,
  REFUSED_EXIT_CODE,
  REQUIRED_POLICY_PAGES,
  inspectCompanionPages,
  inspectPrivacyPage,
  koreanDateLabel,
  verdict,
} from "./check_policy_pages_publishable.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const script = join(here, "check_policy_pages_publishable.mjs");

function page(meta, label) {
  return [
    "<html><head>",
    meta === null
      ? ""
      : `<meta name="seolleyeon-policy-effective-date" content="${meta}" />`,
    "</head><body>",
    label === null
      ? ""
      : `<p class="meta">시행일: <span data-policy-effective-date>${label}</span></p>`,
    "</body></html>",
  ].join("\n");
}

function runCli(html, args, { omit = [], companions = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "policy-pages-"));
  try {
    mkdirSync(join(root, "public", "legal"), { recursive: true });
    for (const page of REQUIRED_POLICY_PAGES) {
      if (page === "privacy.html" || omit.includes(page)) continue;
      writeFileSync(join(root, "public", ...page.split("/")), "<html></html>", "utf8");
    }
    for (const [page, body] of Object.entries(companions)) {
      writeFileSync(join(root, "public", ...page.split("/")), body, "utf8");
    }
    writeFileSync(join(root, "public", "privacy.html"), html, "utf8");
    return spawnSync(process.execPath, [script, "--root", root, ...args], {
      encoding: "utf8",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a pending revision passes the source check and fails the deploy gate", () => {
  const inspection = inspectPrivacyPage(page(PENDING_VALUE, PENDING_LABEL));
  assert.equal(inspection.state, "pending");
  assert.equal(verdict(inspection, { deploy: false }).ok, true);
  const gate = verdict(inspection, { deploy: true });
  assert.equal(gate.ok, false);
  assert.match(gate.lines[0], /^POLICY_REVISION_NOT_DATED/);
});

test("a dated revision passes both", () => {
  const inspection = inspectPrivacyPage(page("2027-01-04", "2027년 1월 4일"));
  assert.deepEqual(inspection, {
    state: "dated",
    effectiveDate: "2027-01-04",
    problems: [],
  });
  assert.equal(verdict(inspection, { deploy: false }).ok, true);
  assert.equal(verdict(inspection, { deploy: true }).ok, true);
});

test("the visible line must be the meta date", () => {
  assert.equal(koreanDateLabel("2027-01-04"), "2027년 1월 4일");
  for (const [meta, label] of [
    ["2027-01-04", "2027년 1월 5일"],
    ["2027-01-04", "2027년 01월 04일"],
    ["2027-01-04", PENDING_LABEL],
    [PENDING_VALUE, "2027년 1월 4일"],
  ]) {
    const inspection = inspectPrivacyPage(page(meta, label));
    assert.equal(inspection.state, "invalid", `${meta} / ${label}`);
    assert.equal(verdict(inspection, { deploy: false }).ok, false);
    assert.equal(verdict(inspection, { deploy: true }).ok, false);
  }
});

test("dates that cannot be an effective date are invalid", () => {
  for (const meta of ["2027-02-30", "2027-13-01", "27-01-04", "", "2026-05-10", "2025-12-31"]) {
    const inspection = inspectPrivacyPage(page(meta, "2027년 1월 4일"));
    assert.equal(inspection.state, "invalid", meta);
  }
});

test("a page without the markers, or with two of them, is invalid", () => {
  assert.equal(inspectPrivacyPage(page(null, PENDING_LABEL)).state, "invalid");
  assert.equal(inspectPrivacyPage(page(PENDING_VALUE, null)).state, "invalid");
  assert.equal(inspectPrivacyPage("<html></html>").state, "invalid");
  const twice = page(PENDING_VALUE, PENDING_LABEL) + page("2027-01-04", "2027년 1월 4일");
  assert.equal(inspectPrivacyPage(twice).state, "invalid");
});

test("the command exits non-zero exactly when the verdict fails", () => {
  assert.notEqual(REFUSED_EXIT_CODE, 0);
  assert.notEqual(REFUSED_EXIT_CODE, 1);
  const pending = page(PENDING_VALUE, PENDING_LABEL);
  assert.equal(runCli(pending, []).status, 0);
  const gate = runCli(pending, ["--deploy"]);
  assert.equal(gate.status, REFUSED_EXIT_CODE);
  assert.match(gate.stderr, /POLICY_REVISION_NOT_DATED/);

  const dated = page("2027-01-04", "2027년 1월 4일");
  assert.equal(runCli(dated, []).status, 0);
  assert.equal(runCli(dated, ["--deploy"]).status, 0);

  const broken = runCli(page("2027-01-04", "2027년 1월 5일"), []);
  assert.equal(broken.status, REFUSED_EXIT_CODE);
  assert.match(broken.stderr, /POLICY_PAGE_DATE_INVALID/);
});

test("a missing required page or a companion page with another date is refused", () => {
  const dated = page("2027-01-04", "2027년 1월 4일");
  const missing = runCli(dated, ["--deploy"], { omit: ["account-deletion.html"] });
  assert.equal(missing.status, REFUSED_EXIT_CODE);
  assert.match(missing.stderr, /required policy page is missing: public\/account-deletion\.html/);
  assert.equal(runCli(dated, [], { omit: ["legal/terms.html"] }).status, REFUSED_EXIT_CODE);

  const span = (label) => `<p><span data-policy-effective-date>${label}</span></p>`;
  const stale = runCli(dated, ["--deploy"], {
    companions: { "legal/terms.html": span("2026년 5월 10일") },
  });
  assert.equal(stale.status, REFUSED_EXIT_CODE);
  assert.match(stale.stderr, /public\/legal\/terms\.html shows/);
  assert.equal(
    runCli(dated, ["--deploy"], {
      companions: {
        "legal/terms.html": span("2027년 1월 4일"),
        "signup-guide.html": span("2027년 1월 4일"),
      },
    }).status,
    0,
  );
  // A pending notice needs pending companions too.
  const pending = page(PENDING_VALUE, PENDING_LABEL);
  assert.equal(
    runCli(pending, [], { companions: { "signup-guide.html": span("2027년 1월 4일") } }).status,
    REFUSED_EXIT_CODE,
  );
  assert.deepEqual(
    inspectCompanionPages({ state: "dated", effectiveDate: "2027-01-04" }, () => "<html></html>"),
    [],
  );
});

test("the repository page is well formed and Hosting runs the deploy gate", () => {
  const html = readFileSync(join(repoRoot, "public", "privacy.html"), "utf8");
  const inspection = inspectPrivacyPage(html);
  assert.notEqual(inspection.state, "invalid", inspection.problems.join("; "));
  const readPage = (relativePath) => {
    try {
      return readFileSync(join(repoRoot, "public", ...relativePath.split("/")), "utf8");
    } catch {
      return null;
    }
  };
  assert.deepEqual(inspectCompanionPages(inspection, readPage), []);

  const firebase = JSON.parse(readFileSync(join(repoRoot, "firebase.json"), "utf8"));
  assert.deepEqual(firebase.hosting.predeploy, [
    "node scripts/check_policy_pages_publishable.mjs --deploy",
  ]);
  assert.equal(firebase.hosting.public, "public");
});
