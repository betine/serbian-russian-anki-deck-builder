# C# Setup Development

This document describes the C# setup shell while the repository is migrating setup code from TypeScript to C#.

The active setup entrypoints still use TypeScript until the final switch step. Do not change `npm run setup`, `npm run bootstrap:data`, or setup-related npm scripts during shell development.

## Build

```powershell
dotnet build SerbianRussianAnkiDeckBuilder.slnx
```

The setup shell project targets `net10.0` and uses C# `14.0`, the latest stable C# language version supported by the .NET 10 SDK in this repository environment.

## Run

Show root help:

```powershell
dotnet run --project src/SerbianRussianAnki.Setup -- --help
```

Run the infrastructure self-check:

```powershell
dotnet run --project src/SerbianRussianAnki.Setup -- self-check
```

Run the self-check with explicit bounded parallelism:

```powershell
dotnet run --project src/SerbianRussianAnki.Setup -- --parallelism 4 self-check
```

## Parallelism Contract

The shared `--parallelism <n>` option is parsed before the command name.

- Default: the number of available CPU cores reported by `Environment.ProcessorCount`.
- Minimum: `1`.
- Maximum: the number of available CPU cores.
- Values outside the bounds fail before the selected command runs.

Future setup ports may use bounded parallelism for large files only when final output ordering remains deterministic. If a command processes records concurrently, it must re-establish the documented output order before writing JSONL files.

## Reserved Commands

The shell reserves command names for the planned setup ports, but those commands intentionally fail until their implementation steps are executed. This lets later steps add behavior without changing the command shape introduced by `STEP-002`.

Current reserved commands:

- `bootstrap`
- `extract-srwiktionary-pages`
- `extract-srwiktionary-lemmas`
- `merge-srwiktionary-lemmas`
- `prepare-leipzig-corpus-index`
- `link-corpus-forms-to-lemmas`
- `prepare-panlex-sr-ru-lexicon`
- `prepare-russian-lexicon`
- `prepare-grammar-index`
- `prepare-noun-animacy-index`
- `prepare-noun-paradigm-index`
- `audit-noun-paradigms`
- `build-dangerous-word-candidates`
- `prepare-dangerous-word-review`
- `apply-dangerous-word-review`
