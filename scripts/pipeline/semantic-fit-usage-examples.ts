import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { isPlainObject } from "../utils/object.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type Fit = "good" | "acceptable" | "wrong_sense" | "off_topic" | "bad_examples";
type Decision = "keep" | "exclude" | "review";
type WindowsSandbox = "elevated" | "unelevated";

type Options = {
  usageExamples?: string;
  requestJson?: string;
  outDir?: string;
  workspace: string;
  codexBin: string;
  model: string;
  modelReasoningEffort: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  windowsSandbox?: WindowsSandbox;
  timeoutMinutes: number;
  concurrency: number;
  batchSize: number;
  examplesPerWord: number;
  force: boolean;
  dryRun: boolean;
  validateOnly: boolean;
  targetCount?: number;
};

type SemanticRequest = {
  task: string;
  targetCount: number;
  targetAlphabet?: string;
  topicSeeds?: string[];
  requiredWords?: string[];
  requiredWordHints?: Record<string, string>;
  requiredWordProfiles?: Record<string, SenseHintProfile>;
  avoidWords?: string[];
  posTargets?: Record<string, number>;
  allowedPos?: string[];
  strictPos?: boolean;
  strictPosReason?: string;
  semanticNotes?: string[];
};

type UsageExampleRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic?: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  examples?: Array<{
    sentence: string;
    form?: string;
    normalizedForm?: string;
    source?: string;
    sentenceId?: number;
    qualityFlags?: string[];
  }>;
  [key: string]: unknown;
};

type FitInputRecord = {
  key: string;
  lemma: string;
  latin: string;
  selectedPos: string;
  required: boolean;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  examples: Array<{
    id: string;
    sr: string;
    form?: string;
    source?: string;
    qualityFlags?: string[];
  }>;
};

type FitDecisionRecord = {
  key: string;
  fit: Fit;
  decision: Decision;
  reasonRu: string;
};

type BatchRecord = {
  part: string;
  rows: number;
  keys: string[];
  prompt: string;
  input: string;
  output: string;
  lastMessage: string;
  stdoutLog: string;
  stderrLog: string;
};

type BatchStatus = "planned" | "skipped" | "completed" | "failed";

type BatchRunResult = {
  part: string;
  keys: string[];
  output: string;
  status: BatchStatus;
  message?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  request: {
    task: string;
    requestedCount: number;
    semanticFitTargetCount: number;
    requiredWords: string[];
    allowedPos: string[];
    strictPos: boolean;
    strictPosReason?: string;
  };
  inputFiles: {
    usageExamples: string;
    requestJson: string;
  };
  outputFiles: {
    decisionsJsonl: string;
    keptUsageExamplesJsonl: string;
    excludedUsageExamplesJsonl: string;
    batchesManifestJson: string;
    reportJson: string;
  };
  options: {
    model: string;
    modelReasoningEffort: string;
    sandbox: string;
    windowsSandbox?: string;
    timeoutMinutes: number;
    concurrency: number;
    batchSize: number;
    examplesPerWord: number;
    force: boolean;
    dryRun: boolean;
    validateOnly: boolean;
  };
  counts: {
    input: number;
    decisions: number;
    keptCandidates: number;
    finalKept: number;
    excluded: number;
    review: number;
    partial: boolean;
  };
  fitCounts: Record<string, number>;
  decisionCounts: Record<string, number>;
  missingRequiredWords: string[];
  excludedRequiredWords: Array<{ word: string; key?: string; fit?: Fit; decision?: Decision; reasonRu?: string }>;
  prefilter: {
    llmInput: number;
    wrongPosExcluded: number;
  };
  statusCounts: Record<BatchStatus, number>;
  batches: BatchRunResult[];
};

const DEFAULT_CODEX_MODEL = "gpt-5.4-mini";
const DEFAULT_CODEX_REASONING_EFFORT = "low";
const CODEX_MODEL_ALIASES: Record<string, string> = {
  spark: "gpt-5.3-codex-spark",
  "5.3-spark": "gpt-5.3-codex-spark",
  "gpt-5.3-spark": "gpt-5.3-codex-spark",
  "gpt-5.3-codex-spark": "gpt-5.3-codex-spark",
  mini: "gpt-5.4-mini",
  "5.4-mini": "gpt-5.4-mini",
  "gpt-5.4-mini": "gpt-5.4-mini",
};

const KEEP_FITS = new Set<Fit>(["good", "acceptable"]);

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.usageExamples) {
    throw new Error("--usage-examples is required");
  }

  const usageExamplesPath = options.usageExamples;
  const requestJsonPath = options.requestJson ?? inferRequestJson(usageExamplesPath);
  const outDir = options.outDir ?? inferOutDir(usageExamplesPath);
  const batchesDir = join(outDir, "batches");
  await mkdir(outDir, { recursive: true });
  await mkdir(batchesDir, { recursive: true });

  const request = JSON.parse(await readFile(requestJsonPath, "utf8")) as SemanticRequest;
  const allUsageRecords = (await readJsonl(usageExamplesPath)) as UsageExampleRecord[];
  const prefilter = prefilterUsageRecords(allUsageRecords, request);
  const usageRecords = prefilter.llmRecords;
  const targetCount = options.targetCount ?? request.targetCount;
  const requiredWords = (request.requiredWords ?? []).map(normalizeLookup).filter(Boolean);

  const outputFiles = {
    decisionsJsonl: join(outDir, "semantic-fit-decisions.jsonl"),
    keptUsageExamplesJsonl: join(outDir, "usage-examples.jsonl"),
    excludedUsageExamplesJsonl: join(outDir, "excluded-usage-examples.jsonl"),
    batchesManifestJson: join(batchesDir, "semantic-fit-batches.json"),
    reportJson: join(outDir, "semantic-fit-report.json"),
  };

  const batches = await writeBatches(usageRecords, request, requiredWords, options, batchesDir);
  await writeFile(outputFiles.batchesManifestJson, `${JSON.stringify({ generatedAt: new Date().toISOString(), batches }, null, 2)}\n`, "utf8");

  const report = createReport(request, usageExamplesPath, requestJsonPath, outputFiles, options, targetCount, requiredWords, allUsageRecords.length);
  report.prefilter.llmInput = usageRecords.length;
  report.prefilter.wrongPosExcluded = prefilter.decisions.length;

  if (options.dryRun) {
    report.batches = batches.map((batch) => ({ part: batch.part, keys: batch.keys, output: batch.output, status: "planned" }));
    countBatchStatuses(report);
    report.finishedAt = new Date().toISOString();
    await writeReport(report);
    printSummary(report);
    return;
  }

  const batchResults = options.validateOnly
    ? await Promise.all(batches.map(async (batch) => validateExistingBatch(batch)))
    : await runBatches(batches, options);
  report.batches = batchResults;
  countBatchStatuses(report);

  if (report.statusCounts.failed > 0) {
    report.finishedAt = new Date().toISOString();
    await writeReport(report);
    printSummary(report);
    process.exitCode = 1;
    return;
  }

  const decisions = [...prefilter.decisions, ...(await readDecisionsFromBatches(batches))];
  const decisionsByKey = new Map(decisions.map((decision) => [decision.key, decision]));
  const prune = pruneUsageExamples(allUsageRecords, decisionsByKey, request, targetCount);

  await writeJsonl(outputFiles.decisionsJsonl, decisions);
  await writeJsonl(outputFiles.keptUsageExamplesJsonl, prune.kept);
  await writeJsonl(outputFiles.excludedUsageExamplesJsonl, prune.excluded);

  fillReportCounts(report, allUsageRecords, decisions, prune, requiredWords);
  report.finishedAt = new Date().toISOString();
  await writeReport(report);
  printSummary(report);

  if (prune.kept.length === 0) {
    process.exitCode = 1;
  }
}

async function writeBatches(
  usageRecords: UsageExampleRecord[],
  request: SemanticRequest,
  requiredWords: string[],
  options: Options,
  batchesDir: string,
): Promise<BatchRecord[]> {
  const batches: BatchRecord[] = [];
  for (let offset = 0; offset < usageRecords.length; offset += options.batchSize) {
    const partNumber = String(batches.length + 1).padStart(3, "0");
    const part = `part-${partNumber}`;
    const records = usageRecords.slice(offset, offset + options.batchSize);
    const inputRecords = records.map((record) => toFitInputRecord(record, requiredWords, options.examplesPerWord));
    const input = join(batchesDir, `semantic-fit-input.${part}.jsonl`);
    const prompt = join(batchesDir, `semantic-fit-prompt.${part}.md`);
    const output = join(batchesDir, `semantic-fit-output.${part}.jsonl`);
    const lastMessage = join(batchesDir, `codex-last-message.${part}.txt`);
    const stdoutLog = join(batchesDir, `codex-run.${part}.stdout.log`);
    const stderrLog = join(batchesDir, `codex-run.${part}.stderr.log`);

    await writeJsonl(input, inputRecords);
    await writeFile(prompt, buildBatchPrompt(request, records.length), "utf8");
    batches.push({
      part,
      rows: records.length,
      keys: records.map((record) => record.key),
      prompt,
      input,
      output,
      lastMessage,
      stdoutLog,
      stderrLog,
    });
  }
  return batches;
}

function buildBatchPrompt(request: SemanticRequest, rows: number): string {
  const strictPosRule = request.strictPos
    ? `\n- strictPos=true: if an input row's selectedPos is not included in allowedPos, you must return fit=off_topic and decision=exclude, even if the word is topically related.`
    : "";
  const motionVerbRule = isMotionVerbRequest(request)
    ? "\n- For motion verbs, keep only verbs of actual movement, relocation, direction, arrival/departure, or transport. Treat static postures such as stajati, ležati, sedeti, klečati, čučati as off_topic unless the examples describe transition or movement."
    : "";
  return `You are a separate Codex session for step 04-semantic-fit of Serbian Ankii Generator.

User task:
${request.task}

Semantic request:
${JSON.stringify({
  topicSeeds: request.topicSeeds ?? [],
  requiredWords: request.requiredWords ?? [],
  requiredWordHints: request.requiredWordHints ?? {},
  requiredWordProfiles: request.requiredWordProfiles ?? {},
  avoidWords: request.avoidWords ?? [],
  posTargets: request.posTargets ?? {},
  allowedPos: request.allowedPos ?? [],
  strictPos: request.strictPos === true,
  strictPosReason: request.strictPosReason ?? "",
  semanticNotes: request.semanticNotes ?? [],
})}

Your task: check whether the words and real corpus examples fit the user's topic.

Return JSONL only: exactly ${rows} lines, one JSON object per input key, with no Markdown and no explanations.

Line schema:
{"key":"lemma|pos","fit":"good|acceptable|wrong_sense|off_topic|bad_examples","decision":"keep|exclude|review","reasonRu":"short Russian-language reason"}

Rules:
- good: the word and most examples clearly fit the topic.
- acceptable: the word is useful for the topic, even if the examples are not perfectly topical.
- wrong_sense: the word itself may be related to the topic, but the corpus examples show a different sense. Example: logor meaning concentration camp or military camp for a hiking/camping topic.
- off_topic: the word is not needed for the topic.
- bad_examples: the word fits, but the examples are too unsuitable or noisy for a learning card.
- decision=keep only for good or acceptable.
- decision=exclude for wrong_sense, off_topic, bad_examples.
- decision=review only when a human decision is necessary; use it rarely.
- required=true does not mean keep automatically: if the sense is wrong, exclude it and explain why.
- Do not generate card translations, grammar, or new examples.
${strictPosRule}
${motionVerbRule}
`;
}

function prefilterUsageRecords(
  usageRecords: UsageExampleRecord[],
  request: SemanticRequest,
): { llmRecords: UsageExampleRecord[]; decisions: FitDecisionRecord[] } {
  const strictAllowedPos = getStrictAllowedPos(request);
  if (!strictAllowedPos) {
    return { llmRecords: usageRecords, decisions: [] };
  }

  const llmRecords: UsageExampleRecord[] = [];
  const decisions: FitDecisionRecord[] = [];

  for (const record of usageRecords) {
    if (strictAllowedPos.has(record.selectedPos)) {
      llmRecords.push(record);
      continue;
    }
    decisions.push({
      key: record.key,
      fit: "off_topic",
      decision: "exclude",
      reasonRu: `Deterministically excluded: strictPos allows only ${[...strictAllowedPos].join(", ")}, but selectedPos=${record.selectedPos}.`,
    });
  }

  return { llmRecords, decisions };
}

function toFitInputRecord(record: UsageExampleRecord, requiredWords: string[], examplesPerWord: number): FitInputRecord {
  return {
    key: record.key,
    lemma: record.lemma,
    latin: record.latin,
    selectedPos: record.selectedPos,
    required: requiredWords.includes(normalizeLookup(record.latin)) || requiredWords.includes(normalizeLookup(record.lemma)),
    ...(record.requiredHint ? { requiredHint: record.requiredHint } : {}),
    ...(record.requiredSenseProfile ? { requiredSenseProfile: record.requiredSenseProfile } : {}),
    examples: (record.examples ?? []).slice(0, examplesPerWord).map((example, index) => ({
      id: `ex${index + 1}`,
      sr: example.sentence,
      form: example.normalizedForm ?? example.form,
      source: example.source,
      qualityFlags: example.qualityFlags ?? [],
    })),
  };
}

async function runBatches(batches: BatchRecord[], options: Options): Promise<BatchRunResult[]> {
  const results: BatchRunResult[] = [];
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < batches.length) {
      const batch = batches[nextIndex];
      nextIndex += 1;
      const result = await runOneBatch(batch, options);
      results.push(result);
    }
  }

  const workerCount = Math.min(options.concurrency, batches.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results.sort((a, b) => a.part.localeCompare(b.part));
}

async function runOneBatch(batch: BatchRecord, options: Options): Promise<BatchRunResult> {
  if (!options.force) {
    const existing = await validateBatchOutput(batch);
    if (existing.ok) {
      return { part: batch.part, keys: batch.keys, output: batch.output, status: "skipped", message: "Existing output is valid" };
    }
  }

  const prompt = await readFile(batch.prompt, "utf8");
  const input = await readFile(batch.input, "utf8");
  const result = await runCodexExec(`${prompt}\n\nInput JSONL:\n${input}`, batch, options);
  if (result.exitCode !== 0) {
    return {
      part: batch.part,
      keys: batch.keys,
      output: batch.output,
      status: "failed",
      exitCode: result.exitCode,
      signal: result.signal,
      message: "codex exec failed",
    };
  }

  const raw = existsSync(batch.lastMessage) ? await readFile(batch.lastMessage, "utf8") : result.stdout;
  const extracted = extractJsonLines(raw, batch.rows);
  if (extracted.ok === false) {
    return { part: batch.part, keys: batch.keys, output: batch.output, status: "failed", message: extracted.error };
  }

  await writeFile(batch.output, `${extracted.lines.join("\n")}\n`, "utf8");
  const validation = await validateBatchOutput(batch);
  if (validation.ok === false) {
    return { part: batch.part, keys: batch.keys, output: batch.output, status: "failed", message: validation.error };
  }

  return { part: batch.part, keys: batch.keys, output: batch.output, status: "completed" };
}

async function runCodexExec(
  prompt: string,
  batch: BatchRecord,
  options: Options,
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; stdout: string }> {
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
    batch.lastMessage,
    "--model",
    options.model,
    "-c",
    `model_reasoning_effort=${options.modelReasoningEffort}`,
    "-",
  );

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
    writeFile(batch.stdoutLog, stdout, "utf8"),
    writeFile(batch.stderrLog, `${stderr}${timedOut ? `\nTimed out after ${options.timeoutMinutes} minutes.\n` : ""}`, "utf8"),
  ]);

  if (timedOut) {
    return { exitCode: 124, signal: result.signal, stdout };
  }
  return { ...result, stdout };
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

function extractJsonLines(raw: string, expectedRows: number): { ok: true; lines: string[] } | { ok: false; error: string } {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  if (lines.length !== expectedRows) {
    return { ok: false, error: `Expected ${expectedRows} JSONL rows, got ${lines.length}` };
  }
  return { ok: true, lines };
}

async function validateExistingBatch(batch: BatchRecord): Promise<BatchRunResult> {
  const validation = await validateBatchOutput(batch);
  if (validation.ok === false) {
    return {
      part: batch.part,
      keys: batch.keys,
      output: batch.output,
      status: "failed",
      message: validation.error,
    };
  }

  return {
    part: batch.part,
    keys: batch.keys,
    output: batch.output,
    status: "completed",
    message: "Existing output is valid",
  };
}

async function validateBatchOutput(batch: BatchRecord): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!existsSync(batch.output)) {
    return { ok: false, error: "Output does not exist" };
  }
  const outputStat = await stat(batch.output);
  if (outputStat.size === 0) {
    return { ok: false, error: "Output is empty" };
  }

  const records = (await readJsonl(batch.output)) as unknown[];
  if (records.length !== batch.rows) {
    return { ok: false, error: `Expected ${batch.rows} rows, got ${records.length}` };
  }

  const expectedKeys = buildBatchKeyLookup(batch.keys);
  const seen = new Set<string>();
  for (const [index, record] of records.entries()) {
    const validation = validateDecisionRecord(record);
    if (validation.ok === false) {
      return { ok: false, error: `Row ${index + 1}: ${validation.error}` };
    }
    const canonicalKey = expectedKeys.get(normalizeLookup(validation.record.key));
    if (!canonicalKey) {
      return { ok: false, error: `Unexpected key ${validation.record.key}` };
    }
    if (seen.has(canonicalKey)) {
      return { ok: false, error: `Duplicate key ${canonicalKey}` };
    }
    seen.add(canonicalKey);
  }

  for (const key of batch.keys) {
    const canonicalKey = expectedKeys.get(normalizeLookup(key));
    if (!canonicalKey || !seen.has(canonicalKey)) {
      return { ok: false, error: `Missing key ${key}` };
    }
  }

  return { ok: true };
}

function validateDecisionRecord(value: unknown): { ok: true; record: FitDecisionRecord } | { ok: false; error: string } {
  if (!isPlainObject(value)) {
    return { ok: false, error: "record must be object" };
  }
  const key = typeof value.key === "string" ? value.key : "";
  const fit = value.fit as Fit;
  const decision = value.decision as Decision;
  const reasonRu = typeof value.reasonRu === "string" ? value.reasonRu : "";
  if (!key) {
    return { ok: false, error: "key is required" };
  }
  if (!["good", "acceptable", "wrong_sense", "off_topic", "bad_examples"].includes(fit)) {
    return { ok: false, error: "fit is invalid" };
  }
  if (!["keep", "exclude", "review"].includes(decision)) {
    return { ok: false, error: "decision is invalid" };
  }
  if (decision === "keep" && !KEEP_FITS.has(fit)) {
    return { ok: false, error: "decision=keep requires fit=good or acceptable" };
  }
  if (!reasonRu.trim()) {
    return { ok: false, error: "reasonRu is required" };
  }
  return { ok: true, record: { key, fit, decision, reasonRu } };
}

async function readDecisionsFromBatches(batches: BatchRecord[]): Promise<FitDecisionRecord[]> {
  const decisions: FitDecisionRecord[] = [];
  for (const batch of batches) {
    const expectedKeys = buildBatchKeyLookup(batch.keys);
    for (const raw of await readJsonl(batch.output)) {
      const validation = validateDecisionRecord(raw);
      if (validation.ok === false) {
        throw new Error(`${batch.output}: ${validation.error}`);
      }
      const canonicalKey = expectedKeys.get(normalizeLookup(validation.record.key));
      if (!canonicalKey) {
        throw new Error(`${batch.output}: Unexpected key ${validation.record.key}`);
      }
      decisions.push({ ...validation.record, key: canonicalKey });
    }
  }
  return decisions;
}

function buildBatchKeyLookup(keys: string[]): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const key of keys) {
    const normalized = normalizeLookup(key);
    if (!normalized) {
      continue;
    }
    if (!lookup.has(normalized)) {
      lookup.set(normalized, key);
    }
  }
  return lookup;
}

function pruneUsageExamples(
  usageRecords: UsageExampleRecord[],
  decisionsByKey: Map<string, FitDecisionRecord>,
  request: SemanticRequest,
  targetCount: number,
): { kept: UsageExampleRecord[]; excluded: UsageExampleRecord[] } {
  const keepable = usageRecords
    .map((record) => ({ record, decision: decisionsByKey.get(record.key) }))
    .filter((item): item is { record: UsageExampleRecord; decision: FitDecisionRecord } => item.decision?.decision === "keep");

  const excluded = usageRecords.filter((record) => decisionsByKey.get(record.key)?.decision !== "keep");
  const selected = selectFinalUsageRecords(keepable, request, targetCount);
  const selectedKeys = new Set(selected.map((record) => record.key));
  const overflow = keepable.map((item) => item.record).filter((record) => !selectedKeys.has(record.key));

  return {
    kept: selected.map((record, index) => ({ ...record, rank: index + 1 })),
    excluded: [...excluded, ...overflow].map((record, index) => ({ ...record, rank: index + 1 })),
  };
}

function selectFinalUsageRecords(
  keepable: Array<{ record: UsageExampleRecord; decision: FitDecisionRecord }>,
  request: SemanticRequest,
  targetCount: number,
): UsageExampleRecord[] {
  const selected = new Map<string, UsageExampleRecord>();
  const requiredWords = new Set((request.requiredWords ?? []).map(normalizeLookup).filter(Boolean));
  const posTargets = normalizePosTargets(request.posTargets, targetCount);
  const strictAllowedPos = getStrictAllowedPos(request);
  const compatible = strictAllowedPos
    ? keepable.filter((item) => strictAllowedPos.has(item.record.selectedPos))
    : keepable;
  const sorted = [...compatible].sort(compareFitItems);

  for (const item of sorted) {
    if (selected.size >= targetCount) {
      break;
    }
    if (isRequiredRecord(item.record, requiredWords)) {
      selected.set(item.record.key, item.record);
    }
  }

  for (const [pos, quota] of Object.entries(posTargets)) {
    const already = [...selected.values()].filter((record) => record.selectedPos === pos).length;
    const remaining = Math.max(0, quota - already);
    const pool = sorted.filter((item) => item.record.selectedPos === pos && !selected.has(item.record.key));
    for (const item of pool.slice(0, remaining)) {
      if (selected.size >= targetCount) {
        break;
      }
      selected.set(item.record.key, item.record);
    }
  }

  for (const item of sorted) {
    if (selected.size >= targetCount) {
      break;
    }
    if (!selected.has(item.record.key)) {
      selected.set(item.record.key, item.record);
    }
  }

  return [...selected.values()].sort((a, b) => a.rank - b.rank);
}

function getStrictAllowedPos(request: SemanticRequest): Set<string> | null {
  if (request.strictPos !== true) {
    return null;
  }
  const allowed = (request.allowedPos ?? [])
    .map((pos) => String(pos).trim())
    .filter(Boolean);
  return allowed.length > 0 ? new Set(allowed) : null;
}

function isMotionVerbRequest(request: SemanticRequest): boolean {
  const task = request.task ?? "";
  const reason = request.strictPosReason ?? "";
  return reason === "user_requested_motion_verbs" || /\b(?:motion\s+verbs?|verbs?\s+of\s+motion)\b/iu.test(task) || (/глагол/iu.test(task) && /движ/iu.test(task));
}

function compareFitItems(
  a: { record: UsageExampleRecord; decision: FitDecisionRecord },
  b: { record: UsageExampleRecord; decision: FitDecisionRecord },
): number {
  const fitA = a.decision.fit === "good" ? 0 : 1;
  const fitB = b.decision.fit === "good" ? 0 : 1;
  return fitA - fitB || a.record.rank - b.record.rank;
}

function isRequiredRecord(record: UsageExampleRecord, requiredWords: Set<string>): boolean {
  return requiredWords.has(normalizeLookup(record.latin)) || requiredWords.has(normalizeLookup(record.lemma));
}

function createReport(
  request: SemanticRequest,
  usageExamples: string,
  requestJson: string,
  outputFiles: Report["outputFiles"],
  options: Options,
  targetCount: number,
  requiredWords: string[],
  inputCount: number,
): Report {
  return {
    startedAt: new Date().toISOString(),
    request: {
      task: request.task,
      requestedCount: request.targetCount,
      semanticFitTargetCount: targetCount,
      requiredWords,
      allowedPos: request.allowedPos ?? [],
      strictPos: request.strictPos === true,
      strictPosReason: request.strictPosReason,
    },
    inputFiles: { usageExamples, requestJson },
    outputFiles,
    options: {
      model: options.model,
      modelReasoningEffort: options.modelReasoningEffort,
      sandbox: options.sandbox,
      windowsSandbox: options.windowsSandbox,
      timeoutMinutes: options.timeoutMinutes,
      concurrency: options.concurrency,
      batchSize: options.batchSize,
      examplesPerWord: options.examplesPerWord,
      force: options.force,
      dryRun: options.dryRun,
      validateOnly: options.validateOnly,
    },
    counts: {
      input: inputCount,
      decisions: 0,
      keptCandidates: 0,
      finalKept: 0,
      excluded: 0,
      review: 0,
      partial: false,
    },
    fitCounts: {},
    decisionCounts: {},
    missingRequiredWords: [],
    excludedRequiredWords: [],
    prefilter: {
      llmInput: inputCount,
      wrongPosExcluded: 0,
    },
    statusCounts: { planned: 0, skipped: 0, completed: 0, failed: 0 },
    batches: [],
  };
}

function fillReportCounts(
  report: Report,
  usageRecords: UsageExampleRecord[],
  decisions: FitDecisionRecord[],
  prune: { kept: UsageExampleRecord[]; excluded: UsageExampleRecord[] },
  requiredWords: string[],
): void {
  const decisionsByKey = new Map(decisions.map((decision) => [decision.key, decision]));
  const keptKeys = new Set(prune.kept.map((record) => record.key));

  report.counts.decisions = decisions.length;
  report.counts.keptCandidates = decisions.filter((decision) => decision.decision === "keep").length;
  report.counts.finalKept = prune.kept.length;
  report.counts.excluded = prune.excluded.length;
  report.counts.review = decisions.filter((decision) => decision.decision === "review").length;
  report.counts.partial = prune.kept.length < report.request.semanticFitTargetCount;
  report.fitCounts = countBy(decisions, (decision) => decision.fit);
  report.decisionCounts = countBy(decisions, (decision) => decision.decision);

  for (const requiredWord of requiredWords) {
    const matching = usageRecords.find((record) => isRequiredRecord(record, new Set([requiredWord])));
    if (!matching) {
      report.missingRequiredWords.push(requiredWord);
      continue;
    }
    if (!keptKeys.has(matching.key)) {
      const decision = decisionsByKey.get(matching.key);
      report.excludedRequiredWords.push({
        word: requiredWord,
        key: matching.key,
        fit: decision?.fit,
        decision: decision?.decision,
        reasonRu: decision?.reasonRu,
      });
    }
  }
}

function countBatchStatuses(report: Report): void {
  report.statusCounts = { planned: 0, skipped: 0, completed: 0, failed: 0 };
  for (const batch of report.batches) {
    report.statusCounts[batch.status] += 1;
  }
}

function countBy<T>(items: T[], keyFn: (item: T) => string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) {
    const key = keyFn(item);
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
}

async function writeReport(report: Report): Promise<void> {
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function printSummary(report: Report): void {
  console.error(
    `semantic_fit: final=${report.counts.finalKept}/${report.request.semanticFitTargetCount} ` +
      `excluded=${report.counts.excluded} review=${report.counts.review} partial=${report.counts.partial} ` +
      `prefilter_wrong_pos=${report.prefilter.wrongPosExcluded} failed_batches=${report.statusCounts.failed}`,
  );
}

async function readJsonl(path: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for await (const line of readLines(path)) {
    if (!line.trim()) {
      continue;
    }
    rows.push(JSON.parse(line));
  }
  return rows;
}

async function writeJsonl(path: string, values: unknown[]): Promise<void> {
  const out = createWriteStream(path, { encoding: "utf8" });
  try {
    for (const value of values) {
      await writeJsonLine(out, value);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function normalizePosTargets(raw: Record<string, number> | undefined, targetCount: number): Record<string, number> {
  const source = raw && Object.keys(raw).length > 0 ? raw : { noun: 45, verb: 30, adjective: 15, adverb: 10 };
  const entries = Object.entries(source).filter(([, value]) => value > 0);
  const total = entries.reduce((sum, [, value]) => sum + value, 0);
  const quotas = new Map<string, { value: number; remainder: number }>();
  let assigned = 0;

  for (const [pos, value] of entries) {
    const exact = (value / total) * targetCount;
    const floored = Math.floor(exact);
    quotas.set(pos, { value: floored, remainder: exact - floored });
    assigned += floored;
  }

  while (assigned < targetCount) {
    const next = [...quotas.entries()].sort(([, a], [, b]) => b.remainder - a.remainder)[0];
    if (!next) {
      break;
    }
    next[1].value += 1;
    next[1].remainder = 0;
    assigned += 1;
  }

  return Object.fromEntries([...quotas.entries()].map(([pos, quota]) => [pos, quota.value]));
}

function inferOutDir(usageExamples: string): string {
  const parent = dirname(usageExamples);
  if (parent.endsWith("03-usage-examples")) {
    return join(dirname(parent), "04-semantic-fit");
  }
  return join(parent, "04-semantic-fit");
}

function inferRequestJson(usageExamples: string): string {
  const parent = dirname(usageExamples);
  if (parent.endsWith("03-usage-examples")) {
    return join(dirname(parent), "01-request", "semantic-request.json");
  }
  return join(parent, "01-request", "semantic-request.json");
}

function normalizeLookup(value: string): string {
  return (value ?? "").normalize("NFC").toLocaleLowerCase("sr").replace(/\s+/gu, " ").trim();
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    workspace: process.cwd(),
    codexBin: process.platform === "win32" ? "codex.cmd" : "codex",
    model: normalizeModelAlias(process.env.SERBIAN_ANKII_CODEX_MODEL ?? DEFAULT_CODEX_MODEL),
    modelReasoningEffort: process.env.SERBIAN_ANKII_CODEX_REASONING_EFFORT ?? DEFAULT_CODEX_REASONING_EFFORT,
    sandbox: "read-only",
    windowsSandbox: defaultWindowsSandbox(),
    timeoutMinutes: 10,
    concurrency: 2,
    batchSize: 10,
    examplesPerWord: 8,
    force: false,
    dryRun: false,
    validateOnly: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--usage-examples") {
      options.usageExamples = requireValue(arg, next);
      index += 1;
    } else if (arg === "--request-json") {
      options.requestJson = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--workspace") {
      options.workspace = resolve(requireValue(arg, next));
      index += 1;
    } else if (arg === "--codex-bin") {
      options.codexBin = requireValue(arg, next);
      index += 1;
    } else if (arg === "--model") {
      options.model = normalizeModelAlias(requireValue(arg, next));
      index += 1;
    } else if (arg === "--model-reasoning-effort") {
      options.modelReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--sandbox") {
      options.sandbox = parseSandbox(requireValue(arg, next));
      index += 1;
    } else if (arg === "--windows-sandbox") {
      options.windowsSandbox = parseWindowsSandbox(requireValue(arg, next));
      index += 1;
    } else if (arg === "--timeout-minutes") {
      options.timeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--concurrency") {
      options.concurrency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--batch-size") {
      options.batchSize = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--examples-per-word") {
      options.examplesPerWord = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--target-count") {
      options.targetCount = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--validate-only") {
      options.validateOnly = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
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
  node scripts/pipeline/semantic-fit-usage-examples.ts --usage-examples <file> [options]

Options:
  --usage-examples <file>          Input 03-usage-examples/usage-examples.jsonl.
  --request-json <file>            Input 01-request/semantic-request.json. Default: infer from run dir.
  --out-dir <dir>                  Output directory. Default: sibling 04-semantic-fit.
  --model <name>                   Codex model or alias: mini, spark. Default: ${DEFAULT_CODEX_MODEL}.
  --model-reasoning-effort <level> Default: ${DEFAULT_CODEX_REASONING_EFFORT}.
  --concurrency <n>                Max parallel codex exec processes. Default: 2.
  --batch-size <n>                 Rows per LLM batch. Default: 10.
  --examples-per-word <n>          Examples sent to LLM per word. Default: 8.
  --target-count <n>               Final kept card count. Default: request targetCount.
  --timeout-minutes <n>            Per-batch timeout. Default: 10.
  --sandbox <mode>                 Codex sandbox. Default: read-only.
  --windows-sandbox <mode>         Windows sandbox implementation: elevated or unelevated. Default on Windows: unelevated.
  --dry-run                        Write batches and report, do not run Codex.
  --validate-only                  Validate existing batch outputs and prune.
  --force                          Rerun batches even when existing output is valid.

Output:
  <out-dir>/semantic-fit-decisions.jsonl
  <out-dir>/usage-examples.jsonl
  <out-dir>/excluded-usage-examples.jsonl
  <out-dir>/semantic-fit-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`semantic-fit-usage-examples failed: ${message}`);
  process.exitCode = 1;
});
