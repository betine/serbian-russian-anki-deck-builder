# Setup Contract

This document captures the setup subsystem contract before the C# rewrite.

The TypeScript implementation remains the reference implementation until each C# port proves parity. The C# setup must preserve command behavior, flags, default paths, generated file names, JSONL record shapes, report fields, skip semantics, and deterministic ordering unless a later approved step explicitly changes the contract.

## Scope

In scope for the setup rewrite:

- `scripts/bootstrap-data.ts`
- `scripts/setup/*.ts`
- npm scripts that call `scripts/bootstrap-data.ts` or `scripts/setup/*.ts`

Out of scope for this workflow:

- `scripts/pipeline/*.ts`
- `scripts/run-deck-pipeline.ts`
- `scripts/clean-local-state.ts`
- generated `raw/`, `data/`, and `runs/` contents

## Global Rules

- Commands run from the repository root.
- Text inputs and outputs are UTF-8.
- JSONL files contain one JSON object per line with no trailing blank record.
- Report files are pretty JSON with two-space indentation and a trailing newline.
- Unknown arguments fail the command.
- Required argument values fail when omitted.
- Progress output is written to the console and is not a stable machine-readable API.
- Output file paths and JSON property names are part of the migration contract.
- JSON property order is observable in generated files because the TypeScript reference uses `JSON.stringify` on insertion-ordered objects. C# ports should preserve stable property ordering for parity checks.
- Any parallel C# processing must keep deterministic output order for all files marked as deterministic in this document.

## Active npm Setup Entrypoints

| npm script | Current command | Migration contract |
| --- | --- | --- |
| `setup` | `npm install && node scripts/bootstrap-data.ts --yes` | Must install npm dependencies as today unless a later step changes the repository dependency model. Must then run the C# bootstrap equivalent with `--yes`. |
| `bootstrap:data` | `node scripts/bootstrap-data.ts --yes` | Must run the C# bootstrap equivalent with `--yes`. |
| `bootstrap:data:dry-run` | `node scripts/bootstrap-data.ts --dry-run` | Must run the C# bootstrap equivalent with `--dry-run`. |
| `extract:srwiktionary` | `node scripts/setup/extract-srwiktionary-pages.ts` | Must call the C# equivalent for page extraction. |
| `extract:srwiktionary-lemmas` | `node scripts/setup/extract-srwiktionary-lemmas.ts` | Must call the C# equivalent for lemma extraction. |
| `merge:srwiktionary-lemmas` | `node scripts/setup/merge-srwiktionary-lemmas.ts` | Must call the C# equivalent for lemma merge. |
| `prepare:leipzig-corpus` | `node scripts/setup/prepare-leipzig-corpus-index.ts` | Must call the C# equivalent for corpus index preparation. |
| `link:corpus-lemmas` | `node scripts/setup/link-corpus-forms-to-lemmas.ts` | Must call the C# equivalent for corpus-to-lemma linking. |
| `prepare:sr-ru-lexicon` | `node scripts/setup/prepare-panlex-sr-ru-lexicon.ts` | Must call the C# equivalent for Serbian-Russian lexicon preparation. |
| `prepare:russian-lexicon` | `node scripts/setup/prepare-russian-lexicon.ts` | Must call the C# equivalent for Russian lexicon preparation. |
| `prepare:grammar-index` | `node scripts/setup/prepare-grammar-index.ts` | Must call the C# equivalent for grammar index preparation. |
| `prepare:noun-animacy-index` | `node scripts/setup/prepare-noun-animacy-index.ts` | Must call the C# equivalent for noun animacy preparation. |
| `prepare:noun-paradigm-index` | `node scripts/setup/prepare-noun-paradigm-index.ts` | Must call the C# equivalent for noun paradigm preparation. |
| `audit:noun-paradigms` | `node scripts/setup/audit-noun-paradigms.ts` | Must call the C# equivalent for noun paradigm audit. |
| `build:dangerous-word-candidates` | `node scripts/setup/build-dangerous-word-candidates.ts` | Must call the C# equivalent for dangerous-word candidate generation. |
| `prepare:dangerous-word-review` | `node scripts/setup/prepare-dangerous-word-review.ts` | Must call the C# equivalent for dangerous-word review preparation. |
| `apply:dangerous-word-review` | `node scripts/setup/apply-dangerous-word-review.ts` | Must call the C# equivalent for dangerous-word review application. |

## Bootstrap Command

Current command:

```powershell
node scripts/bootstrap-data.ts [options]
```

Current npm aliases:

```powershell
npm run setup
npm run bootstrap:data
npm run bootstrap:data:dry-run
```

### Bootstrap Flags

| Flag | Contract |
| --- | --- |
| `--yes`, `-y` | Do not ask for interactive confirmation. |
| `--force` | Re-download and rebuild or extract raw files even when outputs already exist. |
| `--dry-run` | Print planned downloads and build steps only. Do not create raw or data outputs. |
| `--download-only` | Download and extract raw sources, then skip data build. |
| `--build-only` | Skip downloads and build from existing `raw/`. |
| `--skip-download` | Skip the download phase. |
| `--skip-build` | Skip the build phase. |
| `--skip-audit` | Exclude `audit_noun_paradigms` from the bootstrap build step list. |
| `--download-retries <n>` | Positive integer download attempts per file. Default: `4`. |

### Bootstrap Notices

Bootstrap output must keep the current user-facing warnings:

- Setup downloads third-party raw sources and builds local `data/` indexes.
- Expected disk usage is several GB for raw files and generated indexes.
- Third-party data is not MIT-licensed.
- `THIRD_PARTY_DATA.md` must be referenced.
- The PanLex-derived license conflict warning must remain visible.

### Bootstrap Downloads

| ID | Kind | Source URL | Archive path | Output or marker |
| --- | --- | --- | --- | --- |
| `srp_news_2023_30K` | `tar.gz` | `https://downloads.wortschatz-leipzig.de/corpora/srp_news_2023_30K.tar.gz` | `raw/_downloads/srp_news_2023_30K.tar.gz` | `raw/corpus/srp_news_2023_30K/srp_news_2023_30K-words.txt` |
| `srp_news_2022_30K` | `tar.gz` | `https://downloads.wortschatz-leipzig.de/corpora/srp_news_2022_30K.tar.gz` | `raw/_downloads/srp_news_2022_30K.tar.gz` | `raw/corpus/srp_news_2022_30K/srp_news_2022_30K-words.txt` |
| `srp_news_2019_30K` | `tar.gz` | `https://downloads.wortschatz-leipzig.de/corpora/srp_news_2019_30K.tar.gz` | `raw/_downloads/srp_news_2019_30K.tar.gz` | `raw/corpus/srp_news_2019_30K/srp_news_2019_30K-words.txt` |
| `srp-rs_web_2016_1M` | `tar.gz` | `https://downloads.wortschatz-leipzig.de/corpora/srp-rs_web_2016_1M.tar.gz` | `raw/_downloads/srp-rs_web_2016_1M.tar.gz` | `raw/corpus/srp-rs_web_2016_1M/srp-rs_web_2016_1M-words.txt` |
| `srp_wikipedia_2021_1M` | `tar.gz` | `https://downloads.wortschatz-leipzig.de/corpora/srp_wikipedia_2021_1M.tar.gz` | `raw/_downloads/srp_wikipedia_2021_1M.tar.gz` | `raw/corpus/srp_wikipedia_2021_1M/srp_wikipedia_2021_1M-words.txt` |
| `srwiktionary_xml` | `bz2` | `https://dumps.wikimedia.org/srwiktionary/20260201/srwiktionary-20260201-pages-articles-multistream.xml.bz2` | `raw/_downloads/srwiktionary-20260201-pages-articles-multistream.xml.bz2` | `raw/corpus/srwiktionary-20260201-pages-articles-multistream.xml` |
| `srwiktionary_index` | `bz2` | `https://dumps.wikimedia.org/srwiktionary/20260201/srwiktionary-20260201-pages-articles-multistream-index.txt.bz2` | `raw/_downloads/srwiktionary-20260201-pages-articles-multistream-index.txt.bz2` | `raw/corpus/srwiktionary-20260201-pages-articles-multistream-index.txt` |
| `ruwiktionary_titles` | `direct` | `https://dumps.wikimedia.org/ruwiktionary/latest/ruwiktionary-latest-all-titles-in-ns0.gz` | n/a | `raw/dictionaries/ruwiktionary/ruwiktionary-latest-all-titles-in-ns0.gz` |
| `frequencywords_ru_50k` | `direct` | `https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2016/ru/ru_50k.txt` | n/a | `raw/dictionaries/frequencywords/ru_50k.txt` |
| `panlex_readme` | `direct` | `https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/README.md` | n/a | `raw/dictionaries/panlex/README.md` |
| `panlex_srp` | `direct` | `https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/data/srp.tsv` | n/a | `raw/dictionaries/panlex/data/srp.tsv` |
| `panlex_rus` | `direct` | `https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/data/rus.tsv` | n/a | `raw/dictionaries/panlex/data/rus.tsv` |

Bootstrap download semantics:

- Skip a download item when the resolved final output path already exists and `--force` is not set.
- Use `<path>.part` for in-progress direct and `bz2` writes.
- Remove stale partial files before each retry.
- Rename the partial file to the final file only after the write succeeds.
- Retry failed HTTP downloads with delays equivalent to the TypeScript reference: 2 seconds, 5 seconds, then 10 seconds for later retries.
- `tar.gz` extraction currently shells out to `tar` or `tar.exe`; the C# port must preserve cross-platform behavior and explicit Windows handling.
- `bz2` decompression currently streams archive input to the output file.

### Bootstrap Build Steps

Bootstrap runs these steps in this order unless skipped by flags. A step is skipped when all listed outputs already exist and `--force` is not set.

| ID | Current command and arguments | Required outputs |
| --- | --- | --- |
| `extract_srwiktionary_pages` | `node scripts/setup/extract-srwiktionary-pages.ts --input raw/corpus/srwiktionary-20260201-pages-articles-multistream.xml --out-dir data/wiktionary-sr --progress-every 10000` | `data/wiktionary-sr/pages.jsonl` |
| `extract_srwiktionary_lemmas` | `node scripts/setup/extract-srwiktionary-lemmas.ts` | `data/wiktionary-sr/lemmas.jsonl` |
| `merge_srwiktionary_lemmas` | `node scripts/setup/merge-srwiktionary-lemmas.ts` | `data/wiktionary-sr/lemmas.merged.jsonl` |
| `prepare_leipzig_corpus` | `node scripts/setup/prepare-leipzig-corpus-index.ts --input-dir raw/corpus --out-dir data/corpus-index --max-example-forms 250000 --progress-every 250000` | `data/corpus-index/forms-frequency.jsonl`, `data/corpus-index/examples-by-form.jsonl` |
| `link_corpus_lemmas` | `node scripts/setup/link-corpus-forms-to-lemmas.ts` | `data/lemma-index/lemma-frequency.jsonl`, `data/lemma-index/form-to-lemma.jsonl` |
| `prepare_sr_ru_lexicon` | `node scripts/setup/prepare-panlex-sr-ru-lexicon.ts` | `data/dictionaries/sr-ru-lexicon.jsonl` |
| `prepare_russian_lexicon` | `node scripts/setup/prepare-russian-lexicon.ts` | `data/dictionaries/ru-lemmas.jsonl` |
| `prepare_grammar_index` | `node scripts/setup/prepare-grammar-index.ts` | `data/grammar-index/grammar-forms.jsonl` |
| `prepare_noun_animacy` | `node scripts/setup/prepare-noun-animacy-index.ts` | `data/grammar-index/noun-animacy.jsonl` |
| `prepare_noun_paradigms` | `node scripts/setup/prepare-noun-paradigm-index.ts` | `data/grammar-index/noun-paradigms.jsonl` |
| `build_dangerous_candidates` | `node scripts/setup/build-dangerous-word-candidates.ts` | `data/dictionaries/dangerous-word-candidates.jsonl` |
| `prepare_dangerous_review` | `node scripts/setup/prepare-dangerous-word-review.ts` | `data/dictionaries/review/dangerous-word-review.todo.jsonl` |
| `audit_noun_paradigms` | `node scripts/setup/audit-noun-paradigms.ts` | `data/grammar-index/audit/noun-paradigms-audit-report.json` |

### Bootstrap Report

Output file: `data/bootstrap-report.json`

Schema contract:

- `startedAt`: ISO timestamp string.
- `finishedAt`: ISO timestamp string when the command completes successfully.
- `options`: parsed bootstrap options object.
- `downloads`: array of `{ id, status, path }`.
- `buildSteps`: array of `{ id, status, exitCode? }`.

Known download statuses:

- `skipped_existing_output`
- `ready`

Known build step statuses:

- `skipped_existing_output`
- `ok`
- `failed`

## Setup Command Contracts

### `extract-srwiktionary-pages`

Current command:

```powershell
node scripts/setup/extract-srwiktionary-pages.ts --input <xml-file-or-directory> --out-dir <dir> [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--input <xml-file-or-directory>` | required | Serbian Wiktionary XML file or a directory containing XML files. |
| `--out-dir <dir>` | required | Output directory. |
| `--namespace <ns>` | `0` | Namespace to extract. |
| `--max-pages <count>` | unlimited | Test-only limit after writing this many pages. |
| `--no-text` | false | Write page metadata without wikitext. |
| `--progress-every <n>` | `10000` | Progress interval in page blocks. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/pages.jsonl` | `PageRecord` in `scripts/setup/extract-srwiktionary-pages.ts` | XML page order. |
| `<out-dir>/extraction-report.json` | `Report` in `scripts/setup/extract-srwiktionary-pages.ts` | n/a |

### `extract-srwiktionary-lemmas`

Current command:

```powershell
node scripts/setup/extract-srwiktionary-lemmas.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--input <pages.jsonl>` | `data/wiktionary-sr/pages.jsonl` | Input from page extraction. |
| `--out-dir <dir>` | `data/wiktionary-sr` | Output directory. |
| `--min-score <score>` | `45` | Minimum confidence score to write. |
| `--max-records <count>` | unlimited | Test-only input record limit. |
| `--progress-every <n>` | `25000` | Progress interval in page records. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/lemmas.jsonl` | `LemmaRecord` in `scripts/setup/extract-srwiktionary-lemmas.ts` | Input page order with deterministic per-page extraction order. |
| `<out-dir>/lemma-extraction-report.json` | `Report` in `scripts/setup/extract-srwiktionary-lemmas.ts` | n/a |

### `merge-srwiktionary-lemmas`

Current command:

```powershell
node scripts/setup/merge-srwiktionary-lemmas.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--input <lemmas.jsonl>` | `data/wiktionary-sr/lemmas.jsonl` | Input from lemma extraction. |
| `--out-dir <dir>` | `data/wiktionary-sr` | Output directory. |
| `--max-records <count>` | unlimited | Test-only input record limit. |
| `--progress-every <n>` | `25000` | Progress interval in records. |
| `--include-form-sources` | false | Include per-source form details inside merged records for audit. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/lemmas.merged.jsonl` | `MergedLemmaRecord` in `scripts/setup/merge-srwiktionary-lemmas.ts` | Sorted by canonical merge logic. |
| `<out-dir>/lemma-aliases.jsonl` | `AliasRecord` in `scripts/setup/merge-srwiktionary-lemmas.ts` | Sorted by merge alias generation logic. |
| `<out-dir>/lemma-merge-report.json` | `Report` in `scripts/setup/merge-srwiktionary-lemmas.ts` | n/a |

### `prepare-leipzig-corpus-index`

Current command:

```powershell
node scripts/setup/prepare-leipzig-corpus-index.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--input-dir <dir>` | `D:/srb-ankii/corpus` | Leipzig corpus root. Bootstrap passes `raw/corpus`. |
| `--out-dir <dir>` | `data/corpus-index` | Output directory. |
| `--include-corpus <substring>` | none | Include matching corpus directory. Repeatable. |
| `--max-corpora <count>` | unlimited | Process only first N discovered corpora. |
| `--min-form-frequency <count>` | `2` | Write forms with total frequency at or above this value. |
| `--min-form-length <count>` | `2` | Skip shorter forms. |
| `--max-sentence-length <chars>` | `260` | Skip longer examples. |
| `--max-examples-per-form <count>` | `8` | Keep this many examples per form. |
| `--max-example-forms <count>` | `250000` | Collect examples for top N forms. |
| `--max-collocations-per-form <n>` | `30` | Keep this many collocations per form. |
| `--max-collocation-forms <count>` | `50000` | Collect collocations for top N forms. |
| `--progress-every <n>` | `250000` | Progress interval in rows. |
| `--max-word-lines-per-corpus <n>` | unlimited | Test-only word row limit. |
| `--max-inv-lines-per-corpus <n>` | unlimited | Test-only inverse index row limit. |
| `--max-sentence-lines-per-corpus <n>` | unlimited | Test-only sentence row limit. |
| `--max-co-lines-per-corpus <n>` | unlimited | Test-only collocation row limit. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/forms-frequency.jsonl` | `FormStats` output record in `scripts/setup/prepare-leipzig-corpus-index.ts` | Sorted by useful form ranking. |
| `<out-dir>/examples-by-form.jsonl` | `ExampleRecord` groups in `scripts/setup/prepare-leipzig-corpus-index.ts` | Same form order as useful forms, examples sorted by score and tie-breakers. |
| `<out-dir>/collocations.jsonl` | `CollocationStats` groups in `scripts/setup/prepare-leipzig-corpus-index.ts` | Same form order as useful forms, collocations sorted by score and tie-breakers. |
| `<out-dir>/corpus-index-report.json` | `Report` in `scripts/setup/prepare-leipzig-corpus-index.ts` | n/a |

### `link-corpus-forms-to-lemmas`

Current command:

```powershell
node scripts/setup/link-corpus-forms-to-lemmas.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--forms-frequency <file>` | `data/corpus-index/forms-frequency.jsonl` | Corpus form frequency input. |
| `--lemmas <file>` | `data/wiktionary-sr/lemmas.merged.jsonl` | Merged lemma input. |
| `--aliases <file>` | `data/wiktionary-sr/lemma-aliases.jsonl` | Lemma aliases input. |
| `--out-dir <dir>` | `data/lemma-index` | Output directory. |
| `--max-forms <count>` | unlimited | Test-only form input limit. |
| `--min-form-frequency <count>` | `2` | Skip corpus forms below this frequency. |
| `--max-candidates-per-form <n>` | `8` | Keep top N candidates per form. |
| `--max-forms-per-lemma <n>` | `80` | Keep top N linked forms per lemma. |
| `--max-unlinked-forms <n>` | `1000` | Keep top N unlinked forms for audit. |
| `--no-rules` | false | Use exact aliases and explicit Wiktionary declension only. |
| `--progress-every <n>` | `50000` | Progress interval in forms. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/form-to-lemma.jsonl` | `FormLinkRecord` in `scripts/setup/link-corpus-forms-to-lemmas.ts` | Input form order after filtering. |
| `<out-dir>/lemma-frequency.jsonl` | `LemmaFrequencyStats` in `scripts/setup/link-corpus-forms-to-lemmas.ts` | Sorted by lemma frequency ranking. |
| `<out-dir>/unlinked-forms-top.jsonl` | `CorpusFormRecord` in `scripts/setup/link-corpus-forms-to-lemmas.ts` | Sorted by unlinked form frequency ranking. |
| `<out-dir>/lemma-link-report.json` | `Report` in `scripts/setup/link-corpus-forms-to-lemmas.ts` | n/a |

### `prepare-panlex-sr-ru-lexicon`

Current command:

```powershell
node scripts/setup/prepare-panlex-sr-ru-lexicon.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--srp-tsv <file>` | `raw/dictionaries/panlex/data/srp.tsv` | Serbian PanLex TSV. |
| `--rus-tsv <file>` | `raw/dictionaries/panlex/data/rus.tsv` | Russian PanLex TSV. |
| `--manual-lexicon <file>` | `data/dictionaries/sr-ru-lexicon.manual.jsonl` | Project-owned manual overrides. Missing file is allowed and counted in the report. |
| `--harvested-lexicon <file>` | `data/dictionaries/sr-ru-lexicon.harvested.jsonl` | Low-trust harvested overrides. Missing file is allowed and counted in the report. |
| `--out-dir <dir>` | `data/dictionaries` | Output directory. |
| `--max-russian-tokens-per-lemma <n>` | `80` | Translation token cap per Serbian key. |
| `--max-source-lemmas-per-lemma <n>` | `12` | Serbian source expression cap per key. |
| `--max-panlex-ids-per-lemma <n>` | `40` | PanLex metadata ID cap per key. |
| `--progress-every <n>` | `500000` | Progress interval in TSV rows. `0` disables progress logs. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/sr-ru-lexicon.jsonl` | emitted dictionary record in `scripts/setup/prepare-panlex-sr-ru-lexicon.ts` | Sorted by Serbian key. |
| `<out-dir>/sr-ru-lexicon-report.json` | `Report` in `scripts/setup/prepare-panlex-sr-ru-lexicon.ts` | n/a |

### `prepare-russian-lexicon`

Current command:

```powershell
node scripts/setup/prepare-russian-lexicon.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--ruwiktionary-titles <file>` | `raw/dictionaries/ruwiktionary/ruwiktionary-latest-all-titles-in-ns0.gz` | Gzip file with Russian Wiktionary titles. |
| `--frequency-list <file>` | `raw/dictionaries/frequencywords/ru_50k.txt` | Russian word frequency allowlist. |
| `--out-dir <dir>` | `data/dictionaries` | Output directory. |
| `--min-length <n>` | `3` | Minimum word length. |
| `--max-length <n>` | `24` | Maximum word length. |
| `--max-rows <n>` | unlimited | Test-only input row limit. |
| `--include-capitalized` | false | Keep titles with uppercase letters. |
| `--no-frequency-filter` | false | Disable frequency allowlist filtering. |
| `--progress-every <n>` | `250000` | Progress interval in rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/ru-lemmas.jsonl` | `RussianLemmaRecord` in `scripts/setup/prepare-russian-lexicon.ts` | Input title order after filtering and de-duplication. |
| `<out-dir>/ru-form-to-lemma.jsonl` | `RussianFormRecord` in `scripts/setup/prepare-russian-lexicon.ts` | Same order as written lemmas. |
| `<out-dir>/ru-lexicon-report.json` | `Report` in `scripts/setup/prepare-russian-lexicon.ts` | n/a |

### `prepare-grammar-index`

Current command:

```powershell
node scripts/setup/prepare-grammar-index.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--lemmas <file>` | `data/wiktionary-sr/lemmas.merged.jsonl` | Merged Serbian Wiktionary lemmas. |
| `--lemma-frequency <file>` | `data/lemma-index/lemma-frequency.jsonl` | Lemma frequency and top forms. |
| `--overrides <file>` | `data/grammar-index/grammar-overrides.manual.jsonl` | Manual grammar overrides JSONL. Missing file is allowed. |
| `--out-dir <dir>` | `data/grammar-index` | Output directory. |
| `--progress-every <n>` | `50000` | Progress interval in rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/grammar-forms.jsonl` | `GrammarRecord` in `scripts/setup/prepare-grammar-index.ts` | Input lemma order after supported-POS filtering and overrides. |
| `<out-dir>/grammar-forms-report.json` | `Report` in `scripts/setup/prepare-grammar-index.ts` | n/a |

### `prepare-noun-animacy-index`

Current command:

```powershell
node scripts/setup/prepare-noun-animacy-index.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--grammar-forms <file>` | `data/grammar-index/grammar-forms.jsonl` | Grammar forms input. |
| `--lemmas <file>` | `data/wiktionary-sr/lemmas.merged.jsonl` | Merged Serbian Wiktionary lemmas. |
| `--dictionary <file>` | `data/dictionaries/sr-ru-lexicon.jsonl` | Serbian-Russian lexical index. |
| `--manual <file>` | `data/grammar-index/noun-animacy.manual.jsonl` | Manual animacy overrides JSONL. Missing file is allowed. |
| `--out-dir <dir>` | `data/grammar-index` | Output directory. |
| `--progress-every <n>` | `50000` | Progress interval in grammar rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/noun-animacy.jsonl` | `NounAnimacyRecord` in `scripts/setup/prepare-noun-animacy-index.ts` | Input grammar form order after noun filtering. |
| `<out-dir>/noun-animacy-report.json` | `Report` in `scripts/setup/prepare-noun-animacy-index.ts` | n/a |

### `prepare-noun-paradigm-index`

Current command:

```powershell
node scripts/setup/prepare-noun-paradigm-index.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--grammar-forms <file>` | `data/grammar-index/grammar-forms.jsonl` | Grammar forms input. |
| `--lemma-frequency <file>` | `data/lemma-index/lemma-frequency.jsonl` | Lemma frequency and top forms. |
| `--manual <file>` | `data/grammar-index/noun-paradigms.manual.jsonl` | Manual paradigm overrides JSONL. Missing file is allowed. |
| `--out-dir <dir>` | `data/grammar-index` | Output directory. |
| `--progress-every <n>` | `50000` | Progress interval in grammar rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/noun-paradigms.jsonl` | `NounParadigmRecord` in `scripts/setup/prepare-noun-paradigm-index.ts` | Input grammar form order after noun filtering. |
| `<out-dir>/noun-paradigms-report.json` | `Report` in `scripts/setup/prepare-noun-paradigm-index.ts` | n/a |

### `audit-noun-paradigms`

Current command:

```powershell
node scripts/setup/audit-noun-paradigms.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--noun-paradigms <file>` | `data/grammar-index/noun-paradigms.jsonl` | Noun paradigm input. |
| `--lemma-frequency <file>` | `data/lemma-index/lemma-frequency.jsonl` | Lemma frequency input. |
| `--out-dir <dir>` | `data/grammar-index/audit` | Output directory. |
| `--top <n>` | `300` | Write top suspicious records. |
| `--progress-every <n>` | `50000` | Progress interval in rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/noun-paradigms-audit-report.json` | `Report` in `scripts/setup/audit-noun-paradigms.ts` | n/a |
| `<out-dir>/noun-paradigms-suspicious.jsonl` | `SuspiciousRecord` in `scripts/setup/audit-noun-paradigms.ts` | Sorted by suspicious ranking and truncated to `--top`. |
| `<out-dir>/noun-paradigms-rule-summary.jsonl` | `RuleStatOutput` in `scripts/setup/audit-noun-paradigms.ts` | Sorted by rule summary generation logic. |

### `build-dangerous-word-candidates`

Current command:

```powershell
node scripts/setup/build-dangerous-word-candidates.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--lemma-frequency <file>` | `data/lemma-index/lemma-frequency.jsonl` | Serbian lemma frequency input. |
| `--sr-ru-index <file>` | `data/dictionaries/sr-ru-lexicon.jsonl` | Serbian-Russian lexicon input. |
| `--ru-lemmas <file>` | `data/dictionaries/ru-lemmas.jsonl` | Russian lemma input. |
| `--manual <file>` | `data/dictionaries/dangerous-words.manual.jsonl` | Manual dangerous words JSONL. Missing file is allowed. |
| `--safe-manual <file>` | `data/dictionaries/dangerous-words.safe.manual.jsonl` | Manual safe false-positive JSONL. Missing file is allowed. |
| `--out-dir <dir>` | `data/dictionaries` | Output directory. |
| `--min-sr-frequency <n>` | `10` | Minimum Serbian lemma frequency. |
| `--min-similarity <0..1>` | `0.84` | Minimum similarity score. |
| `--min-length <n>` | `4` | Minimum normalized length. |
| `--max-length <n>` | `16` | Maximum normalized length. |
| `--max-candidates-per-lemma <n>` | `5` | Candidate cap per Serbian lemma. |
| `--max-output-candidates <n>` | `50000` | Global output cap. |
| `--auto-confirm-threshold <n>` | `10` | Minimum auto danger score for confirmed output. |
| `--include-safe` | false | Include safe/shared-meaning audit records. |
| `--progress-every <n>` | `250000` | Progress interval in rows. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/dangerous-word-candidates.jsonl` | `CandidateRecord` in `scripts/setup/build-dangerous-word-candidates.ts` | Manual candidates followed by sorted auto candidates, then de-duplicated and truncated. |
| `<out-dir>/dangerous-word-candidates-report.json` | `Report` in `scripts/setup/build-dangerous-word-candidates.ts` | n/a |

### `prepare-dangerous-word-review`

Current command:

```powershell
node scripts/setup/prepare-dangerous-word-review.ts [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--candidates <file>` | `data/dictionaries/dangerous-word-candidates.jsonl` | Candidate index. |
| `--sr-ru-index <file>` | `data/dictionaries/sr-ru-lexicon.jsonl` | Serbian-Russian lexical index. |
| `--manual <file>` | `data/dictionaries/dangerous-words.manual.jsonl` | Existing manual dictionary. Missing file is allowed. |
| `--out-dir <dir>` | `data/dictionaries/review` | Output directory. |
| `--limit <n>` | `200` | Review item cap. |
| `--min-frequency <n>` | `50` | Minimum Serbian corpus frequency. |
| `--min-risk <risk>` | `medium` | Minimum risk threshold. Allowed values: `high`, `medium`, `low`. |
| `--include-existing` | false | Include pairs already present in manual dictionary. |
| `--progress-every <n>` | `10000` | Progress interval in candidates. |

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/dangerous-word-review.todo.jsonl` | `ReviewRecord` in `scripts/setup/prepare-dangerous-word-review.ts` | Candidate input order after filtering and limit. |
| `<out-dir>/dangerous-word-review-report.json` | `Report` in `scripts/setup/prepare-dangerous-word-review.ts` | n/a |

### `apply-dangerous-word-review`

Current command:

```powershell
node scripts/setup/apply-dangerous-word-review.ts --review <file> [options]
```

Inputs and flags:

| Flag | Default | Contract |
| --- | --- | --- |
| `--review <file>` | required | Filled dangerous-word review JSONL. |
| `--manual <file>` | `data/dictionaries/dangerous-words.manual.jsonl` | Manual dictionary to update. |
| `--out-dir <dir>` | `data/dictionaries/review` | Audit output directory. |
| `--dry-run` | false | Validate and write appended audit file without modifying manual. |

Persistence contract:

- Persist only records where `reviewStatus == "approved"` and `decision.status == "confirmed_dangerous"`.
- Ignore safe or rejected review decisions.
- Treat the manual dictionary as a confirmed-dangerous allowlist.
- In non-dry-run mode, rewrite the manual file through a temporary file and rename it into place.

Outputs:

| File | Schema owner | Deterministic order |
| --- | --- | --- |
| `<out-dir>/dangerous-word-review.appended.jsonl` | `ManualRecord` in `scripts/setup/apply-dangerous-word-review.ts` | Review input order after filtering and duplicate removal. |
| `<out-dir>/dangerous-word-review-apply-report.json` | `Report` in `scripts/setup/apply-dangerous-word-review.ts` | n/a |
| `<manual>` | `ManualRecord` in `scripts/setup/apply-dangerous-word-review.ts` | Existing manual records followed by appended approved records. |

## Schema Source Map

The following TypeScript types are the authoritative schema owners until their C# equivalents are implemented:

| Output family | Reference file | Types to preserve |
| --- | --- | --- |
| Bootstrap report | `scripts/bootstrap-data.ts` | `Options`, `DownloadItem`, `BuildStep`, `Report` |
| Wiktionary pages | `scripts/setup/extract-srwiktionary-pages.ts` | `PageRecord`, `Report` |
| Wiktionary lemmas | `scripts/setup/extract-srwiktionary-lemmas.ts` | `PageRecord`, `LemmaRecord`, `Report` |
| Merged lemmas and aliases | `scripts/setup/merge-srwiktionary-lemmas.ts` | `LemmaRecord`, `MergedLemmaRecord`, `SourceSummary`, `CanonicalLemma`, `AliasRecord`, `Report` |
| Leipzig corpus index | `scripts/setup/prepare-leipzig-corpus-index.ts` | `CorpusFiles`, `FormStats`, `ExampleRecord`, `CollocationStats`, `CorpusReport`, `Report` |
| Corpus-to-lemma links | `scripts/setup/link-corpus-forms-to-lemmas.ts` | `LemmaRecord`, `AliasRecord`, `CorpusFormRecord`, `FormLinkRecord`, `LemmaFrequencyStats`, `Report` |
| Serbian-Russian lexicon | `scripts/setup/prepare-panlex-sr-ru-lexicon.ts` | `ManualLexiconRecord`, emitted lexicon record shape, `Report` |
| Russian lexicon | `scripts/setup/prepare-russian-lexicon.ts` | `RussianLemmaRecord`, `RussianFormRecord`, `Report` |
| Grammar index | `scripts/setup/prepare-grammar-index.ts` | `LemmaRecord`, `LemmaFrequencyRecord`, `NounGrammar`, `VerbGrammar`, `AdjectiveGrammar`, `GrammarRecord`, `ManualOverrideRecord`, `Report` |
| Noun animacy | `scripts/setup/prepare-noun-animacy-index.ts` | `NounGrammar`, `GrammarRecord`, `LemmaRecord`, `DictionaryRecord`, `ManualAnimacyRecord`, `NounAnimacyRecord`, `Report` |
| Noun paradigms | `scripts/setup/prepare-noun-paradigm-index.ts` | `NounGrammar`, `GrammarRecord`, `LemmaFrequencyRecord`, `ManualParadigmRecord`, `NounParadigmRecord`, `LemmaFrequencyIndex`, `Report` |
| Noun paradigm audit | `scripts/setup/audit-noun-paradigms.ts` | `NounParadigmRecord`, `LemmaFrequencyRecord`, `SuspiciousRecord`, `RuleStatOutput`, `Report` |
| Dangerous-word candidates | `scripts/setup/build-dangerous-word-candidates.ts` | `LemmaFrequencyRecord`, `RussianLemmaRecord`, `SrRuDictionaryRecord`, `ManualDangerRecord`, `ManualSafeRecord`, `CandidateRecord`, `Report` |
| Dangerous-word review preparation | `scripts/setup/prepare-dangerous-word-review.ts` | `CandidateRecord`, `SrRuDictionaryRecord`, `ManualRecord`, `ReviewRecord`, `Report` |
| Dangerous-word review application | `scripts/setup/apply-dangerous-word-review.ts` | `ReviewRecord`, `ManualRecord`, `Report` |

## Deterministic Output Requirements

All JSONL outputs are deterministic migration targets. The C# implementation may process large inputs in parallel only if it re-establishes the same final ordering before writing.

Ordering-sensitive files:

- `data/wiktionary-sr/pages.jsonl`
- `data/wiktionary-sr/lemmas.jsonl`
- `data/wiktionary-sr/lemmas.merged.jsonl`
- `data/wiktionary-sr/lemma-aliases.jsonl`
- `data/corpus-index/forms-frequency.jsonl`
- `data/corpus-index/examples-by-form.jsonl`
- `data/corpus-index/collocations.jsonl`
- `data/lemma-index/form-to-lemma.jsonl`
- `data/lemma-index/lemma-frequency.jsonl`
- `data/lemma-index/unlinked-forms-top.jsonl`
- `data/dictionaries/sr-ru-lexicon.jsonl`
- `data/dictionaries/ru-lemmas.jsonl`
- `data/dictionaries/ru-form-to-lemma.jsonl`
- `data/grammar-index/grammar-forms.jsonl`
- `data/grammar-index/noun-animacy.jsonl`
- `data/grammar-index/noun-paradigms.jsonl`
- `data/grammar-index/audit/noun-paradigms-suspicious.jsonl`
- `data/grammar-index/audit/noun-paradigms-rule-summary.jsonl`
- `data/dictionaries/dangerous-word-candidates.jsonl`
- `data/dictionaries/review/dangerous-word-review.todo.jsonl`
- `data/dictionaries/review/dangerous-word-review.appended.jsonl`
- `data/dictionaries/dangerous-words.manual.jsonl` when updated by review application

Report files may contain timestamps, so parity checks should compare schema and stable counters separately from timestamp values.

## Parity Verification Contract

Every C# port step must prove parity against the TypeScript reference before the TypeScript setup code is removed or deprecated.

Minimum parity process for each command:

1. Run the TypeScript command against a small fixture or intentionally bounded input using existing test-only limit flags where available.
2. Run the C# command against the same input into a separate output directory.
3. Compare JSONL files after normalizing line endings.
4. Compare report files after ignoring `startedAt`, `finishedAt`, absolute path formatting differences that are explicitly approved, and other documented nondeterministic timing fields.
5. Compare command failure behavior for unknown flags and missing required values.
6. Compare `--help` output semantically; exact wrapping may differ only if the documented flags, defaults, and output paths remain present.

For full-data parity, prefer deterministic hashes of generated files when local raw data is available:

```powershell
Get-FileHash <output-file> -Algorithm SHA256
```

The final switch step must verify that no active setup npm script calls `scripts/bootstrap-data.ts` or `scripts/setup/*.ts`.
