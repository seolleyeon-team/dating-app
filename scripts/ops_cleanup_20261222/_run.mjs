/**
 * Loader shared by the three command lines of this directory. The logic
 * lives in the compiled Functions module `opsCleanup20261222Cli.js`; this
 * file only finds it, calls one entry point and prints the report.
 *
 * `--lib <dir>` is required and names a directory with the COMPILED Functions
 * source of the commit that is being run, e.g.
 *   cd functions && npx tsc -p . --outDir .ops-cleanup-lib
 *   node scripts/ops_cleanup_20261222/<tool>.mjs --lib functions/.ops-cleanup-lib ...
 * There is no default on purpose: a stale build would run an old deletion
 * pipeline. The directory must sit inside `functions/` so that the module
 * resolves the same `firebase-admin` the Functions use.
 *
 * Output: the JSON report (counts and reason codes only). An error is
 * reported by the tool's own message or by a short code, never by the text of
 * a Firestore / Storage / Auth error (it can carry a path or an address).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export async function runTool(tool, mainName, usageName, argv = process.argv.slice(2)) {
  const rest = [];
  let lib = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--lib") {
      lib = argv[i + 1] ?? "";
      i += 1;
    } else {
      rest.push(argv[i]);
    }
  }
  const finish = (text, code, stream = process.stdout) => {
    // Exit only after the report is flushed (a pipe on Windows is asynchronous).
    stream.write(`${text}\n`, () => process.exit(code));
  };
  if (!lib || lib.startsWith("--")) {
    return finish(`${tool} failed: --lib <compiled functions dir> is required`, 2, process.stderr);
  }
  const entry = path.resolve(lib, "opsCleanup20261222Cli.js");
  if (!existsSync(entry)) {
    return finish(
      `${tool} failed: the compiled module is not in --lib (cd functions && npx tsc -p . --outDir .ops-cleanup-lib)`,
      2,
      process.stderr,
    );
  }
  const require = createRequire(entry);
  const cli = require(entry);
  const common = require(path.resolve(lib, "opsCleanup20261222Common.js"));
  try {
    const report = await cli[mainName](rest);
    if (report === null) return finish(cli[usageName], 0);
    return finish(JSON.stringify(report, null, 2), report.status === "failed" ? 1 : 0);
  } catch (error) {
    const usage = error instanceof common.OpsUsageError;
    return finish(
      `${tool} failed: ${usage ? error.message : common.opsErrorCode(error)}`,
      usage ? 2 : 1,
      process.stderr,
    );
  }
}
