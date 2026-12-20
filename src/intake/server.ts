import { execFile, execFileSync, spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { REMOTE_REPO_PATTERN } from "../git.ts";

// intake — always-on webhook daemon: a `factory` label on a GitHub issue
// spawns `cli.ts run --issue <n> --repo <owner>/<repo>`.
//
// Env: FACTORY_WEBHOOK_SECRET (required), FACTORY_INTAKE_PORT (default 3210),
// FACTORY_ALLOWED_REPOS (comma-separated owner/name allowlist; default: this
// checkout's origin — the daemon refuses to run unlisted repositories),
// FACTORY_INTAKE_MAX_RUNS (default 4, extra deliveries answer 429),
// FACTORY_INTAKE_DRY_RUN=1 (log intent, spawn nothing),
// FACTORY_INTAKE_COMMENT=1 (post a status comment on the issue on run close).

const FACTORY_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CLI_PATH = path.resolve(import.meta.dirname, "..", "cli.ts");
const RUNS_DIR = path.join(FACTORY_ROOT, ".factory", "runs");
const TRIGGER_LABEL = "factory";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_PENDING_BODIES = 8;
const MAX_ISSUE_NUMBER = 999_999_999;
const REPO_NAME_PATTERN = /^[\w.-]+\/[\w.-]+$/u;
const PR_URL_PATTERN = /draft PR: (?<url>\S+)/u;

interface IntakeOptions {
  allowedRepos?: string[];
  comment?: boolean;
  dryRun?: boolean;
  maxRuns?: number;
  port?: number;
  secret?: string;
}

interface IssuesPayload {
  action?: string;
  issue?: { number?: number };
  label?: { name?: string };
  repository?: { full_name?: string };
}

const log = (line: string): void => {
  console.error(`intake: ${line}`);
};

const repoSlug = (repo: string): string =>
  repo.replaceAll(/[^a-zA-Z0-9._-]/gu, "__");

const parseRepoList = (raw: string | undefined): string[] | null => {
  if (raw === undefined) {
    return null;
  }
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
};

// Startup-time fallback for the allowlist: only this checkout's origin repo
// may drive runs when FACTORY_ALLOWED_REPOS is unset.
const originRepoName = (): string => {
  const url = execFileSync("git", ["remote", "get-url", "origin"], {
    cwd: FACTORY_ROOT,
    encoding: "utf8",
  }).trim();
  const repo = url.match(REMOTE_REPO_PATTERN)?.groups?.repo;
  if (!repo) {
    throw new Error(
      `cannot parse repo from origin (${url}); set FACTORY_ALLOWED_REPOS`
    );
  }
  return repo.toLowerCase();
};

const send = (
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>
): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const validSignature = (
  body: Buffer,
  header: string | undefined,
  secret: string
): boolean => {
  if (!header) {
    return false;
  }
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const received = Buffer.from(header);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && timingSafeEqual(received, wanted);
};

const prUrlFromLog = (logPath: string): string => {
  try {
    return (
      fs.readFileSync(logPath, "utf8").match(PR_URL_PATTERN)?.groups?.url ?? ""
    );
  } catch {
    return "";
  }
};

const postComment = (
  repo: string,
  issue: number,
  code: number | null,
  logPath: string
): void => {
  const pr = prUrlFromLog(logPath);
  const body =
    code === 0
      ? `Factory run finished.${pr ? ` Draft PR: ${pr}` : ""}`
      : `Factory run failed (exit ${String(code)}); see .factory/runs/${path.basename(logPath)} on the intake host.`;
  execFile(
    "gh",
    ["issue", "comment", String(issue), "--repo", repo, "--body", body],
    (error) => {
      if (error) {
        log(`issue comment for ${repo}#${issue} failed: ${error.message}`);
      }
    }
  );
};

type GateResult =
  | { error: { body: Record<string, unknown>; status: number }; issue?: never }
  | { error?: never; issue: number; repo: string };

// All the accept/reject checks after signature + JSON parse, kept flat so
// handleWebhook stays a linear pipeline.
const gateDelivery = (
  event: string | string[] | undefined,
  payload: IssuesPayload,
  allowed: ReadonlySet<string>
): GateResult => {
  if (
    event !== "issues" ||
    payload.action !== "labeled" ||
    payload.label?.name !== TRIGGER_LABEL
  ) {
    return { error: { body: { status: "ignored" }, status: 200 } };
  }
  const issue = payload.issue?.number;
  const repo = payload.repository?.full_name;
  if (
    typeof issue !== "number" ||
    !Number.isInteger(issue) ||
    issue <= 0 ||
    issue > MAX_ISSUE_NUMBER ||
    typeof repo !== "string" ||
    !REPO_NAME_PATTERN.test(repo)
  ) {
    return {
      error: {
        body: { error: "invalid issue.number or repository.full_name" },
        status: 400,
      },
    };
  }
  if (!allowed.has(repo.toLowerCase())) {
    return {
      error: {
        body: { error: "repository not in FACTORY_ALLOWED_REPOS" },
        status: 403,
      },
    };
  }
  return { issue, repo };
};

export const startServer = (options: IntakeOptions = {}): http.Server => {
  const secret = options.secret ?? process.env.FACTORY_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error("FACTORY_WEBHOOK_SECRET is required");
  }
  const port =
    options.port ??
    Number.parseInt(process.env.FACTORY_INTAKE_PORT ?? "3210", 10);
  const dryRun = options.dryRun ?? process.env.FACTORY_INTAKE_DRY_RUN === "1";
  const comment = options.comment ?? process.env.FACTORY_INTAKE_COMMENT === "1";
  const maxRuns =
    options.maxRuns ??
    Number.parseInt(process.env.FACTORY_INTAKE_MAX_RUNS ?? "4", 10);
  const allowed = new Set(
    (
      options.allowedRepos ??
      parseRepoList(process.env.FACTORY_ALLOWED_REPOS) ?? [originRepoName()]
    ).map((repo) => repo.toLowerCase())
  );
  const inFlight = new Set<string>();
  let pendingBodies = 0;

  // Resolves once the child is actually running (`spawn` event), false on any
  // launch failure, so the handler can return non-2xx and GitHub keeps the
  // delivery as failed (redeliverable) instead of silently dropping it.
  const spawnRun = (
    repo: string,
    issue: number,
    key: string
  ): Promise<boolean> => {
    const logPath = path.join(
      RUNS_DIR,
      `intake-${repoSlug(repo)}-${issue}.log`
    );
    if (dryRun) {
      // The key stays in `inFlight` — a dry-run "run" never finishes, so
      // repeat deliveries no-op until the daemon restarts.
      log(`dry-run: would spawn run --issue ${issue} --repo ${repo}`);
      return Promise.resolve(true);
    }
    const fail = (error: unknown): boolean => {
      inFlight.delete(key);
      log(
        `spawn ${key} failed: ${error instanceof Error ? error.message : error}`
      );
      return false;
    };
    let fd: number | null = null;
    try {
      fs.mkdirSync(RUNS_DIR, { recursive: true });
      fd = fs.openSync(logPath, "a");
      // Runs (and the station processes they spawn) never see the webhook
      // secret; it only authenticates inbound deliveries to this daemon.
      const childEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name !== "FACTORY_WEBHOOK_SECRET"
        )
      );
      const child = spawn(
        process.execPath,
        [CLI_PATH, "run", "--issue", String(issue), "--repo", repo],
        {
          cwd: FACTORY_ROOT,
          detached: true,
          env: childEnv,
          stdio: ["ignore", fd, fd],
        }
      );
      child.unref();
      fs.closeSync(fd);
      fd = null;
      return new Promise((resolve) => {
        child.once("spawn", () => {
          log(`spawned ${key} (pid ${String(child.pid)}) -> ${logPath}`);
          child.on("close", (code) => {
            inFlight.delete(key);
            log(`run ${key} exited ${String(code)}`);
            if (comment) {
              postComment(repo, issue, code, logPath);
            }
          });
          resolve(true);
        });
        child.once("error", (error: Error) => resolve(fail(error)));
      });
    } catch (error) {
      if (fd !== null) {
        fs.closeSync(fd);
      }
      return Promise.resolve(fail(error));
    }
  };

  // Reads the body under a global cap on concurrent reads; sends the right
  // error itself and returns null when the request is refused.
  const readCappedBody = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<Buffer | null> => {
    if (pendingBodies >= MAX_PENDING_BODIES) {
      req.resume();
      send(res, 503, { error: "server busy" });
      return null;
    }
    pendingBodies += 1;
    try {
      return await readBody(req);
    } catch {
      send(res, 413, { error: "payload too large" });
      return null;
    } finally {
      pendingBodies -= 1;
    }
  };

  const handleWebhook = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> => {
    const body = await readCappedBody(req, res);
    if (body === null) {
      return;
    }
    const signatureHeader = req.headers["x-hub-signature-256"];
    const signature = Array.isArray(signatureHeader)
      ? signatureHeader[0]
      : signatureHeader;
    if (!validSignature(body, signature, secret)) {
      send(res, 401, { error: "bad signature" });
      return;
    }
    let payload: IssuesPayload;
    try {
      payload = JSON.parse(body.toString("utf8")) as IssuesPayload;
    } catch {
      send(res, 400, { error: "invalid json" });
      return;
    }
    const gate = gateDelivery(req.headers["x-github-event"], payload, allowed);
    if (gate.error) {
      send(res, gate.error.status, gate.error.body);
      return;
    }
    const { issue, repo } = gate;
    const key = `${repo}#${issue}`;
    if (inFlight.has(key)) {
      send(res, 200, { status: "already in-flight" });
      return;
    }
    if (inFlight.size >= maxRuns) {
      send(res, 429, { error: "too many runs in flight" });
      return;
    }
    inFlight.add(key);
    if (!(await spawnRun(repo, issue, key))) {
      send(res, 500, { error: "failed to start run" });
      return;
    }
    send(res, 200, { status: dryRun ? "dry-run" : "spawned" });
  };

  const server = http.createServer((req, res) => {
    const pathname = req.url?.split("?")[0];
    if (pathname === "/health" && req.method === "GET") {
      send(res, 200, { ok: true });
      return;
    }
    if (pathname === "/webhook") {
      if (req.method !== "POST") {
        send(res, 405, { error: "method not allowed" });
        return;
      }
      handleWebhook(req, res).catch((error: unknown) => {
        log(
          `webhook handler error: ${error instanceof Error ? error.message : error}`
        );
        if (!res.headersSent) {
          send(res, 500, { error: "internal error" });
        }
      });
      return;
    }
    send(res, 404, { error: "not found" });
  });

  // Bound slow clients: headers, whole request, and idle socket timeouts.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.timeout = 30_000;
  server.listen(port, () => {
    log(
      `listening on :${port} (dry-run ${dryRun ? "on" : "off"}, comments ${comment ? "on" : "off"}, max-runs ${maxRuns}, repos: ${[...allowed].join(",")})`
    );
  });
  return server;
};
