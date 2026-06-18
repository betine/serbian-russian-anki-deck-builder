import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { isPlainObject } from "../utils/object.ts";
import { cyrillicToLatin } from "../utils/serbian.ts";

type Options = {
  cards?: string;
  wiktionary: string;
  cache: string;
  overrides: string;
  outDir?: string;
  progressEvery: number;
};

type AccentStatus = "found" | "missing";

type AccentEntry = {
  status: AccentStatus;
  accentedLatin: string;
  source: string;
  variants: string[];
  updatedAt: string;
  note?: string;
};

type AccentCache = {
  schemaVersion: "sr-ankii-accent-cache-v1";
  updatedAt: string;
  entries: Record<string, AccentEntry>;
};

type AccentReport = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
    wiktionary: string;
    cache: string;
    overrides: string;
  };
  cardsRead: number;
  cardsWritten: number;
  statusCounts: Record<AccentStatus, number>;
  sourceCounts: Record<string, number>;
  outputFiles: {
    accentedCardsJsonl: string;
    accentsReportJson: string;
    missingAccentsJsonl: string;
    cache: string;
  };
};

type WiktionaryRecord = {
  key?: unknown;
  lemma?: unknown;
  aliases?: unknown;
};

type CardRecord = {
  key?: unknown;
  lemma?: {
    latin?: unknown;
    cyrillic?: unknown;
    accentedLatin?: unknown;
    normalized?: unknown;
  };
  front?: {
    accentedHeadword?: unknown;
  };
  status?: unknown;
  warnings?: unknown;
  sources?: unknown;
};

const STRESS_MARKS = new Set(["\u0300", "\u0301", "\u0304", "\u0306", "\u030f", "\u0311"]);
const ACCENTABLE_BASES = new Set(["a", "e", "i", "o", "u", "r", "A", "E", "I", "O", "U", "R", "а", "е", "и", "о", "у", "р", "А", "Е", "И", "О", "У", "Р"]);
const CYRILLIC_RE = /[а-яђјљњћџшжчцфхрпнмлкјигедбвзсћђуњљџ]/iu;

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.cards) {
    throw new Error("--cards is required");
  }

  const outDir = options.outDir ?? inferOutDir(options.cards);
  await mkdir(outDir, { recursive: true });
  await mkdir(dirname(options.cache), { recursive: true });

  const report: AccentReport = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
      wiktionary: options.wiktionary,
      cache: options.cache,
      overrides: options.overrides,
    },
    cardsRead: 0,
    cardsWritten: 0,
    statusCounts: {
      found: 0,
      missing: 0,
    },
    sourceCounts: {},
    outputFiles: {
      accentedCardsJsonl: join(outDir, "accented-cards.jsonl"),
      accentsReportJson: join(outDir, "accents-report.json"),
      missingAccentsJsonl: join(outDir, "missing-accents.jsonl"),
      cache: options.cache,
    },
  };

  const cache = await loadCache(options.cache);
  const overrides = await loadOverrides(options.overrides);
  const wiktionary = await loadWiktionaryAccentIndex(options.wiktionary);

  const cardsOut = createWriteStream(report.outputFiles.accentedCardsJsonl, { encoding: "utf8" });
  const missingOut = createWriteStream(report.outputFiles.missingAccentsJsonl, { encoding: "utf8" });

  try {
    for await (const line of readLines(options.cards)) {
      if (!line.trim()) {
        continue;
      }

      report.cardsRead += 1;
      if (options.progressEvery > 0 && report.cardsRead % options.progressEvery === 0) {
        console.error(`accent cards=${report.cardsRead}`);
      }

      const card = JSON.parse(line) as CardRecord;
      const key = requireString(card.key, "card.key");
      const lookup = resolveAccent(key, card, overrides, cache.entries, wiktionary);
      cache.entries[key] = lookup;
      report.statusCounts[lookup.status] += 1;
      report.sourceCounts[lookup.source] = (report.sourceCounts[lookup.source] ?? 0) + 1;

      const accentedCard = applyAccent(card, lookup);
      await writeJsonLine(cardsOut, accentedCard);
      report.cardsWritten += 1;

      if (lookup.status === "missing") {
        await writeJsonLine(missingOut, {
          key,
          lemmaLatin: getLemmaLatin(card),
          source: lookup.source,
          status: lookup.status,
        });
      }
    }
  } finally {
    cardsOut.end();
    missingOut.end();
    await Promise.all([once(cardsOut, "finish"), once(missingOut, "finish")]);
  }

  cache.updatedAt = new Date().toISOString();
  report.finishedAt = cache.updatedAt;
  await writeFile(options.cache, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  await writeFile(report.outputFiles.accentsReportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `accented ${report.cardsWritten} cards; found=${report.statusCounts.found} ` +
      `missing=${report.statusCounts.missing} out=${outDir}`,
  );
}

function resolveAccent(
  key: string,
  card: CardRecord,
  overrides: Map<string, AccentEntry>,
  cache: Record<string, AccentEntry>,
  wiktionary: Map<string, AccentEntry>,
): AccentEntry {
  const cached = cache[key];
  if (overrides.has(key)) {
    return withUpdatedAt(overrides.get(key)!);
  }
  if (cached?.status === "found" && hasStressAccent(cached.accentedLatin)) {
    return withUpdatedAt({ ...cached, source: cached.source || "cache" });
  }
  if (wiktionary.has(key)) {
    return withUpdatedAt(wiktionary.get(key)!);
  }
  if (cached?.status === "missing") {
    return withUpdatedAt(cached);
  }

  return {
    status: "missing",
    accentedLatin: "",
    source: "missing",
    variants: [],
    updatedAt: new Date().toISOString(),
    note: `No local accent found for ${getLemmaLatin(card) ?? key}`,
  };
}

function applyAccent(card: CardRecord, accent: AccentEntry): Record<string, unknown> {
  const warnings = Array.isArray(card.warnings) ? card.warnings.filter((warning) => typeof warning === "string") : [];
  const sources = Array.isArray(card.sources) ? card.sources.filter((source) => typeof source === "string") : [];
  const accentedLatin = accent.status === "found" ? accent.accentedLatin : "";

  return {
    ...card,
    status: "accented",
    lemma: {
      ...(isPlainObject(card.lemma) ? card.lemma : {}),
      accentedLatin,
    },
    front: {
      ...(isPlainObject(card.front) ? card.front : {}),
      accentedHeadword: accentedLatin,
    },
    accent: {
      status: accent.status,
      accentedLatin,
      source: accent.source,
      variants: accent.variants,
      note: accent.note ?? "",
    },
    sources: unique([
      ...sources,
      accent.status === "found" ? `accent:${accent.source}` : "accent:missing",
    ]),
    warnings: unique([
      ...warnings,
      ...(accent.status === "missing" ? ["accent_missing"] : []),
    ]),
  };
}

async function loadWiktionaryAccentIndex(file: string): Promise<Map<string, AccentEntry>> {
  const index = new Map<string, AccentEntry>();
  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }

    const record = JSON.parse(line) as WiktionaryRecord;
    const key = asString(record.key);
    if (!key) {
      continue;
    }

    const variants = extractAccentVariants(record);
    if (variants.length === 0) {
      continue;
    }

    const lemma = key.split("|")[0] ?? "";
    const selected = selectBestVariant(lemma, variants);
    if (!selected) {
      continue;
    }

    index.set(key, {
      status: "found",
      accentedLatin: selected,
      source: "srwiktionary_local",
      variants,
      updatedAt: new Date().toISOString(),
    });
  }
  return index;
}

function extractAccentVariants(record: WiktionaryRecord): string[] {
  const rawValues = [
    asString(record.lemma),
    ...(Array.isArray(record.aliases) ? record.aliases.map(asString) : []),
  ].filter((value): value is string => Boolean(value));

  const variants = rawValues
    .filter(hasStressAccent)
    .map(toLatinPreserveAccents)
    .map((value) => value.normalize("NFC"))
    .filter((value) => value.length > 0);

  return unique(variants);
}

function selectBestVariant(lemma: string, variants: string[]): string | null {
  const normalizedLemma = normalizeLookup(lemma);
  const exact = variants.filter((variant) => normalizeLookup(variant) === normalizedLemma);
  const pool = exact.length > 0 ? exact : variants;
  return pool.sort((left, right) => scoreVariant(right) - scoreVariant(left) || left.length - right.length || left.localeCompare(right))[0] ?? null;
}

function scoreVariant(value: string): number {
  let score = 0;
  if (!CYRILLIC_RE.test(value)) {
    score += 10;
  }
  if (hasStressAccent(value)) {
    score += 5;
  }
  if (!/\s/u.test(value)) {
    score += 1;
  }
  return score;
}

async function loadOverrides(file: string): Promise<Map<string, AccentEntry>> {
  const overrides = new Map<string, AccentEntry>();
  if (!existsSync(file)) {
    return overrides;
  }

  for await (const line of readLines(file)) {
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }
    const record = JSON.parse(line) as { key?: unknown; accentedLatin?: unknown; note?: unknown };
    const key = asString(record.key);
    const accentedLatin = asString(record.accentedLatin);
    if (!key || !accentedLatin) {
      continue;
    }
    overrides.set(key, {
      status: "found",
      accentedLatin,
      source: "manual_override",
      variants: [accentedLatin],
      updatedAt: new Date().toISOString(),
      note: asString(record.note) ?? undefined,
    });
  }

  return overrides;
}

async function loadCache(file: string): Promise<AccentCache> {
  if (!existsSync(file)) {
    return {
      schemaVersion: "sr-ankii-accent-cache-v1",
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }

  const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<AccentCache>;
  return {
    schemaVersion: "sr-ankii-accent-cache-v1",
    updatedAt: parsed.updatedAt ?? new Date().toISOString(),
    entries: isPlainObject(parsed.entries) ? parsed.entries as Record<string, AccentEntry> : {},
  };
}

function hasStressAccent(value: string): boolean {
  let previousBase = "";
  for (const char of value.normalize("NFD")) {
    if (STRESS_MARKS.has(char) && ACCENTABLE_BASES.has(previousBase)) {
      return true;
    }
    if (!isCombiningMark(char)) {
      previousBase = char;
    }
  }
  return false;
}

function normalizeLookup(value: string): string {
  return stripStressAccents(toLatinPreserveAccents(value)).toLocaleLowerCase("sr-Latn");
}

function stripStressAccents(value: string): string {
  let result = "";
  let previousBase = "";
  for (const char of value.normalize("NFD")) {
    if (STRESS_MARKS.has(char) && ACCENTABLE_BASES.has(previousBase)) {
      continue;
    }
    result += char;
    if (!isCombiningMark(char)) {
      previousBase = char;
    }
  }
  return result.normalize("NFC");
}

function isCombiningMark(value: string): boolean {
  return /^\p{Mark}$/u.test(value);
}

function toLatinPreserveAccents(value: string): string {
  return cyrillicToLatin(value.normalize("NFD")).normalize("NFC");
}

function withUpdatedAt(entry: AccentEntry): AccentEntry {
  return {
    ...entry,
    updatedAt: new Date().toISOString(),
  };
}

function getLemmaLatin(card: CardRecord): string | null {
  return asString(card.lemma?.latin);
}

function requireString(value: unknown, path: string): string {
  const stringValue = asString(value);
  if (!stringValue) {
    throw new Error(`${path} is required`);
  }
  return stringValue;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function inferOutDir(cards: string): string {
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "08-correction" || parentName === "07-correction") {
    return join(dirname(parent), "09-accents");
  }
  return join(parent, "09-accents");
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    wiktionary: "data/wiktionary-sr/lemmas.merged.jsonl",
    cache: "data/caches/accents.json",
    overrides: "data/accent-index/accent-overrides.manual.jsonl",
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--cards") {
      options.cards = requireValue(arg, next);
      index += 1;
    } else if (arg === "--wiktionary") {
      options.wiktionary = requireValue(arg, next);
      index += 1;
    } else if (arg === "--cache") {
      options.cache = requireValue(arg, next);
      index += 1;
    } else if (arg === "--overrides") {
      options.overrides = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/add-accents.ts --cards <corrected-cards.jsonl> [options]

Options:
  --cards <file>          Input 08-correction/corrected-cards.jsonl.
  --wiktionary <file>     Local Wiktionary lemma index. Default: data/wiktionary-sr/lemmas.merged.jsonl.
  --cache <file>          Local accent cache JSON. Default: data/caches/accents.json.
  --overrides <file>      Optional manual overrides JSONL. Default: data/accent-index/accent-overrides.manual.jsonl.
  --out-dir <dir>         Output directory. Default: sibling 09-accents.
  --progress-every <n>    Log progress every n rows. Default: 10000.

Outputs:
  <out-dir>/accented-cards.jsonl
  <out-dir>/accents-report.json
  <out-dir>/missing-accents.jsonl

Rule:
  Missing accents are non-blocking. Cards keep empty accented fields and get accent_missing warning.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`add-accents failed: ${message}`);
  process.exitCode = 1;
});
