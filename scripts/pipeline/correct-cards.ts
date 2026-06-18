import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type Options = {
  cards?: string;
  llmPacket?: string;
  validation?: string;
  llmOutput?: string;
  llmOutputDir?: string;
  outDir?: string;
  limit?: number;
  batchSize: number;
  allowPartial: boolean;
  simplifySerbianExamples: boolean;
  progressEvery: number;
};

type CorrectionMode = "prepare_codex_session" | "merge_llm_output";

type UsageExample = {
  form: string;
  normalizedForm: string;
  sentence: string;
  source: string;
  sentenceId: number;
  qualityFlags?: string[];
};

type LlmPacketRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  danger: {
    status: string;
    marker: string;
    confirmed: unknown[];
    noteRu: string | null;
  };
  grammar: {
    frontLines: string[];
    missingFields: string[];
    warnings: string[];
    instruction: string;
  };
  examplesToConsider: UsageExample[];
};

type CardDraftRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  frontDraft: string;
  front: {
    dangerMarker: "!" | "";
    headword: string;
    grammarLines: string[];
    examplesSr: string[];
    accentedHeadword?: string;
  };
  status: string;
  danger: {
    status: string;
    marker: "!" | "";
    confirmed: unknown[];
    noteRu: string | null;
  };
  grammar: {
    key: string | null;
    source: unknown;
    confidence: number | null;
    record: unknown;
    nounParadigmKey: string | null;
    nounAnimacyKey: string | null;
    frontLines: string[];
    missingFields: string[];
    warnings: string[];
  };
  sourceExamples: UsageExample[];
  candidateExamples: UsageExample[];
  fields: {
    translationRu: string | null;
    meaningNoteRu: string | null;
    finalExamples: Array<{ sr: string; ru: string }>;
    grammarNoteRu: string | null;
  };
  llmTask: {
    required: boolean;
    reason: string;
    outputFields: string[];
  };
  sourceRefs: Record<string, unknown>;
  warnings: string[];
};

type CodexSessionInputRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  danger: LlmPacketRecord["danger"];
  grammar: LlmPacketRecord["grammar"];
  examplesToConsider: Array<{
    id: string;
    sr: string;
    form: string;
    source: string;
    sentenceId: number;
    qualityFlags: string[];
  }>;
  outputRequired: {
    translationRu: string;
    meaningNoteRu: string;
    finalExamples: Array<{ sourceExampleId?: string; sr: string; ru: string }>;
    grammarNoteRu: string;
  };
  examplePolicy: {
    simplifySerbianExamples: boolean;
    targetForms: string[];
    sourceExampleIdRequired: boolean;
  };
};

type LlmOutputRecord = {
  key: string;
  translationRu: string;
  meaningNoteRu?: string;
  finalExamples: Array<{
    sourceExampleId?: string;
    sr: string;
    ru: string;
  }>;
  grammarNoteRu?: string;
  warnings?: string[];
};

type CorrectionReport = {
  startedAt: string;
  finishedAt?: string;
  mode: CorrectionMode;
  inputFiles: {
    cards: string;
    llmPacket: string;
    validation?: string;
    llmOutput?: string;
    llmOutputDir?: string;
  };
  options: {
    limit: number | null;
    batchSize: number;
    allowPartial: boolean;
    simplifySerbianExamples: boolean;
  };
  draftRowsRead: number;
  llmPacketRowsRead: number;
  llmInputRowsWritten: number;
  llmBatchCount: number;
  llmOutputRowsRead: number;
  correctedRowsWritten: number;
  skippedRows: number;
  errorCount: number;
  warningCount: number;
  outputFiles: {
    codexPromptMd: string;
    llmInputJsonl: string;
    llmOutputJsonl: string;
    batchesDir: string;
    llmBatchManifestJson: string;
    correctedCardsJsonl: string;
    correctionReportJson: string;
    correctionErrorsJsonl: string;
    correctionWarningsJsonl: string;
  };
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

type ValidationReport = {
  severityCounts?: {
    error?: number;
    warning?: number;
  };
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
  if (options.llmOutput && options.llmOutputDir) {
    throw new Error("Use either --llm-output or --llm-output-dir, not both");
  }

  const outDir = options.outDir ?? inferOutDir(options.cards);
  await mkdir(outDir, { recursive: true });

  const llmPacket = options.llmPacket ?? inferLlmPacketPath(options.cards);
  const report = createReport(options, outDir, llmPacket);
  await initializeFindingFiles(report);

  if (options.llmOutput || options.llmOutputDir) {
    await mergeLlmOutput(options, report);
  } else {
    await prepareCodexSession(options, report);
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.correctionReportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `${report.mode}: llm_input=${report.llmInputRowsWritten} batches=${report.llmBatchCount} llm_output=${report.llmOutputRowsRead} ` +
      `corrected=${report.correctedRowsWritten} errors=${report.errorCount} out=${outDir}`,
  );

  if (report.errorCount > 0) {
    process.exitCode = 1;
  }
}

async function initializeFindingFiles(report: CorrectionReport): Promise<void> {
  await Promise.all([
    writeFile(report.outputFiles.correctionErrorsJsonl, "", "utf8"),
    writeFile(report.outputFiles.correctionWarningsJsonl, "", "utf8"),
  ]);
}

async function prepareCodexSession(options: Options, report: CorrectionReport): Promise<void> {
  if (options.validation) {
    const validation = JSON.parse(await readFile(options.validation, "utf8")) as ValidationReport;
    if ((validation.severityCounts?.error ?? 0) > 0) {
      await appendFinding(report.outputFiles.correctionErrorsJsonl, {
        code: "validation_errors_present",
        message: "Refusing to prepare Codex session from drafts with validation errors",
        validationErrors: validation.severityCounts?.error,
      });
      report.errorCount += 1;
      return;
    }
  }

  const packets = await loadLlmPackets(report.inputFiles.llmPacket, report, options.limit);
  const out = createWriteStream(report.outputFiles.llmInputJsonl, { encoding: "utf8" });

  try {
    for (const packet of packets) {
      await writeJsonLine(out, toCodexSessionInput(packet, options.simplifySerbianExamples));
      report.llmInputRowsWritten += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  await writeBatchFiles(packets, report, options.batchSize, options.simplifySerbianExamples);
  await writeFile(
    report.outputFiles.codexPromptMd,
    buildBatchIndexPrompt(report.outputFiles.llmBatchManifestJson, options.simplifySerbianExamples),
    "utf8",
  );
  await writeEmptyFileIfMissing(report.outputFiles.llmOutputJsonl);
}

async function mergeLlmOutput(options: Options, report: CorrectionReport): Promise<void> {
  const draftsByKey = await loadDraftCards(options.cards!, report);
  const llmOutputFiles = await resolveLlmOutputFiles(options, report);
  const outputsByKey = await loadLlmOutputs(llmOutputFiles, report);
  const correctedOut = createWriteStream(report.outputFiles.correctedCardsJsonl, { encoding: "utf8" });

  try {
    for (const draft of draftsByKey.values()) {
      const output = outputsByKey.get(draft.key);
      if (!output) {
        if (!draft.llmTask.required) {
          await appendFinding(report.outputFiles.correctionWarningsJsonl, {
            key: draft.key,
            code: "skipped_no_llm_task",
            message: `Draft card was not sent to LLM: ${draft.llmTask.reason}`,
          });
          report.warningCount += 1;
          report.skippedRows += 1;
          continue;
        }
        if (options.allowPartial) {
          report.skippedRows += 1;
          continue;
        }
        await appendFinding(report.outputFiles.correctionErrorsJsonl, {
          key: draft.key,
          code: "missing_llm_output",
          message: "No LLM output row for draft card",
        });
        report.errorCount += 1;
        continue;
      }

      const validationErrors = validateLlmOutput(draft, output, options);
      if (validationErrors.length > 0) {
        for (const error of validationErrors) {
          await appendFinding(report.outputFiles.correctionErrorsJsonl, { key: draft.key, ...error });
          report.errorCount += 1;
        }
        continue;
      }

      const warnings = collectMergeWarnings(draft, output, options);
      for (const warning of warnings) {
        await appendFinding(report.outputFiles.correctionWarningsJsonl, { key: draft.key, ...warning });
        report.warningCount += 1;
      }

      await writeJsonLine(correctedOut, toCorrectedCard(draft, output, warnings.map((warning) => warning.code)));
      report.correctedRowsWritten += 1;
    }
  } finally {
    correctedOut.end();
    await once(correctedOut, "finish");
  }
}

async function writeBatchFiles(
  packets: LlmPacketRecord[],
  report: CorrectionReport,
  batchSize: number,
  simplifySerbianExamples: boolean,
): Promise<void> {
  await mkdir(report.outputFiles.batchesDir, { recursive: true });

  const manifest: LlmBatchManifest = {
    generatedAt: new Date().toISOString(),
    batchSize,
    simplifySerbianExamples,
    totalRows: packets.length,
    batchCount: 0,
    batches: [],
  };

  for (let offset = 0; offset < packets.length; offset += batchSize) {
    const batch = packets.slice(offset, offset + batchSize);
    const part = formatPartNumber(manifest.batches.length + 1);
    const input = join(report.outputFiles.batchesDir, `llm-input.part-${part}.jsonl`);
    const output = join(report.outputFiles.batchesDir, `llm-output.part-${part}.jsonl`);
    const prompt = join(report.outputFiles.batchesDir, `codex-session-prompt.part-${part}.md`);

    await writeJsonLines(input, batch.map((packet) => toCodexSessionInput(packet, simplifySerbianExamples)));
    await writeEmptyFileIfMissing(output);
    await writeFile(prompt, buildCodexSessionPrompt(input, output, simplifySerbianExamples), "utf8");

    manifest.batches.push({
      part,
      rows: batch.length,
      keys: batch.map((packet) => packet.key),
      prompt,
      input,
      output,
    });
  }

  manifest.batchCount = manifest.batches.length;
  report.llmBatchCount = manifest.batchCount;
  await writeFile(report.outputFiles.llmBatchManifestJson, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function buildBatchIndexPrompt(manifestPath: string, simplifySerbianExamples: boolean): string {
  return `# Serbian Ankii correction batch index

This run is split into small independent Codex-session batches.

Serbian example mode: ${simplifySerbianExamples ? "simplified learner sentences" : "exact corpus sentences"}.

Read the manifest:

\`\`\`text
${manifestPath}
\`\`\`

For each manifest item, a separate Codex session should read only its \`prompt\` and \`input\`, then write only its \`output\`.

Default batch size is 5 cards. Do not process the aggregate \`llm-input.jsonl\` in one large session unless explicitly requested.
`;
}

function toCodexSessionInput(packet: LlmPacketRecord, simplifySerbianExamples: boolean): CodexSessionInputRecord {
  return {
    key: packet.key,
    lemma: packet.lemma,
    cyrillic: packet.cyrillic,
    latin: packet.latin,
    selectedPos: packet.selectedPos,
    ...(packet.requiredHint ? { requiredHint: packet.requiredHint } : {}),
    ...(packet.requiredSenseProfile ? { requiredSenseProfile: packet.requiredSenseProfile } : {}),
    danger: packet.danger,
    grammar: packet.grammar,
    examplesToConsider: packet.examplesToConsider.map((example, index) => ({
      id: `ex${index + 1}`,
      sr: example.sentence,
      form: example.form,
      source: example.source,
      sentenceId: example.sentenceId,
      qualityFlags: example.qualityFlags ?? [],
    })),
    outputRequired: {
      translationRu: "Russian translation of the Serbian headword in this card context",
      meaningNoteRu: "Short Russian usage/meaning note, empty string if unnecessary",
      finalExamples: [
        { sourceExampleId: "ex1", sr: "Chosen or simplified Serbian sentence 1", ru: "Russian translation 1" },
        { sourceExampleId: "ex2", sr: "Chosen or simplified Serbian sentence 2", ru: "Russian translation 2" },
        { sourceExampleId: "ex3", sr: "Chosen or simplified Serbian sentence 3", ru: "Russian translation 3" },
        { sourceExampleId: "ex4", sr: "Chosen or simplified Serbian sentence 4", ru: "Russian translation 4" },
      ],
      grammarNoteRu: "Short Russian grammar note, empty string if unnecessary",
    },
    examplePolicy: {
      simplifySerbianExamples,
      targetForms: collectTargetFormsFromPacket(packet),
      sourceExampleIdRequired: simplifySerbianExamples,
    },
  };
}

function buildCodexSessionPrompt(inputPath: string, outputPath: string, simplifySerbianExamples: boolean): string {
  const exampleRules = simplifySerbianExamples
    ? `- Simplified-example mode is ON.
- For each final example, choose one \`examplesToConsider[].id\` as \`sourceExampleId\`.
- Rewrite the Serbian sentence into simpler, natural Serbian for learning. Shorter is better.
- Preserve the target word usage: the simplified Serbian sentence must visibly contain the target lemma or one target form from \`examplePolicy.targetForms\`.
- The target form must appear as an actual Serbian word/form from \`examplePolicy.targetForms\`; derived words, compounds, or synonyms do not count.
- Before writing output, self-check every \`finalExamples[].sr\` against \`examplePolicy.targetForms\`. Replace any example that fails this check.
- Preserve the meaning of the chosen source example enough that \`sourceExampleId\` remains truthful.
- Remove unnecessary names, titles, locations, dates, clauses, and journalistic detail when they are not needed.
- Do not make template filler sentences. Keep the sentence plausible for adult work/life Serbian.
- Translate the simplified Serbian sentence into Russian, not the original source sentence.
- If you cannot simplify while preserving the target word, copy the original source sentence exactly and translate it.`
    : `- Choose exactly 4 Serbian examples from \`examplesToConsider[].sr\`.
- Keep \`finalExamples[].sr\` copied exactly from input in normal mode.
- \`sourceExampleId\` is optional in normal mode.`;

  return `# Serbian Ankii correction LLM task

You are a separate Codex session used only for Serbian-to-Russian card filling.

Read JSONL input:

\`\`\`text
${inputPath}
\`\`\`

Write JSONL output:

\`\`\`text
${outputPath}
\`\`\`

For every input row, write exactly one JSON object with this schema:

\`\`\`json
{
  "key": "same key as input",
  "translationRu": "Russian translation of the headword",
  "meaningNoteRu": "short Russian meaning/usage note or empty string",
  "finalExamples": [
    { "sourceExampleId": "ex1", "sr": "Serbian sentence 1", "ru": "Russian translation 1" },
    { "sourceExampleId": "ex2", "sr": "Serbian sentence 2", "ru": "Russian translation 2" },
    { "sourceExampleId": "ex3", "sr": "Serbian sentence 3", "ru": "Russian translation 3" },
    { "sourceExampleId": "ex4", "sr": "Serbian sentence 4", "ru": "Russian translation 4" }
  ],
  "grammarNoteRu": "short Russian grammar note or empty string",
  "warnings": []
}
\`\`\`

Rules:

- Output must be JSONL only. No Markdown, no comments, no surrounding text.
- Preserve \`key\` exactly.
- If \`requiredHint\` is present, use that sense/POS for the headword translation and examples; reject other senses of the same spelling.
- If \`requiredSenseProfile\` is present, obey its \`pos\` when set, prefer examples matching its \`prefer\` terms, and reject examples matching its \`avoid\` terms.
- Return exactly 4 final examples.
${exampleRules}
- Do not invent Serbian grammar and do not change \`grammar.frontLines\`.
- Translate each Serbian example into natural Russian.
- Back-side example rendering will be: Serbian sentence - Russian translation.
- If \`danger.marker\` is "!", do not explain the false friend unless it is needed for ordinary usage. The marker itself is the warning.
- If a grammar field is missing, leave it missing. Never repair Serbian grammar.
- Keep Russian concise; this is for Anki cards, not a dictionary article.
`;
}

function validateLlmOutput(
  draft: CardDraftRecord,
  output: LlmOutputRecord,
  options: Options,
): Array<{ code: string; message: string }> {
  const errors: Array<{ code: string; message: string }> = [];
  if (output.key !== draft.key) {
    errors.push({ code: "llm_key_mismatch", message: `Expected key ${draft.key}, got ${output.key}` });
  }
  if (!normalizeWhitespace(output.translationRu)) {
    errors.push({ code: "llm_missing_translation", message: "translationRu is required" });
  }
  if (!Array.isArray(output.finalExamples) || output.finalExamples.length !== 4) {
    errors.push({ code: "llm_final_examples_count", message: "finalExamples must contain exactly 4 examples" });
  } else {
    for (const [index, example] of output.finalExamples.entries()) {
      if (!normalizeWhitespace(example.sr)) {
        errors.push({ code: "llm_empty_serbian_example", message: `finalExamples[${index}].sr is empty` });
      }
      if (!normalizeWhitespace(example.ru)) {
        errors.push({ code: "llm_empty_russian_example", message: `finalExamples[${index}].ru is empty` });
      }
      if (options.simplifySerbianExamples && !exampleContainsTargetForm(draft, example.sr)) {
        errors.push({
          code: "llm_simplified_example_missing_target_word",
          message: `finalExamples[${index}].sr does not visibly contain the target word or a known target form`,
        });
      }
    }
  }
  return errors;
}

function collectMergeWarnings(
  draft: CardDraftRecord,
  output: LlmOutputRecord,
  options: Options,
): Array<{ code: string; message: string }> {
  const warnings: Array<{ code: string; message: string }> = [];
  const candidateSentences = new Set(draft.candidateExamples.map((example) => normalizeWhitespace(example.sentence)));
  for (const [index, example] of output.finalExamples.entries()) {
    if (!candidateSentences.has(normalizeWhitespace(example.sr))) {
      if (options.simplifySerbianExamples) {
        const source = findSourceExample(draft, example);
        if (!source) {
          warnings.push({
            code: "llm_simplified_example_missing_source",
            message: `finalExamples[${index}] is simplified/edited but has no valid sourceExampleId`,
          });
        }
        continue;
      }
      warnings.push({
        code: "llm_serbian_example_not_from_candidates",
        message: "LLM selected/edited a Serbian example not found exactly in candidateExamples",
      });
    }
  }
  return warnings;
}

function toCorrectedCard(draft: CardDraftRecord, output: LlmOutputRecord, mergeWarnings: string[]): Record<string, unknown> {
  const examples = output.finalExamples.map((example) => {
    const source = findSourceExample(draft, example);
    const normalizedSource = normalizeWhitespace(source?.sentence);
    const normalizedOutput = normalizeWhitespace(example.sr);
    return {
      sr: example.sr,
      ru: example.ru,
      sourceSr: source?.sentence ?? example.sr,
      source: source ? `${source.source}:${source.sentenceId}` : null,
      shortened: Boolean(source && normalizedSource !== normalizedOutput),
      simplified: Boolean(source && normalizedSource !== normalizedOutput),
      sourceExampleId: example.sourceExampleId ?? null,
      completeSentence: /[.!?…]$/u.test(normalizedOutput),
    };
  });

  return {
    ...draft,
    schemaVersion: "sr-ankii-card-v1",
    cardId: `${String(draft.rank).padStart(3, "0")}-${draft.key.replace(/[^a-z0-9_-]+/giu, "-").toLowerCase()}`,
    cardKind: "lexeme",
    status: "corrected",
    partOfSpeech: draft.selectedPos,
    lemma: {
      latin: draft.latin,
      cyrillic: draft.cyrillic,
      accentedLatin: "",
      normalized: draft.key.split("|")[0] ?? draft.latin,
    },
    front: {
      ...draft.front,
      examplesSr: output.finalExamples.map((example) => example.sr),
      accentedHeadword: "",
    },
    back: {
      meaningRu: output.translationRu,
      examplesRu: output.finalExamples.map((example) => example.ru),
      dangerNoteRu: draft.danger.noteRu ?? "",
      usageNoteRu: output.meaningNoteRu ?? "",
      grammarNoteRu: output.grammarNoteRu ?? "",
    },
    fields: {
      translationRu: output.translationRu,
      meaningNoteRu: output.meaningNoteRu ?? "",
      finalExamples: output.finalExamples,
      grammarNoteRu: output.grammarNoteRu ?? "",
    },
    examples,
    danger: draft.danger,
    llmTask: {
      required: false,
      reason: "filled_by_codex_session",
      outputFields: [],
    },
    sources: [
      `card-drafts:${draft.key}`,
      `codex-session-output:${draft.key}`,
    ],
    tags: ["sr", "ru", draft.selectedPos].filter(Boolean),
    warnings: unique([
      ...draft.warnings,
      ...(output.warnings ?? []).map((warning) => `llm:${warning}`),
      ...mergeWarnings,
    ]),
  };
}

async function loadLlmPackets(file: string, report: CorrectionReport, limit: number | undefined): Promise<LlmPacketRecord[]> {
  const records: LlmPacketRecord[] = [];
  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    report.llmPacketRowsRead += 1;
    if (limit !== undefined && records.length >= limit) {
      continue;
    }
    records.push(JSON.parse(line) as LlmPacketRecord);
  }
  return records;
}

async function loadDraftCards(file: string, report: CorrectionReport): Promise<Map<string, CardDraftRecord>> {
  const records = new Map<string, CardDraftRecord>();
  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as CardDraftRecord;
    records.set(record.key, record);
    report.draftRowsRead += 1;
  }
  return records;
}

async function loadLlmOutputs(files: string[], report: CorrectionReport): Promise<Map<string, LlmOutputRecord>> {
  const records = new Map<string, LlmOutputRecord>();
  for (const file of files) {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as LlmOutputRecord;
      if (records.has(record.key)) {
        throw new Error(`Duplicate LLM output key ${record.key} in ${file}`);
      }
      records.set(record.key, record);
      report.llmOutputRowsRead += 1;
    }
  }
  return records;
}

async function resolveLlmOutputFiles(options: Options, report: CorrectionReport): Promise<string[]> {
  if (options.llmOutput) {
    return [options.llmOutput];
  }

  if (!options.llmOutputDir) {
    throw new Error("Merge mode requires --llm-output or --llm-output-dir");
  }

  const manifestPath = join(options.llmOutputDir, "llm-batches.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as LlmBatchManifest;
  report.llmBatchCount = manifest.batchCount;
  if (manifest.simplifySerbianExamples === true) {
    options.simplifySerbianExamples = true;
    report.options.simplifySerbianExamples = true;
  }
  return manifest.batches.map((batch) => batch.output);
}

function createReport(options: Options, outDir: string, llmPacket: string): CorrectionReport {
  const mode: CorrectionMode = options.llmOutput || options.llmOutputDir ? "merge_llm_output" : "prepare_codex_session";
  return {
    startedAt: new Date().toISOString(),
    mode,
    inputFiles: {
      cards: options.cards ?? "",
      llmPacket,
      validation: options.validation,
      llmOutput: options.llmOutput,
      llmOutputDir: options.llmOutputDir,
    },
    options: {
      limit: options.limit ?? null,
      batchSize: options.batchSize,
      allowPartial: options.allowPartial,
      simplifySerbianExamples: options.simplifySerbianExamples,
    },
    draftRowsRead: 0,
    llmPacketRowsRead: 0,
    llmInputRowsWritten: 0,
    llmBatchCount: 0,
    llmOutputRowsRead: 0,
    correctedRowsWritten: 0,
    skippedRows: 0,
    errorCount: 0,
    warningCount: 0,
    outputFiles: {
      codexPromptMd: join(outDir, "codex-session-prompt.md"),
      llmInputJsonl: join(outDir, "llm-input.jsonl"),
      llmOutputJsonl: join(outDir, "llm-output.jsonl"),
      batchesDir: join(outDir, "batches"),
      llmBatchManifestJson: join(outDir, "batches", "llm-batches.json"),
      correctedCardsJsonl: join(outDir, "corrected-cards.jsonl"),
      correctionReportJson: join(outDir, "correction-report.json"),
      correctionErrorsJsonl: join(outDir, "correction-errors.jsonl"),
      correctionWarningsJsonl: join(outDir, "correction-warnings.jsonl"),
    },
  };
}

function inferOutDir(cards: string): string {
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "06-card-drafts" || parentName === "05-card-drafts") {
    return join(dirname(parent), "08-correction");
  }
  return join(parent, "08-correction");
}

function inferLlmPacketPath(cards: string): string {
  return join(dirname(cards), "card-drafts.llm-packet.jsonl");
}

async function appendFinding(file: string, value: unknown): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8", flags: "a" });
  try {
    await writeJsonLine(out, value);
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function findSourceExample(draft: CardDraftRecord, example: { sourceExampleId?: string; sr: string }): UsageExample | undefined {
  const id = normalizeWhitespace(example.sourceExampleId);
  const idMatch = /^ex([1-9][0-9]*)$/u.exec(id);
  if (idMatch) {
    const index = Number.parseInt(idMatch[1], 10) - 1;
    const byId = draft.candidateExamples[index];
    if (byId) {
      return byId;
    }
  }

  return draft.candidateExamples.find((candidate) => normalizeWhitespace(candidate.sentence) === normalizeWhitespace(example.sr));
}

function collectTargetFormsFromPacket(packet: LlmPacketRecord): string[] {
  return collectTargetForms([
    packet.latin,
    packet.cyrillic,
    packet.lemma,
    ...packet.examplesToConsider.flatMap((example) => [example.form, example.normalizedForm]),
    ...extractFormsFromGrammarLines(packet.grammar.frontLines),
  ]);
}

function collectTargetFormsFromDraft(draft: CardDraftRecord): string[] {
  return collectTargetForms([
    draft.latin,
    draft.cyrillic,
    draft.front?.headword,
    draft.key.split("|")[0] ?? "",
    ...draft.sourceExamples.flatMap((example) => [example.form, example.normalizedForm]),
    ...draft.candidateExamples.flatMap((example) => [example.form, example.normalizedForm]),
    ...extractFormsFromGrammarLines(draft.grammar.frontLines),
    ...extractFormsFromGrammarRecord(draft.grammar.record),
  ]);
}

function collectTargetForms(values: Array<string | undefined | null>): string[] {
  const forms: string[] = [];
  for (const value of values) {
    const raw = normalizeWhitespace(value ?? undefined);
    if (!raw) {
      continue;
    }
    const rawToken = normalizeSerbianForSearch(raw);
    if (/^[\p{Letter}\p{Number}]+$/u.test(raw) && isUsefulTargetFormToken(rawToken)) {
      forms.push(raw);
      forms.push(...expandTargetTokenVariants(rawToken));
    }
    for (const token of tokenizeSerbian(raw)) {
      if (isUsefulTargetFormToken(token)) {
        forms.push(token);
        forms.push(...expandTargetTokenVariants(token));
      }
    }
  }
  return unique(forms);
}

function expandTargetTokenVariants(token: string): string[] {
  const explicit = TARGET_TOKEN_VARIANTS[token] ?? [];
  return unique([...explicit, ...genericTargetTokenVariants(token)]).filter((variant) => variant !== token);
}

const TARGET_TOKEN_VARIANTS: Record<string, string[]> = {
  papir: ["papira", "papiru", "papirom", "papire", "papiri", "papirima"],
  soba: ["sobe", "sobi", "sobu", "sobom", "sobama"],
  spavaća: ["spavaće", "spavaću", "spavaćoj", "spavaćom", "spavaćim", "spavaćih"],
  dnevna: ["dnevne", "dnevnu", "dnevnoj", "dnevnom", "dnevnim", "dnevnih"],
  šolja: ["šolje", "šolji", "šolju", "šoljom", "šoljama"],
};

function genericTargetTokenVariants(token: string): string[] {
  if (token.length < 4) {
    return [];
  }

  if (token.endsWith("a")) {
    const stem = token.slice(0, -1);
    return ["a", "e", "u", "i", "om", "ama", "oj", "im", "ih", "og", "o"].map((ending) => `${stem}${ending}`);
  }

  if (token.endsWith("e")) {
    const stem = token.slice(0, -1);
    return ["e", "a", "u", "em", "ima", "ama"].map((ending) => `${stem}${ending}`);
  }

  if (token.endsWith("i")) {
    const stem = token.slice(0, -1);
    return ["i", "og", "om", "im", "ih", "eg", "em"].map((ending) => `${stem}${ending}`);
  }

  if (/[bcčćdđfghjklmnpprsštvzž]$/u.test(token)) {
    return ["", "a", "u", "om", "em", "e", "i", "ima", "ovima"].map((ending) => `${token}${ending}`);
  }

  return [];
}

function extractFormsFromGrammarLines(lines: string[]): string[] {
  return lines.flatMap((line) => tokenizeSerbian(line).filter(isUsefulTargetFormToken));
}

function extractFormsFromGrammarRecord(value: unknown): string[] {
  if (typeof value === "string") {
    return tokenizeSerbian(value).filter(isUsefulTargetFormToken);
  }
  if (Array.isArray(value)) {
    return value.flatMap(extractFormsFromGrammarRecord);
  }
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(extractFormsFromGrammarRecord);
  }
  return [];
}

function isUsefulTargetFormToken(token: string): boolean {
  if (token.length < 3) {
    return false;
  }
  return !GRAMMAR_TARGET_FORM_STOP_TOKENS.has(token);
}

const GRAMMAR_TARGET_FORM_STOP_TOKENS = new Set([
  "acc",
  "adjective",
  "adverb",
  "case",
  "cases",
  "comparative",
  "dat",
  "fem",
  "forms",
  "gen",
  "gender",
  "imperative",
  "infinitive",
  "ins",
  "kind",
  "loc",
  "masc",
  "neut",
  "nom",
  "noun",
  "past",
  "plural",
  "positive",
  "present",
  "pronoun",
  "rod",
  "rules",
  "singular",
  "superlative",
  "unknown",
  "verb",
  "voc",
]);

function exampleContainsTargetForm(draft: CardDraftRecord, sentence: string): boolean {
  const sentenceTokens = new Set(tokenizeSerbian(sentence));
  const targetForms = collectTargetFormsFromDraft(draft)
    .flatMap(tokenizeSerbian)
    .filter((token) => token.length >= 3);

  if (targetForms.length === 0) {
    return true;
  }

  if (targetForms.some((form) => sentenceTokens.has(form))) {
    return true;
  }

  if (draft.selectedPos !== "verb") {
    return false;
  }

  const targetStems = collectVerbTargetStems(targetForms);
  return [...sentenceTokens].some((token) => targetStems.some((stem) => token.startsWith(stem)));
}

function collectVerbTargetStems(targetForms: string[]): string[] {
  const stems = new Set<string>();
  for (const form of targetForms) {
    for (const suffix of ["ati", "iti", "eti", "sti", "ti", "ao", "ala", "ali", "ale"]) {
      if (form.length >= suffix.length + 3 && form.endsWith(suffix)) {
        const stem = form.slice(0, -suffix.length);
        stems.add(stem);
        addPresentAlternationStems(stems, stem);
      }
    }
    if (form.endsWith("vesti") && form.length > "vesti".length + 1) {
      const prefix = form.slice(0, -"vesti".length);
      stems.add(`${prefix}ve`);
      stems.add(`${prefix}ved`);
    }
  }
  return [...stems].filter((stem) => stem.length >= 3);
}

function addPresentAlternationStems(stems: Set<string>, stem: string): void {
  if (stem.length < 3) {
    return;
  }
  if (stem.endsWith("k")) {
    stems.add(`${stem.slice(0, -1)}č`);
  }
}

function tokenizeSerbian(value: string): string[] {
  return normalizeSerbianForSearch(value).split(" ").filter(Boolean);
}

function normalizeSerbianForSearch(value: string): string {
  return stripSerbianAccentMarks(cyrillicToLatin(value))
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

async function writeJsonLines(file: string, values: unknown[]): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8" });
  try {
    for (const value of values) {
      await writeJsonLine(out, value);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

async function writeEmptyFileIfMissing(file: string): Promise<void> {
  if (!existsSync(file)) {
    await writeFile(file, "", "utf8");
  }
}

function formatPartNumber(value: number): string {
  return String(value).padStart(3, "0");
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    batchSize: 5,
    allowPartial: false,
    simplifySerbianExamples: false,
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--cards") {
      options.cards = requireValue(arg, next);
      index += 1;
    } else if (arg === "--llm-packet") {
      options.llmPacket = requireValue(arg, next);
      index += 1;
    } else if (arg === "--validation") {
      options.validation = requireValue(arg, next);
      index += 1;
    } else if (arg === "--llm-output") {
      options.llmOutput = requireValue(arg, next);
      index += 1;
    } else if (arg === "--llm-output-dir") {
      options.llmOutputDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--limit") {
      options.limit = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--batch-size") {
      options.batchSize = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--allow-partial") {
      options.allowPartial = true;
    } else if (arg === "--simplify-serbian-examples" || arg === "--simplify-examples") {
      options.simplifySerbianExamples = true;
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
  node scripts/pipeline/correct-cards.ts --cards <card-drafts.jsonl> [options]

Prepare isolated Codex-session input:
  node scripts/pipeline/correct-cards.ts --cards runs/<run>/06-card-drafts/card-drafts.jsonl --validation runs/<run>/07-validation/validation-report.json --out-dir runs/<run>/08-correction

Merge Codex-session output:
  node scripts/pipeline/correct-cards.ts --cards runs/<run>/06-card-drafts/card-drafts.jsonl --llm-output runs/<run>/08-correction/llm-output.jsonl --out-dir runs/<run>/08-correction
  node scripts/pipeline/correct-cards.ts --cards runs/<run>/06-card-drafts/card-drafts.jsonl --llm-output-dir runs/<run>/08-correction/batches --out-dir runs/<run>/08-correction

Options:
  --cards <file>          Input 06-card-drafts/card-drafts.jsonl.
  --llm-packet <file>     Input card-drafts.llm-packet.jsonl. Default: next to --cards.
  --validation <file>     Optional 07-validation/validation-report.json gate.
  --llm-output <file>     If provided, merge LLM JSONL output instead of preparing a Codex session.
  --llm-output-dir <dir>  Merge batch outputs using <dir>/llm-batches.json.
  --out-dir <dir>         Output directory. Default: sibling 08-correction.
  --limit <n>             Prepare only first n LLM input rows.
  --batch-size <n>        Prepare per-session batches with n rows. Default: 5.
  --simplify-serbian-examples
                          Prepare/merge simplified Serbian examples instead of exact corpus sentences.
                          Alias: --simplify-examples.
  --allow-partial         During merge, write cards only for keys present in --llm-output.
  --progress-every <n>    Reserved progress interval. Default: 10000.

Outputs:
  <out-dir>/codex-session-prompt.md
  <out-dir>/llm-input.jsonl
  <out-dir>/llm-output.jsonl
  <out-dir>/batches/llm-batches.json
  <out-dir>/batches/codex-session-prompt.part-001.md
  <out-dir>/batches/llm-input.part-001.jsonl
  <out-dir>/batches/llm-output.part-001.jsonl
  <out-dir>/corrected-cards.jsonl
  <out-dir>/correction-report.json
  <out-dir>/correction-errors.jsonl
  <out-dir>/correction-warnings.jsonl
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`correct-cards failed: ${message}`);
  process.exitCode = 1;
});
