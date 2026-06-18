import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { normalizeRussian } from "../utils/russian.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  usageExamples?: string;
  candidates: string;
  manual: string;
  outDir?: string;
  maxCandidatesPerWord: number;
  progressEvery: number;
};

type UsageExamplesRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
};

type CandidateRecord = {
  srKey: string;
  srLemma: string;
  srCyrillic: string;
  srLatin: string;
  ruFalseFriend: string;
  ruNormalized: string;
  ruLatin: string;
  status: "confirmed_dangerous" | "suspected_dangerous" | "safe_or_shared_meaning";
  risk: "high" | "medium" | "low";
  similarity?: {
    score: number;
    surfaceScore: number;
    variantScore: number;
    editDistance: number;
    commonPrefix: number;
  };
  evidence?: {
    source: "manual" | "auto_similarity";
    sharedMeaningTokens: string[];
    reasons: string[];
  };
};

type ManualDangerRecord = {
  sr: string;
  srCyrillic?: string;
  ruFalseFriend: string;
  actualRu: string[];
  risk: "high" | "medium" | "low";
  status?: "confirmed_dangerous";
  reason: string;
};

type DangerousWordRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  dangerStatus: "confirmed_dangerous" | "unknown";
  dangerMarker: "!" | "";
  confirmed: CandidateRecord[];
  notes: string[];
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    usageExamples: string;
    candidates: string;
    manual: string;
  };
  options: {
    maxCandidatesPerWord: number;
  };
  wordsRead: number;
  candidateRowsRead: number;
  manualRowsRead: number;
  wordsConfirmedDangerous: number;
  wordsUnknown: number;
  outputFiles: {
    dangerousWordsJsonl: string;
    reportJson: string;
  };
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.usageExamples) {
    throw new Error("--usage-examples is required");
  }

  const outDir = options.outDir ?? inferOutDir(options.usageExamples);
  await mkdir(outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      usageExamples: options.usageExamples,
      candidates: options.candidates,
      manual: options.manual,
    },
    options: {
      maxCandidatesPerWord: options.maxCandidatesPerWord,
    },
    wordsRead: 0,
    candidateRowsRead: 0,
    manualRowsRead: 0,
    wordsConfirmedDangerous: 0,
    wordsUnknown: 0,
    outputFiles: {
      dangerousWordsJsonl: join(outDir, "dangerous-words.jsonl"),
      reportJson: join(outDir, "dangerous-words-report.json"),
    },
  };

  const words = await loadUsageWords(options.usageExamples, report);
  const selectedKeys = new Set(words.map((word) => word.key));
  const selectedNormalized = new Map(words.map((word) => [normalizeSerbianLookup(word.lemma), word.key]));
  const candidatesByKey = await loadCandidateMatches(options.candidates, selectedKeys, report);
  await addManualMatches(options.manual, selectedNormalized, candidatesByKey, report);

  const records = buildDangerousRecords(words, candidatesByKey, options, report);
  await writeRecords(report.outputFiles.dangerousWordsJsonl, records);

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `dangerous_confirmed=${report.wordsConfirmedDangerous} unknown=${report.wordsUnknown} out=${outDir}`,
  );
}

async function loadUsageWords(file: string, report: Report): Promise<UsageExamplesRecord[]> {
  const words: UsageExamplesRecord[] = [];

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    words.push(JSON.parse(line) as UsageExamplesRecord);
    report.wordsRead += 1;
  }

  return words.sort((a, b) => a.rank - b.rank);
}

async function loadCandidateMatches(
  file: string,
  selectedKeys: Set<string>,
  report: Report,
): Promise<Map<string, CandidateRecord[]>> {
  const byKey = new Map<string, CandidateRecord[]>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }

    report.candidateRowsRead += 1;
    if (report.candidateRowsRead % reportProgressEvery === 0) {
      console.error(`candidate rows=${report.candidateRowsRead}`);
    }

    const candidate = JSON.parse(line) as CandidateRecord;
    if (!selectedKeys.has(candidate.srKey)) {
      continue;
    }
    const rows = byKey.get(candidate.srKey) ?? [];
    rows.push(candidate);
    byKey.set(candidate.srKey, rows);
  }

  return byKey;
}

async function addManualMatches(
  file: string,
  selectedNormalized: Map<string, string>,
  candidatesByKey: Map<string, CandidateRecord[]>,
  report: Report,
): Promise<void> {
  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }

      report.manualRowsRead += 1;
      const manual = JSON.parse(line) as ManualDangerRecord;
      if (manual.status && manual.status !== "confirmed_dangerous") {
        throw new Error(
          `Manual dangerous dictionary accepts only confirmed dangerous records; got status=${manual.status} sr=${manual.sr}`,
        );
      }
      const selectedKey = selectedNormalized.get(normalizeSerbianLookup(manual.sr));
      if (!selectedKey) {
        continue;
      }

      const rows = candidatesByKey.get(selectedKey) ?? [];
      if (!rows.some((row) => row.status === "confirmed_dangerous" && row.ruFalseFriend === manual.ruFalseFriend)) {
        rows.push({
          srKey: selectedKey,
          srLemma: manual.sr,
          srCyrillic: manual.srCyrillic ?? "",
          srLatin: normalizeSerbianLookup(manual.sr),
          ruFalseFriend: manual.ruFalseFriend,
          ruNormalized: normalizeRussian(manual.ruFalseFriend),
          ruLatin: "",
          status: "confirmed_dangerous",
          risk: manual.risk,
          evidence: {
            source: "manual",
            sharedMeaningTokens: manual.actualRu,
            reasons: [manual.reason],
          },
        });
      }
      candidatesByKey.set(selectedKey, rows);
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }
}

function buildDangerousRecords(
  words: UsageExamplesRecord[],
  candidatesByKey: Map<string, CandidateRecord[]>,
  options: Options,
  report: Report,
): DangerousWordRecord[] {
  const records: DangerousWordRecord[] = [];

  for (const word of words) {
    const candidates = candidatesByKey.get(word.key) ?? [];
    const confirmed = candidates
      .filter((candidate) => candidate.status === "confirmed_dangerous")
      .sort(compareCandidates)
      .slice(0, options.maxCandidatesPerWord);

    const dangerStatus: DangerousWordRecord["dangerStatus"] = confirmed.length > 0 ? "confirmed_dangerous" : "unknown";

    if (dangerStatus === "confirmed_dangerous") {
      report.wordsConfirmedDangerous += 1;
    } else {
      report.wordsUnknown += 1;
    }

    records.push({
      rank: word.rank,
      key: word.key,
      lemma: word.lemma,
      cyrillic: word.cyrillic,
      latin: word.latin,
      selectedPos: word.selectedPos,
      dangerStatus,
      dangerMarker: confirmed.length > 0 ? "!" : "",
      confirmed,
      notes: [],
    });
  }

  return records;
}

function compareCandidates(a: CandidateRecord, b: CandidateRecord): number {
  const riskRank = rankRisk(b.risk) - rankRisk(a.risk);
  if (riskRank !== 0) {
    return riskRank;
  }
  return (b.similarity?.score ?? 0) - (a.similarity?.score ?? 0);
}

function rankRisk(risk: CandidateRecord["risk"]): number {
  if (risk === "high") {
    return 3;
  }
  if (risk === "medium") {
    return 2;
  }
  return 1;
}

async function writeRecords(file: string, records: DangerousWordRecord[]): Promise<void> {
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

function inferOutDir(usageExamples: string): string {
  const parent = dirname(usageExamples);
  const parentName = basename(parent);
  if (parentName === "04-semantic-fit") {
    return join(dirname(parent), "05-dangerous-words");
  }
  if (parentName === "03-usage-examples") {
    return join(dirname(parent), "05-dangerous-words");
  }
  return join(parent, "05-dangerous-words");
}

let reportProgressEvery = 250000;

function normalizeSerbianLookup(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .normalize("NFC");
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    candidates: "data/dictionaries/dangerous-word-candidates.jsonl",
    manual: "data/dictionaries/dangerous-words.manual.jsonl",
    maxCandidatesPerWord: 5,
    progressEvery: 250000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--usage-examples") {
      options.usageExamples = requireValue(arg, next);
      index += 1;
    } else if (arg === "--candidates") {
      options.candidates = requireValue(arg, next);
      index += 1;
    } else if (arg === "--manual") {
      options.manual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--max-candidates-per-word") {
      options.maxCandidatesPerWord = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      reportProgressEvery = options.progressEvery;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/detect-dangerous-words.ts --usage-examples <file> [options]

Options:
  --usage-examples <file>        Input 04-semantic-fit/usage-examples.jsonl.
  --candidates <file>            Candidate index. Default: data/dictionaries/dangerous-word-candidates.jsonl.
  --manual <file>                Manual dangerous dictionary. Any valid record is treated as confirmed and sets !.
                                 Default: data/dictionaries/dangerous-words.manual.jsonl.
  --out-dir <dir>                Output directory. Default: infer 05-dangerous-words next to 04-semantic-fit.
  --max-candidates-per-word <n>  Candidate cap per word. Default: 5.
  --progress-every <n>           Log progress every n rows. Default: 250000.

Output:
  <out-dir>/dangerous-words.jsonl
  <out-dir>/dangerous-words-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`detect-dangerous-words failed: ${message}`);
  process.exitCode = 1;
});
