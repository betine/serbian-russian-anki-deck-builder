import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { writeJsonLine } from "../utils/jsonl.ts";
import { normalizeRussian, russianToLatin } from "../utils/russian.ts";

type Options = {
  ruwiktionaryTitles: string;
  frequencyList?: string;
  outDir: string;
  minLength: number;
  maxLength: number;
  maxRows?: number;
  includeCapitalized: boolean;
  useFrequencyFilter: boolean;
  progressEvery: number;
};

type RussianLemmaRecord = {
  lemma: string;
  normalizedLemma: string;
  latin: string;
  source: "ruwiktionary_titles";
  sourceLine: number;
  quality: {
    level: "fallback";
  };
};

type RussianFormRecord = {
  form: string;
  normalizedForm: string;
  lemma: string;
  normalizedLemma: string;
  relation: "title";
  source: "ruwiktionary_titles";
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    ruwiktionaryTitles: string;
    frequencyList?: string;
  };
  sourceLimitations: string[];
  options: {
    minLength: number;
    maxLength: number;
    maxRows?: number;
    includeCapitalized: boolean;
    useFrequencyFilter: boolean;
  };
  frequencyWordsRead: number;
  frequencyKeys: number;
  rowsRead: number;
  rowsSkippedHeader: number;
  rowsSkippedNonCyrillic: number;
  rowsSkippedMultiword: number;
  rowsSkippedLength: number;
  rowsSkippedCapitalized: number;
  rowsSkippedFrequencyFilter: number;
  duplicates: number;
  writtenLemmas: number;
  outputFiles: {
    ruLemmasJsonl: string;
    ruFormToLemmaJsonl: string;
    reportJson: string;
  };
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.outDir, { recursive: true });
  const frequencyAllowlist = options.useFrequencyFilter ? await loadFrequencyAllowlist(options.frequencyList) : null;

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      ruwiktionaryTitles: options.ruwiktionaryTitles,
      frequencyList: options.frequencyList,
    },
    sourceLimitations: [
      "Derived from Russian Wiktionary page titles, not from a morphological dictionary.",
      "No POS or paradigm data is available in this fallback source.",
      "When frequency filtering is enabled, Russian Wiktionary titles are limited by a Russian frequency word-form allowlist plus light stems.",
    ],
    options: {
      minLength: options.minLength,
      maxLength: options.maxLength,
      maxRows: options.maxRows,
      includeCapitalized: options.includeCapitalized,
      useFrequencyFilter: options.useFrequencyFilter,
    },
    frequencyWordsRead: frequencyAllowlist?.wordsRead ?? 0,
    frequencyKeys: frequencyAllowlist?.keys.size ?? 0,
    rowsRead: 0,
    rowsSkippedHeader: 0,
    rowsSkippedNonCyrillic: 0,
    rowsSkippedMultiword: 0,
    rowsSkippedLength: 0,
    rowsSkippedCapitalized: 0,
    rowsSkippedFrequencyFilter: 0,
    duplicates: 0,
    writtenLemmas: 0,
    outputFiles: {
      ruLemmasJsonl: join(options.outDir, "ru-lemmas.jsonl"),
      ruFormToLemmaJsonl: join(options.outDir, "ru-form-to-lemma.jsonl"),
      reportJson: join(options.outDir, "ru-lexicon-report.json"),
    },
  };

  const seen = new Set<string>();
  const lemmasOut = createWriteStream(report.outputFiles.ruLemmasJsonl, { encoding: "utf8" });
  const formsOut = createWriteStream(report.outputFiles.ruFormToLemmaJsonl, { encoding: "utf8" });

  try {
    for await (const line of readGzipLines(options.ruwiktionaryTitles)) {
      report.rowsRead += 1;
      if (options.maxRows && report.rowsRead > options.maxRows) {
        break;
      }
      if (report.rowsRead % options.progressEvery === 0) {
        console.error(`ruwiktionary rows=${report.rowsRead} written=${report.writtenLemmas}`);
      }

      const rawTitle = normalizeTitle(line);
      if (!rawTitle || rawTitle === "page_title") {
        report.rowsSkippedHeader += 1;
        continue;
      }
      if (/[\s_/-]/u.test(rawTitle)) {
        report.rowsSkippedMultiword += 1;
        continue;
      }
      if (!options.includeCapitalized && /\p{Lu}/u.test(rawTitle)) {
        report.rowsSkippedCapitalized += 1;
        continue;
      }

      const normalizedLemma = normalizeRussian(rawTitle);
      if (!/^[а-яё]+$/u.test(normalizedLemma)) {
        report.rowsSkippedNonCyrillic += 1;
        continue;
      }
      if (normalizedLemma.length < options.minLength || normalizedLemma.length > options.maxLength) {
        report.rowsSkippedLength += 1;
        continue;
      }
      if (frequencyAllowlist && !isAllowedByFrequency(normalizedLemma, frequencyAllowlist.keys)) {
        report.rowsSkippedFrequencyFilter += 1;
        continue;
      }
      if (seen.has(normalizedLemma)) {
        report.duplicates += 1;
        continue;
      }
      seen.add(normalizedLemma);

      const lemmaRecord: RussianLemmaRecord = {
        lemma: rawTitle,
        normalizedLemma,
        latin: russianToLatin(normalizedLemma),
        source: "ruwiktionary_titles",
        sourceLine: report.rowsRead,
        quality: {
          level: "fallback",
        },
      };
      const formRecord: RussianFormRecord = {
        form: rawTitle,
        normalizedForm: normalizedLemma,
        lemma: rawTitle,
        normalizedLemma,
        relation: "title",
        source: "ruwiktionary_titles",
      };

      await writeJsonLine(lemmasOut, lemmaRecord);
      await writeJsonLine(formsOut, formRecord);
      report.writtenLemmas += 1;
    }
  } finally {
    lemmasOut.end();
    formsOut.end();
    await Promise.all([once(lemmasOut, "finish"), once(formsOut, "finish")]);
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`ru_lemmas=${report.writtenLemmas} out=${options.outDir}`);
}

async function* readGzipLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file).pipe(createGunzip());
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    yield line;
  }
}

async function loadFrequencyAllowlist(file: string | undefined): Promise<{ keys: Set<string>; wordsRead: number }> {
  if (!file) {
    throw new Error("--frequency-list is required unless --no-frequency-filter is used");
  }

  const keys = new Set<string>();
  let wordsRead = 0;

  for await (const line of readLines(file)) {
    const [rawWord] = line.trim().split(/\s+/, 1);
    const word = normalizeRussian(rawWord ?? "");
    if (!word || !/^[а-яё]+$/u.test(word)) {
      continue;
    }
    wordsRead += 1;
    keys.add(word);
    const stem = lightRussianStem(word);
    if (stem.length >= 4) {
      keys.add(stem);
    }
  }

  return { keys, wordsRead };
}

function isAllowedByFrequency(word: string, keys: Set<string>): boolean {
  if (keys.has(word)) {
    return true;
  }
  const stem = lightRussianStem(word);
  return stem.length >= 4 && keys.has(stem);
}

async function* readLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  let buffer = "";

  for await (const chunk of input) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      yield line;
      newline = buffer.indexOf("\n");
    }
  }

  if (buffer.length > 0) {
    yield buffer.replace(/\r$/, "");
  }
}

function normalizeTitle(value: string): string {
  return value.normalize("NFC").trim().replace(/_/g, " ");
}

function lightRussianStem(value: string): string {
  return normalizeRussian(value).replace(
    /(ившись|ывшись|ившись|ностью|остью|ского|ской|ские|ских|ыми|ими|ого|его|ому|ему|ыми|ими|ых|их|ый|ий|ой|ая|ое|ые|ую|яя|ее|ам|ям|ом|ем|ах|ях|ов|ев|ия|ие|ий|ый|ать|ять|ить|еть|уть|ться|ся|а|я|о|е|ы|и|у|ю|ь)$/u,
    "",
  );
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    ruwiktionaryTitles: "raw/dictionaries/ruwiktionary/ruwiktionary-latest-all-titles-in-ns0.gz",
    frequencyList: "raw/dictionaries/frequencywords/ru_50k.txt",
    outDir: "data/dictionaries",
    minLength: 3,
    maxLength: 24,
    includeCapitalized: false,
    useFrequencyFilter: true,
    progressEvery: 250000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--ruwiktionary-titles") {
      options.ruwiktionaryTitles = requireValue(arg, next);
      index += 1;
    } else if (arg === "--frequency-list") {
      options.frequencyList = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--min-length") {
      options.minLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-length") {
      options.maxLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-rows") {
      options.maxRows = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--include-capitalized") {
      options.includeCapitalized = true;
    } else if (arg === "--no-frequency-filter") {
      options.useFrequencyFilter = false;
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
  node scripts/setup/prepare-russian-lexicon.ts [options]

Options:
  --ruwiktionary-titles <file>  Gzip file with ruwiktionary all titles in ns0.
  --frequency-list <file>       Russian word frequency list. Default: raw/dictionaries/frequencywords/ru_50k.txt.
  --out-dir <dir>              Output directory. Default: data/dictionaries.
  --min-length <n>             Minimum word length. Default: 3.
  --max-length <n>             Maximum word length. Default: 24.
  --max-rows <n>               Test-only limit.
  --include-capitalized        Keep titles with uppercase letters. Default: false.
  --no-frequency-filter        Disable frequency allowlist filtering. Default: false.
  --progress-every <n>         Log progress every n rows. Default: 250000.

Output:
  <out-dir>/ru-lemmas.jsonl
  <out-dir>/ru-form-to-lemma.jsonl
  <out-dir>/ru-lexicon-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-russian-lexicon failed: ${message}`);
  process.exitCode = 1;
});
