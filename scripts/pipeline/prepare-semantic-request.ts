import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { cyrillicToLatin, stripSerbianAccentMarks } from "../utils/serbian.ts";
import {
  filterSenseProfileMapToWords,
  mergeSenseProfileMaps,
  normalizeSenseProfileMap,
  normalizeSerbianWordList,
  parseWordListEntries,
  wordHintMapToSenseProfiles,
  wordListEntriesToHints,
  wordListEntriesToSenseProfiles,
} from "../utils/word-list.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type TargetAlphabet = "latin" | "cyrillic";
type WindowsSandbox = "elevated" | "unelevated";
type PartOfSpeech = "noun" | "verb" | "adjective" | "adverb";

type Options = {
  task: string;
  targetCount: number;
  targetAlphabet: TargetAlphabet;
  runId?: string;
  runsDir: string;
  outDir?: string;
  requiredWords: string[];
  requiredWordHints: Record<string, string>;
  requiredWordProfiles: Record<string, SenseHintProfile>;
  requiredWordsFile?: string;
  exactList: boolean;
  workspace: string;
  codexBin: string;
  model: string;
  modelReasoningEffort: string;
  timeoutMinutes: number;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  windowsSandbox?: WindowsSandbox;
  ephemeral: boolean;
  dryRun: boolean;
  llmOutput?: string;
};

type SemanticRequest = {
  task: string;
  targetCount: number;
  targetAlphabet: TargetAlphabet;
  topicSeeds: string[];
  requiredWords: string[];
  requiredWordHints: Record<string, string>;
  requiredWordProfiles: Record<string, SenseHintProfile>;
  avoidWords: string[];
  posTargets: Record<string, number>;
  allowedPos: string[];
  strictPos: boolean;
  strictPosReason?: string;
  semanticNotes: string[];
  createdAt: string;
  source: "semantic_llm" | "exact_list";
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  status: "planned" | "completed" | "failed";
  runDir: string;
  options: {
    task: string;
    targetCount: number;
    targetAlphabet: TargetAlphabet;
    model: string;
    modelReasoningEffort: string;
    sandbox: string;
    windowsSandbox?: string;
    requiredWords: string[];
    requiredWordHints: Record<string, string>;
    requiredWordProfiles: Record<string, SenseHintProfile>;
    requiredWordsFile?: string;
    exactList: boolean;
    dryRun: boolean;
    llmOutput?: string;
  };
  outputFiles: {
    prompt: string;
    rawOutput: string;
    lastMessage: string;
    stdoutLog: string;
    stderrLog: string;
    semanticRequest: string;
    report: string;
  };
  counts?: {
    topicSeeds: number;
    requiredWords: number;
    avoidWords: number;
  };
  error?: string;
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

const DEFAULT_POS_RATIOS: Record<string, number> = {
  noun: 45,
  verb: 30,
  adjective: 15,
  adverb: 10,
};

const CONTENT_POS: PartOfSpeech[] = ["noun", "verb", "adjective", "adverb"];

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = await hydrateRequiredWords(parseArgs(process.argv.slice(2)));
  const runDir = options.outDir ?? join(options.runsDir, options.runId ?? createRunId(options.task));
  const requestDir = join(runDir, "01-request");
  await mkdir(requestDir, { recursive: true });

  const outputFiles = {
    prompt: join(requestDir, "semantic-request.prompt.md"),
    rawOutput: join(requestDir, "semantic-request.raw.txt"),
    lastMessage: join(requestDir, "semantic-request.last-message.txt"),
    stdoutLog: join(requestDir, "semantic-request.stdout.log"),
    stderrLog: join(requestDir, "semantic-request.stderr.log"),
    semanticRequest: join(requestDir, "semantic-request.json"),
    report: join(requestDir, "semantic-request-report.json"),
  };

  const report: Report = {
    startedAt: new Date().toISOString(),
    status: "planned",
    runDir,
    options: {
      task: options.task,
      targetCount: options.targetCount,
      targetAlphabet: options.targetAlphabet,
      model: options.model,
      modelReasoningEffort: options.modelReasoningEffort,
      sandbox: options.sandbox,
      windowsSandbox: options.windowsSandbox,
      requiredWords: options.requiredWords,
      requiredWordHints: options.requiredWordHints,
      requiredWordProfiles: options.requiredWordProfiles,
      requiredWordsFile: options.requiredWordsFile,
      exactList: options.exactList,
      dryRun: options.dryRun,
      llmOutput: options.llmOutput,
    },
    outputFiles,
  };

  const prompt = buildPrompt(options);
  await writeFile(outputFiles.prompt, prompt, "utf8");

  if (options.exactList) {
    const semanticRequest = buildExactListRequest(options);
    await writeFile(outputFiles.rawOutput, `${JSON.stringify(semanticRequest, null, 2)}\n`, "utf8");
    await writeFile(outputFiles.semanticRequest, `${JSON.stringify(semanticRequest, null, 2)}\n`, "utf8");
    report.status = "completed";
    report.counts = {
      topicSeeds: semanticRequest.topicSeeds.length,
      requiredWords: semanticRequest.requiredWords.length,
      avoidWords: semanticRequest.avoidWords.length,
    };
    report.finishedAt = new Date().toISOString();
    await writeReport(outputFiles.report, report);
    console.error(
      `semantic_request=${outputFiles.semanticRequest} exact_list=true required=${semanticRequest.requiredWords.length}`,
    );
    return;
  }

  if (options.dryRun) {
    report.finishedAt = new Date().toISOString();
    await writeReport(outputFiles.report, report);
    console.error(`planned semantic request prompt=${outputFiles.prompt}`);
    return;
  }

  try {
    const rawOutput = options.llmOutput
      ? await readLlmOutput(options.llmOutput)
      : await runCodexExec(prompt, options, outputFiles);
    await writeFile(outputFiles.rawOutput, rawOutput, "utf8");

    const semanticRequest = normalizeSemanticRequest(parseJsonObject(rawOutput), options);
    await writeFile(outputFiles.semanticRequest, `${JSON.stringify(semanticRequest, null, 2)}\n`, "utf8");

    report.status = "completed";
    report.counts = {
      topicSeeds: semanticRequest.topicSeeds.length,
      requiredWords: semanticRequest.requiredWords.length,
      avoidWords: semanticRequest.avoidWords.length,
    };
    report.finishedAt = new Date().toISOString();
    await writeReport(outputFiles.report, report);
    console.error(
      `semantic_request=${outputFiles.semanticRequest} topic_seeds=${semanticRequest.topicSeeds.length} required=${semanticRequest.requiredWords.length}`,
    );
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : String(error);
    report.finishedAt = new Date().toISOString();
    await writeReport(outputFiles.report, report);
    throw error;
  }
}

function buildExactListRequest(options: Options): SemanticRequest {
  if (options.requiredWords.length === 0) {
    throw new Error("--exact-list requires --required-word or --required-words-file");
  }

  const strictPos = detectStrictPosIntent(options.task);
  const posTargets = strictPos ? { [strictPos.pos]: options.targetCount } : normalizePosTargets(DEFAULT_POS_RATIOS, options.targetCount);
  return {
    task: options.task,
    targetCount: options.targetCount,
    targetAlphabet: options.targetAlphabet,
    topicSeeds: [],
    requiredWords: options.requiredWords,
    requiredWordHints: options.requiredWordHints,
    requiredWordProfiles: options.requiredWordProfiles,
    avoidWords: [],
    posTargets,
    allowedPos: strictPos ? [strictPos.pos] : CONTENT_POS,
    strictPos: strictPos !== null,
    strictPosReason: strictPos?.reason,
    semanticNotes: [
      "exact-list mode: deterministic request generated without semantic LLM expansion",
      "requiredWords is the source of truth; do not add topic-related words",
      ...(strictPos ? [`strict POS: ${strictPos.pos} (${strictPos.reason})`] : []),
    ],
    createdAt: new Date().toISOString(),
    source: "exact_list",
  };
}

function buildPrompt(options: Options): string {
  const posTargetExample = normalizePosTargets(DEFAULT_POS_RATIOS, options.targetCount);
  const strictPos = detectStrictPosIntent(options.task);
  const topicSeedsRule = strictPos
    ? `topicSeeds: ${Math.min(100, Math.max(60, options.targetCount * 2))} Serbian lemmas in Latin script, strictly part of speech = ${strictPos.pos}. Provide a surplus because the local index may not contain every suggested word.`
    : "topicSeeds: 25-60 Serbian lemmas in Latin script related to the topic. These are semantic seed words, not the final card list.";
  const motionVerbRule = strictPos?.reason === "user_requested_motion_verbs"
    ? "\n- For motion verbs, use verbs of actual movement, relocation, direction, arrival/departure, or transport. Cover subtypes such as walking, running, starting to move, arriving, leaving, entering, exiting, approaching, moving away, crossing, bypassing, turning, transport movement, water movement, flying, sliding, crawling, and carrying/moving objects.\n- Do not add static posture verbs such as stajati, ležati, sedeti, klečati, čučati unless the user explicitly asks for postures.\n- Avoid typos, rare Croatian variants, and artificial words; fewer standard Serbian infinitives are better than noisy coverage."
    : "";
  const strictPosRules = strictPos
    ? `

Strict part-of-speech constraint:
- The user explicitly asks for ${strictPos.pos}. In this request, only words with part of speech = ${strictPos.pos} are allowed.
- topicSeeds must contain only ${strictPos.pos}; do not add topic-related words from other parts of speech.
- For motion verbs, include different prefixed and paired variants, such as imperfective/perfective pairs, but only when they are common useful lemmas.
${motionVerbRule}
- posTargets must be exactly ${JSON.stringify({ [strictPos.pos]: options.targetCount })}.
- Do not add words from another part of speech to requiredWords unless the user explicitly requested them.`
    : "";
  const explicitRequiredWords = options.requiredWords.length > 0
    ? `\n\nExplicit words/phrases passed by the caller as requiredWords:\n${options.requiredWords.map((word) => formatRequiredWordPromptLine(word, options.requiredWordHints)).join("\n")}\n\nKeep these items in requiredWords. You may add confident Serbian lemma aliases, but do not remove or ignore this list. If a hint is provided, preserve it in requiredWordHints. If the hint contains pos/sense/prefer/avoid fields, preserve them in requiredWordProfiles.`
    : "";
  return `You are a separate Codex session for step 01 of Serbian Ankii Generator.

User task:
${options.task}${explicitRequiredWords}

Goal: prepare a semantic request for deterministic Serbian word selection from local indexes.

Return only a JSON object, with no Markdown, no explanations, and no code fence.

Schema:
{
  "topicSeeds": ["serbian_latin_lemma"],
  "requiredWords": ["serbian_latin_lemma"],
  "requiredWordHints": { "serbian_latin_lemma": "optional sense/POS hint from the caller" },
  "requiredWordProfiles": { "serbian_latin_lemma": { "pos": "noun|verb|adjective|adverb", "sense": "optional sense label", "prefer": ["serbian_context_term"], "avoid": ["serbian_context_term"] } },
  "avoidWords": ["serbian_latin_lemma"],
  "posTargets": ${JSON.stringify(posTargetExample)},
  "semanticNotes": ["short note"]
}

Rules:
- ${topicSeedsRule}
- requiredWords: only words the user explicitly requires, or specific objects/concepts without which the request loses its meaning.
- avoidWords: generic or unsuitable words to exclude for this topic, such as godina, stvar, deo, država, pitanje, and similar items.
- posTargets: the sum must be ${options.targetCount}. Use only noun, verb, adjective, adverb.
- If the user asks for a specific part of speech, for example motion verbs, posTargets must mostly or entirely consist of that part of speech.
- For a Russian-speaking learner, choose useful basic vocabulary, not rare encyclopedic terms.
- Do not invent grammar, accents, card translations, or examples. This step prepares only the semantic request.
- Write all Serbian words in Latin script: č, ć, đ, š, ž.
- If the user writes must include, including, or an equivalent phrase, add those Serbian lemmas to requiredWords.
- If the user request contains a non-Serbian word or object, translate it into a Serbian lemma for requiredWords/topicSeeds when you are confident.
- If requiredWords contains a multi-word phrase, keep it as a phrase. Do not replace it with one word if that changes the meaning.
${strictPosRules}

Context:
- targetCount: ${options.targetCount}
- targetAlphabet: ${options.targetAlphabet}
`;
}

async function runCodexExec(
  prompt: string,
  options: Options,
  outputFiles: Report["outputFiles"],
): Promise<string> {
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
    outputFiles.lastMessage,
  );
  if (options.ephemeral) {
    args.push("--ephemeral");
  }
  args.push("--model", options.model);
  args.push("-c", `model_reasoning_effort=${options.modelReasoningEffort}`);
  args.push("-");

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
    writeFile(outputFiles.stdoutLog, stdout, "utf8"),
    writeFile(outputFiles.stderrLog, `${stderr}${timedOut ? `\nTimed out after ${options.timeoutMinutes} minutes.\n` : ""}`, "utf8"),
  ]);

  if (timedOut) {
    throw new Error(`codex exec timed out after ${options.timeoutMinutes} minutes`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`codex exec failed with exitCode=${result.exitCode} signal=${result.signal ?? ""}`);
  }

  if (existsSync(outputFiles.lastMessage)) {
    const lastMessage = await readFile(outputFiles.lastMessage, "utf8");
    if (lastMessage.trim()) {
      return lastMessage;
    }
  }

  return stdout;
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

async function readLlmOutput(path: string): Promise<string> {
  if (path === "-") {
    let output = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      output += chunk;
    }
    return output;
  }

  return readFile(path, "utf8");
}

async function hydrateRequiredWords(options: Options): Promise<Options> {
  const cliEntries = parseWordListEntries(options.requiredWords, { allowPhrases: true });
  if (!options.requiredWordsFile) {
    return {
      ...options,
      requiredWords: cliEntries.map((entry) => entry.word),
      requiredWordHints: mergeHintMaps(options.requiredWordHints, wordListEntriesToHints(cliEntries)),
      requiredWordProfiles: mergeSenseProfileMaps(
        options.requiredWordProfiles,
        wordHintMapToSenseProfiles(options.requiredWordHints),
        wordListEntriesToSenseProfiles(cliEntries),
      ),
    };
  }

  const content = await readFile(options.requiredWordsFile, "utf8");
  const fileEntries = parseWordListEntries(content, { allowPhrases: true });
  const allEntries = [...cliEntries, ...fileEntries];
  return {
    ...options,
    requiredWords: unique(allEntries.map((entry) => entry.word)),
    requiredWordHints: filterHintMapToWords(
      mergeHintMaps(options.requiredWordHints, wordListEntriesToHints(allEntries)),
      allEntries.map((entry) => entry.word),
    ),
    requiredWordProfiles: filterSenseProfileMapToWords(
      mergeSenseProfileMaps(
        options.requiredWordProfiles,
        wordHintMapToSenseProfiles(options.requiredWordHints),
        wordListEntriesToSenseProfiles(allEntries),
      ),
      allEntries.map((entry) => entry.word),
    ),
  };
}

function parseJsonObject(rawOutput: string): Record<string, unknown> {
  const trimmed = rawOutput.trim();
  const direct = tryParseJson(trimmed);
  if (direct) {
    return direct;
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced) {
    const parsed = tryParseJson(fenced[1].trim());
    if (parsed) {
      return parsed;
    }
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const parsed = tryParseJson(trimmed.slice(start, end + 1));
    if (parsed) {
      return parsed;
    }
  }

  throw new Error("LLM output does not contain a valid JSON object");
}

function tryParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeSemanticRequest(raw: Record<string, unknown>, options: Options): SemanticRequest {
  const strictPos = detectStrictPosIntent(options.task);
  const rawTopicSeeds = normalizeWordArray(raw.topicSeeds, 100, { allowPhrases: false });
  const rawRequiredWords = normalizeWordArray(raw.requiredWords, Number.POSITIVE_INFINITY, { allowPhrases: true });
  const explicitRequiredWords = normalizeWordArray(options.requiredWords, Number.POSITIVE_INFINITY, { allowPhrases: true });
  const explicitRequiredWordHints = normalizeWordHintMap(options.requiredWordHints);
  const topicSeeds = strictPos ? rawTopicSeeds.filter((word) => isSurfaceCompatibleWithStrictPos(word, strictPos.pos)) : rawTopicSeeds;
  const llmRequiredWords = strictPos
    ? rawRequiredWords.filter((word) => isSurfaceCompatibleWithStrictPos(word, strictPos.pos))
    : rawRequiredWords;
  const requiredWords = unique([
    ...llmRequiredWords,
    ...explicitRequiredWords,
  ]);
  const requiredWordHints = filterHintMapToWords(
    mergeHintMaps(normalizeWordHintMap(raw.requiredWordHints), explicitRequiredWordHints),
    requiredWords,
  );
  const requiredWordProfiles = filterSenseProfileMapToWords(
    mergeSenseProfileMaps(
      normalizeSenseProfileMap(raw.requiredWordProfiles),
      wordHintMapToSenseProfiles(requiredWordHints),
      normalizeSenseProfileMap(options.requiredWordProfiles),
    ),
    requiredWords,
  );
  const avoidWords = normalizeWordArray(raw.avoidWords, 80, { allowPhrases: false });
  const posTargets = strictPos ? { [strictPos.pos]: options.targetCount } : normalizePosTargets(raw.posTargets, options.targetCount);
  const droppedStrictPosItems = strictPos
    ? [
        ...rawTopicSeeds.filter((word) => !isSurfaceCompatibleWithStrictPos(word, strictPos.pos)).map((word) => `dropped_topic_seed:${word}`),
        ...rawRequiredWords.filter((word) => !isSurfaceCompatibleWithStrictPos(word, strictPos.pos)).map((word) => `dropped_llm_required:${word}`),
      ]
    : [];

  const finalTopicSeeds = unique([...topicSeeds, ...requiredWords]);
  if (finalTopicSeeds.length === 0) {
    throw new Error("semantic request must contain at least one topic seed or required word");
  }

  return {
    task: options.task,
    targetCount: options.targetCount,
    targetAlphabet: options.targetAlphabet,
    topicSeeds: finalTopicSeeds,
    requiredWords,
    requiredWordHints,
    requiredWordProfiles,
    avoidWords,
    posTargets,
    allowedPos: strictPos ? [strictPos.pos] : Object.keys(posTargets),
    strictPos: strictPos !== null,
    strictPosReason: strictPos?.reason,
    semanticNotes: unique([
      ...normalizeStringArray(raw.semanticNotes, 20),
      ...(strictPos ? [`strict POS: ${strictPos.pos} (${strictPos.reason})`] : []),
      ...droppedStrictPosItems,
    ]).slice(0, 40),
    createdAt: new Date().toISOString(),
    source: "semantic_llm",
  };
}

function detectStrictPosIntent(task: string): { pos: PartOfSpeech; reason: string } | null {
  const normalized = normalizeSerbianLemma(task);
  const hits: Array<{ pos: PartOfSpeech; reason: string }> = [];

  const requestedMotionVerbs =
    /\b(?:motion\s+verbs?|verbs?\s+of\s+motion)\b/iu.test(normalized) ||
    (/глагол/iu.test(task) && /движ/iu.test(task));
  if (requestedMotionVerbs || /\bverbs?\b/iu.test(normalized) || /\bglagol(?:i|a|e|om|ima)?\b/iu.test(normalized) || /глагол/iu.test(task)) {
    hits.push({ pos: "verb", reason: requestedMotionVerbs ? "user_requested_motion_verbs" : "user_requested_verbs" });
  }
  if (/\b(?:nouns?|substantives?)\b/iu.test(normalized) || /\bimenic(?:a|e|u|om|ama)?\b/iu.test(normalized) || /существител/iu.test(task)) {
    hits.push({ pos: "noun", reason: "user_requested_nouns" });
  }
  if (/\b(?:adjectives?)\b/iu.test(normalized) || /\bpridev(?:i|a|e|om|ima)?\b/iu.test(normalized) || /прилагательн/iu.test(task)) {
    hits.push({ pos: "adjective", reason: "user_requested_adjectives" });
  }
  if (/\b(?:adverbs?)\b/iu.test(normalized) || /\bprilog(?:i|a|e|om|ima)?\b/iu.test(normalized) || /нареч/iu.test(task)) {
    hits.push({ pos: "adverb", reason: "user_requested_adverbs" });
  }

  const uniqueHits = new Map(hits.map((hit) => [hit.pos, hit]));
  return uniqueHits.size === 1 ? [...uniqueHits.values()][0] : null;
}

function isSurfaceCompatibleWithStrictPos(word: string, pos: PartOfSpeech): boolean {
  if (pos === "verb") {
    return /(?:ti|ći)(?:\s+se)?$/u.test(word);
  }
  return true;
}

function normalizeWordArray(value: unknown, maxItems: number, options: { allowPhrases: boolean }): string[] {
  return normalizeSerbianWordList(value, { allowPhrases: options.allowPhrases, maxItems });
}

function normalizeWordHintMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const hints: Record<string, string> = {};
  for (const [rawWord, rawHint] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawHint !== "string") {
      continue;
    }
    const word = normalizeSerbianLemma(rawWord);
    const hint = rawHint.trim();
    if (word && hint) {
      hints[word] = hint;
    }
  }
  return hints;
}

function mergeHintMaps(...maps: Array<Record<string, string> | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const map of maps) {
    for (const [word, hint] of Object.entries(map ?? {})) {
      const normalizedWord = normalizeSerbianLemma(word);
      const normalizedHint = hint.trim();
      if (normalizedWord && normalizedHint && !merged[normalizedWord]) {
        merged[normalizedWord] = normalizedHint;
      }
    }
  }
  return merged;
}

function filterHintMapToWords(hints: Record<string, string>, words: string[]): Record<string, string> {
  const allowed = new Set(words.map(normalizeSerbianLemma).filter(Boolean));
  return Object.fromEntries(Object.entries(hints).filter(([word]) => allowed.has(normalizeSerbianLemma(word))));
}

function formatRequiredWordPromptLine(word: string, hints: Record<string, string>): string {
  const hint = hints[normalizeSerbianLemma(word)]?.trim();
  return hint ? `- ${word} :: ${hint}` : `- ${word}`;
}

function normalizeSerbianLemma(value: string): string {
  return cyrillicToLatin(stripSerbianAccentMarks(value))
    .trim()
    .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")
    .toLocaleLowerCase("sr")
    .replace(/\s+/gu, " ");
}

function normalizeStringArray(value: unknown, maxItems: number): string[] {
  const rawValues = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return unique(rawValues.map((item) => String(item).trim()).filter(Boolean)).slice(0, maxItems);
}

function normalizePosTargets(value: unknown, targetCount: number): Record<string, number> {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([pos]) => isContentPos(pos))
            .map(([pos, count]) => [pos, Math.max(0, Number.parseInt(String(count), 10) || 0)]),
        )
      : {};

  const base = Object.keys(source).length > 0 ? source : DEFAULT_POS_RATIOS;
  const total = Object.values(base).reduce((sum, value) => sum + value, 0);
  if (total <= 0) {
    return normalizePosTargets(DEFAULT_POS_RATIOS, targetCount);
  }

  const normalized: Record<string, number> = {};
  let assigned = 0;
  const entries = Object.entries(base).filter(([pos]) => isContentPos(pos));

  for (let index = 0; index < entries.length; index += 1) {
    const [pos, count] = entries[index];
    const value = index === entries.length - 1 ? targetCount - assigned : Math.max(0, Math.round((count / total) * targetCount));
    if (value > 0) {
      normalized[pos] = value;
      assigned += value;
    }
  }

  while (assigned < targetCount) {
    normalized.noun = (normalized.noun ?? 0) + 1;
    assigned += 1;
  }

  return normalized;
}

function isContentPos(pos: string): pos is PartOfSpeech {
  return (CONTENT_POS as string[]).includes(pos);
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    task: "",
    targetCount: 100,
    targetAlphabet: "latin",
    runsDir: "runs",
    requiredWords: [],
    requiredWordHints: {},
    requiredWordProfiles: {},
    exactList: false,
    workspace: process.cwd(),
    codexBin: "codex",
    model: DEFAULT_CODEX_MODEL,
    modelReasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
    timeoutMinutes: 5,
    sandbox: "read-only",
    windowsSandbox: defaultWindowsSandbox(),
    ephemeral: true,
    dryRun: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--task") {
      options.task = requireValue(arg, next);
      index += 1;
    } else if (arg === "--target-count") {
      options.targetCount = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--target-alphabet") {
      options.targetAlphabet = parseTargetAlphabet(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--run-id") {
      options.runId = requireValue(arg, next);
      index += 1;
    } else if (arg === "--runs-dir") {
      options.runsDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--required-word") {
      options.requiredWords.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--required-words-file") {
      options.requiredWordsFile = requireValue(arg, next);
      index += 1;
    } else if (arg === "--exact-list") {
      options.exactList = true;
    } else if (arg === "--workspace") {
      options.workspace = resolve(requireValue(arg, next));
      index += 1;
    } else if (arg === "--codex-bin") {
      options.codexBin = requireValue(arg, next);
      index += 1;
    } else if (arg === "--model") {
      options.model = resolveModelAlias(requireValue(arg, next));
      index += 1;
    } else if (arg === "--model-reasoning-effort") {
      options.modelReasoningEffort = requireValue(arg, next);
      index += 1;
    } else if (arg === "--timeout-minutes") {
      options.timeoutMinutes = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--sandbox") {
      options.sandbox = parseSandbox(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--windows-sandbox") {
      options.windowsSandbox = parseWindowsSandbox(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--llm-output") {
      options.llmOutput = requireValue(arg, next);
      index += 1;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--no-ephemeral") {
      options.ephemeral = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.task.trim()) {
    throw new Error("--task is required");
  }

  return options;
}

function parseTargetAlphabet(value: string, arg: string): TargetAlphabet {
  if (value === "latin" || value === "cyrillic") {
    return value;
  }
  throw new Error(`${arg} must be latin or cyrillic`);
}

function parseSandbox(value: string, arg: string): Options["sandbox"] {
  if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") {
    return value;
  }
  throw new Error(`${arg} must be read-only, workspace-write, or danger-full-access`);
}

function parseWindowsSandbox(value: string, arg: string): WindowsSandbox {
  if (value === "elevated" || value === "unelevated") {
    return value;
  }
  throw new Error(`${arg} must be elevated or unelevated`);
}

function defaultWindowsSandbox(): WindowsSandbox | undefined {
  return process.platform === "win32" ? "unelevated" : undefined;
}

function appendWindowsSandboxArgs(args: string[], windowsSandbox: WindowsSandbox | undefined): void {
  if (windowsSandbox) {
    args.push("-c", `windows.sandbox="${windowsSandbox}"`);
  }
}

function resolveModelAlias(model: string): string {
  return CODEX_MODEL_ALIASES[model] ?? model;
}

function createRunId(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return `${new Date().toISOString().slice(0, 10)}-${slug || "request"}`;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

async function writeReport(path: string, report: Report): Promise<void> {
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/prepare-semantic-request.ts --task <text> [options]

Options:
  --task <text>                    User deck request.
  --target-count <count>           Number of cards/words. Default: 100.
  --target-alphabet <alphabet>     latin or cyrillic. Default: latin.
  --run-id <id>                    Run id under --runs-dir.
  --runs-dir <dir>                 Runs root. Default: runs.
  --out-dir <dir>                  Exact run directory. Overrides --runs-dir/--run-id.
  --required-word <word|phrase>    Explicit required Serbian word/phrase. Can be repeated.
  --required-words-file <file>     Required words/phrases, one per line or comma-separated; use "word :: hint" for ambiguous senses.
  --exact-list                     Build semantic-request.json deterministically from required words; do not call Codex.
  --workspace <dir>                Codex workspace. Default: current directory.
  --codex-bin <name>               Codex executable. Default: codex.
  --model <name>                   Codex model or alias: mini, spark. Default: ${DEFAULT_CODEX_MODEL}.
  --model-reasoning-effort <level> Default: ${DEFAULT_CODEX_REASONING_EFFORT}.
  --timeout-minutes <n>            Codex timeout. Default: 5.
  --sandbox <mode>                 read-only, workspace-write, or danger-full-access. Default: read-only.
  --windows-sandbox <mode>         Windows sandbox implementation: elevated or unelevated. Default on Windows: unelevated.
  --llm-output <file|->            Read existing LLM output instead of running codex. Use - for stdin.
  --dry-run                        Only write prompt and report.
  --no-ephemeral                   Do not pass --ephemeral to codex exec.

Output:
  <run-dir>/01-request/semantic-request.prompt.md
  <run-dir>/01-request/semantic-request.raw.txt
  <run-dir>/01-request/semantic-request.json
  <run-dir>/01-request/semantic-request-report.json
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
