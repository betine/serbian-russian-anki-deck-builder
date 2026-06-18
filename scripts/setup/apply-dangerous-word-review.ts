import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { requireValue } from "../utils/args.ts";
import { writeJsonLine } from "../utils/jsonl.ts";

type Options = {
  review?: string;
  manual: string;
  outDir: string;
  dryRun: boolean;
};

type ReviewRecord = {
  reviewStatus: "todo" | "approved" | "rejected" | "needs_llm";
  decision: {
    status: "confirmed_dangerous" | "safe_or_shared_meaning" | "rejected" | null;
    risk: "high" | "medium" | "low" | null;
    reason: string;
    actualRu: string[];
  };
  candidate: {
    srKey: string;
    srLemma: string;
    srCyrillic: string;
    srLatin: string;
    ruFalseFriend: string;
  };
};

type ManualRecord = {
  sr: string;
  srCyrillic?: string;
  ruFalseFriend: string;
  actualRu: string[];
  risk: "high" | "medium" | "low";
  reason: string;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    review: string;
    manual: string;
  };
  dryRun: boolean;
  manualRowsRead: number;
  reviewRowsRead: number;
  approvedRows: number;
  skippedNotApproved: number;
  skippedDecisionNotApplicable: number;
  skippedDuplicate: number;
  skippedInvalid: number;
  appendedRows: number;
  appendedConfirmedRows: number;
  errors: Array<{
    line: number;
    message: string;
  }>;
  outputFiles: {
    manual: string;
    appendedJsonl: string;
    reportJson: string;
  };
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.review) {
    throw new Error("--review is required");
  }

  await mkdir(dirname(options.manual), { recursive: true });
  await mkdir(options.outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      review: options.review,
      manual: options.manual,
    },
    dryRun: options.dryRun,
    manualRowsRead: 0,
    reviewRowsRead: 0,
    approvedRows: 0,
    skippedNotApproved: 0,
    skippedDecisionNotApplicable: 0,
    skippedDuplicate: 0,
    skippedInvalid: 0,
    appendedRows: 0,
    appendedConfirmedRows: 0,
    errors: [],
    outputFiles: {
      manual: options.manual,
      appendedJsonl: join(options.outDir, "dangerous-word-review.appended.jsonl"),
      reportJson: join(options.outDir, "dangerous-word-review-apply-report.json"),
    },
  };

  const existing = await loadManualKeys(options.manual, report);
  const additions = await collectApprovedAdditions(options.review, existing, report);
  await writeAdditions(report.outputFiles.appendedJsonl, additions);

  if (!options.dryRun && additions.length > 0) {
    await rewriteManual(options.manual, additions);
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`approved=${report.approvedRows} appended=${report.appendedRows} dry_run=${options.dryRun}`);

  if (report.errors.length > 0) {
    process.exitCode = 1;
  }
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
      report.manualRowsRead += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return keys;
}

async function collectApprovedAdditions(
  reviewFile: string,
  existing: Set<string>,
  report: Report,
): Promise<ManualRecord[]> {
  const additions: ManualRecord[] = [];

  for await (const line of readLines(reviewFile)) {
    if (!line.trim()) {
      continue;
    }

    report.reviewRowsRead += 1;
    const review = JSON.parse(line) as ReviewRecord;

    if (review.reviewStatus !== "approved") {
      report.skippedNotApproved += 1;
      continue;
    }
    report.approvedRows += 1;

    if (!isPersistableDecision(review.decision.status)) {
      report.skippedDecisionNotApplicable += 1;
      continue;
    }

    const validationError = validateReview(review);
    if (validationError) {
      report.skippedInvalid += 1;
      report.errors.push({ line: report.reviewRowsRead, message: validationError });
      continue;
    }

    const manual: ManualRecord = {
      sr: review.candidate.srLatin || review.candidate.srLemma,
      srCyrillic: review.candidate.srCyrillic || undefined,
      ruFalseFriend: review.candidate.ruFalseFriend,
      actualRu: [...new Set(review.decision.actualRu.map(normalizeText).filter(Boolean))],
      risk: review.decision.risk ?? "medium",
      reason: normalizeText(review.decision.reason),
    };

    const key = manualPairKey(manual.sr, manual.ruFalseFriend);
    if (existing.has(key)) {
      report.skippedDuplicate += 1;
      continue;
    }
    existing.add(key);
    additions.push(manual);
    report.appendedRows += 1;
    report.appendedConfirmedRows += 1;
  }

  return additions;
}

function isPersistableDecision(status: ReviewRecord["decision"]["status"]): status is "confirmed_dangerous" {
  return status === "confirmed_dangerous";
}

function validateReview(review: ReviewRecord): string | null {
  if (!review.candidate?.srLemma && !review.candidate?.srLatin) {
    return "Missing candidate Serbian lemma";
  }
  if (!review.candidate?.ruFalseFriend) {
    return "Missing ruFalseFriend";
  }
  if (!review.decision.risk || !["high", "medium", "low"].includes(review.decision.risk)) {
    return "Missing or invalid decision.risk";
  }
  if (
    !Array.isArray(review.decision.actualRu) ||
    review.decision.actualRu.filter((item) => normalizeText(item)).length === 0
  ) {
    return "decision.actualRu must contain at least one value";
  }
  if (!normalizeText(review.decision.reason)) {
    return "decision.reason is required";
  }
  return null;
}

async function writeAdditions(file: string, additions: ManualRecord[]): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8" });

  try {
    for (const addition of additions) {
      await writeJsonLine(out, addition);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

async function rewriteManual(file: string, additions: ManualRecord[]): Promise<void> {
  const existingLines: string[] = [];

  try {
    for await (const line of readLines(file)) {
      if (line.trim()) {
        existingLines.push(line);
      }
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  const tempFile = `${file}.tmp`;
  const out = createWriteStream(tempFile, { encoding: "utf8" });

  try {
    for (const line of existingLines) {
      if (!out.write(`${line}\n`)) {
        await once(out, "drain");
      }
    }
    for (const addition of additions) {
      await writeJsonLine(out, addition);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  await rename(tempFile, file);
}

function manualPairKey(sr: string, ruFalseFriend: string): string {
  return `${normalizeSerbian(sr)}|${normalizeRussian(ruFalseFriend)}`;
}

function normalizeSerbian(value: string): string {
  return normalizeText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLocaleLowerCase("sr")
    .replace(/[^a-zčćšžđа-яђјљњћџш]/giu, "");
}

function normalizeRussian(value: string): string {
  return normalizeText(value).toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/[^а-я]/gu, "");
}

function normalizeText(value: string | undefined): string {
  return (value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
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
    manual: "data/dictionaries/dangerous-words.manual.jsonl",
    outDir: "data/dictionaries/review",
    dryRun: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--review") {
      options.review = requireValue(arg, next);
      index += 1;
    } else if (arg === "--manual") {
      options.manual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/setup/apply-dangerous-word-review.ts --review <file> [options]

Options:
  --review <file>      Filled dangerous-word-review JSONL.
  --manual <file>      Manual dictionary to update. Default: data/dictionaries/dangerous-words.manual.jsonl.
  --out-dir <dir>      Audit output directory. Default: data/dictionaries/review.
  --dry-run            Validate and write appended audit file without modifying manual.

Persists only records where:
  reviewStatus == "approved"
  decision.status == "confirmed_dangerous"

The manual dictionary is a confirmed-dangerous allowlist: every persisted record can set the ! marker.
Safe or rejected review decisions are ignored by this writer.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`apply-dangerous-word-review failed: ${message}`);
  process.exitCode = 1;
});
