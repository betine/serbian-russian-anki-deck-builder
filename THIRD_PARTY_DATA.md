# Third-Party Data Notices

This project builds local indexes from third-party raw data downloaded into local `raw/` and writes derived runtime data under local `data/`.

The project code and documentation are licensed under the MIT License unless a file says otherwise. Third-party raw data and derived data are not covered by the MIT License. Each data source keeps its own license and attribution requirements.

This file is a publication checklist and attribution notice. It is not legal advice.

## Raw Data Inventory

Raw files are intentionally not bundled in the public repository. The setup downloader is implemented in `scripts/bootstrap-data.ts`. After local download/bootstrap, the raw directory is expected to contain:

- Leipzig Corpora Collection Serbian corpora under `raw/corpus/`
- Serbian Wiktionary dump files under `raw/corpus/`
- Russian Wiktionary title dump under `raw/dictionaries/ruwiktionary/`
- FrequencyWords Russian frequency list under `raw/dictionaries/frequencywords/`
- PanLex-derived Serbian and Russian expression TSV files under `raw/dictionaries/panlex/`

## Publication Policy

- Do not commit private or unclear-license data.
- Prefer publishing scripts, source URLs, checksums, and download instructions instead of large raw corpora.
- The repository `.gitignore` excludes `raw/` and generated indexes by default; keep source scripts and small project-owned manual JSONL files in git.
- Keep source URLs, license names, snapshot dates, checksums, and preprocessing reports.
- If a generated index contains substantial adapted content from a share-alike source, publish that generated data under a compatible license or keep it outside the repository.
- Do not describe the whole repository as MIT-licensed if it includes third-party `raw/` or `data/` files.

## Leipzig Corpora Collection

Local paths:

- `raw/corpus/srp_news_2023_30K/`
- `raw/corpus/srp_news_2022_30K/`
- `raw/corpus/srp_news_2019_30K/`
- `raw/corpus/srp-rs_web_2016_1M/`
- `raw/corpus/srp_wikipedia_2021_1M/`

Purpose:

- Serbian corpus frequency index.
- Serbian examples by form.
- Serbian collocations.

Project/source:

- Leipzig Corpora Collection / Wortschatz Leipzig
- https://wortschatz.uni-leipzig.de/en/download
- https://www.wortschatz.uni-leipzig.de/en/usage

License/status:

- Wortschatz Leipzig Terms of Usage state that text corpora offered for download are made available under the Creative Commons license CC BY.
- Attribution is required.

Required attribution:

- Credit Leipzig Corpora Collection / Wortschatz Leipzig.
- Link to the download page and terms of usage.
- Preserve corpus names and snapshot identifiers in reports/manifests where possible.

Current generated outputs:

- `data/corpus-index/forms-frequency.jsonl`
- `data/corpus-index/examples-by-form.jsonl`
- `data/corpus-index/collocations.jsonl`
- `data/corpus-index/corpus-index-report.json`

Publication notes:

- The raw corpus files are large and should usually not be committed to git.
- The generated examples index contains corpus sentences. Treat it as Leipzig/CC BY-derived data.
- Generated frequency and collocation statistics should still carry attribution to Leipzig Corpora Collection.

## Wikimedia Wiktionary Dumps

Local paths:

- `raw/corpus/srwiktionary-20260201-pages-articles-multistream.xml`
- `raw/corpus/srwiktionary-20260201-pages-articles-multistream-index.txt`
- `raw/dictionaries/ruwiktionary/ruwiktionary-latest-all-titles-in-ns0.gz`

Purpose:

- Serbian Wiktionary preprocessing for Serbian lemmas, aliases, forms, and accent hints.
- Russian Wiktionary title fallback for Russian lexical filtering.

Project/source:

- Wikimedia Dumps
- https://dumps.wikimedia.org/
- Wikimedia dump license information: https://dumps.wikimedia.org/legal.html

License/status:

- Wikimedia dump license information states that original textual content is generally available under GNU Free Documentation License (GFDL) and Creative Commons Attribution-ShareAlike 4.0 License, with documented exceptions.
- Treat Wiktionary article text and substantial extracted content as CC BY-SA/GFDL-derived unless a more specific source-level notice applies.

Required attribution:

- Credit Wikimedia contributors and the relevant Wiktionary project.
- Link to the relevant dump URL and Wikimedia license page.
- Preserve dump date/snapshot, for example `srwiktionary-20260201`.

Current generated outputs:

- `data/wiktionary-sr/pages.jsonl`
- `data/wiktionary-sr/lemmas.jsonl`
- `data/wiktionary-sr/lemmas.merged.jsonl`
- `data/wiktionary-sr/lemma-aliases.jsonl`
- related extraction and merge reports.

Publication notes:

- Generated files that contain Wiktionary article text, definitions, examples, or substantial extracted content may be CC BY-SA/GFDL-derived data.
- If these generated files are committed publicly, include appropriate attribution and compatible licensing treatment for the data portion.

## FrequencyWords Russian Frequency List

Local path:

- `raw/dictionaries/frequencywords/ru_50k.txt`

Purpose:

- Russian frequency allowlist for filtering noisy Russian lexical candidates.

Project/source:

- hermitdave/FrequencyWords
- https://github.com/hermitdave/FrequencyWords
- Raw source URL used by this project: https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2016/ru/ru_50k.txt

License/status:

- The repository README states MIT License for code and CC BY-SA 4.0 for content.
- Treat `ru_50k.txt` as CC BY-SA 4.0 content.

Required attribution:

- Credit hermitdave/FrequencyWords.
- Link to the repository and the specific raw file URL.
- Indicate that the project uses the Russian 2016 frequency list as a filtering allowlist.

Current generated outputs:

- `data/dictionaries/ru-lemmas.jsonl`
- `data/dictionaries/ru-form-to-lemma.jsonl`
- `data/dictionaries/ru-lexicon-report.json`

Publication notes:

- If the generated Russian lexicon includes substantial copied list content, treat it as CC BY-SA-derived data.
- If used only as a local filter, prefer not committing the raw list or generated filtered Russian lexicon unless the data license obligations are documented.

## PanLex Serbian-Russian Lexical Layer

Local paths:

- `raw/dictionaries/panlex/README.md`
- `raw/dictionaries/panlex/data/srp.tsv`
- `raw/dictionaries/panlex/data/rus.tsv`

Purpose:

- Serbian-Russian lexical layer.
- Source for `data/dictionaries/sr-ru-lexicon.jsonl`.
- Source for dangerous-word candidate evidence and noun animacy hints where Russian translation tokens are useful.

Project/source:

- PanLex: https://panlex.org/
- PanLex license page: https://panlex.org/license
- Local files were downloaded from the PanLex-derived Hugging Face dataset `cointegrated/panlex-meanings`: https://huggingface.co/datasets/cointegrated/panlex-meanings
- The local dataset card identifies the source as the PanLex `20240301` dump and the dataset license as `cc0-1.0`.

License/status:

- There is a license conflict that must be treated conservatively before public redistribution.
- The local Hugging Face dataset card says `cc0-1.0` for the PanLex `20240301` derived files.
- The current PanLex license page states that PanLex database material is provided under Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International and requires attribution, non-commercial use, and share-alike redistribution unless PanLex gives written permission.
- Therefore PanLex-derived raw files and generated indexes must not be treated as MIT-licensed. For public release, either exclude them from the repository, publish them with conservative CC BY-NC-SA 4.0 treatment and PanLex attribution, or get/verify written permission or snapshot-specific license proof.

Required attribution if PanLex-derived data is redistributed:

- Retain the PanLex attribution text required by the PanLex license page.
- Credit PanLex / The Long Now Foundation.
- Credit the `cointegrated/panlex-meanings` dataset as the local file source.
- Preserve snapshot metadata: PanLex `20240301`.

Current generated outputs:

- `data/dictionaries/sr-ru-lexicon.jsonl`
- `data/dictionaries/sr-ru-lexicon-report.json`
- `data/dictionaries/dangerous-word-candidates.jsonl`
- `data/dictionaries/dangerous-word-candidates-report.json`
- `data/grammar-index/noun-animacy.jsonl`
- `data/grammar-index/noun-animacy-report.json`

Publication notes:

- Generated records should use neutral source labels such as `panlex_hf_20240301`, not license-asserting labels such as `panlex_cc0`.
- The generated lexicon intentionally stores lexical tokens and source metadata only. It must not contain copied dictionary articles or other third-party article text beyond the minimal lexical data needed by the pipeline.
- `data/dictionaries/sr-ru-lexicon.manual.jsonl` is project-owned manual data, not third-party data. Keep it limited to short human-authored translation tokens and notes.
- `data/dictionaries/sr-ru-lexicon.harvested.jsonl` is project-generated low-trust data harvested from this project's LLM-filled cards. It is not a third-party source, but it should not be treated as human-reviewed truth until promoted through review.

## Generated Data Cleanup Checklist Before Public Release

Before publishing this repository:

1. Confirm that private or unclear-license local data is not staged for commit.
2. Rebuild dangerous-word candidates from `data/dictionaries/sr-ru-lexicon.jsonl` after any source-label or license-status change.
3. Rebuild noun animacy data from `data/dictionaries/sr-ru-lexicon.jsonl` after any source-label or license-status change.
4. Decide whether large raw corpora should be excluded from git and downloaded by script instead.
5. Add or verify source URLs, snapshot dates, checksums, and license status for every downloaded raw file.
6. Add license notices for every committed generated data file.
7. Keep `scripts/bootstrap-data.ts` and this notice in sync with actual raw inputs.
