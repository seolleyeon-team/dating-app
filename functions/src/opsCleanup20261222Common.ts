/**
 * Shared contract of the one-off production clean-up tools of 2026-12-22
 * (ledger 11, task section 7): test accounts, orphan onboarding photographs
 * and the read-only follow-up checks. The thin command lines live in
 * `scripts/ops_cleanup_20261222/`; they load this compiled module.
 *
 * Contract every tool keeps
 * - Dry run is the default and writes nothing.
 * - `--apply` needs `--allow-production` on the production project; any other
 *   project must be a `demo-` project on the emulators.
 * - The emulator hosts are all set or all unset. A half-emulated process
 *   (Firestore on the emulator, Auth or Storage on the real service) is
 *   refused: a clean-up must never mix a test database with real accounts.
 * - Input is an explicit list file. `--expect <n>` must equal the number of
 *   listed entries or the tool stops before the first read of a target.
 * - Output is counts and reason codes only. No uid, e-mail, phone number,
 *   document id or object name is ever printed; an error is reported by a
 *   short code, never by its message (a Firestore or Storage error text can
 *   carry a path).
 * - No backup copy of destroyed data, no notification, no hearts movement, no
 *   refund, no re-queue.
 */
import { readFileSync } from "node:fs";

export const OPS_PRODUCTION_PROJECTS: ReadonlySet<string> = new Set(["seolleyeon-final"]);
export const OPS_SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEMO_PROJECT = /^demo-[a-z0-9-]{1,40}$/;
const LIST_FILE_MAX_BYTES = 4 * 1024 * 1024;

/** An error whose message is written by these tools (never a path or an id). */
export class OpsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpsUsageError";
  }
}

export type OpsEmulatedService = "firestore" | "auth" | "storage";

const EMULATOR_ENV: Record<OpsEmulatedService, string> = {
  firestore: "FIRESTORE_EMULATOR_HOST",
  auth: "FIREBASE_AUTH_EMULATOR_HOST",
  storage: "FIREBASE_STORAGE_EMULATOR_HOST",
};

export type OpsCommonOptions = {
  projectId: string;
  apply: boolean;
  allowProduction: boolean;
  targetsFile: string;
  expect: number | null;
  help: boolean;
  /** Tool-specific options: a flag is `true`, a valued option its string. */
  extra: Record<string, string | true>;
};

export type OpsArgSpec = Record<string, "flag" | "value">;

/**
 * Parses the common options plus the tool's own (`spec`). Unknown arguments
 * are refused: a typo must never fall back to a default.
 */
export function parseOpsArgs(argv: readonly string[], spec: OpsArgSpec = {}): OpsCommonOptions {
  const options: OpsCommonOptions = {
    projectId: "",
    apply: false,
    allowProduction: false,
    targetsFile: "",
    expect: null,
    help: false,
    extra: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new OpsUsageError(`${arg} requires a value`);
      }
      i += 1;
      return next;
    };
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--dry-run":
        options.apply = false;
        break;
      case "--apply":
        options.apply = true;
        break;
      case "--allow-production":
        options.allowProduction = true;
        break;
      case "--project":
        options.projectId = value();
        break;
      case "--targets":
        options.targetsFile = value();
        break;
      case "--expect": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new OpsUsageError("--expect must be an integer >= 0");
        }
        options.expect = parsed;
        break;
      }
      default: {
        const kind = arg.startsWith("--") ? spec[arg.slice(2)] : undefined;
        if (kind === "flag") options.extra[arg.slice(2)] = true;
        else if (kind === "value") options.extra[arg.slice(2)] = value();
        else throw new OpsUsageError("unknown argument (see --help)");
      }
    }
  }
  return options;
}

export function isOpsProductionProject(projectId: string): boolean {
  return OPS_PRODUCTION_PROJECTS.has(projectId);
}

/**
 * Refuses a run that could write somewhere it must not. `services` are the
 * backends the tool talks to; they must be emulated together or not at all.
 * Returns whether the run is on the emulators.
 */
export function assertOpsRunnable(
  options: Pick<OpsCommonOptions, "projectId" | "apply" | "allowProduction">,
  services: readonly OpsEmulatedService[],
  env: NodeJS.ProcessEnv = process.env,
): { emulated: boolean } {
  if (!options.projectId) throw new OpsUsageError("--project is required");
  const production = isOpsProductionProject(options.projectId);
  if (!production && !DEMO_PROJECT.test(options.projectId)) {
    throw new OpsUsageError("--project must be the production project or a demo- project");
  }
  const emulatedServices = services.filter((service) => (env[EMULATOR_ENV[service]] ?? "").trim() !== "");
  if (emulatedServices.length !== 0 && emulatedServices.length !== services.length) {
    throw new OpsUsageError(
      `refusing a half-emulated run: set all of ${services.map((s) => EMULATOR_ENV[s]).join(", ")} or none`,
    );
  }
  const emulated = emulatedServices.length === services.length && services.length > 0;
  if (production && emulated) {
    throw new OpsUsageError("refusing the production project id on the emulators: use a demo- project");
  }
  if (!production && !emulated) {
    throw new OpsUsageError("a demo- project runs only on the emulators (emulator hosts are not set)");
  }
  if (options.apply && production && !options.allowProduction) {
    throw new OpsUsageError("refusing to write to production without --allow-production");
  }
  return { emulated };
}

/** `--expect` must equal the number of listed entries; required for a write. */
export function assertExpectedCount(
  options: Pick<OpsCommonOptions, "apply" | "expect">,
  listed: number,
): void {
  if (options.apply && options.expect === null) {
    throw new OpsUsageError("--apply requires --expect <number of listed entries>");
  }
  if (options.expect !== null && options.expect !== listed) {
    throw new OpsUsageError(`--expect ${options.expect} does not match the ${listed} listed entries`);
  }
}

/** Reads a local JSON list file (UTF-8, optional BOM). The content is never echoed. */
export function readOpsListFile(file: string): unknown {
  if (!file) throw new OpsUsageError("--targets <file.json> is required");
  let text: string;
  try {
    const buffer = readFileSync(file);
    if (buffer.byteLength > LIST_FILE_MAX_BYTES) throw new OpsUsageError("the list file is too large");
    text = buffer.toString("utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if (error instanceof OpsUsageError) throw error;
    throw new OpsUsageError("the list file cannot be read");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OpsUsageError("the list file is not valid JSON");
  }
}

export function isOpsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

/**
 * A short, printable code for an error. Only the machine code or the class
 * name is used: the message can carry a document path, an object name or an
 * e-mail address.
 */
export function opsErrorCode(error: unknown): string {
  if (error instanceof OpsUsageError) return "usage";
  const raw = isOpsRecord(error) ? error.code : undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return `code_${raw}`;
  if (typeof raw === "string" && /^[A-Za-z0-9_/.-]{1,60}$/.test(raw)) return raw;
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z0-9_]{1,60}$/.test(name) ? name : "error";
}

/** ISO-8601 instant with an explicit offset (`Z` or `+09:00`), in ms; null when malformed. */
export function parseOpsInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}
