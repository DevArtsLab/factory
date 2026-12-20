# ARCHITECTURE (Devin variant, current)

A map of how this agent is put together, for humans and AI agents working in the repo.
Keep it current as the codebase evolves.

## Project identification

- **Name:** Devin Factory (Foreman on local Devin sessions)
- **Maintainer:** DevArts Lab
- **License:** MIT
- **Upstream:** [vercel-labs/eve-software-factory-template](https://github.com/vercel-labs/eve-software-factory-template); the eve/Vercel variant is frozen on the `eve-factory` branch and documented at `docs/architecture-eve.md`

## Overview

This is a software factory built on local Devin CLI sessions instead of a hosted agent framework.

- A work item (`--text`, a GitHub issue via `--issue`, or a `factory` label delivered to the intake webhook) runs through four stations:
  - **classifier** (triage)
  - **analyst** (plan with acceptance criteria, grounded in a repo checkout)
  - **implementer** (executes the plan, runs the repo's checks, pushes a `factory/*` branch)
  - **reviewer** (independent verdict on the pushed branch, up to 2 revision cycles)
- An approved result becomes a draft pull request via `gh pr create --draft`.
- Each station runs as a fresh `devin acp` child process on the host machine: stations inherit nothing, so every input travels in prompt text.
- The pipeline itself is a plain Node program (`node src/cli.ts`); there is no runtime registry, framework discovery, or hosted deployment.
- Station compute rides on the user's Devin plan; git and GitHub access ride on the user's ssh key and `gh` auth.

## Project structure

```text
src/
  cli.ts                  # factory entry point: arg parsing, run-dir setup, brain load/record, draft PR assembly, JSON report
  pipeline.ts             # station prompt assembly (prompt file + artifacts dir + brain + work item + output contract),
                          # fenced-json extraction + REQUIRED shape checks, the 4-station loop, revision cycles, push verification
  acp.ts                  # DevinSession: ACP client over stdio JSON-RPC (initialize -> authenticate -> session/new -> session/prompt),
                          # streamed reply capture, tool-name tracking, permissionAllowed guard, 30-min prompt timeout
  git.ts                  # execFile git/gh wrappers: cache clone + fetch, worktree add/remove, cross-process mkdir lock,
                          # verifyRemoteBranch, defaultBranch, issueText, openDraftPr, originRepo
  brain.ts                # factory brain: per-repo markdown at .factory/brain/<repo>.md; FACTORY_BRAIN=off disables
  intake/
    server.ts             # webhook daemon: HMAC-SHA256 verify (timing-safe), 256 KiB cap, repo allowlist,
                          # issues/labeled/factory filter, in-memory dedupe + max-runs cap, detached spawn of
                          # cli.ts run (webhook secret stripped), optional issue comment on exit, GET /health
prompts/
  classifier.md           # triage procedure: classify, or stop with clarifying questions
  analyst.md              # planning procedure: problem statement, approach, plan, acceptance criteria, test strategy
  implementer.md          # implementation procedure: branch factory/*, verify with the repo's own checks, push
  reviewer.md             # review procedure: judge the real diff per criterion, verdict + evidence
  researcher.md           # optional fresh-context web research: cited findings + gaps
.factory/ (gitignored)
  repos/<owner>__<name>/      # per-target cache clone (fetch-only; client projects never share a checkout)
  repos/<owner>__<name>.lock  # cross-process mutex on the cache clone
  runs/<ts>-<id>/repo         # per-run isolated worktree detached at the default branch's tip (removed at run end)
  runs/<ts>-<id>/artifacts/   # station handoff documents (real files; paths injected into prompts)
  runs/intake-<repo>-<n>.log  # intake-spawned run logs
  brain/<owner>__<name>.md    # durable per-repo notes, one line appended per run
```

## Core components

| Component          | Lives in                                        | Responsibility                                                                                                                                              |
| ------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orchestrator       | `src/cli.ts` + `src/pipeline.ts`                | Resolves the work item, prepares the run worktree, drives the stations in order, verifies handoffs and pushes, opens the draft PR, writes the report        |
| ACP client + guard | `src/acp.ts`                                    | One `devin acp` process per station: authenticate, `session/new` in the run worktree, `session/prompt`, stream `session/update`, answer permission requests |
| Permission guard   | `permissionAllowed` in `src/acp.ts`             | Regex check on each tool call's `rawInput`: denies remote rewrites and `git config user.*`; pushes must name `factory/*`, never force, never main/master    |
| Git & GitHub layer | `src/git.ts`                                    | Clone/fetch via the owner's ssh remote, per-run detached worktrees, repo lock, remote-branch verification, `gh issue view`, `gh pr create --draft`          |
| Station prompts    | `prompts/*.md`                                  | Each station's procedure as a Markdown file, read at dispatch; artifacts are real files in the run dir, git ops are plain git                               |
| Output contract    | `OUTPUT_SHAPES`/`REQUIRED` in `src/pipeline.ts` | Station replies end with one fenced ` ```json ` block; extraction takes the last parseable block, `validate()` rejects missing keys                         |
| Factory brain      | `src/brain.ts`                                  | Per-repo durable notes injected into every station prompt; writes are orchestrator-owned one-line entries so stations can't rewrite shared memory           |
| Intake daemon      | `src/intake/server.ts`                          | Always-on HTTP server; a signed `issues`/`labeled`/`factory` delivery spawns a detached `cli.ts run --issue <n> --repo <full_name>`                         |

- Stations hold no approvable tools: the ACP client advertises no fs/terminal capabilities and starts sessions with `mcpServers: []`, so every station capability flows through the permission request path the guard answers.
- Station prompts state the safety rules; `permissionAllowed` enforces the git-specific ones in code.

## Data flow

1. **CLI intake (`--text` / `--issue`):** `cli.ts` resolves the work item (literal text, or `gh issue view` output formatted as title + body + url), resolves the target repo (`--repo` or this checkout's origin), and prepares `.factory/runs/<ts>-<id>/` with a worktree detached at the default branch.
2. **Webhook intake (`factory` label):** `POST /webhook` verifies `X-Hub-Signature-256` (HMAC-SHA256, timing-safe compare, 256 KiB cap, at most 8 concurrent reads), keeps only `issues` events with `action: "labeled"` and label `factory`, validates `issue.number` and `repository.full_name`, rejects repos outside `FACTORY_ALLOWED_REPOS` (default: this checkout's origin), dedupes `repo#issue` in-flight, caps concurrent runs at `FACTORY_INTAKE_MAX_RUNS` (default 4, extras answer 429), and spawns a detached `cli.ts run --issue <n> --repo <full_name>` with `FACTORY_WEBHOOK_SECRET` removed from the child env, logging to `.factory/runs/intake-<repo>-<n>.log`. A launch failure answers `500` so GitHub keeps the delivery failed and redeliverable.
3. **The pipeline itself:** `runPipeline` sends each station a self-contained prompt (procedure file + artifacts dir + brain + work item + prior outputs + output contract). Classifier output decides proceed-or-clarify; analyst plans; implementer pushes; the orchestrator verifies the claimed branch on the remote before review; reviewer judges criteria; `request_changes` loops back to the implementer at most `maxCycles` (2) times.
4. **Delivery:** on `approve`, `cli.ts` builds the PR title/body from classification + analysis + review and calls `gh pr create --draft --base <default> --head <factory/*>` (`--no-pr` skips). Every run ends by appending a one-line brain entry and printing the JSON report to stdout.
5. **Handoff artifacts:** a station that needs to pass a long document writes it in `artifactsDir` (absolute path injected into its prompt) and returns the filename in `artifact_id`; the orchestrator relays the filename to later stations in their input text. Unlike the eve variant there is no id validation — the path is local and sandboxed by convention, not enforced.

## Data stores

- **GitHub** (external): target repository, issue tracker, and PR host; access via ssh git remotes and `gh` under the owner's auth.
- **`.factory/`** (local filesystem): cache clones, run worktrees, artifacts, intake logs, and the brain. The only durable store the system owns.
- **Devin credentials**: `windsurf_api_key` read from `~/.local/share/devin/credentials.toml`, or `DEVIN_API_KEY`; sent in the ACP `authenticate` call per session.

- There is no application database, no Blob store, no sandboxed clones: isolation comes from per-run git worktrees, and credential access is whatever the parent process already has.

## External integrations

| Integration    | Purpose                                               | Method                                                                                                                                                                                                                         |
| -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Devin (ACP)    | All station compute                                   | `devin acp` stdio JSON-RPC (`DEVIN_BIN` overrides the binary path); sessions per station, no MCPs                                                                                                                              |
| GitHub         | Issue intake, branches, draft PRs, webhook deliveries | `git` over ssh + `gh` CLI (`gh issue view`, `gh pr create`, `gh issue comment`)                                                                                                                                                |
| Webhook daemon | Label intake                                          | `pnpm factory intake`; `POST /webhook` + `GET /health`; env `FACTORY_WEBHOOK_SECRET` (required), `FACTORY_INTAKE_PORT`, `FACTORY_ALLOWED_REPOS`, `FACTORY_INTAKE_MAX_RUNS`, `FACTORY_INTAKE_DRY_RUN`, `FACTORY_INTAKE_COMMENT` |

## Deployment & infrastructure

- **Platform:** the owner's machine. The orchestrator is `node src/cli.ts` (Node per `engines`, native `.ts` type stripping); the intake daemon is the same binary with `factory intake`.
- **Ingress:** the daemon binds `FACTORY_INTAKE_PORT` (3210); production exposure is via a tunnel to the GitHub webhook (details tracked in private lab records).
- **Environment:** `FACTORY_WEBHOOK_SECRET` (required), `DEVIN_API_KEY` or credentials.toml, optional `DEVIN_BIN`, `DEVIN_CREDENTIALS`, `FACTORY_BRAIN=off|file` (default `file`), intake flags above.
- **Concurrency:** intake admits at most `FACTORY_INTAKE_MAX_RUNS` concurrent runs (extras answer 429); runs never share state — each gets a fresh worktree (removed at run end) and artifacts dir; clone/fetch/worktree setup on a repo's cache clone serializes behind the `.lock` mkdir mutex with stale-pid cleanup (15-min wait cap).

## Security considerations

- **Two-layer enforcement on git ops.** Prompts state the rules (advisory); `permissionAllowed` in `src/acp.ts` enforces them at the ACP layer: pushes must name `factory/*`, never force/delete, never touch main/master; remote rewrites and `git config user.*` are denied outright. The orchestrator independently re-validates the implementer's claimed branch (`^factory/[a-zA-Z0-9._/-]+$`, not main/master) against the remote before review.
- **Draft PRs are the ceiling.** Only `gh pr create --draft` exists; there is no merge path in the tool surface at all.
- **Untrusted input reaches owner-credentialed sessions.** Issue titles/bodies are pasted verbatim into station prompts, and stations run with full local shell access under the owner's env (Devin key, `gh` token, ssh key). That is the dominant trust boundary.
- **Webhook auth is HMAC + allowlist.** Signature, event/action/label filter, repo allowlist (`FACTORY_ALLOWED_REPOS`, default origin), 256 KiB body cap, bounded concurrent reads and runs, request timeouts, dedupe. The webhook secret never reaches spawned runs or station processes. Open gap: no labeler-permission check (the eve variant verified the labeler's repo permission — this variant does not).
- **Stations inherit nothing, intentionally.** Fresh `devin acp` process and session per station limits cross-station contamination; the shared write surface is the brain, whose only writes are orchestrator-side one-line entries.
- **Station isolation is convention, not sandboxing.** Sessions have full host shell access; there is no Vercel-Sandbox equivalent. Run artifacts stay in `.factory/` by prompt rule, not by enforcement.
- **Timeout bound:** 30 minutes per `session/prompt` in `acp.ts`; a stalled station rejects rather than hanging the run.

## Development & testing

- **Run:** `pnpm factory run --text "..."`, `--issue <n>`, `--repo`, `--cycles`, `--no-pr`, `--force-revision` (injects a finding to exercise the revision loop), `--verbose`.
- **Intake:** `pnpm factory intake`; local testing via `gh webhook forward` or a hand-signed curl (see README).
- **Checks:** `pnpm validate` (`ultracite check` + `tsc`), `pnpm fix`, or `make check`.
- There is no eval suite in this variant; `--force-revision` is the built-in loop test.

## Delta vs the eve variant

| eve (Vercel)                                                          | this implementation                                                         |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| eve channels: mention, label, check_suite, PR-opened, Linear sessions | webhook label intake only; other intakes are future work                    |
| Declared subagents + workflow tools + outputSchema                    | `prompts/*.md` + fenced-json contract + `REQUIRED` checks                   |
| Vercel Sandbox + firewall-brokered git credentials                    | detached git worktrees + owner ssh key; `permissionAllowed` regex guard     |
| Approval predicates per caller class                                  | single `permissionAllowed` guard; no attended/unattended caller classes yet |
| Blob brain/preferences/artifacts                                      | filesystem brain + run artifacts dir; no user preferences                   |

## Future considerations

- **Session-driver abstraction:** `DevinSession` behind an interface so Devin Cloud sessions or other agent runtimes can be plugged in per deployment target.
- **More intake adapters:** @mention, `check_suite` red-CI fix loop, Linear Agent Sessions — each normalizing to `cli.ts run`.
- **Labeler-permission check** on intake (parity with the eve variant's dispatch gate) before wiring the webhook to more repos.
- **Caller classes / approval tiers** if attended flows return.
- **Hosted variant:** container on Cloudflare for the intake+orchestrator; note compute still requires a session driver with credentials.

## Glossary

- **Station:** one pipeline role (classifier/analyst/implementer/reviewer/researcher) = a `prompts/<name>.md` procedure plus a fresh `devin acp` session; equivalent of the eve variant's subagent.
- **ACP:** Agent Client Protocol; stdio JSON-RPC to `devin acp` — `initialize`, `authenticate`, `session/new`, `session/prompt`, `session/update` notifications, `session/request_permission` requests.
- **Output contract:** the fenced ` ```json ` block each station must end with; shape per station in `OUTPUT_SHAPES`, required keys in `REQUIRED`.
- **Factory brain:** durable per-repo notes at `.factory/brain/<repo>.md`, injected into station prompts; one line appended per run by the orchestrator only.
- **Cache clone / run worktree:** `.factory/repos/<owner>__<name>/` is fetch-only shared state; `.factory/runs/<ts>-<id>/repo` is the per-run detached worktree stations actually work in.
- **Intake:** the webhook daemon (`src/intake/server.ts`) that converts a `factory` issue label into a pipeline run.
