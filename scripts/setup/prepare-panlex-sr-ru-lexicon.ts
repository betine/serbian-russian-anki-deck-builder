import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseNonNegativeInteger, parsePositiveInteger, requireValue } from "../utils/args.ts";
import { cyrillicToLatin, normalizeWhitespace } from "../utils/serbian.ts";

type Options = {
  srpTsv: string;
  rusTsv: string;
  manualLexicon: string;
  harvestedLexicon: string;
  outDir: string;
  maxRussianTokensPerLemma: number;
  maxSourceLemmasPerLemma: number;
  maxPanlexIdsPerLemma: number;
  progressEvery: number;
};

type PanlexRow = {
  id: string;
  langvar: string;
  txt: string;
  txtDegr: string;
  meaning: string;
  langvarUid: string;
};

type LemmaAccumulator = {
  key: string;
  lemma: string;
  lemmaLatin: string;
  sourceLemmas: Set<string>;
  translationTokens: Map<string, number>;
  manual: {
    recordCount: number;
    sourceRefs: Set<string>;
    notes: Set<string>;
  };
  harvested: {
    recordCount: number;
    sourceRefs: Set<string>;
    cardIds: Set<string>;
    runRefs: Set<string>;
  };
  panlex: {
    meaningIds: Set<string>;
    srpExpressionIds: Set<string>;
    rusExpressionIds: Set<string>;
    srpLangvars: Set<string>;
    rusLangvars: Set<string>;
  };
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    srpTsv: string;
    rusTsv: string;
    manualLexicon: string;
    harvestedLexicon: string;
  };
  options: {
    maxRussianTokensPerLemma: number;
    maxSourceLemmasPerLemma: number;
    maxPanlexIdsPerLemma: number;
  };
  srpRowsRead: number;
  srpRowsIndexed: number;
  srpRowsSkipped: Record<string, number>;
  rusRowsRead: number;
  rusRowsMatched: number;
  rusRowsSkipped: Record<string, number>;
  manualRowsRead: number;
  manualRowsApplied: number;
  manualRowsSkipped: Record<string, number>;
  manualKeysAdded: number;
  manualKeysMerged: number;
  harvestedRowsRead: number;
  harvestedRowsApplied: number;
  harvestedRowsSkipped: Record<string, number>;
  harvestedKeysAdded: number;
  harvestedKeysMerged: number;
  meaningsIndexed: number;
  lemmaAccumulators: number;
  lemmasWritten: number;
  lemmasWithoutRussianTokens: number;
  srpLangvarCounts: Record<string, number>;
  rusLangvarCounts: Record<string, number>;
  outputFiles: {
    lexiconJsonl: string;
    reportJson: string;
  };
};

const PANLEX_SERBIAN_LATIN_FIXES: Record<string, string> = {
  "Ǉ": "LJ",
  "ǈ": "Lj",
  "ǉ": "lj",
  "Ǌ": "NJ",
  "ǋ": "Nj",
  "ǌ": "nj",
  "Ǆ": "DŽ",
  "ǅ": "Dž",
  "ǆ": "dž",
  Æ: "Ć",
  æ: "ć",
  È: "Č",
  è: "č",
  Ð: "Đ",
  ð: "đ",
};

const RUSSIAN_STOPWORDS = new Set([
  "а",
  "без",
  "бы",
  "в",
  "во",
  "вот",
  "все",
  "для",
  "до",
  "его",
  "ее",
  "если",
  "же",
  "за",
  "и",
  "или",
  "из",
  "к",
  "как",
  "ко",
  "ли",
  "на",
  "не",
  "ни",
  "но",
  "о",
  "об",
  "от",
  "по",
  "под",
  "при",
  "с",
  "со",
  "то",
  "у",
  "что",
  "это",
]);

type ManualLexiconRecord = {
  key?: string;
  sr?: string;
  lemma?: string;
  lemmaLatin?: string;
  translationTokens?: string[];
  sourceRefs?: string[];
  notes?: string;
  harvested?: {
    cardIds?: string[];
    runRefs?: string[];
  };
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      srpTsv: options.srpTsv,
      rusTsv: options.rusTsv,
      manualLexicon: options.manualLexicon,
      harvestedLexicon: options.harvestedLexicon,
    },
    options: {
      maxRussianTokensPerLemma: options.maxRussianTokensPerLemma,
      maxSourceLemmasPerLemma: options.maxSourceLemmasPerLemma,
      maxPanlexIdsPerLemma: options.maxPanlexIdsPerLemma,
    },
    srpRowsRead: 0,
    srpRowsIndexed: 0,
    srpRowsSkipped: {},
    rusRowsRead: 0,
    rusRowsMatched: 0,
    rusRowsSkipped: {},
    manualRowsRead: 0,
    manualRowsApplied: 0,
    manualRowsSkipped: {},
    manualKeysAdded: 0,
    manualKeysMerged: 0,
    harvestedRowsRead: 0,
    harvestedRowsApplied: 0,
    harvestedRowsSkipped: {},
    harvestedKeysAdded: 0,
    harvestedKeysMerged: 0,
    meaningsIndexed: 0,
    lemmaAccumulators: 0,
    lemmasWritten: 0,
    lemmasWithoutRussianTokens: 0,
    srpLangvarCounts: {},
    rusLangvarCounts: {},
    outputFiles: {
      lexiconJsonl: join(options.outDir, "sr-ru-lexicon.jsonl"),
      reportJson: join(options.outDir, "sr-ru-lexicon-report.json"),
    },
  };

  console.error("stage=load_serbian_panlex");
  const { accumulators, lemmaKeysByMeaning } = await loadSerbianPanlex(options, report);
  report.meaningsIndexed = lemmaKeysByMeaning.size;
  report.lemmaAccumulators = accumulators.size;

  console.error(`stage=load_russian_panlex meanings=${report.meaningsIndexed} lemmas=${report.lemmaAccumulators}`);
  await attachRussianPanlex(options, report, lemmaKeysByMeaning, accumulators);

  console.error("stage=apply_manual_lexicon");
  await applyManualLexicon(options, report, accumulators);

  console.error("stage=apply_harvested_lexicon");
  await applyHarvestedLexicon(options, report, accumulators);

  console.error("stage=write_lexicon");
  await writeLexicon(options, report, accumulators);

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`done lemmas_written=${report.lemmasWritten} report=${report.outputFiles.reportJson}`);
}

async function applyHarvestedLexicon(
  options: Options,
  report: Report,
  accumulators: Map<string, LemmaAccumulator>,
): Promise<void> {
  if (!options.harvestedLexicon || !existsSync(options.harvestedLexicon)) {
    bump(report.harvestedRowsSkipped, "harvested_file_missing");
    return;
  }

  for await (const line of readLines(options.harvestedLexicon)) {
    if (!line.trim()) {
      continue;
    }
    report.harvestedRowsRead += 1;

    let record: ManualLexiconRecord;
    try {
      record = JSON.parse(line) as ManualLexiconRecord;
    } catch {
      bump(report.harvestedRowsSkipped, "invalid_json");
      continue;
    }

    const key = normalizeSerbianLookup(record.key ?? record.sr ?? record.lemmaLatin ?? record.lemma ?? "");
    if (!key || !/^[a-zčćšžđ]+$/u.test(key)) {
      bump(report.harvestedRowsSkipped, "invalid_key");
      continue;
    }

    const tokens = (record.translationTokens ?? [])
      .flatMap((value) => extractRussianTokens(value))
      .filter(Boolean);
    if (tokens.length === 0) {
      bump(report.harvestedRowsSkipped, "missing_translation_tokens");
      continue;
    }

    const existed = accumulators.has(key);
    const lemma = normalizeSerbianDisplay(record.lemma ?? record.sr ?? record.key ?? key);
    const accumulator = getOrCreateAccumulator(accumulators, key, lemma);
    addBounded(accumulator.sourceLemmas, lemma, options.maxSourceLemmasPerLemma);
    for (const token of unique(tokens)) {
      incrementHarvestedToken(accumulator.translationTokens, token);
    }
    accumulator.harvested.recordCount += 1;
    accumulator.harvested.sourceRefs.add(options.harvestedLexicon);
    for (const ref of record.sourceRefs ?? []) {
      accumulator.harvested.sourceRefs.add(ref);
    }
    for (const cardId of record.harvested?.cardIds ?? []) {
      accumulator.harvested.cardIds.add(cardId);
    }
    for (const runRef of record.harvested?.runRefs ?? []) {
      accumulator.harvested.runRefs.add(runRef);
    }

    report.harvestedRowsApplied += 1;
    if (existed) {
      report.harvestedKeysMerged += 1;
    } else {
      report.harvestedKeysAdded += 1;
    }
  }
}

async function applyManualLexicon(
  options: Options,
  report: Report,
  accumulators: Map<string, LemmaAccumulator>,
): Promise<void> {
  if (!options.manualLexicon || !existsSync(options.manualLexicon)) {
    bump(report.manualRowsSkipped, "manual_file_missing");
    return;
  }

  for await (const line of readLines(options.manualLexicon)) {
    if (!line.trim()) {
      continue;
    }
    report.manualRowsRead += 1;

    let record: ManualLexiconRecord;
    try {
      record = JSON.parse(line) as ManualLexiconRecord;
    } catch {
      bump(report.manualRowsSkipped, "invalid_json");
      continue;
    }

    const key = normalizeSerbianLookup(record.key ?? record.sr ?? record.lemmaLatin ?? record.lemma ?? "");
    if (!key || !/^[a-zčćšžđ]+$/u.test(key)) {
      bump(report.manualRowsSkipped, "invalid_key");
      continue;
    }

    const tokens = (record.translationTokens ?? [])
      .flatMap((value) => extractRussianTokens(value))
      .filter(Boolean);
    if (tokens.length === 0) {
      bump(report.manualRowsSkipped, "missing_translation_tokens");
      continue;
    }

    const existed = accumulators.has(key);
    const lemma = normalizeSerbianDisplay(record.lemma ?? record.sr ?? record.key ?? key);
    const accumulator = getOrCreateAccumulator(accumulators, key, lemma);
    addBounded(accumulator.sourceLemmas, lemma, options.maxSourceLemmasPerLemma);
    for (const token of unique(tokens)) {
      incrementManualToken(accumulator.translationTokens, token);
    }
    accumulator.manual.recordCount += 1;
    accumulator.manual.sourceRefs.add(options.manualLexicon);
    for (const ref of record.sourceRefs ?? []) {
      accumulator.manual.sourceRefs.add(ref);
    }
    if (record.notes) {
      accumulator.manual.notes.add(record.notes);
    }

    report.manualRowsApplied += 1;
    if (existed) {
      report.manualKeysMerged += 1;
    } else {
      report.manualKeysAdded += 1;
    }
  }
}

async function loadSerbianPanlex(
  options: Options,
  report: Report,
): Promise<{
  accumulators: Map<string, LemmaAccumulator>;
  lemmaKeysByMeaning: Map<string, Set<string>>;
}> {
  const accumulators = new Map<string, LemmaAccumulator>();
  const lemmaKeysByMeaning = new Map<string, Set<string>>();

  for await (const row of readPanlexTsv(options.srpTsv)) {
    report.srpRowsRead += 1;
    bump(report.srpLangvarCounts, row.langvarUid || row.langvar);

    const normalized = normalizeSerbianLookup(row.txt);
    if (!normalized) {
      bump(report.srpRowsSkipped, "empty_key");
      continue;
    }
    if (!/^[a-zčćšžđ]+$/u.test(normalized)) {
      bump(report.srpRowsSkipped, "non_single_word");
      continue;
    }
    if (!row.meaning) {
      bump(report.srpRowsSkipped, "missing_meaning");
      continue;
    }

    const displayLemma = normalizeSerbianDisplay(row.txt);
    const accumulator = getOrCreateAccumulator(accumulators, normalized, displayLemma);
    addBounded(accumulator.sourceLemmas, displayLemma, options.maxSourceLemmasPerLemma);
    addBounded(accumulator.panlex.meaningIds, row.meaning, options.maxPanlexIdsPerLemma);
    addBounded(accumulator.panlex.srpExpressionIds, row.id, options.maxPanlexIdsPerLemma);
    addBounded(accumulator.panlex.srpLangvars, row.langvarUid || row.langvar, options.maxPanlexIdsPerLemma);

    const keys = lemmaKeysByMeaning.get(row.meaning) ?? new Set<string>();
    keys.add(normalized);
    lemmaKeysByMeaning.set(row.meaning, keys);
    report.srpRowsIndexed += 1;

    if (options.progressEvery > 0 && report.srpRowsRead % options.progressEvery === 0) {
      console.error(`stage=load_serbian_panlex rows=${report.srpRowsRead} lemmas=${accumulators.size}`);
    }
  }

  return { accumulators, lemmaKeysByMeaning };
}

async function attachRussianPanlex(
  options: Options,
  report: Report,
  lemmaKeysByMeaning: Map<string, Set<string>>,
  accumulators: Map<string, LemmaAccumulator>,
): Promise<void> {
  for await (const row of readPanlexTsv(options.rusTsv)) {
    report.rusRowsRead += 1;
    bump(report.rusLangvarCounts, row.langvarUid || row.langvar);

    const keys = lemmaKeysByMeaning.get(row.meaning);
    if (!keys) {
      continue;
    }

    const tokens = extractRussianTokens(row.txt);
    if (tokens.length === 0) {
      bump(report.rusRowsSkipped, "no_cyrillic_tokens");
      continue;
    }

    for (const key of keys) {
      const accumulator = accumulators.get(key);
      if (!accumulator) {
        continue;
      }
      for (const token of tokens) {
        incrementToken(accumulator.translationTokens, token);
      }
      addBounded(accumulator.panlex.rusExpressionIds, row.id, options.maxPanlexIdsPerLemma);
      addBounded(accumulator.panlex.rusLangvars, row.langvarUid || row.langvar, options.maxPanlexIdsPerLemma);
    }

    report.rusRowsMatched += 1;
    if (options.progressEvery > 0 && report.rusRowsRead % options.progressEvery === 0) {
      console.error(`stage=load_russian_panlex rows=${report.rusRowsRead} matched=${report.rusRowsMatched}`);
    }
  }
}

async function writeLexicon(
  options: Options,
  report: Report,
  accumulators: Map<string, LemmaAccumulator>,
): Promise<void> {
  const out = createWriteStream(report.outputFiles.lexiconJsonl, { encoding: "utf8" });
  try {
    for (const accumulator of [...accumulators.values()].sort((left, right) => left.key.localeCompare(right.key, "sr-Latn"))) {
      const translationTokens = [...accumulator.translationTokens.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "ru"))
        .slice(0, options.maxRussianTokensPerLemma)
        .map(([token]) => token);

      if (translationTokens.length === 0) {
        report.lemmasWithoutRussianTokens += 1;
        continue;
      }

      const record = {
        key: accumulator.key,
        lemma: accumulator.lemma,
        lemmaLatin: accumulator.lemmaLatin,
        sourceLemmas: [...accumulator.sourceLemmas],
        translationTokens,
        source: buildSourceName(accumulator),
        sourceRefs: buildSourceRefs(accumulator),
        confidence: {
          level: accumulator.manual.recordCount > 0
            ? "high"
            : accumulator.harvested.recordCount > 0 && accumulator.panlex.meaningIds.size === 0
              ? "low"
              : "medium",
        },
        manual: accumulator.manual.recordCount > 0
          ? {
              recordCount: accumulator.manual.recordCount,
              sourceRefs: [...accumulator.manual.sourceRefs],
              notes: [...accumulator.manual.notes],
            }
          : undefined,
        harvested: accumulator.harvested.recordCount > 0
          ? {
              recordCount: accumulator.harvested.recordCount,
              sourceRefs: [...accumulator.harvested.sourceRefs],
              cardIds: [...accumulator.harvested.cardIds].slice(0, 100),
              runRefs: [...accumulator.harvested.runRefs],
            }
          : undefined,
        panlex: {
          meaningIds: [...accumulator.panlex.meaningIds],
          srpExpressionIds: [...accumulator.panlex.srpExpressionIds],
          rusExpressionIds: [...accumulator.panlex.rusExpressionIds],
          srpLangvars: [...accumulator.panlex.srpLangvars],
          rusLangvars: [...accumulator.panlex.rusLangvars],
        },
      };
      out.write(`${JSON.stringify(record)}\n`);
      report.lemmasWritten += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function getOrCreateAccumulator(
  accumulators: Map<string, LemmaAccumulator>,
  key: string,
  lemma: string,
): LemmaAccumulator {
  const existing = accumulators.get(key);
  if (existing) {
    return existing;
  }

  const accumulator: LemmaAccumulator = {
    key,
    lemma,
    lemmaLatin: key,
    sourceLemmas: new Set(),
    translationTokens: new Map(),
    manual: {
      recordCount: 0,
      sourceRefs: new Set(),
      notes: new Set(),
    },
    harvested: {
      recordCount: 0,
      sourceRefs: new Set(),
      cardIds: new Set(),
      runRefs: new Set(),
    },
    panlex: {
      meaningIds: new Set(),
      srpExpressionIds: new Set(),
      rusExpressionIds: new Set(),
      srpLangvars: new Set(),
      rusLangvars: new Set(),
    },
  };
  accumulators.set(key, accumulator);
  return accumulator;
}

function buildSourceName(accumulator: LemmaAccumulator): string {
  const hasPanlex = accumulator.panlex.meaningIds.size > 0;
  const hasManual = accumulator.manual.recordCount > 0;
  const hasHarvested = accumulator.harvested.recordCount > 0;
  const sources: string[] = [];
  if (hasPanlex) {
    sources.push("panlex_hf_20240301");
  }
  if (hasManual) {
    sources.push("manual_project");
  }
  if (hasHarvested) {
    sources.push("llm_harvested");
  }
  return sources.join("+") || "unknown";
}

function buildSourceRefs(accumulator: LemmaAccumulator): string[] {
  const refs: string[] = [];
  if (accumulator.panlex.meaningIds.size > 0) {
    refs.push("cointegrated/panlex-meanings", "panlex-20240301");
  }
  refs.push(...accumulator.manual.sourceRefs);
  refs.push(...accumulator.harvested.sourceRefs);
  return unique(refs);
}

async function* readPanlexTsv(file: string): AsyncGenerator<PanlexRow> {
  let isFirstLine = true;
  for await (const line of readLines(file)) {
    if (isFirstLine) {
      isFirstLine = false;
      if (line.startsWith("id\tlangvar\ttxt\t")) {
        continue;
      }
    }

    const parts = line.split("\t");
    if (parts.length < 6) {
      continue;
    }

    yield {
      id: parts[0] ?? "",
      langvar: parts[1] ?? "",
      txt: parts[2] ?? "",
      txtDegr: parts[3] ?? "",
      meaning: parts[4] ?? "",
      langvarUid: parts[5] ?? "",
    };
  }
}

async function* readLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, { encoding: "utf8" });
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    yield line;
  }
}

function normalizeSerbianDisplay(value: string): string {
  return normalizeWhitespace(applySerbianLatinFixes(cyrillicToLatin(value))).toLocaleLowerCase("sr-Latn");
}

function normalizeSerbianLookup(value: string): string {
  return stripSerbianStressMarks(normalizeSerbianDisplay(value))
    .replace(/[^a-zčćšžđ]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

function applySerbianLatinFixes(value: string): string {
  return [...value].map((char) => PANLEX_SERBIAN_LATIN_FIXES[char] ?? char).join("");
}

function extractRussianTokens(value: string): string[] {
  const normalized = value
    .normalize("NFC")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е");
  const plain = stripRussianStressMarks(normalized);
  return unique([...plain.matchAll(/[а-я]+(?:-[а-я]+)?/gu)]
    .map((match) => normalizeRussianToken(match[0]))
    .filter(Boolean));
}

function normalizeRussianToken(value: string): string {
  const normalized = value
    .normalize("NFC")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е")
    .replace(/^[^а-я]+|[^а-я]+$/gu, "");
  if (normalized.length < 2 || normalized.length > 28) {
    return "";
  }
  if (RUSSIAN_STOPWORDS.has(normalized)) {
    return "";
  }
  return normalized;
}

function stripSerbianStressMarks(value: string): string {
  return stripStressMarksAfterBase(value, new Set(["a", "e", "i", "o", "u", "r"]));
}

function stripRussianStressMarks(value: string): string {
  return stripStressMarksAfterBase(value, new Set(["а", "е", "и", "о", "у", "ы", "э", "ю", "я"]));
}

function stripStressMarksAfterBase(value: string, accentableBaseLetters: Set<string>): string {
  let result = "";
  let previousBase = "";
  for (const char of value.normalize("NFD")) {
    if (/^\p{M}$/u.test(char)) {
      if ((char === "\u0300" || char === "\u0301" || char === "\u0304" || char === "\u030f") && accentableBaseLetters.has(previousBase)) {
        continue;
      }
      result += char;
      continue;
    }
    result += char;
    previousBase = char.toLocaleLowerCase();
  }
  return result.normalize("NFC");
}

function incrementToken(tokens: Map<string, number>, token: string): void {
  tokens.set(token, (tokens.get(token) ?? 0) + 1);
}

function incrementManualToken(tokens: Map<string, number>, token: string): void {
  tokens.set(token, (tokens.get(token) ?? 0) + 1_000_000);
}

function incrementHarvestedToken(tokens: Map<string, number>, token: string): void {
  tokens.set(token, (tokens.get(token) ?? 0) + 1_000);
}

function addBounded<T>(set: Set<T>, value: T, maxItems: number): void {
  if (!value || set.size >= maxItems) {
    return;
  }
  set.add(value);
}

function bump(counts: Record<string, number>, key: string): void {
  const normalized = key || "unknown";
  counts[normalized] = (counts[normalized] ?? 0) + 1;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    srpTsv: "raw/dictionaries/panlex/data/srp.tsv",
    rusTsv: "raw/dictionaries/panlex/data/rus.tsv",
    manualLexicon: "data/dictionaries/sr-ru-lexicon.manual.jsonl",
    harvestedLexicon: "data/dictionaries/sr-ru-lexicon.harvested.jsonl",
    outDir: "data/dictionaries",
    maxRussianTokensPerLemma: 80,
    maxSourceLemmasPerLemma: 12,
    maxPanlexIdsPerLemma: 40,
    progressEvery: 500000,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = args[i + 1];
    switch (arg) {
      case "--srp-tsv":
        options.srpTsv = requireValue(arg, next);
        i += 1;
        break;
      case "--rus-tsv":
        options.rusTsv = requireValue(arg, next);
        i += 1;
        break;
      case "--manual-lexicon":
        options.manualLexicon = requireValue(arg, next);
        i += 1;
        break;
      case "--harvested-lexicon":
        options.harvestedLexicon = requireValue(arg, next);
        i += 1;
        break;
      case "--out-dir":
        options.outDir = requireValue(arg, next);
        i += 1;
        break;
      case "--max-russian-tokens-per-lemma":
        options.maxRussianTokensPerLemma = parsePositiveInteger(requireValue(arg, next), arg);
        i += 1;
        break;
      case "--max-source-lemmas-per-lemma":
        options.maxSourceLemmasPerLemma = parsePositiveInteger(requireValue(arg, next), arg);
        i += 1;
        break;
      case "--max-panlex-ids-per-lemma":
        options.maxPanlexIdsPerLemma = parsePositiveInteger(requireValue(arg, next), arg);
        i += 1;
        break;
      case "--progress-every":
        options.progressEvery = parseNonNegativeInteger(requireValue(arg, next), arg);
        i += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/setup/prepare-panlex-sr-ru-lexicon.ts [options]

Options:
  --srp-tsv <file>                       Serbian PanLex TSV. Default: raw/dictionaries/panlex/data/srp.tsv.
  --rus-tsv <file>                       Russian PanLex TSV. Default: raw/dictionaries/panlex/data/rus.tsv.
  --manual-lexicon <file>                Project-owned manual sr-ru overrides. Default: data/dictionaries/sr-ru-lexicon.manual.jsonl.
  --harvested-lexicon <file>             Low-trust LLM-card harvested sr-ru overrides. Default: data/dictionaries/sr-ru-lexicon.harvested.jsonl.
  --out-dir <dir>                        Output directory. Default: data/dictionaries.
  --max-russian-tokens-per-lemma <n>     Translation token cap per Serbian key. Default: 80.
  --max-source-lemmas-per-lemma <n>      Serbian source expression cap per key. Default: 12.
  --max-panlex-ids-per-lemma <n>         PanLex metadata ID cap per key. Default: 40.
  --progress-every <n>                   Log progress every n TSV rows. 0 disables progress logs.

Output:
  data/dictionaries/sr-ru-lexicon.jsonl
  data/dictionaries/sr-ru-lexicon-report.json`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
