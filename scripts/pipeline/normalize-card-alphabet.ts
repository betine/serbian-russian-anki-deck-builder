import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { countSerbianCyrillic, cyrillicToLatin, latinToCyrillic } from "../utils/serbian.ts";

type TargetAlphabet = "latin" | "cyrillic";

type Options = {
  cards?: string;
  outDir?: string;
  requestJson?: string;
  target?: TargetAlphabet;
  progressEvery: number;
};

type RequestConfig = {
  targetAlphabet?: unknown;
};

type JsonObject = Record<string, unknown>;

type NormalizeReport = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
    requestJson: string | null;
  };
  options: {
    target: TargetAlphabet;
    targetSource: "cli" | "request_json" | "default";
    progressEvery: number;
  };
  cardsRead: number;
  cardsWritten: number;
  cardsChanged: number;
  changedStringFields: number;
  serbianCyrillicCharsBefore: number;
  serbianCyrillicCharsAfter: number;
  fieldChangeCounts: Record<string, number>;
  outputFiles: {
    normalizedCardsJsonl: string;
    reportJson: string;
  };
};

type CardNormalizeStats = {
  changed: boolean;
  changedStringFields: number;
  serbianCyrillicCharsBefore: number;
  serbianCyrillicCharsAfter: number;
  fieldChangeCounts: Record<string, number>;
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.cards) {
    throw new Error("--cards is required");
  }

  const targetResolution = await resolveTargetAlphabet(options);
  const outDir = options.outDir ?? inferOutDir(options.cards);
  await mkdir(outDir, { recursive: true });

  const report: NormalizeReport = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
      requestJson: targetResolution.requestJson,
    },
    options: {
      target: targetResolution.target,
      targetSource: targetResolution.source,
      progressEvery: options.progressEvery,
    },
    cardsRead: 0,
    cardsWritten: 0,
    cardsChanged: 0,
    changedStringFields: 0,
    serbianCyrillicCharsBefore: 0,
    serbianCyrillicCharsAfter: 0,
    fieldChangeCounts: {},
    outputFiles: {
      normalizedCardsJsonl: join(outDir, "normalized-cards.jsonl"),
      reportJson: join(outDir, "alphabet-normalization-report.json"),
    },
  };

  const cardsOut = createWriteStream(report.outputFiles.normalizedCardsJsonl, { encoding: "utf8" });
  try {
    for await (const line of readLines(options.cards)) {
      if (!line.trim()) {
        continue;
      }

      report.cardsRead += 1;
      if (options.progressEvery > 0 && report.cardsRead % options.progressEvery === 0) {
        console.error(`normalize alphabet cards=${report.cardsRead}`);
      }

      const card = JSON.parse(line) as JsonObject;
      const stats = normalizeCard(card, targetResolution.target);
      report.cardsWritten += 1;
      report.changedStringFields += stats.changedStringFields;
      report.serbianCyrillicCharsBefore += stats.serbianCyrillicCharsBefore;
      report.serbianCyrillicCharsAfter += stats.serbianCyrillicCharsAfter;
      if (stats.changed) {
        report.cardsChanged += 1;
      }
      mergeFieldChangeCounts(report.fieldChangeCounts, stats.fieldChangeCounts);

      await writeJsonLine(cardsOut, card);
    }
  } finally {
    cardsOut.end();
    await once(cardsOut, "finish");
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(
    `normalized ${report.cardsWritten} cards target=${report.options.target} changed=${report.cardsChanged} ` +
      `out=${outDir}`,
  );
}

async function resolveTargetAlphabet(
  options: Options,
): Promise<{ target: TargetAlphabet; source: NormalizeReport["options"]["targetSource"]; requestJson: string | null }> {
  if (options.target) {
    return {
      target: options.target,
      source: "cli",
      requestJson: options.requestJson ?? inferRequestJson(options.cards),
    };
  }

  const requestJson = options.requestJson ?? inferRequestJson(options.cards);
  if (requestJson && existsSync(requestJson)) {
    const parsed = JSON.parse(await readFile(requestJson, "utf8")) as RequestConfig;
    const target = parseTargetAlphabetValue(parsed.targetAlphabet);
    if (target) {
      return { target, source: "request_json", requestJson };
    }
  }

  return { target: "latin", source: "default", requestJson: requestJson && existsSync(requestJson) ? requestJson : null };
}

function normalizeCard(card: JsonObject, target: TargetAlphabet): CardNormalizeStats {
  const stats: CardNormalizeStats = {
    changed: false,
    changedStringFields: 0,
    serbianCyrillicCharsBefore: 0,
    serbianCyrillicCharsAfter: 0,
    fieldChangeCounts: {},
  };
  const transliterate = target === "latin" ? cyrillicToLatin : latinToCyrillic;

  normalizeStringField(card, "frontDraft", "frontDraft", transliterate, stats);

  const front = asObject(card.front);
  if (front) {
    normalizeStringField(front, "headword", "front.headword", transliterate, stats);
    normalizeStringField(front, "accentedHeadword", "front.accentedHeadword", transliterate, stats);
    normalizeStringArrayField(front, "grammarLines", "front.grammarLines", transliterate, stats);
    normalizeStringArrayField(front, "examplesSr", "front.examplesSr", transliterate, stats);
  }

  const fields = asObject(card.fields);
  if (fields) {
    normalizeFinalExamples(fields.finalExamples, "fields.finalExamples", transliterate, stats);
  }

  normalizeExamples(card.examples, "examples", transliterate, stats);

  return stats;
}

function normalizeStringField(
  object: JsonObject,
  key: string,
  path: string,
  transliterate: (value: string) => string,
  stats: CardNormalizeStats,
): void {
  if (typeof object[key] !== "string") {
    return;
  }
  const before = object[key];
  const after = normalizeString(before, transliterate, stats);
  if (after !== before) {
    object[key] = after;
    recordFieldChange(path, stats);
  }
}

function normalizeStringArrayField(
  object: JsonObject,
  key: string,
  path: string,
  transliterate: (value: string) => string,
  stats: CardNormalizeStats,
): void {
  if (!Array.isArray(object[key])) {
    return;
  }

  const values = object[key];
  for (const [index, value] of values.entries()) {
    if (typeof value !== "string") {
      continue;
    }
    const after = normalizeString(value, transliterate, stats);
    if (after !== value) {
      values[index] = after;
      recordFieldChange(path, stats);
    }
  }
}

function normalizeFinalExamples(
  value: unknown,
  path: string,
  transliterate: (value: string) => string,
  stats: CardNormalizeStats,
): void {
  if (!Array.isArray(value)) {
    return;
  }

  for (const example of value) {
    const object = asObject(example);
    if (!object) {
      continue;
    }
    normalizeStringField(object, "sr", `${path}.sr`, transliterate, stats);
  }
}

function normalizeExamples(
  value: unknown,
  path: string,
  transliterate: (value: string) => string,
  stats: CardNormalizeStats,
): void {
  if (!Array.isArray(value)) {
    return;
  }

  for (const example of value) {
    const object = asObject(example);
    if (!object) {
      continue;
    }
    normalizeStringField(object, "sr", `${path}.sr`, transliterate, stats);
  }
}

function normalizeString(
  value: string,
  transliterate: (value: string) => string,
  stats: CardNormalizeStats,
): string {
  stats.serbianCyrillicCharsBefore += countSerbianCyrillic(value);
  const normalized = transliterate(value);
  stats.serbianCyrillicCharsAfter += countSerbianCyrillic(normalized);
  return normalized;
}

function recordFieldChange(path: string, stats: CardNormalizeStats): void {
  stats.changed = true;
  stats.changedStringFields += 1;
  stats.fieldChangeCounts[path] = (stats.fieldChangeCounts[path] ?? 0) + 1;
}

function mergeFieldChangeCounts(target: Record<string, number>, source: Record<string, number>): void {
  for (const [path, count] of Object.entries(source)) {
    target[path] = (target[path] ?? 0) + count;
  }
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function inferOutDir(cards: string): string {
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "09-accents" || parentName === "08-accents") {
    return join(dirname(parent), "11-normalize-alphabet");
  }
  return join(parent, "11-normalize-alphabet");
}

function inferRequestJson(cards: string | undefined): string | null {
  if (!cards) {
    return null;
  }
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "09-accents" || parentName === "08-accents") {
    return join(dirname(parent), "01-request", "semantic-request.json");
  }
  return null;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--cards") {
      options.cards = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--request-json") {
      options.requestJson = requireValue(arg, next);
      index += 1;
    } else if (arg === "--target") {
      options.target = parseTargetAlphabet(requireValue(arg, next), arg);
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

function parseTargetAlphabetValue(value: unknown): TargetAlphabet | null {
  return typeof value === "string" && (value === "latin" || value === "cyrillic") ? value : null;
}

function parseTargetAlphabet(value: string, arg: string): TargetAlphabet {
  const parsed = parseTargetAlphabetValue(value);
  if (!parsed) {
    throw new Error(`${arg} must be latin or cyrillic`);
  }
  return parsed;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/normalize-card-alphabet.ts --cards <accented-cards.jsonl> [options]

Options:
  --cards <file>          Input 09-accents/accented-cards.jsonl.
  --out-dir <dir>         Output directory. Default: sibling 11-normalize-alphabet.
  --request-json <file>   Optional 01-request/semantic-request.json with targetAlphabet.
  --target <alphabet>     Target alphabet: latin or cyrillic. Default: request targetAlphabet, then latin.
  --progress-every <n>    Log progress every n rows. Default: 10000.

Outputs:
  <out-dir>/normalized-cards.jsonl
  <out-dir>/alphabet-normalization-report.json

Rules:
  Only learner-facing Serbian fields are changed. Russian fields and corpus trace fields such as sourceSr are not changed.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`normalize-card-alphabet failed: ${message}`);
  process.exitCode = 1;
});
