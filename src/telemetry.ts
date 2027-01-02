// Station telemetry: one ai_calls row per spawned station session
// (LAB-ADR-0003, contract: foundation/reference/ai-cost-telemetry-contract.md).
// Node port via node:sqlite, same schema + ledger path as the Python port in
// tool-review-watch. Never throws: telemetry must not break a station run.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  feature TEXT NOT NULL,
  customer TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_write_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  cost_usd REAL,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'ok',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_feature_ts ON ai_calls(feature, ts);
`;

export const ledgerPath = (): string => {
  const override = process.env.AI_COSTS_DB;
  if (override) {
    return override === "~" || override.startsWith("~/")
      ? join(homedir(), override.slice(2))
      : override;
  }
  const stateRoot =
    process.env.XDG_STATE_HOME ??
    join(homedir(), "Library", "Application Support");
  return join(
    stateRoot,
    process.env.LAB_NAME ?? "devartslab",
    "ai-costs.sqlite"
  );
};

export const recordCall = (entry: {
  feature: string;
  customer?: string | null;
  model?: string;
  latencyMs?: number | null;
  status?: "ok" | "error" | string;
  error?: string | null;
}): void => {
  try {
    const path = ledgerPath();
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      const version = (
        db.prepare("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (version > SCHEMA_VERSION) {
        return;
      }
      db.exec(SCHEMA);
      if (version === 0) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.prepare(
        `INSERT INTO ai_calls
          (feature, customer, provider, model, input_tokens, output_tokens,
           cache_write_tokens, cache_read_tokens, cost_usd, cache_hit,
           latency_ms, status, error)
         VALUES (?, ?, 'devin-acp', ?, NULL, NULL, 0, 0, NULL, 0, ?, ?, ?)`
      ).run(
        entry.feature,
        entry.customer ?? null,
        entry.model ?? "",
        entry.latencyMs ?? null,
        entry.status ?? "ok",
        (entry.error ?? "").slice(0, 500) || null
      );
    } finally {
      db.close();
    }
  } catch {
    // never propagate telemetry failures into a pipeline run
  }
};
