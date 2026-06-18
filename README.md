# Serbian-Russian Anki Card Generator

Local TypeScript pipeline for generating Serbian-to-Russian Anki cards from prepared Serbian corpora, Wiktionary data, lexical indexes, and LLM-assisted translation/correction steps.

This project is not affiliated with Anki, Ankitects, Wikimedia, Wortschatz Leipzig, PanLex, or FrequencyWords.

## Prerequisites

- Git.
- Node.js `>=24.0.0` and npm.
- Codex CLI installed and authenticated for deck generation.
- Internet access for `npm run setup`, because setup downloads third-party raw data.
- Several GB of free disk space for `raw/` downloads and generated `data/` indexes.
- `tar` available on `PATH` for extracting Leipzig corpus archives. On current Windows builds, this is usually available by default.

## How To Start

Clone the repository and build local data indexes:

```powershell
git clone <repo-url>
cd serbian-ankii-generator
npm run setup
```

This installs npm dependencies, downloads third-party raw sources, and builds local `data/` indexes.

**Setup is intentionally heavy**: the first run downloads several large sources and builds local indexes. Deck generation can also take a while because the pipeline runs multiple deterministic steps and LLM correction batches.

Then generate a small test deck:

```powershell
node scripts/run-deck-pipeline.ts `
  --mode general `
  --task "10 Serbian Anki cards with motion verbs" `
  --run-id motion-verbs-10 `
  --count 10 `
  --deck-name "Serbian Motion Verbs 10"
```

Expected final outputs:

```text
runs/motion-verbs-10/13-export/cards.tsv
runs/motion-verbs-10/13-export/cards-preview.html
runs/motion-verbs-10/13-export/serbian-ankii.apkg
```

## License

Project code and documentation are licensed under the MIT License unless a file says otherwise.

Third-party raw data under local `raw/` and generated indexes under local `data/` are not covered by the MIT License. They retain the licenses and attribution requirements of their sources. See `THIRD_PARTY_DATA.md` before publishing, redistributing, or using generated data commercially.

Large third-party raw dumps and generated indexes are ignored by git by default. Rebuild them locally with `npm run setup`; the download source list is implemented in `scripts/bootstrap-data.ts`.

## Generated Decks And Redistribution

This repository publishes source code, pipeline scripts, documentation, and small project-owned manual JSONL files. It does not publish third-party raw corpora, generated indexes, generated decks, TSV exports, HTML previews, or APKG files.

Generated cards may include or derive from third-party material such as corpus example sentences, Wiktionary-derived forms, FrequencyWords-derived filters, or PanLex-derived lexical data. Those outputs are not covered by this project's MIT License.

If you redistribute generated cards, decks, indexes, or raw/downloaded data, you are responsible for checking and satisfying the licenses of the underlying sources. In particular, review `THIRD_PARTY_DATA.md` before publishing generated artifacts. The PanLex-derived layer is treated conservatively because the local Hugging Face dataset card says `cc0-1.0`, while the current PanLex license page states CC BY-NC-SA 4.0.

## Generate A Deck

After `npm run setup` completes, run the deck pipeline from the repository root. The command order is deterministic and implemented in `scripts/run-deck-pipeline.ts`; do not drive generation through a separate free-form Codex prompt.

Codex CLI is still required because the pipeline launches isolated Codex sessions internally for LLM-only work: semantic request preparation, semantic-fit pruning in general mode, and card correction/translation.

Direct `node scripts/run-deck-pipeline.ts ...` commands are the recommended form. The npm alias also works, but pass an extra separator before runner flags: `npm run generate -- -- --mode general ...`.

### General Request Mode

Use `--mode general` when you want cards for a topic, not a fixed word list. The pipeline asks LLM for a compact semantic request, deterministically selects a larger candidate pool from local indexes, then runs semantic-fit pruning over candidate examples. By default the candidate pool is `count * 10`; adjust it with `--selection-multiplier`.

```powershell
node scripts/run-deck-pipeline.ts `
  --mode general `
  --task "30 Serbian Anki cards for hiking with a backpack and tent" `
  --run-id hiking-30 `
  --count 30 `
  --deck-name "Serbian Hiking 30"
```

Expected final outputs:

```text
runs/hiking-30/13-export/cards.tsv
runs/hiking-30/13-export/cards-preview.html
runs/hiking-30/13-export/serbian-ankii.apkg
```

### Fixed Word List Mode

Use `--mode fixed` when the deck must contain only specific words or phrases. Put them in a text file, one per line or comma-separated, then pass it explicitly. The card count is inferred from the fixed list, so do not pass `--count` unless you intentionally want a mismatch check. This mode skips semantic expansion and semantic-fit pruning; it does not fill missing slots with related words.

#### Word List Format

The word list file is plain UTF-8 text. Empty lines and lines starting with `#` are ignored.

Use one word or phrase per line for predictable behavior:

```text
kuća
pisaći sto
veš mašina
kanta za smeće
```

Comma or semicolon separated entries are also accepted for simple lists, but avoid them when a line has a hint:

```text
kuća, stan, krevet
```

For ambiguous fixed words, add an optional sense/POS hint with `::`. Use one item per line when hints are present, because hints may contain commas or semicolons:

```text
pravo :: pos=adverb; sense=straight ahead; prefer=idi, idite, napred, kreni; avoid=prava, zakon, pravni
dvosed :: pos=noun; sense=furniture; prefer=kauč, sofa, nameštaj, uživanje, odmor; avoid=avion, pilot, kabina, miraž, jednosed
```

Hints are deterministic pipeline input: they can steer part-of-speech fallback, example ranking, and the translation task. Structured fields are optional.

Use `pos=` to fix the part of speech. Supported values are `noun`, `verb`, `adjective`, and `adverb`. This is stronger than a free-text note like `noun, synonym to...`; the selector uses it before heuristic POS guessing.

Use `sense=` as an audit label. It is carried through JSON outputs but does not score examples by itself.

Use `prefer=` for Serbian context terms that should boost examples. Use `avoid=` for Serbian context terms that should penalize wrong-sense examples. Prefer Serbian corpus terms in Latin script, for example `miraž` instead of English `mirage`.

Supported hint separators are `::`, `=>`, and tab. `::` is recommended:

```text
word :: pos=noun; sense=label; prefer=term1, term2; avoid=term3, term4
```

Keep `prefer` and `avoid` concise. They are ranking hints, not translations, so add only terms that are likely to appear near the target word in corpus examples.

Fixed-list cards are generated in the same order as the selected pipeline output, not strictly the input file order. The output still contains only requested items in fixed mode.

#### Fixed Mode Command

```powershell
node scripts/run-deck-pipeline.ts `
  --mode fixed `
  --task "home and household vocabulary" `
  --required-words-file samples\home-words.txt `
  --run-id home-words `
  --deck-name "Serbian Home Words"
```

If a requested item is absent from the lemma index, the selector keeps it as a low-trust fixed fallback and tries to find corpus examples for its exact form or phrase. Phrase cards can also use component-example fallback when too few full-phrase examples exist.

`--exact-list` remains supported as a backward-compatible alias for `--mode fixed`.

To remove downloaded/generated local state:

```powershell
npm run clean:local
```

For a full clean-clone reset, including `node_modules`:

```powershell
npm run reset:local
```
