import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { writeJsonLine } from "../utils/jsonl.ts";
import { isPlainObject } from "../utils/object.ts";
import { cyrillicToLatin, latinToCyrillic, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  input: string;
  outDir: string;
  progressEvery: number;
  includeFormSources: boolean;
  maxRecords?: number;
};

type LemmaRecord = {
  source: "srwiktionary";
  title: string;
  pageId: number | null;
  revisionId: number | null;
  timestamp: string;
  url: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  script: "cyrillic" | "latin" | "mixed" | "unknown";
  posCandidates: string[];
  forms: Record<string, unknown>;
  examples: string[];
  definitions: string[];
  confidence: {
    score: number;
    level: "high" | "medium" | "low";
    reasons: string[];
  };
  warnings: string[];
  rawSignals: Record<string, unknown>;
};

type MergedLemmaRecord = {
  source: "srwiktionary_merged";
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  posCandidates: string[];
  primary: SourceSummary;
  sources: SourceSummary[];
  aliases: string[];
  forms: Record<string, unknown>;
  examples: string[];
  definitions: string[];
  confidence: {
    score: number;
    level: "high" | "medium" | "low";
    reasons: string[];
  };
  warnings: string[];
};

type SourceSummary = {
  title: string;
  pageId: number | null;
  revisionId: number | null;
  timestamp: string;
  url: string;
  script: LemmaRecord["script"];
  score: number;
  posCandidates: string[];
  warnings: string[];
};

type CanonicalLemma = {
  latin: string;
  cyrillic: string;
};

type AliasRecord = {
  alias: string;
  key: string;
  lemma: string;
  posCandidates: string[];
  sourceTitles: string[];
};

type Group = {
  key: string;
  normalizedLemma: string;
  records: LemmaRecord[];
};

type Report = {
  input: string;
  outDir: string;
  startedAt: string;
  finishedAt?: string;
  readRecords: number;
  skippedJsonError: number;
  groups: number;
  writtenMerged: number;
  aliases: number;
  duplicateGroups: number;
  maxRecords?: number;
  includeFormSources: boolean;
  posCounts: Record<string, number>;
  confidenceCounts: Record<string, number>;
  outputFiles: {
    mergedJsonl: string;
    aliasesJsonl: string;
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

  const groups = new Map<string, Group>();
  const report: Report = {
    input: options.input,
    outDir: options.outDir,
    startedAt: new Date().toISOString(),
    readRecords: 0,
    skippedJsonError: 0,
    groups: 0,
    writtenMerged: 0,
    aliases: 0,
    duplicateGroups: 0,
    maxRecords: options.maxRecords,
    includeFormSources: options.includeFormSources,
    posCounts: {},
    confidenceCounts: {},
    outputFiles: {
      mergedJsonl: join(options.outDir, "lemmas.merged.jsonl"),
      aliasesJsonl: join(options.outDir, "lemma-aliases.jsonl"),
      reportJson: join(options.outDir, "lemma-merge-report.json"),
    },
  };

  const input = createReadStream(options.input, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });

  for await (const line of lines) {
    if (!line.trim()) {
      continue;
    }

    if (options.maxRecords !== undefined && report.readRecords >= options.maxRecords) {
      break;
    }

    report.readRecords += 1;

    let record: LemmaRecord;
    try {
      record = JSON.parse(line) as LemmaRecord;
    } catch {
      report.skippedJsonError += 1;
      continue;
    }

    const normalizedLemma = normalizeLemma(record.lemma || record.latin || record.title);
    const posKey = normalizePosKey(record.posCandidates);
    const key = `${normalizedLemma}|${posKey}`;
    const group = groups.get(key) ?? { key, normalizedLemma, records: [] };
    group.records.push(record);
    groups.set(key, group);

    if (options.progressEvery > 0 && report.readRecords % options.progressEvery === 0) {
      console.error(`read=${report.readRecords} groups=${groups.size}`);
    }
  }

  const mergedOut = createWriteStream(report.outputFiles.mergedJsonl, { encoding: "utf8" });
  const aliasesOut = createWriteStream(report.outputFiles.aliasesJsonl, { encoding: "utf8" });

  try {
    const sortedGroups = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
    for (const group of sortedGroups) {
      const merged = mergeGroup(group, options);
      await writeJsonLine(mergedOut, merged);
      report.writtenMerged += 1;

      if (group.records.length > 1) {
        report.duplicateGroups += 1;
      }

      for (const pos of merged.posCandidates) {
        report.posCounts[pos] = (report.posCounts[pos] ?? 0) + 1;
      }
      report.confidenceCounts[merged.confidence.level] = (report.confidenceCounts[merged.confidence.level] ?? 0) + 1;

      for (const alias of merged.aliases) {
        const aliasRecord: AliasRecord = {
          alias,
          key: merged.key,
          lemma: merged.lemma,
          posCandidates: merged.posCandidates,
          sourceTitles: merged.sources.map((source) => source.title),
        };
        await writeJsonLine(aliasesOut, aliasRecord);
        report.aliases += 1;
      }
    }
  } finally {
    mergedOut.end();
    aliasesOut.end();
    await Promise.all([once(mergedOut, "finish"), once(aliasesOut, "finish")]);
  }

  report.groups = groups.size;
  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`wrote ${report.writtenMerged} merged lemmas to ${report.outputFiles.mergedJsonl}`);
}

function mergeGroup(group: Group, options: Options): MergedLemmaRecord {
  const records = [...group.records].sort(compareRecords);
  const primary = records[0];
  const posCandidates = unique(records.flatMap((record) => record.posCandidates)).sort();
  const forms = mergeForms(records, options.includeFormSources);
  const examples = unique(records.flatMap((record) => record.examples ?? [])).slice(0, 24);
  const definitions = unique(records.flatMap((record) => record.definitions ?? [])).slice(0, 24);
  const warnings = unique(records.flatMap((record) => record.warnings ?? []));
  const aliases = buildAliases(records);
  const canonical = chooseCanonicalLemma(group.key, primary, records, aliases);
  const sources = records.map(toSourceSummary).sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  const confidence = scoreMerged(records, forms, examples, definitions);

  return {
    source: "srwiktionary_merged",
    key: group.key,
    lemma: canonical.latin,
    cyrillic: canonical.cyrillic,
    latin: canonical.latin,
    posCandidates,
    primary: toSourceSummary(primary),
    sources,
    aliases,
    forms,
    examples,
    definitions,
    confidence,
    warnings,
  };
}

function compareRecords(a: LemmaRecord, b: LemmaRecord): number {
  return recordRank(b) - recordRank(a) || scriptRank(b.script) - scriptRank(a.script) || a.title.localeCompare(b.title);
}

function recordRank(record: LemmaRecord): number {
  const formsSize = JSON.stringify(record.forms ?? {}).length;
  const exampleScore = Math.min((record.examples ?? []).length, 12) * 3;
  const definitionScore = Math.min((record.definitions ?? []).length, 12) * 2;
  const srNaslovPenalty = record.warnings?.includes("missing_sr_naslov_template") ? -10 : 0;
  return record.confidence.score * 1000 + formsSize + exampleScore + definitionScore + srNaslovPenalty;
}

function scriptRank(script: LemmaRecord["script"]): number {
  if (script === "latin") {
    return 3;
  }
  if (script === "cyrillic") {
    return 2;
  }
  if (script === "mixed") {
    return 1;
  }
  return 0;
}

function mergeForms(records: LemmaRecord[], includeFormSources: boolean): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const formSources: Array<{ title: string; score: number; forms: Record<string, unknown> }> = [];

  for (const record of records) {
    if (includeFormSources) {
      formSources.push({ title: record.title, score: record.confidence.score, forms: record.forms ?? {} });
    }
    mergeObject(result, record.forms ?? {});
  }

  if (includeFormSources) {
    result.sources = formSources;
  }
  return result;
}

function mergeObject(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (key === "sources") {
      continue;
    }

    if (Array.isArray(value)) {
      const existing = Array.isArray(target[key]) ? (target[key] as unknown[]) : [];
      target[key] = uniqueUnknown([...existing, ...value]);
    } else if (isPlainObject(value)) {
      const existing = isPlainObject(target[key]) ? (target[key] as Record<string, unknown>) : {};
      const merged = { ...existing };
      mergeObject(merged, value as Record<string, unknown>);
      target[key] = merged;
    } else if (value !== undefined && value !== null && value !== "") {
      if (target[key] === undefined || target[key] === null || target[key] === "") {
        target[key] = value;
      } else if (target[key] !== value) {
        const existing = Array.isArray(target[key]) ? (target[key] as unknown[]) : [target[key]];
        target[key] = uniqueUnknown([...existing, value]);
      }
    }
  }
}

function scoreMerged(
  records: LemmaRecord[],
  forms: Record<string, unknown>,
  examples: string[],
  definitions: string[],
): MergedLemmaRecord["confidence"] {
  const best = Math.max(...records.map((record) => record.confidence.score));
  let score = best;
  const reasons = unique(records.flatMap((record) => record.confidence.reasons));

  if (records.length > 1) {
    score += 5;
    reasons.push("merged_multiple_sources");
  }
  if (Object.keys(forms).length > 0) {
    score += 5;
    reasons.push("merged_forms");
  }
  if (examples.length > 0) {
    score += 3;
    reasons.push("merged_examples");
  }
  if (definitions.length > 0) {
    score += 2;
    reasons.push("merged_definitions");
  }

  score = Math.max(0, Math.min(100, score));

  return {
    score,
    level: score >= 70 ? "high" : score >= 45 ? "medium" : "low",
    reasons: unique(reasons),
  };
}

function buildAliases(records: LemmaRecord[]): string[] {
  const aliases = new Set<string>();
  for (const record of records) {
    for (const value of [record.title, record.lemma, record.cyrillic, record.latin]) {
      const stripped = stripSerbianAccentMarks(value);
      addAlias(aliases, value);
      addAlias(aliases, stripped);
      addAlias(aliases, cyrillicToLatin(value));
      addAlias(aliases, cyrillicToLatin(stripped));
      addAlias(aliases, stripSerbianAccentMarks(cyrillicToLatin(value)));
      addAlias(aliases, stripSerbianAccentMarks(cyrillicToLatin(stripped)));
    }
  }

  return [...aliases].sort();
}

function chooseCanonicalLemma(
  key: string,
  primary: LemmaRecord,
  records: LemmaRecord[],
  aliases: string[],
): CanonicalLemma {
  const normalizedKey = key.split("|")[0] || normalizeLemma(primary.lemma);
  const rawValues = unique([
    ...aliases,
    ...records.flatMap((record) => [record.title, record.lemma, record.latin, record.cyrillic]),
  ])
    .map(normalizeAlias)
    .filter((value) => value && normalizeLemma(value) === normalizedKey);

  const latin =
    choosePreferredCanonical(rawValues, isLatinScript) ??
    stripSerbianAccentMarks(cyrillicToLatin(primary.latin || primary.lemma || normalizedKey));

  const cyrillic =
    choosePreferredCanonical(rawValues, isCyrillicScript) ??
    (stripSerbianAccentMarks(primary.cyrillic || "") || latinToCyrillic(latin));

  return {
    latin: stripSerbianAccentMarks(cyrillicToLatin(latin)),
    cyrillic:
      isCyrillicScript(cyrillic) && !isMixedScript(cyrillic) && !hasSerbianAccentMarks(cyrillic)
        ? cyrillic
        : latinToCyrillic(latin),
  };
}

function choosePreferredCanonical(values: string[], scriptPredicate: (value: string) => boolean): string | undefined {
  return values
    .filter((value) => scriptPredicate(value) && !isMixedScript(value))
    .sort(compareCanonicalCandidates)[0];
}

function compareCanonicalCandidates(a: string, b: string): number {
  return canonicalCandidateRank(a) - canonicalCandidateRank(b) || a.localeCompare(b);
}

function canonicalCandidateRank(value: string): number {
  let rank = 0;
  if (hasSerbianAccentMarks(value)) {
    rank += 1000;
  }
  if (value !== value.toLowerCase()) {
    rank += 100;
  }
  return rank + [...value].length;
}

function addAlias(aliases: Set<string>, value: string): void {
  const normalized = normalizeAlias(value);
  if (!normalized || isMixedScript(normalized)) {
    return;
  }
  aliases.add(normalized);
}

function toSourceSummary(record: LemmaRecord): SourceSummary {
  return {
    title: record.title,
    pageId: record.pageId,
    revisionId: record.revisionId,
    timestamp: record.timestamp,
    url: record.url,
    script: record.script,
    score: record.confidence.score,
    posCandidates: record.posCandidates,
    warnings: record.warnings,
  };
}

function normalizeLemma(value: string): string {
  const stripped = stripSerbianAccentMarks(value);
  return normalizeAlias(stripSerbianAccentMarks(cyrillicToLatin(stripped))).toLowerCase();
}

function normalizeAlias(value: string): string {
  return (value ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
}

function isMixedScript(value: string): boolean {
  return /\p{Script=Latin}/u.test(value) && /\p{Script=Cyrillic}/u.test(value);
}

function isLatinScript(value: string): boolean {
  return /\p{Script=Latin}/u.test(value) && !/\p{Script=Cyrillic}/u.test(value);
}

function isCyrillicScript(value: string): boolean {
  return /\p{Script=Cyrillic}/u.test(value) && !/\p{Script=Latin}/u.test(value);
}

function hasSerbianAccentMarks(value: string): boolean {
  return stripSerbianAccentMarks(value) !== normalizeAlias(value);
}

function normalizePosKey(posCandidates: string[]): string {
  return unique(posCandidates).sort().join("+") || "unknown";
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function uniqueUnknown(values: unknown[]): unknown[] {
  return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    input: "data/wiktionary-sr/lemmas.jsonl",
    outDir: "data/wiktionary-sr",
    progressEvery: 25000,
    includeFormSources: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--input") {
      options.input = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--max-records") {
      options.maxRecords = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--include-form-sources") {
      options.includeFormSources = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/setup/merge-srwiktionary-lemmas.ts [options]

Options:
  --input <lemmas.jsonl>  Input from extract-srwiktionary-lemmas. Default: data/wiktionary-sr/lemmas.jsonl.
  --out-dir <dir>         Output directory. Default: data/wiktionary-sr.
  --max-records <count>   Stop after reading this many records.
  --progress-every <n>    Log progress every n records. Default: 25000.
  --include-form-sources  Include per-source forms inside merged records for audit. Off by default.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`merge-srwiktionary-lemmas failed: ${message}`);
  process.exitCode = 1;
});
