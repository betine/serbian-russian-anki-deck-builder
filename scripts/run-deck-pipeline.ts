import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parsePositiveInt, parsePositiveNumber, requireValue } from "./utils/args.ts";
import { normalizeSerbianWordList, parseWordListEntries } from "./utils/word-list.ts";

type TargetAlphabet = "latin" | "cyrillic";
type WindowsSandbox = "elevated" | "unelevated";
type PipelineMode = "general" | "fixed";

type Options = {
  task: string;
  runId: string;
  count: number;
  deckName: string;
  packageName: string;
  runsDir: string;
  targetAlphabet: TargetAlphabet;
  requiredWords: string[];
  requiredWordsFile?: string;
  exactList: boolean;
  workspace: string;
  codexBin: string;
  model: string;
  semanticReasoningEffort: string;
  semanticFitReasoningEffort: string;
  correctionReasoningEffort: string;
  semanticTimeoutMinutes: number;
  semanticFitTimeoutMinutes: number;
  correctionTimeoutMinutes: number;
  windowsSandbox?: WindowsSandbox;
  concurrency: number;
  selectionMultiplier: number;
  semanticFitBatchSize: number;
  correctionBatchSize: number;
  simplifySerbianExamples: boolean;
  force: boolean;
  dryRun: boolean;
};

type CommandStep = {
  id: string;
  title: string;
  command: string;
  args: string[];
};

type StepReport = {
  id: string;
  title: string;
  command: string;
  startedAt?: string;
  finishedAt?: string;
  status: "planned" | "completed" | "failed" | "skipped";
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
};

type PipelineReport = {
  startedAt: string;
  finishedAt?: string;
  status: "planned" | "completed" | "failed";
  runDir: string;
  options: Omit<Options, "requiredWords"> & { mode: PipelineMode; requiredWordsCount: number };
  steps: StepReport[];
  finalOutputs: {
    tsv: string;
    htmlPreview: string;
    apkg: string;
  };
  error?: string;
};

const DEFAULT_MODEL = "mini";
const DEFAULT_SEMANTIC_REASONING_EFFORT = "low";
const DEFAULT_SEMANTIC_FIT_REASONING_EFFORT = "low";
const DEFAULT_CORRECTION_REASONING_EFFORT = "medium";

const REQUIRED_INDEXES = [
  "data/lemma-index/lemma-frequency.jsonl",
  "data/lemma-index/form-to-lemma.jsonl",
  "data/corpus-index/examples-by-form.jsonl",
  "data/corpus-index/collocations.jsonl",
  "data/dictionaries/dangerous-word-candidates.jsonl",
  "data/dictionaries/dangerous-words.manual.jsonl",
  "data/dictionaries/dangerous-words.safe.manual.jsonl",
  "data/grammar-index/grammar-forms.jsonl",
  "data/grammar-index/noun-paradigms.jsonl",
  "data/grammar-index/noun-animacy.jsonl",
  "data/wiktionary-sr/lemmas.merged.jsonl",
];

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  const runDir = join(options.runsDir, options.runId);
  await mkdir(runDir, { recursive: true });

  if (!options.dryRun) {
    assertPreconditions(options.workspace);
  }

  const steps = buildSteps(options, runDir);
  const reportPath = join(runDir, "pipeline-report.json");
  const reportOptions = {
    mode: pipelineMode(options),
    task: options.task,
    runId: options.runId,
    count: options.count,
    deckName: options.deckName,
    packageName: options.packageName,
    runsDir: options.runsDir,
    targetAlphabet: options.targetAlphabet,
    requiredWordsCount: options.requiredWords.length,
    requiredWordsFile: options.requiredWordsFile,
    exactList: options.exactList,
    workspace: options.workspace,
    codexBin: options.codexBin,
    model: options.model,
    semanticReasoningEffort: options.semanticReasoningEffort,
    semanticFitReasoningEffort: options.semanticFitReasoningEffort,
    correctionReasoningEffort: options.correctionReasoningEffort,
    semanticTimeoutMinutes: options.semanticTimeoutMinutes,
    semanticFitTimeoutMinutes: options.semanticFitTimeoutMinutes,
    correctionTimeoutMinutes: options.correctionTimeoutMinutes,
    windowsSandbox: options.windowsSandbox,
    concurrency: options.concurrency,
    selectionMultiplier: options.selectionMultiplier,
    semanticFitBatchSize: options.semanticFitBatchSize,
    correctionBatchSize: options.correctionBatchSize,
    simplifySerbianExamples: options.simplifySerbianExamples,
    force: options.force,
    dryRun: options.dryRun,
  };

  const report: PipelineReport = {
    startedAt: new Date().toISOString(),
    status: "planned",
    runDir,
    options: reportOptions,
    steps: steps.map((step) => ({
      id: step.id,
      title: step.title,
      command: formatCommand(step.command, step.args),
      status: "planned",
    })),
    finalOutputs: {
      tsv: join(runDir, "13-export", "cards.tsv"),
      htmlPreview: join(runDir, "13-export", "cards-preview.html"),
      apkg: join(runDir, "13-export", options.packageName),
    },
  };
  await writeReport(reportPath, report);

  if (options.dryRun) {
    for (const step of steps) {
      console.error(`[plan] ${step.id} ${step.title}`);
      console.error(`       ${formatCommand(step.command, step.args)}`);
    }
    report.finishedAt = new Date().toISOString();
    await writeReport(reportPath, report);
    console.error(`pipeline_plan=${reportPath}`);
    return;
  }

  try {
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const stepReport = report.steps[index];
      console.error(`\n== ${index + 1}/${steps.length} ${step.id} ${step.title} ==`);
      console.error(formatCommand(step.command, step.args));
      stepReport.startedAt = new Date().toISOString();
      const result = await runCommand(step, options.workspace);
      stepReport.finishedAt = new Date().toISOString();
      stepReport.exitCode = result.exitCode;
      stepReport.signal = result.signal;
      stepReport.status = result.exitCode === 0 ? "completed" : "failed";
      await writeReport(reportPath, report);
      if (result.exitCode !== 0) {
        throw new Error(`${step.id} ${step.title} failed with exitCode=${result.exitCode}`);
      }
    }

    report.status = "completed";
    report.finishedAt = new Date().toISOString();
    await writeReport(reportPath, report);
    console.error(`\npipeline_completed=${reportPath}`);
    console.error(`tsv=${report.finalOutputs.tsv}`);
    console.error(`html=${report.finalOutputs.htmlPreview}`);
    console.error(`apkg=${report.finalOutputs.apkg}`);
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : String(error);
    report.finishedAt = new Date().toISOString();
    await writeReport(reportPath, report);
    throw error;
  }
}

function buildSteps(options: Options, runDir: string): CommandStep[] {
  const semanticRequest = join(runDir, "01-request", "semantic-request.json");
  const selectedWords = join(runDir, "02-word-selection", "selected-words.jsonl");
  const rawUsageExamples = join(runDir, "03-usage-examples", "usage-examples.jsonl");
  const fitUsageExamples = join(runDir, "04-semantic-fit", "usage-examples.jsonl");
  const usageExamplesForCards = options.exactList ? rawUsageExamples : fitUsageExamples;
  const dangerousWords = join(runDir, "05-dangerous-words", "dangerous-words.jsonl");
  const cardDrafts = join(runDir, "06-card-drafts", "card-drafts.jsonl");
  const draftValidation = join(runDir, "07-validation", "validation-report.json");
  const correctionDir = join(runDir, "08-correction");
  const correctedCards = join(correctionDir, "corrected-cards.jsonl");
  const accentedCards = join(runDir, "09-accents", "accented-cards.jsonl");
  const normalizedCards = join(runDir, "11-normalize-alphabet", "normalized-cards.jsonl");

  const steps: CommandStep[] = [
    nodeStep("01", "Prepare semantic request", "prepare-semantic-request.ts", [
      "--task",
      options.task,
      "--target-count",
      String(options.count),
      "--target-alphabet",
      options.targetAlphabet,
      "--run-id",
      options.runId,
      "--runs-dir",
      options.runsDir,
      "--workspace",
      options.workspace,
      "--codex-bin",
      options.codexBin,
      "--model",
      options.model,
      "--model-reasoning-effort",
      options.semanticReasoningEffort,
      "--timeout-minutes",
      String(options.semanticTimeoutMinutes),
      "--sandbox",
      "read-only",
      ...windowsSandboxArgs(options),
      ...requiredWordArgs(options),
      ...exactListArgs(options),
    ]),
    nodeStep("02", "Select candidate words", "select-words.ts", [
      "--request-json",
      semanticRequest,
      "--run-id",
      options.runId,
      "--runs-dir",
      options.runsDir,
      ...wordSelectionModeArgs(options),
    ]),
    nodeStep("03", "Select usage examples", "select-usage-examples.ts", ["--selected-words", selectedWords]),
    ...(!options.exactList
      ? [nodeStep("04", "Semantic fit and prune", "semantic-fit-usage-examples.ts", [
      "--usage-examples",
      rawUsageExamples,
      "--request-json",
      semanticRequest,
      "--out-dir",
      join(runDir, "04-semantic-fit"),
      "--model",
      options.model,
      "--model-reasoning-effort",
      options.semanticFitReasoningEffort,
      "--concurrency",
      String(options.concurrency),
      "--batch-size",
      String(options.semanticFitBatchSize),
      "--target-count",
      String(options.count),
      "--timeout-minutes",
      String(options.semanticFitTimeoutMinutes),
      "--sandbox",
      "read-only",
      ...windowsSandboxArgs(options),
      ...forceArgs(options),
    ])]
      : []),
    nodeStep("05", "Detect dangerous words", "detect-dangerous-words.ts", [
      "--usage-examples",
      usageExamplesForCards,
      "--out-dir",
      join(runDir, "05-dangerous-words"),
    ]),
    nodeStep("06", "Draft cards", "draft-cards.ts", [
      "--usage-examples",
      usageExamplesForCards,
      "--dangerous-words",
      dangerousWords,
      "--out-dir",
      join(runDir, "06-card-drafts"),
    ]),
    nodeStep("07", "Validate drafts", "validate-cards.ts", [
      "--cards",
      cardDrafts,
      "--out-dir",
      join(runDir, "07-validation"),
      "--mode",
      "draft",
      "--fail-on-error",
    ]),
    nodeStep("08-prepare", "Prepare correction batches", "correct-cards.ts", [
      "--cards",
      cardDrafts,
      "--validation",
      draftValidation,
      "--out-dir",
      correctionDir,
      "--batch-size",
      String(options.correctionBatchSize),
      ...simplifyArgs(options),
    ]),
    nodeStep("08-run", "Run correction batches", "run-correction-batches.ts", [
      "--batches-dir",
      join(correctionDir, "batches"),
      "--workspace",
      options.workspace,
      "--codex-bin",
      options.codexBin,
      "--concurrency",
      String(options.concurrency),
      "--model",
      options.model,
      "--model-reasoning-effort",
      options.correctionReasoningEffort,
      "--timeout-minutes",
      String(options.correctionTimeoutMinutes),
      "--sandbox",
      "read-only",
      ...windowsSandboxArgs(options),
      ...forceArgs(options),
    ]),
    nodeStep("08-merge", "Merge corrected cards", "correct-cards.ts", [
      "--cards",
      cardDrafts,
      "--llm-output-dir",
      join(correctionDir, "batches"),
      "--out-dir",
      correctionDir,
      ...simplifyArgs(options),
    ]),
    nodeStep("09", "Validate corrected cards", "validate-cards.ts", [
      "--cards",
      correctedCards,
      "--out-dir",
      join(correctionDir, "validation-corrected"),
      "--mode",
      "corrected",
      "--fail-on-error",
    ]),
    nodeStep("10", "Add accents", "add-accents.ts", [
      "--cards",
      correctedCards,
      "--out-dir",
      join(runDir, "09-accents"),
    ]),
    nodeStep("11", "Harvest low-trust lexicon", "harvest-sr-ru-lexicon-from-cards.ts", [
      "--cards",
      accentedCards,
      "--out-dir",
      join(runDir, "10-harvest-lexicon"),
    ]),
    nodeStep("12", "Normalize alphabet", "normalize-card-alphabet.ts", [
      "--cards",
      accentedCards,
      "--out-dir",
      join(runDir, "11-normalize-alphabet"),
      "--request-json",
      semanticRequest,
      "--target",
      options.targetAlphabet,
    ]),
    nodeStep("13-validate", "Final validation", "validate-cards.ts", [
      "--cards",
      normalizedCards,
      "--out-dir",
      join(runDir, "12-final-validation"),
      "--mode",
      "final",
      "--fail-on-error",
    ]),
    nodeStep("13-export-preview", "Export TSV and HTML preview", "export-ankii-cards.ts", [
      "--cards",
      normalizedCards,
      "--out-dir",
      join(runDir, "13-export"),
      "--deck-name",
      options.deckName,
    ]),
    nodeStep("13-export-apkg", "Export APKG", "export-anki-package.ts", [
      "--cards",
      normalizedCards,
      "--out-dir",
      join(runDir, "13-export"),
      "--deck-name",
      options.deckName,
      "--package-name",
      options.packageName,
    ]),
  ];

  return steps;
}

function nodeStep(id: string, title: string, script: string, args: string[]): CommandStep {
  return {
    id,
    title,
    command: process.execPath,
    args: [join("scripts", "pipeline", script), ...args],
  };
}

function requiredWordArgs(options: Options): string[] {
  const args: string[] = [];
  for (const word of options.requiredWords) {
    args.push("--required-word", word);
  }
  if (options.requiredWordsFile) {
    args.push("--required-words-file", options.requiredWordsFile);
  }
  return args;
}

function exactListArgs(options: Options): string[] {
  return options.exactList ? ["--exact-list"] : [];
}

function wordSelectionModeArgs(options: Options): string[] {
  if (!options.exactList) {
    return ["--selection-multiplier", String(options.selectionMultiplier)];
  }

  return ["--exact-list", "--min-frequency", "1", "--min-confidence", "1", "--max-ambiguity-ratio", "1"];
}

function windowsSandboxArgs(options: Options): string[] {
  return options.windowsSandbox ? ["--windows-sandbox", options.windowsSandbox] : [];
}

function forceArgs(options: Options): string[] {
  return options.force ? ["--force"] : [];
}

function simplifyArgs(options: Options): string[] {
  return options.simplifySerbianExamples ? ["--simplify-serbian-examples"] : [];
}

function runCommand(step: CommandStep, cwd: string): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(step.command, step.args, {
      cwd,
      env: process.env,
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("close", (exitCode, signal) => {
      resolvePromise({ exitCode, signal });
    });
  });
}

function assertPreconditions(workspace: string): void {
  const missing = REQUIRED_INDEXES.filter((file) => !existsSync(resolve(workspace, file)));
  if (missing.length === 0) {
    return;
  }

  throw new Error(
    [
      "Missing local data indexes:",
      ...missing.map((file) => `- ${file}`),
      "",
      "Run setup from a normal shell before deck generation:",
      "npm run setup",
    ].join("\n"),
  );
}

function parseArgs(args: string[]): Options {
  const partial: Partial<Options> = {
    deckName: "Serbian Ankii",
    packageName: "serbian-ankii.apkg",
    runsDir: "runs",
    targetAlphabet: "latin",
    requiredWords: [],
    exactList: false,
    workspace: process.cwd(),
    codexBin: process.platform === "win32" ? "codex.cmd" : "codex",
    model: process.env.SERBIAN_ANKII_CODEX_MODEL?.trim() || DEFAULT_MODEL,
    semanticReasoningEffort: DEFAULT_SEMANTIC_REASONING_EFFORT,
    semanticFitReasoningEffort: DEFAULT_SEMANTIC_FIT_REASONING_EFFORT,
    correctionReasoningEffort: DEFAULT_CORRECTION_REASONING_EFFORT,
    semanticTimeoutMinutes: 5,
    semanticFitTimeoutMinutes: 10,
    correctionTimeoutMinutes: 45,
    windowsSandbox: defaultWindowsSandbox(),
    concurrency: 2,
    selectionMultiplier: 10,
    semanticFitBatchSize: 10,
    correctionBatchSize: 5,
    simplifySerbianExamples: true,
    force: false,
    dryRun: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--task") {
      partial.task = requireValue(arg, next);
      index += 1;
    } else if (arg === "--run-id") {
      partial.runId = requireValue(arg, next);
      index += 1;
    } else if (arg === "--count" || arg === "--target-count") {
      partial.count = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--deck-name") {
      partial.deckName = requireValue(arg, next);
      index += 1;
    } else if (arg === "--package-name") {
      partial.packageName = requireValue(arg, next);
      index += 1;
    } else if (arg === "--runs-dir") {
      partial.runsDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--target-alphabet") {
      partial.targetAlphabet = parseTargetAlphabet(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--required-word") {
      partial.requiredWords?.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--required-words-file") {
      partial.requiredWordsFile = requireValue(arg, next);
      index += 1;
    } else if (arg === "--mode") {
      partial.exactList = parsePipelineMode(requireValue(arg, next), arg) === "fixed";
      index += 1;
    } else if (arg === "--exact-list") {
      partial.exactList = true;
    } else if (arg === "--workspace") {
      partial.workspace = resolve(requireValue(arg, next));
      index += 1;
    } else if (arg === "--codex-bin") {
      partial.codexBin = requireValue(arg, next);
      index += 1;
    } else if (arg === "--model") {
      partial.model = requireValue(arg, next);
      index += 1;
    } else if (arg === "--semantic-reasoning-effort") {
      partial.semanticReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--semantic-fit-reasoning-effort") {
      partial.semanticFitReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--correction-reasoning-effort") {
      partial.correctionReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--semantic-timeout-minutes") {
      partial.semanticTimeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--semantic-fit-timeout-minutes") {
      partial.semanticFitTimeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--correction-timeout-minutes") {
      partial.correctionTimeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--windows-sandbox") {
      partial.windowsSandbox = parseWindowsSandbox(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--concurrency") {
      partial.concurrency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--selection-multiplier") {
      partial.selectionMultiplier = parsePositiveNumber(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--semantic-fit-batch-size") {
      partial.semanticFitBatchSize = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--correction-batch-size") {
      partial.correctionBatchSize = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--preserve-corpus-examples") {
      partial.simplifySerbianExamples = false;
    } else if (arg === "--force") {
      partial.force = true;
    } else if (arg === "--dry-run") {
      partial.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!partial.task?.trim()) {
    throw new Error("--task is required");
  }
  if (partial.exactList && !partial.requiredWordsFile && (partial.requiredWords?.length ?? 0) === 0) {
    throw new Error("--mode fixed / --exact-list requires --required-word or --required-words-file");
  }

  const runId = partial.runId?.trim() || createRunId(partial.task);
  const workspace = partial.workspace ?? process.cwd();
  const requiredWords = partial.requiredWords ?? [];
  const exactList = partial.exactList ?? false;
  const count = resolveTargetCount({
    explicitCount: partial.count,
    exactList,
    requiredWords,
    requiredWordsFile: partial.requiredWordsFile,
    workspace,
  });

  return {
    task: partial.task,
    runId,
    count,
    deckName: partial.deckName ?? "Serbian Ankii",
    packageName: partial.packageName ?? "serbian-ankii.apkg",
    runsDir: partial.runsDir ?? "runs",
    targetAlphabet: partial.targetAlphabet ?? "latin",
    requiredWords,
    requiredWordsFile: partial.requiredWordsFile,
    exactList,
    workspace,
    codexBin: partial.codexBin ?? (process.platform === "win32" ? "codex.cmd" : "codex"),
    model: partial.model ?? DEFAULT_MODEL,
    semanticReasoningEffort: partial.semanticReasoningEffort ?? DEFAULT_SEMANTIC_REASONING_EFFORT,
    semanticFitReasoningEffort: partial.semanticFitReasoningEffort ?? DEFAULT_SEMANTIC_FIT_REASONING_EFFORT,
    correctionReasoningEffort: partial.correctionReasoningEffort ?? DEFAULT_CORRECTION_REASONING_EFFORT,
    semanticTimeoutMinutes: partial.semanticTimeoutMinutes ?? 5,
    semanticFitTimeoutMinutes: partial.semanticFitTimeoutMinutes ?? 10,
    correctionTimeoutMinutes: partial.correctionTimeoutMinutes ?? 45,
    windowsSandbox: partial.windowsSandbox,
    concurrency: partial.concurrency ?? 2,
    selectionMultiplier: partial.selectionMultiplier ?? 10,
    semanticFitBatchSize: partial.semanticFitBatchSize ?? 10,
    correctionBatchSize: partial.correctionBatchSize ?? 5,
    simplifySerbianExamples: partial.simplifySerbianExamples ?? true,
    force: partial.force ?? false,
    dryRun: partial.dryRun ?? false,
  };
}

function resolveTargetCount(options: {
  explicitCount?: number;
  exactList: boolean;
  requiredWords: string[];
  requiredWordsFile?: string;
  workspace: string;
}): number {
  if (!options.exactList) {
    return options.explicitCount ?? 100;
  }

  const inferredCount = inferFixedRequiredWordCount(options.requiredWords, options.requiredWordsFile, options.workspace);
  if (inferredCount === 0) {
    throw new Error("--mode fixed / --exact-list requires at least one non-empty required word");
  }
  if (options.explicitCount !== undefined && options.explicitCount !== inferredCount) {
    throw new Error(
      `--count (${options.explicitCount}) does not match fixed required word count (${inferredCount}); omit --count or fix the word list`,
    );
  }
  return inferredCount;
}

function inferFixedRequiredWordCount(requiredWords: string[], requiredWordsFile: string | undefined, workspace: string): number {
  const fileEntries = requiredWordsFile
    ? parseWordListEntries(readFileSync(resolve(workspace, requiredWordsFile), "utf8"), { allowPhrases: true })
    : [];
  return normalizeSerbianWordList([...requiredWords, ...fileEntries.map((entry) => entry.word)], { allowPhrases: true }).length;
}

function defaultWindowsSandbox(): WindowsSandbox | undefined {
  return process.platform === "win32" ? "unelevated" : undefined;
}

function pipelineMode(options: Pick<Options, "exactList">): PipelineMode {
  return options.exactList ? "fixed" : "general";
}

function parsePipelineMode(value: string, arg: string): PipelineMode {
  if (value === "general" || value === "fixed") {
    return value;
  }
  throw new Error(`${arg} must be general or fixed`);
}

function parseTargetAlphabet(value: string, arg: string): TargetAlphabet {
  if (value === "latin" || value === "cyrillic") {
    return value;
  }
  throw new Error(`${arg} must be latin or cyrillic`);
}

function parseWindowsSandbox(value: string, arg: string): WindowsSandbox {
  if (value === "elevated" || value === "unelevated") {
    return value;
  }
  throw new Error(`${arg} must be elevated or unelevated`);
}

function createRunId(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return `${new Date().toISOString().slice(0, 10)}-${slug || "deck"}`;
}

function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map(quoteArg).join(" ");
}

function quoteArg(value: string): string {
  if (/^[\w./:=-]+$/u.test(value)) {
    return value;
  }
  return `"${value.replace(/"/gu, '\\"')}"`;
}

async function writeReport(path: string, report: PipelineReport): Promise<void> {
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/run-deck-pipeline.ts --task <text> --run-id <id> --deck-name <name> [options]

Options:
  --task <text>                         User deck request.
  --mode <general|fixed>                Generation mode. Default: general.
  --run-id <id>                         Stable run id under --runs-dir. Default: generated from task.
  --count <n>                           Target card count. Default in general mode: 100.
                                        In fixed mode, inferred from required words; if supplied,
                                        it must match the required word count.
  --deck-name <name>                    Deck name for TSV/APKG. Default: Serbian Ankii.
  --package-name <file.apkg>            APKG filename. Default: serbian-ankii.apkg.
  --runs-dir <dir>                      Runs root. Default: runs.
  --target-alphabet <latin|cyrillic>    Card alphabet. Default: latin.
  --required-word <word|phrase>         Explicit required word/phrase. Can be repeated.
  --required-words-file <file>          Required words/phrases, one per line or comma-separated; use "word :: hint" for ambiguous senses.
  --exact-list                          Backward-compatible alias for --mode fixed.
  --model <name>                        Codex model or alias used by LLM steps. Default: ${DEFAULT_MODEL}.
  --semantic-reasoning-effort <level>   Step 01 reasoning. Default: ${DEFAULT_SEMANTIC_REASONING_EFFORT}.
  --semantic-fit-reasoning-effort <lvl> Step 04 reasoning. Default: ${DEFAULT_SEMANTIC_FIT_REASONING_EFFORT}.
  --correction-reasoning-effort <level> Step 08 reasoning. Default: ${DEFAULT_CORRECTION_REASONING_EFFORT}.
  --concurrency <n>                     Parallel Codex batch processes. Default: 2.
  --selection-multiplier <n>            Candidate pool multiplier. Default: 10.
  --semantic-fit-batch-size <n>         Step 04 rows per LLM batch. Default: 10.
  --correction-batch-size <n>           Step 08 cards per LLM batch. Default: 5.
  --preserve-corpus-examples            Do not simplify Serbian examples in correction.
  --windows-sandbox <elevated|unelevated>
                                         Default on Windows: unelevated.
  --force                               Rerun LLM batches instead of reusing valid outputs.
  --dry-run                             Print and record command plan without running.

Modes:
  general                               Use the task as a topic. Step 01 builds a semantic request,
                                        Step 02 selects count * selection-multiplier candidates,
                                        and Step 04 uses LLM semantic-fit over examples to prune.
  fixed                                 Use only --required-word/--required-words-file items.
                                        Count is inferred from the fixed list. No semantic expansion
                                        and no semantic-fit pruning.

Final outputs:
  runs/<RUN_ID>/13-export/cards.tsv
  runs/<RUN_ID>/13-export/cards-preview.html
  runs/<RUN_ID>/13-export/serbian-ankii.apkg
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
