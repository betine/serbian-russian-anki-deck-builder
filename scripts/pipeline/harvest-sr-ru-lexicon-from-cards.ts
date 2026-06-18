import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { parseNonNegativeInt, parsePositiveInt as parsePositiveInteger, requireValue } from "../utils/args.ts";
import { cyrillicToLatin, normalizeWhitespace } from "../utils/serbian.ts";

type Options = {
  cards: string;
  outDir: string;
  harvestedLexicon: string;
  maxTokensPerCard: number;
  dryRun: boolean;
  progressEvery: number;
};

type CardRecord = {
  key?: unknown;
  cardId?: unknown;
  status?: unknown;
  partOfSpeech?: unknown;
  lemma?: {
    latin?: unknown;
    cyrillic?: unknown;
    normalized?: unknown;
  };
  front?: {
    headword?: unknown;
  };
  back?: {
    meaningRu?: unknown;
  };
  fields?: {
    translationRu?: unknown;
  };
};

type HarvestedLexiconRecord = {
  key: string;
  lemma: string;
  lemmaLatin: string;
  translationTokens: string[];
  source: "llm_card_generation";
  sourceRefs: string[];
  confidence: {
    level: "low";
  };
  harvested: {
    cardCount: number;
    cardIds: string[];
    runRefs: string[];
    updatedAt: string;
  };
};

type HarvestAccumulator = {
  key: string;
  lemma: string;
  lemmaLatin: string;
  translationTokens: Set<string>;
  sourceRefs: Set<string>;
  cardIds: Set<string>;
  runRefs: Set<string>;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
    existingHarvestedLexicon: string;
  };
  options: {
    maxTokensPerCard: number;
    dryRun: boolean;
  };
  cardsRead: number;
  cardsConsidered: number;
  cardsSkipped: Record<string, number>;
  existingHarvestedRowsRead: number;
  harvestedRowsFound: number;
  harvestedRowsWritten: number;
  globalRowsWritten: number;
  tokensAdded: number;
  outputFiles: {
    harvestedCandidatesJsonl: string;
    harvestReportJson: string;
    harvestedLexiconJsonl: string;
  };
};

const VALID_CARD_STATUSES = new Set(["corrected", "ready_for_validation", "validated", "accented", "exported"]);

const RUSSIAN_STOPWORDS = new Set([
  "а",
  "без",
  "бы",
  "в",
  "во",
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

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.outDir, { recursive: true });
  await mkdir(dirname(options.harvestedLexicon), { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
      existingHarvestedLexicon: options.harvestedLexicon,
    },
    options: {
      maxTokensPerCard: options.maxTokensPerCard,
      dryRun: options.dryRun,
    },
    cardsRead: 0,
    cardsConsidered: 0,
    cardsSkipped: {},
    existingHarvestedRowsRead: 0,
    harvestedRowsFound: 0,
    harvestedRowsWritten: 0,
    globalRowsWritten: 0,
    tokensAdded: 0,
    outputFiles: {
      harvestedCandidatesJsonl: join(options.outDir, "harvested-lexicon-candidates.jsonl"),
      harvestReportJson: join(options.outDir, "harvest-lexicon-report.json"),
      harvestedLexiconJsonl: options.harvestedLexicon,
    },
  };

  const existing = await loadExistingHarvested(options.harvestedLexicon, report);
  const harvested = await harvestFromCards(options, report);

  await writeHarvested(report.outputFiles.harvestedCandidatesJsonl, harvested.values(), report, false);

  if (!options.dryRun) {
    const merged = mergeHarvested(existing, harvested, report);
    await writeHarvested(options.harvestedLexicon, merged.values(), report, true);
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.harvestReportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(
    `harvested rows=${report.harvestedRowsWritten} tokens_added=${report.tokensAdded} ` +
    `global=${options.dryRun ? "dry-run" : report.globalRowsWritten}`,
  );
}

async function harvestFromCards(
  options: Options,
  report: Report,
): Promise<Map<string, HarvestAccumulator>> {
  const harvested = new Map<string, HarvestAccumulator>();
  const runRef = inferRunRef(options.cards);

  for await (const line of readLines(options.cards)) {
    if (!line.trim()) {
      continue;
    }
    report.cardsRead += 1;
    if (options.progressEvery > 0 && report.cardsRead % options.progressEvery === 0) {
      console.error(`cards_read=${report.cardsRead} harvested=${harvested.size}`);
    }

    let card: CardRecord;
    try {
      card = JSON.parse(line) as CardRecord;
    } catch {
      bump(report.cardsSkipped, "invalid_json");
      continue;
    }

    const status = asString(card.status);
    if (!VALID_CARD_STATUSES.has(status)) {
      bump(report.cardsSkipped, "unsupported_status");
      continue;
    }

    const key = normalizeSerbianLookup(
      String(card.key ?? "").split("|")[0] ||
      asString(card.lemma?.normalized) ||
      asString(card.lemma?.latin) ||
      asString(card.front?.headword),
    );
    if (!key || !/^[a-zčćšžđ]+$/u.test(key)) {
      bump(report.cardsSkipped, "invalid_key");
      continue;
    }

    const tokens = unique([
      ...extractRussianTokens(asString(card.back?.meaningRu)),
      ...extractRussianTokens(asString(card.fields?.translationRu)),
    ]).slice(0, options.maxTokensPerCard);
    if (tokens.length === 0) {
      bump(report.cardsSkipped, "missing_translation_tokens");
      continue;
    }

    const lemma = normalizeSerbianDisplay(
      asString(card.lemma?.latin) ||
      asString(card.front?.headword) ||
      key,
    );
    const accumulator = getOrCreateAccumulator(harvested, key, lemma);
    for (const token of tokens) {
      accumulator.translationTokens.add(token);
    }
    accumulator.sourceRefs.add(options.cards);
    accumulator.runRefs.add(runRef);
    const cardId = asString(card.cardId) || key;
    accumulator.cardIds.add(cardId);
    report.cardsConsidered += 1;
  }

  return harvested;
}

async function loadExistingHarvested(
  file: string,
  report: Report,
): Promise<Map<string, HarvestAccumulator>> {
  const records = new Map<string, HarvestAccumulator>();
  if (!existsSync(file)) {
    return records;
  }

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    report.existingHarvestedRowsRead += 1;
    const record = JSON.parse(line) as Partial<HarvestedLexiconRecord>;
    const key = normalizeSerbianLookup(record.key ?? "");
    if (!key) {
      continue;
    }

    const accumulator = getOrCreateAccumulator(records, key, record.lemma ?? key);
    for (const token of record.translationTokens ?? []) {
      const normalizedTokens = extractRussianTokens(token);
      for (const normalizedToken of normalizedTokens) {
        accumulator.translationTokens.add(normalizedToken);
      }
    }
    for (const ref of record.sourceRefs ?? []) {
      accumulator.sourceRefs.add(ref);
    }
    for (const cardId of record.harvested?.cardIds ?? []) {
      accumulator.cardIds.add(cardId);
    }
    for (const runRef of record.harvested?.runRefs ?? []) {
      accumulator.runRefs.add(runRef);
    }
  }

  return records;
}

function mergeHarvested(
  existing: Map<string, HarvestAccumulator>,
  harvested: Map<string, HarvestAccumulator>,
  report: Report,
): Map<string, HarvestAccumulator> {
  for (const [key, incoming] of harvested) {
    const target = getOrCreateAccumulator(existing, key, incoming.lemma);
    const before = target.translationTokens.size;
    for (const token of incoming.translationTokens) {
      target.translationTokens.add(token);
    }
    for (const ref of incoming.sourceRefs) {
      target.sourceRefs.add(ref);
    }
    for (const cardId of incoming.cardIds) {
      target.cardIds.add(cardId);
    }
    for (const runRef of incoming.runRefs) {
      target.runRefs.add(runRef);
    }
    report.tokensAdded += target.translationTokens.size - before;
  }
  return existing;
}

async function writeHarvested(
  file: string,
  accumulators: Iterable<HarvestAccumulator>,
  report: Report,
  global: boolean,
): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8" });
  try {
    for (const accumulator of [...accumulators].sort((left, right) => left.key.localeCompare(right.key, "sr-Latn"))) {
      const record: HarvestedLexiconRecord = {
        key: accumulator.key,
        lemma: accumulator.lemma,
        lemmaLatin: accumulator.lemmaLatin,
        translationTokens: [...accumulator.translationTokens].sort((left, right) => left.localeCompare(right, "ru")),
        source: "llm_card_generation",
        sourceRefs: [...accumulator.sourceRefs].sort(),
        confidence: {
          level: "low",
        },
        harvested: {
          cardCount: accumulator.cardIds.size,
          cardIds: [...accumulator.cardIds].sort().slice(0, 100),
          runRefs: [...accumulator.runRefs].sort(),
          updatedAt: new Date().toISOString(),
        },
      };
      out.write(`${JSON.stringify(record)}\n`);
      if (global) {
        report.globalRowsWritten += 1;
      } else {
        report.harvestedRowsWritten += 1;
      }
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  if (!global) {
    report.harvestedRowsFound = report.harvestedRowsWritten;
  }
}

function getOrCreateAccumulator(
  records: Map<string, HarvestAccumulator>,
  key: string,
  lemma: string,
): HarvestAccumulator {
  const existing = records.get(key);
  if (existing) {
    return existing;
  }

  const accumulator: HarvestAccumulator = {
    key,
    lemma,
    lemmaLatin: key,
    translationTokens: new Set(),
    sourceRefs: new Set(),
    cardIds: new Set(),
    runRefs: new Set(),
  };
  records.set(key, accumulator);
  return accumulator;
}

function inferRunRef(cardsPath: string): string {
  const normalized = normalize(cardsPath).replace(/\\/g, "/");
  const match = normalized.match(/(^|\/)runs\/([^/]+)/u);
  if (match?.[2]) {
    return `runs/${match[2]}`;
  }
  return dirname(cardsPath);
}

async function* readLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, { encoding: "utf8" });
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    yield line;
  }
}

function normalizeSerbianDisplay(value: string): string {
  return normalizeWhitespace(cyrillicToLatin(value)).toLocaleLowerCase("sr-Latn");
}

function normalizeSerbianLookup(value: string): string {
  return stripSerbianStressMarks(normalizeSerbianDisplay(value))
    .replace(/[^a-zčćšžđ]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

function extractRussianTokens(value: string): string[] {
  const normalized = value
    .normalize("NFC")
    .toLocaleLowerCase("ru")
    .replace(/\([^)]*\)/gu, " ")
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

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function parseArgs(args: string[]): Options {
  const partial: Partial<Options> = {
    harvestedLexicon: "data/dictionaries/sr-ru-lexicon.harvested.jsonl",
    maxTokensPerCard: 8,
    dryRun: false,
    progressEvery: 10000,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = args[i + 1];
    switch (arg) {
      case "--cards":
        partial.cards = requireValue(arg, next);
        i += 1;
        break;
      case "--out-dir":
        partial.outDir = requireValue(arg, next);
        i += 1;
        break;
      case "--harvested-lexicon":
        partial.harvestedLexicon = requireValue(arg, next);
        i += 1;
        break;
      case "--max-tokens-per-card":
        partial.maxTokensPerCard = parsePositiveInteger(requireValue(arg, next), arg);
        i += 1;
        break;
      case "--progress-every":
        partial.progressEvery = parseNonNegativeInt(requireValue(arg, next), arg);
        i += 1;
        break;
      case "--dry-run":
        partial.dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!partial.cards) {
    throw new Error("--cards is required");
  }

  return {
    cards: partial.cards,
    outDir: partial.outDir ?? inferDefaultOutDir(partial.cards),
    harvestedLexicon: partial.harvestedLexicon ?? "data/dictionaries/sr-ru-lexicon.harvested.jsonl",
    maxTokensPerCard: partial.maxTokensPerCard ?? 8,
    dryRun: partial.dryRun ?? false,
    progressEvery: partial.progressEvery ?? 10000,
  };
}

function inferDefaultOutDir(cardsPath: string): string {
  const cardsDir = dirname(cardsPath);
  const parent = dirname(cardsDir);
  if (parent && parent !== "." && parent !== cardsDir) {
    return join(parent, "10-harvest-lexicon");
  }
  return "10-harvest-lexicon";
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/harvest-sr-ru-lexicon-from-cards.ts --cards <accented-cards.jsonl> [options]

Options:
  --cards <file>                  Input 09-accents/accented-cards.jsonl or corrected cards JSONL.
  --out-dir <dir>                 Step output directory. Default: sibling 10-harvest-lexicon.
  --harvested-lexicon <file>      Global harvested lexicon JSONL. Default: data/dictionaries/sr-ru-lexicon.harvested.jsonl.
  --max-tokens-per-card <n>       Max Russian headword translation tokens harvested per card. Default: 8.
  --dry-run                       Write per-run candidates/report only; do not update global harvested lexicon.
  --progress-every <n>            Log progress every n cards. Default: 10000.

Output:
  <out-dir>/harvested-lexicon-candidates.jsonl
  <out-dir>/harvest-lexicon-report.json
  data/dictionaries/sr-ru-lexicon.harvested.jsonl unless --dry-run`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
