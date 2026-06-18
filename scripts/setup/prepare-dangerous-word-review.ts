import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { writeJsonLine } from "../utils/jsonl.ts";

type Options = {
  candidates: string;
  srRuIndex: string;
  manual: string;
  outDir: string;
  limit: number;
  minFrequency: number;
  minRisk: "high" | "medium" | "low";
  includeExisting: boolean;
  progressEvery: number;
};

type CandidateRecord = {
  srKey: string;
  srLemma: string;
  srCyrillic: string;
  srLatin: string;
  posCandidates: string[];
  totalFrequency: number;
  ruFalseFriend: string;
  ruNormalized: string;
  ruLatin: string;
  similarity: {
    score: number;
    surfaceScore: number;
    variantScore: number;
    editDistance: number;
    commonPrefix: number;
  };
  status: "confirmed_dangerous" | "suspected_dangerous" | "safe_or_shared_meaning";
  risk: "high" | "medium" | "low";
  evidence: {
    source: "manual" | "auto_similarity";
    ruSource?: string;
    srRuLexicon: boolean;
    srRuLexiconSource?: string;
    sharedMeaningTokens: string[];
    reasons: string[];
  };
};

type SrRuDictionaryRecord = {
  key: string;
  lemma: string;
  translationTokens: string[];
  source?: string;
  sourceRefs?: string[];
  confidence?: {
    avgOcr: number | null;
    maxOcr: number | null;
    level?: string;
  };
  snippets?: string[];
};

type ManualRecord = {
  sr: string;
  ruFalseFriend: string;
};

type ReviewRecord = {
  reviewStatus: "todo" | "approved" | "rejected" | "needs_llm";
  decision: {
    status: "confirmed_dangerous" | "safe_or_shared_meaning" | "rejected" | null;
    risk: "high" | "medium" | "low" | null;
    reason: string;
    actualRu: string[];
  };
  candidate: CandidateRecord;
  srRuEvidence: {
    translationTokens: string[];
    source: string | null;
    sourceRefs: string[];
  } | null;
  suggested: {
    status: "confirmed_dangerous" | "needs_human_review";
    risk: "high" | "medium" | "low";
    reasonTemplate: string;
  };
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    candidates: string;
    srRuIndex: string;
    manual: string;
  };
  options: {
    limit: number;
    minFrequency: number;
    minRisk: Options["minRisk"];
    includeExisting: boolean;
  };
  srRuEntriesRead: number;
  manualEntriesRead: number;
  candidatesRead: number;
  candidatesSkippedExisting: number;
  candidatesSkippedStatus: number;
  candidatesSkippedRisk: number;
  candidatesSkippedFrequency: number;
  reviewItemsWritten: number;
  outputFiles: {
    reviewTodoJsonl: string;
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

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      candidates: options.candidates,
      srRuIndex: options.srRuIndex,
      manual: options.manual,
    },
    options: {
      limit: options.limit,
      minFrequency: options.minFrequency,
      minRisk: options.minRisk,
      includeExisting: options.includeExisting,
    },
    srRuEntriesRead: 0,
    manualEntriesRead: 0,
    candidatesRead: 0,
    candidatesSkippedExisting: 0,
    candidatesSkippedStatus: 0,
    candidatesSkippedRisk: 0,
    candidatesSkippedFrequency: 0,
    reviewItemsWritten: 0,
    outputFiles: {
      reviewTodoJsonl: join(options.outDir, "dangerous-word-review.todo.jsonl"),
      reportJson: join(options.outDir, "dangerous-word-review-report.json"),
    },
  };

  const srRuByKey = await loadSrRuIndex(options.srRuIndex, report);
  const manualKeys = await loadManualKeys(options.manual, report);
  const reviewItems = await buildReviewItems(options, srRuByKey, manualKeys, report);
  await writeReviewItems(report.outputFiles.reviewTodoJsonl, reviewItems);

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`review_items=${report.reviewItemsWritten} out=${options.outDir}`);
}

async function loadSrRuIndex(file: string, report: Report): Promise<Map<string, SrRuDictionaryRecord>> {
  const index = new Map<string, SrRuDictionaryRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as SrRuDictionaryRecord;
    index.set(record.key, record);
    index.set(record.key.split("|")[0], record);
    report.srRuEntriesRead += 1;
  }

  return index;
}

async function loadManualKeys(file: string, report: Report): Promise<Set<string>> {
  const keys = new Set<string>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualRecord;
      keys.add(manualPairKey(record.sr, record.ruFalseFriend));
      report.manualEntriesRead += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return keys;
}

async function buildReviewItems(
  options: Options,
  srRuByKey: Map<string, SrRuDictionaryRecord>,
  manualKeys: Set<string>,
  report: Report,
): Promise<ReviewRecord[]> {
  const selectedBySrKey = new Map<string, ReviewRecord>();
  const seenPairs = new Set<string>();

  for await (const line of readLines(options.candidates)) {
    if (!line.trim()) {
      continue;
    }

    report.candidatesRead += 1;
    if (report.candidatesRead % options.progressEvery === 0) {
      console.error(`candidate rows=${report.candidatesRead} review_items=${selectedBySrKey.size}`);
    }

    const candidate = JSON.parse(line) as CandidateRecord;
    if (candidate.status !== "suspected_dangerous") {
      report.candidatesSkippedStatus += 1;
      continue;
    }
    if (rankRisk(candidate.risk) < rankRisk(options.minRisk)) {
      report.candidatesSkippedRisk += 1;
      continue;
    }
    if (candidate.totalFrequency < options.minFrequency) {
      report.candidatesSkippedFrequency += 1;
      continue;
    }

    const pairKey = manualPairKey(candidate.srLatin || candidate.srLemma, candidate.ruFalseFriend);
    if (!options.includeExisting && (manualKeys.has(pairKey) || seenPairs.has(pairKey))) {
      report.candidatesSkippedExisting += 1;
      continue;
    }
    seenPairs.add(pairKey);

    const srRu = srRuByKey.get(candidate.srKey) ?? srRuByKey.get(candidate.srKey.split("|")[0]) ?? null;
    const review = toReviewRecord(candidate, srRu);
    const existing = selectedBySrKey.get(candidate.srKey);
    if (!existing || compareReviewRecords(review, existing) < 0) {
      selectedBySrKey.set(candidate.srKey, review);
    }
  }

  const reviewItems = [...selectedBySrKey.values()].sort(compareReviewRecords).slice(0, options.limit);
  report.reviewItemsWritten = reviewItems.length;
  return reviewItems;
}

function toReviewRecord(candidate: CandidateRecord, srRu: SrRuDictionaryRecord | null): ReviewRecord {
  const actualRu = chooseActualRu(srRu?.translationTokens ?? [], candidate.ruNormalized);
  const suggestedStatus =
    candidate.risk === "high" && actualRu.length > 0 ? "confirmed_dangerous" : "needs_human_review";

  return {
    reviewStatus: "todo",
    decision: {
      status: null,
      risk: null,
      reason: "",
      actualRu: [],
    },
    candidate,
    srRuEvidence: srRu
      ? {
          translationTokens: actualRu,
          source: srRu.source ?? null,
          sourceRefs: srRu.sourceRefs ?? [],
        }
      : null,
    suggested: {
      status: suggestedStatus,
      risk: candidate.risk,
      reasonTemplate: `Похоже на русское '${candidate.ruFalseFriend}', но сербское '${candidate.srLemma}' имеет другое значение. Заполнить actualRu и уточнить формулировку.`,
    },
  };
}

function chooseActualRu(tokens: string[], ruFalseFriend: string): string[] {
  const ru = normalizeRussian(ruFalseFriend);
  const selected: string[] = [];

  for (const token of tokens) {
    const normalized = normalizeRussian(token);
    if (!normalized || normalized === ru || lightRussianStem(normalized) === lightRussianStem(ru)) {
      continue;
    }
    if (selected.length < 12) {
      selected.push(normalized);
    }
  }

  return [...new Set(selected)].slice(0, 12);
}

function compareReviewRecords(a: ReviewRecord, b: ReviewRecord): number {
  const risk = rankRisk(b.candidate.risk) - rankRisk(a.candidate.risk);
  if (risk !== 0) {
    return risk;
  }
  return b.candidate.totalFrequency - a.candidate.totalFrequency || b.candidate.similarity.score - a.candidate.similarity.score;
}

function rankRisk(risk: "high" | "medium" | "low"): number {
  if (risk === "high") {
    return 3;
  }
  if (risk === "medium") {
    return 2;
  }
  return 1;
}

async function writeReviewItems(file: string, records: ReviewRecord[]): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8" });

  try {
    for (const record of records) {
      await writeJsonLine(out, record);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function manualPairKey(sr: string, ruFalseFriend: string): string {
  return `${normalizeSerbian(sr)}|${normalizeRussian(ruFalseFriend)}`;
}

function normalizeSerbian(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLocaleLowerCase("sr")
    .replace(/[^a-zčćšžđа-яђјљњћџш]/giu, "");
}

function normalizeRussian(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/[^а-я]/gu, "");
}

function lightRussianStem(value: string): string {
  return normalizeRussian(value).replace(/(ого|его|ому|ему|ыми|ими|ых|их|ый|ий|ой|ая|ое|ые|ую|ам|ям|ом|ем|ах|ях|а|я|о|е|ы|и|у|ю|ь)$/u, "");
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

function parseArgs(args: string[]): Options {
  const options: Options = {
    candidates: "data/dictionaries/dangerous-word-candidates.jsonl",
    srRuIndex: "data/dictionaries/sr-ru-lexicon.jsonl",
    manual: "data/dictionaries/dangerous-words.manual.jsonl",
    outDir: "data/dictionaries/review",
    limit: 200,
    minFrequency: 50,
    minRisk: "medium",
    includeExisting: false,
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--candidates") {
      options.candidates = requireValue(arg, next);
      index += 1;
    } else if (arg === "--sr-ru-index") {
      options.srRuIndex = requireValue(arg, next);
      index += 1;
    } else if (arg === "--manual") {
      options.manual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--limit") {
      options.limit = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-frequency") {
      options.minFrequency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-risk") {
      options.minRisk = parseRisk(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--include-existing") {
      options.includeExisting = true;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function parseRisk(value: string, arg: string): Options["minRisk"] {
  if (value === "high" || value === "medium" || value === "low") {
    return value;
  }
  throw new Error(`${arg} must be high, medium, or low`);
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/setup/prepare-dangerous-word-review.ts [options]

Options:
  --candidates <file>       Candidate index. Default: data/dictionaries/dangerous-word-candidates.jsonl.
  --sr-ru-index <file>      Serbian-Russian lexical index. Default: data/dictionaries/sr-ru-lexicon.jsonl.
  --manual <file>           Existing manual dictionary. Default: data/dictionaries/dangerous-words.manual.jsonl.
  --out-dir <dir>           Output directory. Default: data/dictionaries/review.
  --limit <n>               Review item cap. Default: 200.
  --min-frequency <n>       Minimum Serbian corpus frequency. Default: 50.
  --min-risk <risk>         high, medium, or low. Default: medium.
  --include-existing        Include pairs already present in manual dictionary.
  --progress-every <n>      Log progress every n candidates. Default: 10000.

Output:
  <out-dir>/dangerous-word-review.todo.jsonl
  <out-dir>/dangerous-word-review-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-dangerous-word-review failed: ${message}`);
  process.exitCode = 1;
});
