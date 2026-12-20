# Project context

- Updated: 2026-12-09
- Repository or folder: DevArtsLab/factory
- Visibility: public
- Context confidence: verified

## Purpose

Software factory powered by the user's own Devin plan. Work items flow
through four stations (classifier, analyst, implementer, reviewer) and an
approved result lands as a reviewed draft pull request on the target
repository.

## Current state

`main` is the current implementation; `eve-factory` and `devin-factory`
branches are frozen legacy versions. Each station runs as a fresh `devin acp`
session on the local machine, so compute rides on the Devin account. A
launchd intake agent (`com.devartslab.factory-intake`) accepts `factory`
labeled issues via webhook; currently disabled at login on the primary
machine and started on demand.

## Technology and architecture

- Node.js/TypeScript CLI (`src/cli.ts`), pnpm workspace (pnpm 12.18.0 pinned
  per fleet policy), biome for lint/format.
- `prompts/` holds station prompt templates.
- Intake env rendered from `devartslab/scripts/launchd/factory-intake.env.tpl`;
  webhook secret resolved from macOS Keychain via `vault/bin/envrun`.

## Key locations

- `src/cli.ts`: CLI entry (`intake` subcommand).
- `prompts/`: station prompts.
- `docs/`: design documentation.

## Sources

- https://github.com/DevArtsLab/factory
- LAB_INDEX.md persistent-services entry
