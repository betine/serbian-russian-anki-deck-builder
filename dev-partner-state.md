# Dev Partner State

Task Name: Rewrite Setup In C#
Task Branch: feature/rewrite-setup-csharp
Stage: 0-requirements
Current Step: -
Updated At: 2026-06-23 09:04 Europe/Belgrade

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

## Side Tasks

## Development Log

- 2026-06-23 09:03 Europe/Belgrade - Created initial state file.
- 2026-06-23 09:04 Europe/Belgrade - Recorded setup rewrite requirements.
