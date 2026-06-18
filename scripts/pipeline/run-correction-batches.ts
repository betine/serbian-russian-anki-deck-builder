import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { isPlainObject } from "../utils/object.ts";

type WindowsSandbox = "elevated" | "unelevated";

type Options = {
  manifest?: string;
  batchesDir?: string;
  workspace: string;
  codexBin: string;
  concurrency: number;
  timeoutMinutes: number;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  windowsSandbox?: WindowsSandbox;
  force: boolean;
  dryRun: boolean;
  validateOnly: boolean;
  recoverFromLastMessage: boolean;
  ephemeral: boolean;
  model: string;
  modelReasoningEffort: string;
};

type LlmBatchManifest = {
  generatedAt: string;
  batchSize: number;
  simplifySerbianExamples?: boolean;
  totalRows: number;
  batchCount: number;
  batches: LlmBatchRecord[];
};

type LlmBatchRecord = {
  part: string;
  rows: number;
  keys: string[];
  prompt: string;
  input: string;
  output: string;
};

type BatchRunStatus = "planned" | "skipped" | "completed" | "failed";

type BatchRunResult = {
  part: string;
  keys: string[];
  output: string;
  status: BatchRunStatus;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  message?: string;
  stdoutLog?: string;
  stderrLog?: string;
  lastMessageFile?: string;
  recoveredFromLastMessage?: boolean;
};

type CodexExecResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  outputText: string;
};

type RunReport = {
  startedAt: string;
  finishedAt?: string;
  manifest: string;
  options: {
    workspace: string;
    codexBin: string;
    concurrency: number;
    timeoutMinutes: number;
    sandbox: string;
    windowsSandbox?: string;
    force: boolean;
    dryRun: boolean;
    validateOnly: boolean;
    recoverFromLastMessage: boolean;
    ephemeral: boolean;
    model: string;
    modelReasoningEffort: string;
  };
  manifestSummary: {
    batchSize: number;
    simplifySerbianExamples: boolean;
    totalRows: number;
    batchCount: number;
  };
  statusCounts: Record<BatchRunStatus, number>;
  batches: BatchRunResult[];
};

type LlmOutputRecord = {
  key?: unknown;
  translationRu?: unknown;
  finalExamples?: unknown;
};

const DEFAULT_CODEX_MODEL = "gpt-5.4-mini";
const DEFAULT_CODEX_REASONING_EFFORT = "medium";
const CODEX_MODEL_ALIASES: Record<string, string> = {
  spark: "gpt-5.3-codex-spark",
  "5.3-spark": "gpt-5.3-codex-spark",
  "gpt-5.3-spark": "gpt-5.3-codex-spark",
  "gpt-5.3-codex-spark": "gpt-5.3-codex-spark",
  mini: "gpt-5.4-mini",
  "5.4-mini": "gpt-5.4-mini",
  "gpt-5.4-mini": "gpt-5.4-mini",
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  const manifestPath = resolveManifestPath(options);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as LlmBatchManifest;
  const batchesDir = dirname(manifestPath);
  await mkdir(batchesDir, { recursive: true });

  const report: RunReport = {
    startedAt: new Date().toISOString(),
    manifest: manifestPath,
    options: {
      workspace: options.workspace,
      codexBin: options.codexBin,
      concurrency: options.concurrency,
      timeoutMinutes: options.timeoutMinutes,
      sandbox: options.sandbox,
      windowsSandbox: options.windowsSandbox,
      force: options.force,
      dryRun: options.dryRun,
      validateOnly: options.validateOnly,
      recoverFromLastMessage: options.recoverFromLastMessage,
      ephemeral: options.ephemeral,
      model: options.model,
      modelReasoningEffort: options.modelReasoningEffort,
    },
    manifestSummary: {
      batchSize: manifest.batchSize,
      simplifySerbianExamples: manifest.simplifySerbianExamples === true,
      totalRows: manifest.totalRows,
      batchCount: manifest.batchCount,
    },
    statusCounts: {
      planned: 0,
      skipped: 0,
      completed: 0,
      failed: 0,
    },
    batches: [],
  };

  const reportPath = join(batchesDir, "codex-run-report.json");
  const batches = manifest.batches.map((batch) => absolutizeBatch(batch, options.workspace));

  if (options.dryRun) {
    report.batches = batches.map((batch) => ({
      part: batch.part,
      keys: batch.keys,
      output: batch.output,
      status: "planned",
      message: `Would run ${batch.keys.length} keys`,
    }));
    report.statusCounts.planned = report.batches.length;
    report.finishedAt = new Date().toISOString();
    await writeReport(reportPath, report);
    printSummary(report);
    return;
  }

  if (options.validateOnly) {
    report.batches = await Promise.all(
      batches.map(async (batch) => {
        const validation = await validateBatchOutput(batch, manifest);
        return {
          part: batch.part,
          keys: batch.keys,
          output: batch.output,
          status: validation.ok ? "completed" : "failed",
          message: validation.ok ? "Existing output is valid" : validation.error,
        };
      }),
    );
    countStatuses(report);
    report.finishedAt = new Date().toISOString();
    await writeReport(reportPath, report);
    printSummary(report);
    if (report.statusCounts.failed > 0) {
      process.exitCode = 1;
    }
    return;
  }

  const results = await runQueue(batches, manifest, options, reportPath, report);
  report.batches = results;
  countStatuses(report);
  report.finishedAt = new Date().toISOString();
  await writeReport(reportPath, report);
  printSummary(report);

  if (report.statusCounts.failed > 0) {
    process.exitCode = 1;
  }
}

async function runQueue(
  batches: LlmBatchRecord[],
  manifest: LlmBatchManifest,
  options: Options,
  reportPath: string,
  report: RunReport,
): Promise<BatchRunResult[]> {
  const results: BatchRunResult[] = [];
  let nextIndex = 0;

  async function worker(workerId: number): Promise<void> {
    while (nextIndex < batches.length) {
      const batch = batches[nextIndex];
      nextIndex += 1;
      const result = await runOneBatch(batch, manifest, options, workerId);
      results.push(result);
      report.batches = [...results].sort((a, b) => a.part.localeCompare(b.part));
      countStatuses(report);
      await writeReport(reportPath, report);
    }
  }

  const workerCount = Math.min(options.concurrency, batches.length);
  await Promise.all(Array.from({ length: workerCount }, (_, index) => worker(index + 1)));
  return results.sort((a, b) => a.part.localeCompare(b.part));
}

async function runOneBatch(
  batch: LlmBatchRecord,
  manifest: LlmBatchManifest,
  options: Options,
  workerId: number,
): Promise<BatchRunResult> {
  const startedAt = new Date().toISOString();
  const logsDir = dirname(batch.output);
  const stdoutLog = join(logsDir, `codex-run.part-${batch.part}.stdout.log`);
  const stderrLog = join(logsDir, `codex-run.part-${batch.part}.stderr.log`);
  const lastMessageFile = join(logsDir, `codex-last-message.part-${batch.part}.txt`);

  const existing = await validateExistingOutput(batch, manifest);
  if (!options.force && existing.ok) {
    return {
      part: batch.part,
      keys: batch.keys,
      output: batch.output,
      status: "skipped",
      startedAt,
      finishedAt: new Date().toISOString(),
      message: "Output already exists and is valid",
    };
  }
  if (!options.force && existing.exists && !existing.empty && !existing.ok) {
    return {
      part: batch.part,
      keys: batch.keys,
      output: batch.output,
      status: "failed",
      startedAt,
      finishedAt: new Date().toISOString(),
      message: `Existing output is invalid; use --force to rerun. ${existing.error}`,
    };
  }

  await writeFile(batch.output, "", "utf8");
  await writeFile(stdoutLog, "", "utf8");
  await writeFile(stderrLog, "", "utf8");
  await writeFile(lastMessageFile, "", "utf8");

  console.error(`worker=${workerId} part=${batch.part} start keys=${batch.keys.join(",")}`);
  const codexResult = await runCodexExec(batch, options, stdoutLog, stderrLog, lastMessageFile);

  let recoveredFromLastMessage = false;
  const capturedFromResponse = await writeOutputFromCodexResponseIfValid(batch, manifest, codexResult.outputText);
  if (!capturedFromResponse && options.recoverFromLastMessage) {
    recoveredFromLastMessage = await recoverOutputFromLastMessageIfNeeded(batch, manifest, lastMessageFile);
  }

  const validation = await validateBatchOutput(batch, manifest);
  const status = codexResult.exitCode === 0 && validation.ok ? "completed" : "failed";
  const message = validation.ok
    ? capturedFromResponse
      ? "Completed; output captured from Codex response"
      : recoveredFromLastMessage
      ? "Completed; output recovered from last message"
      : "Completed"
    : validation.error;

  console.error(`worker=${workerId} part=${batch.part} ${status}${message ? `: ${message}` : ""}`);

  return {
    part: batch.part,
    keys: batch.keys,
    output: batch.output,
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode: codexResult.exitCode,
    signal: codexResult.signal,
    message,
    stdoutLog,
    stderrLog,
    lastMessageFile,
    recoveredFromLastMessage,
  };
}

async function runCodexExec(
  batch: LlmBatchRecord,
  options: Options,
  stdoutLog: string,
  stderrLog: string,
  lastMessageFile: string,
): Promise<CodexExecResult> {
  const args = [
    "exec",
  ];
  appendWindowsSandboxArgs(args, options.windowsSandbox);
  args.push(
    "--skip-git-repo-check",
    "--sandbox",
    options.sandbox,
    "-C",
    options.workspace,
    "-o",
    lastMessageFile,
  );
  if (options.ephemeral) {
    args.push("--ephemeral");
  }
  args.push("--model", options.model);
  args.push("-c", `model_reasoning_effort=${options.modelReasoningEffort}`);
  args.push("-");

  const prompt = await buildRunnerPrompt(batch);
  const spawnSpec = buildCodexSpawnSpec(options.codexBin, args);
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd: options.workspace,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(prompt);

  const timeoutMs = options.timeoutMinutes * 60 * 1000;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);

  const result = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode, signal) => {
      resolvePromise({ exitCode, signal });
    });
  });

  clearTimeout(timeout);
  await Promise.all([
    writeFile(stdoutLog, stdout, "utf8"),
    writeFile(stderrLog, `${stderr}${timedOut ? `\nTimed out after ${options.timeoutMinutes} minutes.\n` : ""}`, "utf8"),
  ]);

  const lastMessage = existsSync(lastMessageFile) ? await readFile(lastMessageFile, "utf8") : "";
  const outputText = lastMessage.trim() ? lastMessage : stdout;
  return { ...result, outputText };
}

function buildCodexSpawnSpec(codexBin: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") {
    return { command: codexBin, args };
  }

  const commandLine = [codexBin, ...args].map(quoteWindowsCmdArg).join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", commandLine],
  };
}

function quoteWindowsCmdArg(value: string): string {
  if (value === "") {
    return '""';
  }
  if (!/[ \t"&()<>^|]/u.test(value)) {
    return value;
  }
  return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
}

async function buildRunnerPrompt(batch: LlmBatchRecord): Promise<string> {
  const batchPrompt = await readFile(batch.prompt, "utf8");
  const batchInput = await readFile(batch.input, "utf8");
  return `You are a separate Codex session for step 08 of Serbian Ankii.

Work only with this batch:
- keys: ${batch.keys.join(", ")}

Rules:
- Do not use shell/tools. All required data is already included below.
- Return exactly ${batch.rows} JSONL lines in the final answer.
- Do not write files: the parent TypeScript script will validate the response and write ${batch.output}.
- Prepare the final JSONL lines before answering.
- Do not do post-write repair. If you notice mixed alphabets, a bad translation, or a poor phrase before answering, fix it before the first output line.
- Do not change any other files.
- Do not change grammar.
- If simplified-example mode is enabled, each finalExamples[] item must have sourceExampleId, a simplified Serbian sentence containing the target word/form, and a Russian translation of that exact simplified sentence.
- The final answer must be JSONL only: one JSON object per line, with no Markdown, code fence, or explanations.

Batch prompt:
<<<BATCH_PROMPT
${batchPrompt}
BATCH_PROMPT

Batch input JSONL:
<<<BATCH_INPUT_JSONL
${batchInput}
BATCH_INPUT_JSONL
`;
}

async function writeOutputFromCodexResponseIfValid(
  batch: LlmBatchRecord,
  manifest: LlmBatchManifest,
  text: string,
): Promise<boolean> {
  const jsonLines = extractJsonLines(text);
  if (jsonLines.length !== batch.rows) {
    return false;
  }

  const parsed = parseJsonLines(jsonLines.join("\n"));
  if (parsed.ok === false) {
    return false;
  }

  await writeFile(batch.output, `${jsonLines.join("\n")}\n`, "utf8");
  const validation = await validateBatchOutput(batch, manifest);
  return validation.ok;
}

function extractJsonLines(text: string): string[] {
  const trimmed = text.trim();
  const fenced = /```(?:jsonl|json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const source = fenced ? fenced[1].trim() : trimmed;
  return source
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
}

async function recoverOutputFromLastMessageIfNeeded(
  batch: LlmBatchRecord,
  manifest: LlmBatchManifest,
  lastMessageFile: string,
): Promise<boolean> {
  const existing = await validateBatchOutput(batch, manifest);
  if (existing.ok) {
    return false;
  }
  if (!existsSync(lastMessageFile)) {
    return false;
  }
  const text = await readFile(lastMessageFile, "utf8");
  const jsonLines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  if (jsonLines.length !== batch.rows) {
    return false;
  }

  const parsed = parseJsonLines(jsonLines.join("\n"));
  if (parsed.ok === false) {
    return false;
  }

  await writeFile(batch.output, `${jsonLines.join("\n")}\n`, "utf8");
  const validation = await validateBatchOutput(batch, manifest);
  return validation.ok;
}

async function validateExistingOutput(
  batch: LlmBatchRecord,
  manifest: LlmBatchManifest,
): Promise<{ exists: boolean; empty: boolean; ok: boolean; error?: string }> {
  if (!existsSync(batch.output)) {
    return { exists: false, empty: false, ok: false, error: "Output file does not exist" };
  }
  const fileStat = await stat(batch.output);
  if (fileStat.size === 0) {
    return { exists: true, empty: true, ok: false, error: "Output file is empty" };
  }
  const validation = await validateBatchOutput(batch, manifest);
  return { exists: true, empty: false, ...validation };
}

async function validateBatchOutput(
  batch: LlmBatchRecord,
  manifest: LlmBatchManifest,
): Promise<{ ok: boolean; error?: string }> {
  if (!existsSync(batch.output)) {
    return { ok: false, error: `Missing output file: ${batch.output}` };
  }
  const text = (await readFile(batch.output, "utf8")).trim();
  if (!text) {
    return { ok: false, error: `Empty output file: ${batch.output}` };
  }

  const parsed = parseJsonLines(text);
  if (parsed.ok === false) {
    return { ok: false, error: parsed.error };
  }

  const records = parsed.records;
  if (records.length !== batch.rows) {
    return { ok: false, error: `Expected ${batch.rows} output rows, got ${records.length}` };
  }

  const expectedKeys = new Set(batch.keys);
  const seenKeys = new Set<string>();
  for (const [index, record] of records.entries()) {
    if (typeof record.key !== "string" || !expectedKeys.has(record.key)) {
      return { ok: false, error: `Row ${index + 1} has unexpected key ${String(record.key)}` };
    }
    if (seenKeys.has(record.key)) {
      return { ok: false, error: `Duplicate key in output: ${record.key}` };
    }
    seenKeys.add(record.key);
    if (typeof record.translationRu !== "string" || record.translationRu.trim() === "") {
      return { ok: false, error: `Row ${index + 1} (${record.key}) has empty translationRu` };
    }
    if (!Array.isArray(record.finalExamples) || record.finalExamples.length !== 4) {
      return { ok: false, error: `Row ${index + 1} (${record.key}) must have finalExamples[4]` };
    }
    for (const [exampleIndex, example] of record.finalExamples.entries()) {
      if (!isPlainObject(example)) {
        return { ok: false, error: `Row ${index + 1} (${record.key}) finalExamples[${exampleIndex}] is not an object` };
      }
      if (typeof example.sr !== "string" || example.sr.trim() === "") {
        return { ok: false, error: `Row ${index + 1} (${record.key}) finalExamples[${exampleIndex}].sr is empty` };
      }
      if (typeof example.ru !== "string" || example.ru.trim() === "") {
        return { ok: false, error: `Row ${index + 1} (${record.key}) finalExamples[${exampleIndex}].ru is empty` };
      }
      if (
        manifest.simplifySerbianExamples === true &&
        (typeof example.sourceExampleId !== "string" || !/^ex[1-9][0-9]*$/u.test(example.sourceExampleId))
      ) {
        return {
          ok: false,
          error: `Row ${index + 1} (${record.key}) finalExamples[${exampleIndex}].sourceExampleId is required in simplify mode`,
        };
      }
    }
  }

  for (const key of batch.keys) {
    if (!seenKeys.has(key)) {
      return { ok: false, error: `Missing key in output: ${key}` };
    }
  }

  return { ok: true };
}

function parseJsonLines(text: string): { ok: true; records: LlmOutputRecord[] } | { ok: false; error: string } {
  const records: LlmOutputRecord[] = [];
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  for (const [index, line] of lines.entries()) {
    try {
      records.push(JSON.parse(line) as LlmOutputRecord);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Invalid JSON on line ${index + 1}: ${message}` };
    }
  }
  return { ok: true, records };
}

function absolutizeBatch(batch: LlmBatchRecord, workspace: string): LlmBatchRecord {
  return {
    ...batch,
    prompt: resolveMaybeRelative(workspace, batch.prompt),
    input: resolveMaybeRelative(workspace, batch.input),
    output: resolveMaybeRelative(workspace, batch.output),
  };
}

function resolveManifestPath(options: Options): string {
  if (options.manifest) {
    return resolveMaybeRelative(options.workspace, options.manifest);
  }
  if (options.batchesDir) {
    return resolveMaybeRelative(options.workspace, join(options.batchesDir, "llm-batches.json"));
  }
  throw new Error("Use --manifest <llm-batches.json> or --batches-dir <dir>");
}

function resolveMaybeRelative(workspace: string, value: string): string {
  return resolve(workspace, value);
}

function countStatuses(report: RunReport): void {
  report.statusCounts = {
    planned: 0,
    skipped: 0,
    completed: 0,
    failed: 0,
  };
  for (const batch of report.batches) {
    report.statusCounts[batch.status] += 1;
  }
}

async function writeReport(file: string, report: RunReport): Promise<void> {
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function printSummary(report: RunReport): void {
  console.error(
    `correction_batches: completed=${report.statusCounts.completed} skipped=${report.statusCounts.skipped} ` +
      `failed=${report.statusCounts.failed} planned=${report.statusCounts.planned} manifest=${report.manifest}`,
  );
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    workspace: process.cwd(),
    codexBin: process.platform === "win32" ? "codex.cmd" : "codex",
    concurrency: 2,
    timeoutMinutes: 45,
    sandbox: "read-only",
    windowsSandbox: defaultWindowsSandbox(),
    force: false,
    dryRun: false,
    validateOnly: false,
    recoverFromLastMessage: true,
    ephemeral: false,
    model: normalizeModelAlias(envValue("SERBIAN_ANKII_CODEX_MODEL") ?? DEFAULT_CODEX_MODEL),
    modelReasoningEffort: envValue("SERBIAN_ANKII_CODEX_REASONING_EFFORT") ?? DEFAULT_CODEX_REASONING_EFFORT,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--manifest") {
      options.manifest = requireValue(arg, next);
      index += 1;
    } else if (arg === "--batches-dir") {
      options.batchesDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--workspace") {
      options.workspace = resolve(requireValue(arg, next));
      index += 1;
    } else if (arg === "--codex-bin") {
      options.codexBin = requireValue(arg, next);
      index += 1;
    } else if (arg === "--concurrency") {
      options.concurrency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--timeout-minutes") {
      options.timeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--sandbox") {
      options.sandbox = parseSandbox(requireValue(arg, next));
      index += 1;
    } else if (arg === "--windows-sandbox") {
      options.windowsSandbox = parseWindowsSandbox(requireValue(arg, next));
      index += 1;
    } else if (arg === "--model") {
      options.model = normalizeModelAlias(requireValue(arg, next));
      index += 1;
    } else if (arg === "--model-reasoning-effort") {
      options.modelReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--validate-only") {
      options.validateOnly = true;
    } else if (arg === "--no-recover-from-last-message") {
      options.recoverFromLastMessage = false;
    } else if (arg === "--ephemeral") {
      options.ephemeral = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function normalizeModelAlias(value: string): string {
  return CODEX_MODEL_ALIASES[value.trim().toLowerCase()] ?? value;
}

function parseSandbox(value: string): Options["sandbox"] {
  if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") {
    return value;
  }
  throw new Error(`--sandbox must be read-only, workspace-write, or danger-full-access`);
}

function parseWindowsSandbox(value: string): WindowsSandbox {
  if (value === "elevated" || value === "unelevated") {
    return value;
  }
  throw new Error(`--windows-sandbox must be elevated or unelevated`);
}

function defaultWindowsSandbox(): WindowsSandbox | undefined {
  return process.platform === "win32" ? "unelevated" : undefined;
}

function appendWindowsSandboxArgs(args: string[], windowsSandbox: WindowsSandbox | undefined): void {
  if (windowsSandbox) {
    args.push("-c", `windows.sandbox="${windowsSandbox}"`);
  }
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/run-correction-batches.ts --batches-dir runs/<run>/08-correction/batches [options]
  node scripts/pipeline/run-correction-batches.ts --manifest runs/<run>/08-correction/batches/llm-batches.json [options]

Options:
  --batches-dir <dir>               Directory containing llm-batches.json.
  --manifest <file>                 Exact llm-batches.json path.
  --concurrency <n>                 Max parallel codex exec processes. Default: 2.
  --workspace <dir>                 Codex working directory. Default: current directory.
  --codex-bin <command>             Codex executable. Default: codex.cmd on Windows, codex elsewhere.
  --timeout-minutes <n>             Per-batch timeout. Default: 45.
  --sandbox <mode>                  Codex sandbox. Default: read-only.
  --windows-sandbox <mode>          Windows sandbox implementation: elevated or unelevated. Default on Windows: unelevated.
  --model <name>                    Codex model. Default: ${DEFAULT_CODEX_MODEL}.
                                    Aliases: spark -> gpt-5.3-codex-spark, mini -> gpt-5.4-mini.
                                    Env: SERBIAN_ANKII_CODEX_MODEL.
  --model-reasoning-effort <level>  Codex model_reasoning_effort. Default: ${DEFAULT_CODEX_REASONING_EFFORT}.
                                    Env: SERBIAN_ANKII_CODEX_REASONING_EFFORT.
  --force                           Rerun batches even when output already exists.
  --dry-run                         Write report without running Codex.
  --validate-only                   Validate existing llm-output.part-*.jsonl files.
  --no-recover-from-last-message    Do not recover JSONL from codex last-message file when output is empty.
  --ephemeral                       Run codex exec without persisting session files.

Outputs:
  <batches-dir>/codex-run-report.json
  <batches-dir>/codex-run.part-NNN.stdout.log
  <batches-dir>/codex-run.part-NNN.stderr.log
  <batches-dir>/codex-last-message.part-NNN.txt
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`run-correction-batches failed: ${message}`);
  process.exitCode = 1;
});
