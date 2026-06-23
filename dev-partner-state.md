# Dev Partner State

Task Name: Rewrite Setup In C#
Task Branch: feature/rewrite-setup-csharp
Stage: 2-pr-loop
Current Step: STEP-002
Updated At: 2026-06-23 11:01 Europe/Belgrade

## Task

Rewrite the repository setup subsystem from TypeScript to C#.

Scope:
- Replace the active setup entrypoints currently implemented by `scripts/bootstrap-data.ts` and `scripts/setup/*.ts`.
- Keep the deck generation pipeline in TypeScript for this workflow unless a later approved requirement expands the scope.
- Preserve existing setup behavior, CLI options, skip/force/dry-run semantics, output paths, JSONL schemas, report schemas, and user-facing setup documentation.
- Remove or explicitly deprecate the old TypeScript setup code only after the C# implementation reaches parity.

Technical Requirements:
- Target .NET 10.
- Use the latest stable C# language version supported by the .NET 10 SDK.
- Process large files with bounded parallelism where it is safe and deterministic.
- Default parallelism must be limited by available CPU cores.
- Parallelism must also be configurable from setup commands, with documented defaults and bounds.
- Parallel processing must not make output ordering nondeterministic unless the existing output contract explicitly permits it.

Constraints:
- All repository files, commit messages, branch names, PR titles, PR descriptions, code comments, and workflow state entries must be written in English.
- The C# setup must remain cross-platform where the current setup is cross-platform, with explicit Windows behavior for existing `tar` usage.
- Third-party data license notices and redistribution warnings must remain visible in setup output and documentation.

Assumptions:
- The task branch is `feature/rewrite-setup-csharp`.
- The installed .NET SDK supports `net10.0`.
- Existing TypeScript setup outputs are the reference implementation until parity is proven.

Explicit Non-Goals:
- Do not rewrite `scripts/pipeline/*.ts` or `scripts/run-deck-pipeline.ts` in this workflow.
- Do not change generated data semantics beyond compatibility fixes required by the C# port.
- Do not start implementation until planning is approved and a specific step is requested.

## Steps

### STEP-001 Capture setup contracts

State: done
Branch: feature/rewrite-setup-csharp-step-001-capture-setup-contracts
PR: https://github.com/betine/serbian-russian-anki-deck-builder/pull/2

Document the existing setup contract before porting implementation code. Cover `scripts/bootstrap-data.ts`, all `scripts/setup/*.ts`, setup-related npm scripts, input paths, output paths, CLI flags, report files, JSONL schemas, skip/force/dry-run behavior, and ordering requirements.

Acceptance Criteria:
- A setup contract document exists in the repository and is written in English.
- The document lists every active setup command and its expected inputs, outputs, flags, and reports.
- The document identifies outputs that require deterministic ordering.
- The document defines how TypeScript reference outputs will be compared with C# outputs during later steps.

Expected Verification:
- Run `npm exec tsc -- --noEmit`.
- Run representative `--help` commands for existing setup scripts and compare them with the documented command list.

### STEP-002 Add .NET setup shell

State: in_review
Branch: feature/rewrite-setup-csharp-step-002-add-dotnet-setup-shell
PR: https://github.com/betine/serbian-russian-anki-deck-builder/pull/3

Add the .NET 10 solution/project structure for setup tooling without changing active npm setup behavior. Include shared infrastructure for command dispatch, argument parsing, JSONL streaming, deterministic writing, path handling, progress logging, bounded parallelism, and test scaffolding.

Acceptance Criteria:
- A `net10.0` setup project builds successfully.
- The project uses the latest stable C# language version supported by the installed .NET 10 SDK.
- A shared parallelism option is available with a CPU-core-limited default and explicit validation.
- The new project does not replace current setup entrypoints yet.
- Repository documentation explains how to build and run the new setup shell during development.

Expected Verification:
- Run `dotnet build`.
- Run `dotnet test` if a test project is added.
- Run the new setup shell help command.
- Run `npm exec tsc -- --noEmit`.

### STEP-003 Port bootstrap downloader and orchestrator

State: todo
Branch: feature/rewrite-setup-csharp-step-003-port-bootstrap-downloader
PR: -

Port `scripts/bootstrap-data.ts` to C# while continuing to call existing TypeScript setup scripts for build steps. Preserve downloads, retries, extraction, interactive confirmation, license notices, dry-run output, skip/build/download flags, report writing, and child process logging.

Acceptance Criteria:
- The C# bootstrap command supports the existing bootstrap flags and equivalent behavior.
- Downloads and extraction use safe partial-file handling and retry behavior.
- Build orchestration can invoke the current TypeScript setup scripts.
- `data/bootstrap-report.json` remains schema-compatible with the current report.
- `--dry-run`, `--download-only`, `--build-only`, `--skip-download`, `--skip-build`, `--skip-audit`, `--force`, and `--download-retries` are covered.

Expected Verification:
- Run the C# bootstrap command with `--dry-run`.
- Run the C# bootstrap command with `--skip-download --skip-build --yes` if supported as a no-op validation.
- Compare dry-run command/download lists with the TypeScript reference.
- Run `dotnet build`.
- Run `npm exec tsc -- --noEmit`.

### STEP-004 Port Serbian Wiktionary extraction and merge steps

State: todo
Branch: feature/rewrite-setup-csharp-step-004-port-wiktionary-setup-steps
PR: -

Port `extract-srwiktionary-pages.ts`, `extract-srwiktionary-lemmas.ts`, and `merge-srwiktionary-lemmas.ts` to C#. Preserve XML/page parsing, lemma extraction heuristics, aliases, merged lemma output, report files, CLI flags, and deterministic output ordering.

Acceptance Criteria:
- C# commands exist for all three Wiktionary setup steps.
- Output schemas match the TypeScript reference for pages, lemmas, merged lemmas, aliases, and reports.
- Large input processing uses bounded parallelism only where output ordering and heuristics remain deterministic.
- Bootstrap orchestration can call the C# commands for these steps.

Expected Verification:
- Run command help for each new C# step.
- Run parity checks on a small checked-in fixture or generated sample input.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

### STEP-005 Port corpus and lemma index steps

State: todo
Branch: feature/rewrite-setup-csharp-step-005-port-corpus-lemma-indexes
PR: -

Port `prepare-leipzig-corpus-index.ts` and `link-corpus-forms-to-lemmas.ts` to C#. Preserve corpus discovery, frequency aggregation, examples, collocations, lemma linking, reports, CLI flags, and deterministic sorting.

Acceptance Criteria:
- C# commands exist for Leipzig corpus index preparation and corpus-form-to-lemma linking.
- Bounded parallelism is used for large corpus reads where it is safe.
- Output ordering remains deterministic.
- Existing output paths and report schemas remain compatible.
- Bootstrap orchestration can call the C# commands for these steps.

Expected Verification:
- Run command help for each new C# step.
- Run parity checks against small corpus fixtures.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

### STEP-006 Port lexical dictionary steps

State: todo
Branch: feature/rewrite-setup-csharp-step-006-port-lexical-indexes
PR: -

Port `prepare-panlex-sr-ru-lexicon.ts` and `prepare-russian-lexicon.ts` to C#. Preserve PanLex parsing, manual and harvested lexicon overlays, Russian frequency filtering, normalization/transliteration behavior, reports, CLI flags, and deterministic output ordering.

Acceptance Criteria:
- C# commands exist for Serbian-Russian and Russian lexical index preparation.
- Manual JSONL overlays and missing optional files behave like the TypeScript reference.
- Output schemas and report schemas remain compatible.
- Bootstrap orchestration can call the C# commands for these steps.

Expected Verification:
- Run command help for each new C# step.
- Run parity checks against small PanLex/Russian fixtures.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

### STEP-007 Port grammar index steps

State: todo
Branch: feature/rewrite-setup-csharp-step-007-port-grammar-indexes
PR: -

Port `prepare-grammar-index.ts`, `prepare-noun-animacy-index.ts`, `prepare-noun-paradigm-index.ts`, and `audit-noun-paradigms.ts` to C#. Preserve grammar inference rules, manual overrides, noun animacy logic, paradigm safety/audit logic, reports, CLI flags, and deterministic output ordering.

Acceptance Criteria:
- C# commands exist for grammar forms, noun animacy, noun paradigms, and noun paradigm audit.
- Rule outputs match TypeScript reference fixtures.
- Manual override handling remains compatible.
- Bootstrap orchestration can call the C# commands for these steps.

Expected Verification:
- Run command help for each new C# step.
- Run parity checks against grammar and noun fixture data.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

### STEP-008 Port dangerous-word setup tools

State: todo
Branch: feature/rewrite-setup-csharp-step-008-port-dangerous-word-tools
PR: -

Port `build-dangerous-word-candidates.ts`, `prepare-dangerous-word-review.ts`, and `apply-dangerous-word-review.ts` to C#. Preserve false-friend scoring, manual safe/dangerous dictionaries, review file generation/application, reports, CLI flags, and deterministic output ordering.

Acceptance Criteria:
- C# commands exist for dangerous-word candidate generation, review preparation, and review application.
- Scoring and generated review records match TypeScript reference fixtures.
- Manual dictionary update behavior remains compatible and safe.
- Bootstrap orchestration can call the C# commands for these steps.

Expected Verification:
- Run command help for each new C# step.
- Run parity checks against dangerous-word fixture data.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

### STEP-009 Switch setup entrypoints to C#

State: todo
Branch: feature/rewrite-setup-csharp-step-009-switch-setup-entrypoints
PR: -

Switch active setup npm scripts and documentation from TypeScript setup scripts to the C# implementation. Remove or explicitly deprecate the old TypeScript setup code after parity is proven. Keep the TypeScript deck generation pipeline unchanged.

Acceptance Criteria:
- `npm run setup` uses the C# setup implementation.
- Setup-related npm scripts either call C# commands or are intentionally removed/deprecated.
- Obsolete TypeScript setup code is removed or clearly marked as deprecated according to the approved final approach.
- README and setup documentation describe .NET 10 prerequisites and parallelism configuration.
- No TypeScript setup entrypoint remains on the active setup path.

Expected Verification:
- Run `npm run bootstrap:data:dry-run`.
- Run the C# setup dry-run through the documented entrypoint.
- Run `dotnet build` and relevant tests.
- Run `npm exec tsc -- --noEmit`.

## Side Tasks

## Development Log

- 2026-06-23 09:03 Europe/Belgrade - Created initial state file.
- 2026-06-23 09:04 Europe/Belgrade - Recorded setup rewrite requirements.
- 2026-06-23 09:10 Europe/Belgrade - Moved workflow to planning and recorded PR-sized steps.

- 2026-06-23 09:17 Europe/Belgrade - Started STEP-001.

- 2026-06-23 09:23 Europe/Belgrade - Opened PR for STEP-001.

- 2026-06-23 10:13 Europe/Belgrade - Squash-merged STEP-001.

- 2026-06-23 10:51 Europe/Belgrade - Started STEP-002.

- 2026-06-23 11:01 Europe/Belgrade - Opened PR for STEP-002.