import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { isPlainObject } from "../utils/object.ts";
import { normalizeWhitespace } from "../utils/serbian.ts";

type ValidationMode = "draft" | "corrected" | "final";

type Options = {
  cards?: string;
  outDir?: string;
  mode: ValidationMode;
  failOnError: boolean;
  progressEvery: number;
};

type Severity = "error" | "warning";

type Finding = {
  severity: Severity;
  code: string;
  message: string;
  path?: string;
  key?: string;
  rank?: number;
  line?: number;
};

type FindingRecord = Finding & {
  mode: ValidationMode;
};

type DraftStatus = "needs_llm" | "blocked_no_examples";

type DangerStatus = "confirmed_dangerous" | "unknown";

type CardDraftRecord = {
  rank?: unknown;
  key?: unknown;
  lemma?: unknown;
  cyrillic?: unknown;
  latin?: unknown;
  selectedPos?: unknown;
  partOfSpeech?: unknown;
  frontDraft?: unknown;
  front?: {
    dangerMarker?: unknown;
    headword?: unknown;
    grammarLines?: unknown;
    examplesSr?: unknown;
  };
  status?: unknown;
  danger?: {
    status?: unknown;
    marker?: unknown;
    confirmed?: unknown;
    noteRu?: unknown;
  };
  grammar?: {
    key?: unknown;
    source?: unknown;
    confidence?: unknown;
    record?: unknown;
    nounParadigmKey?: unknown;
    nounAnimacyKey?: unknown;
    frontLines?: unknown;
    missingFields?: unknown;
    warnings?: unknown;
  };
  sourceExamples?: unknown;
  candidateExamples?: unknown;
  fields?: {
    translationRu?: unknown;
    meaningNoteRu?: unknown;
    finalExamples?: unknown;
    grammarNoteRu?: unknown;
  };
  llmTask?: {
    required?: unknown;
    reason?: unknown;
    outputFields?: unknown;
  };
  sourceRefs?: unknown;
  warnings?: unknown;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
  };
  options: {
    mode: ValidationMode;
    failOnError: boolean;
  };
  rowsRead: number;
  validJsonRows: number;
  invalidJsonRows: number;
  cardsValidated: number;
  cardsWithErrors: number;
  cardsWithWarnings: number;
  statusCounts: Record<string, number>;
  severityCounts: Record<Severity, number>;
  findingCounts: Record<string, number>;
  acceptedCards: number;
  blockedCards: number;
  outputFiles: {
    reportJson: string;
    errorsJsonl: string;
    warningsJsonl: string;
  };
};

const DRAFT_STATUSES = new Set<string>(["needs_llm", "blocked_no_examples"]);
const CORRECTED_STATUSES = new Set<string>(["ready_for_validation", "validated", "corrected"]);
const FINAL_STATUSES = new Set<string>(["ready_for_validation", "validated", "corrected", "accented", "exported"]);
const DANGER_STATUSES = new Set<string>(["confirmed_dangerous", "unknown"]);
const PARTS_OF_SPEECH = new Set<string>([
  "verb",
  "noun",
  "adjective",
  "adverb",
  "preposition",
  "pronoun",
  "conjunction_particle",
  "numeral",
  "speech_formula",
]);
const GRAMMAR_OPTIONAL_WARNING_PREFIXES = ["missing:", "noun_paradigm_review_"];
const SAFE_UNSAFE_NOUN_GRAMMAR_LINE = /^rod: (m|f|n)$/u;

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.cards) {
    throw new Error("--cards is required");
  }

  const outDir = options.outDir ?? inferOutDir(options.cards);
  await mkdir(outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
    },
    options: {
      mode: options.mode,
      failOnError: options.failOnError,
    },
    rowsRead: 0,
    validJsonRows: 0,
    invalidJsonRows: 0,
    cardsValidated: 0,
    cardsWithErrors: 0,
    cardsWithWarnings: 0,
    statusCounts: {},
    severityCounts: {
      error: 0,
      warning: 0,
    },
    findingCounts: {},
    acceptedCards: 0,
    blockedCards: 0,
    outputFiles: {
      reportJson: join(outDir, "validation-report.json"),
      errorsJsonl: join(outDir, "validation-errors.jsonl"),
      warningsJsonl: join(outDir, "validation-warnings.jsonl"),
    },
  };

  const errorsOut = createWriteStream(report.outputFiles.errorsJsonl, { encoding: "utf8" });
  const warningsOut = createWriteStream(report.outputFiles.warningsJsonl, { encoding: "utf8" });

  try {
    for await (const line of readLines(options.cards)) {
      report.rowsRead += 1;
      if (!line.trim()) {
        continue;
      }
      if (options.progressEvery > 0 && report.rowsRead % options.progressEvery === 0) {
        console.error(`validation rows=${report.rowsRead}`);
      }

      let card: CardDraftRecord;
      try {
        card = JSON.parse(line) as CardDraftRecord;
        report.validJsonRows += 1;
      } catch (error: unknown) {
        report.invalidJsonRows += 1;
        const finding: FindingRecord = {
          mode: options.mode,
          severity: "error",
          code: "invalid_json",
          message: error instanceof Error ? error.message : String(error),
          line: report.rowsRead,
        };
        await recordFinding(finding, report, errorsOut, warningsOut);
        continue;
      }

      report.cardsValidated += 1;
      const status = asString(card.status);
      if (status) {
        report.statusCounts[status] = (report.statusCounts[status] ?? 0) + 1;
      }

      const findings = validateCard(card, report.rowsRead, options.mode);
      const hasErrors = findings.some((finding) => finding.severity === "error");
      const hasWarnings = findings.some((finding) => finding.severity === "warning");
      if (hasErrors) {
        report.cardsWithErrors += 1;
      }
      if (hasWarnings) {
        report.cardsWithWarnings += 1;
      }
      if (hasErrors || status === "blocked_no_examples") {
        report.blockedCards += 1;
      } else {
        report.acceptedCards += 1;
      }

      for (const finding of findings) {
        await recordFinding({ ...finding, mode: options.mode }, report, errorsOut, warningsOut);
      }
    }
  } finally {
    errorsOut.end();
    warningsOut.end();
    await Promise.all([once(errorsOut, "finish"), once(warningsOut, "finish")]);
  }

  report.findingCounts = sortRecordByValue(report.findingCounts);
  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `validated ${report.cardsValidated} cards; errors=${report.severityCounts.error} ` +
      `warnings=${report.severityCounts.warning} out=${outDir}`,
  );

  if (options.failOnError && report.severityCounts.error > 0) {
    process.exitCode = 1;
  }
}

function validateCard(card: CardDraftRecord, line: number, mode: ValidationMode): Finding[] {
  const findings: Finding[] = [];
  const add = (finding: Omit<Finding, "line" | "key" | "rank">): void => {
    findings.push({
      ...finding,
      line,
      key: asString(card.key) ?? undefined,
      rank: asNumber(card.rank) ?? undefined,
    });
  };

  validateCommonShape(card, mode, add);
  validateDanger(card, mode, add);
  validateFront(card, mode, add);
  validateGrammar(card, add);
  validateExamples(card, mode, add);

  if (mode === "draft") {
    validateDraftCard(card, add);
  } else {
    validateFinalCard(card, add);
  }

  return findings.sort((left, right) => severityWeight(right.severity) - severityWeight(left.severity) || left.code.localeCompare(right.code));
}

function validateCommonShape(
  card: CardDraftRecord,
  mode: ValidationMode,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  requireNumber(card.rank, "rank", add);
  requireString(card.key, "key", add);
  validateLemmaShape(card, mode, add);

  const partOfSpeech = mode === "draft"
    ? requireString(card.selectedPos, "selectedPos", add)
    : requireString(card.partOfSpeech, "partOfSpeech", add);
  if (partOfSpeech && !PARTS_OF_SPEECH.has(partOfSpeech)) {
    add({
      severity: "error",
      code: "invalid_part_of_speech",
      message: `Unsupported part of speech: ${partOfSpeech}`,
      path: mode === "draft" ? "selectedPos" : "partOfSpeech",
    });
  }

  const status = requireString(card.status, "status", add);
  const allowedStatuses = getAllowedStatuses(mode);
  if (status && !allowedStatuses.has(status)) {
    add({
      severity: "error",
      code: "invalid_status_for_mode",
      message: `Status ${status} is not valid for ${mode} validation`,
      path: "status",
    });
  }

  if (!isPlainObject(card.front)) {
    add({
      severity: "error",
      code: "missing_front",
      message: "Card front object is required",
      path: "front",
    });
  }
  if (!isPlainObject(card.danger)) {
    add({
      severity: "error",
      code: "missing_danger",
      message: "Card danger object is required",
      path: "danger",
    });
  }
  if (!isPlainObject(card.grammar)) {
    add({
      severity: "error",
      code: "missing_grammar",
      message: "Card grammar object is required",
      path: "grammar",
    });
  }
}

function validateDanger(
  card: CardDraftRecord,
  mode: ValidationMode,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  const dangerStatus = asString(card.danger?.status);
  const dangerMarker = asString(card.danger?.marker) ?? "";
  const frontMarker = asString(card.front?.dangerMarker) ?? "";

  if (!dangerStatus || !DANGER_STATUSES.has(dangerStatus)) {
    add({
      severity: "error",
      code: "invalid_danger_status",
      message: `Unsupported danger status: ${dangerStatus ?? "<missing>"}`,
      path: "danger.status",
    });
  }

  if (frontMarker !== dangerMarker) {
    add({
      severity: "error",
      code: "danger_marker_mismatch",
      message: "front.dangerMarker and danger.marker must match",
      path: "front.dangerMarker",
    });
  }

  if (frontMarker !== "" && frontMarker !== "!") {
    add({
      severity: "error",
      code: "invalid_danger_marker",
      message: "Danger marker can only be empty or !",
      path: "front.dangerMarker",
    });
  }

  if (frontMarker === "!" && dangerStatus !== "confirmed_dangerous") {
    add({
      severity: "error",
      code: "danger_marker_requires_confirmed",
      message: "! can only be used for confirmed_dangerous cards",
      path: "danger.status",
    });
  }

  if (dangerStatus === "confirmed_dangerous" && frontMarker !== "!") {
    add({
      severity: "error",
      code: "confirmed_danger_requires_marker",
      message: "confirmed_dangerous cards must have ! marker",
      path: "front.dangerMarker",
    });
  }

}

function validateFront(
  card: CardDraftRecord,
  mode: ValidationMode,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  const headword = requireString(card.front?.headword, "front.headword", add);
  const latin = getLemmaLatin(card);
  if (headword && latin && normalizeWhitespace(headword) !== normalizeWhitespace(latin)) {
    add({
      severity: "warning",
      code: "front_headword_differs_from_latin",
      message: "front.headword differs from card.latin",
      path: "front.headword",
    });
  }

  const grammarLines = asStringArray(card.front?.grammarLines);
  if (!grammarLines) {
    add({
      severity: "error",
      code: "front_grammar_lines_not_array",
      message: "front.grammarLines must be an array of strings",
      path: "front.grammarLines",
    });
  } else {
    for (const [index, line] of grammarLines.entries()) {
      if (!normalizeWhitespace(line)) {
        add({
          severity: "error",
          code: "empty_front_grammar_line",
          message: "front.grammarLines cannot contain empty strings",
          path: `front.grammarLines.${index}`,
        });
      }
      if (/\b(undefined|null)\b/u.test(line)) {
        add({
          severity: "error",
          code: "front_grammar_line_contains_placeholder",
          message: "front grammar line contains undefined/null placeholder",
          path: `front.grammarLines.${index}`,
        });
      }
    }
  }

  if (mode === "final") {
    const accentedHeadword = asString((card.front as { accentedHeadword?: unknown } | undefined)?.accentedHeadword);
    if (!accentedHeadword) {
      add({
        severity: "warning",
        code: "final_missing_accented_headword",
        message: "Accent is missing; export may omit accent display",
        path: "front.accentedHeadword",
      });
    }
  }
}

function validateGrammar(
  card: CardDraftRecord,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  const grammarLines = asStringArray(card.front?.grammarLines);
  const deterministicLines = asStringArray(card.grammar?.frontLines);
  if (grammarLines && deterministicLines && JSON.stringify(grammarLines) !== JSON.stringify(deterministicLines)) {
    add({
      severity: "error",
      code: "front_grammar_not_deterministic",
      message: "front.grammarLines must match grammar.frontLines from deterministic pipeline",
      path: "front.grammarLines",
    });
  }

  const grammarWarnings = asStringArray(card.grammar?.warnings) ?? [];
  const unsafeWarnings = grammarWarnings.filter((warning) => warning.startsWith("noun_paradigm_unsafe_"));
  if (unsafeWarnings.length > 0 && !grammarWarnings.includes("noun_paradigm_hidden_as_unsafe")) {
    add({
      severity: "error",
      code: "unsafe_noun_paradigm_not_hidden",
      message: "Unsafe noun paradigm forms must be hidden before validation",
      path: "grammar.warnings",
    });
  }

  if (grammarWarnings.includes("noun_paradigm_hidden_as_unsafe") && grammarLines) {
    const badLine = grammarLines.find((line) => !SAFE_UNSAFE_NOUN_GRAMMAR_LINE.test(line));
    if (badLine) {
      add({
        severity: "error",
        code: "unsafe_noun_paradigm_rendered_forms",
        message: "Unsafe noun paradigm can render only the gender line",
        path: "front.grammarLines",
      });
    }
  }

  const missingFields = asStringArray(card.grammar?.missingFields) ?? [];
  if (missingFields.length > 0) {
    add({
      severity: "warning",
      code: "missing_grammar_fields",
      message: "Missing grammar is non-blocking and must not be invented",
      path: "grammar.missingFields",
    });
  }

  for (const warning of grammarWarnings) {
    if (GRAMMAR_OPTIONAL_WARNING_PREFIXES.some((prefix) => warning.startsWith(prefix))) {
      continue;
    }
    if (warning === "grammar_record_not_found" || warning === "noun_paradigm_record_not_found") {
      add({
        severity: "warning",
        code: warning,
        message: "Grammar source is missing; visible grammar lines should stay reduced",
        path: "grammar.warnings",
      });
    }
  }
}

function validateExamples(
  card: CardDraftRecord,
  mode: ValidationMode,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  const examplesSr = asStringArray(card.front?.examplesSr);
  if (!examplesSr) {
    add({
      severity: "error",
      code: "front_examples_not_array",
      message: "front.examplesSr must be an array of strings",
      path: "front.examplesSr",
    });
    return;
  }

  if (mode === "draft") {
    if (card.status !== "blocked_no_examples" && examplesSr.length === 0) {
      add({
        severity: "error",
        code: "draft_without_examples",
        message: "Draft card with non-blocked status must have Serbian examples",
        path: "front.examplesSr",
      });
    }
    if (card.status !== "blocked_no_examples" && examplesSr.length < 4) {
      add({
        severity: "warning",
        code: "draft_less_than_four_front_examples",
        message: "Final cards require exactly 4 Serbian examples; draft currently has fewer",
        path: "front.examplesSr",
      });
    }
  } else if (examplesSr.length !== 4) {
    add({
      severity: "error",
      code: "ready_requires_four_front_examples",
      message: "Corrected/final cards must have exactly 4 Serbian examples",
      path: "front.examplesSr",
    });
  }

  const seen = new Set<string>();
  for (const [index, example] of examplesSr.entries()) {
    const normalized = normalizeWhitespace(example);
    if (!normalized) {
      add({
        severity: "error",
        code: "empty_serbian_example",
        message: "Serbian examples cannot be empty",
        path: `front.examplesSr.${index}`,
      });
    }
    if (seen.has(normalized)) {
      add({
        severity: "warning",
        code: "duplicate_serbian_example",
        message: "Duplicate Serbian example",
        path: `front.examplesSr.${index}`,
      });
    }
    seen.add(normalized);
    if (mode !== "draft" && !/[.!?…]$/u.test(normalized)) {
      add({
        severity: "warning",
        code: "example_may_not_be_complete_sentence",
        message: "Final example should look like a complete sentence",
        path: `front.examplesSr.${index}`,
      });
    }
  }
}

function validateDraftCard(
  card: CardDraftRecord,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  if (card.status === "needs_llm" && card.llmTask?.required !== true) {
    add({
      severity: "error",
      code: "needs_llm_without_llm_task",
      message: "needs_llm draft must have llmTask.required=true",
      path: "llmTask.required",
    });
  }

  if (card.status === "blocked_no_examples" && card.llmTask?.required === true) {
    add({
      severity: "error",
      code: "blocked_card_sent_to_llm",
      message: "blocked_no_examples card must not be sent to LLM",
      path: "llmTask.required",
    });
  }

  if (card.fields) {
    const translation = asString(card.fields.translationRu);
    const finalExamples = Array.isArray(card.fields.finalExamples) ? card.fields.finalExamples : [];
    if (!translation || finalExamples.length === 0) {
      add({
        severity: "warning",
        code: "draft_llm_fields_empty",
        message: "Draft still needs LLM/editor-filled translation and final examples",
        path: "fields",
      });
    }
  }
}

function validateFinalCard(
  card: CardDraftRecord,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  const back = (card as { back?: { meaningRu?: unknown; examplesRu?: unknown } }).back;
  const meaningRu = asString(back?.meaningRu);
  const examplesRu = asStringArray(back?.examplesRu);
  const examplesSr = asStringArray(card.front?.examplesSr) ?? [];

  if (!meaningRu) {
    add({
      severity: "error",
      code: "final_missing_meaning_ru",
      message: "Final cards must have back.meaningRu",
      path: "back.meaningRu",
    });
  }

  if (!examplesRu) {
    add({
      severity: "error",
      code: "final_examples_ru_not_array",
      message: "Final cards must have back.examplesRu array",
      path: "back.examplesRu",
    });
  } else if (examplesRu.length !== 4) {
    add({
      severity: "error",
      code: "final_requires_four_ru_examples",
      message: "Final cards must have exactly 4 Russian example translations",
      path: "back.examplesRu",
    });
  } else if (examplesRu.length !== examplesSr.length) {
    add({
      severity: "error",
      code: "final_examples_count_mismatch",
      message: "Russian translations must match Serbian examples count",
      path: "back.examplesRu",
    });
  }

  if (examplesRu) {
    for (const [index, example] of examplesRu.entries()) {
      if (!normalizeWhitespace(example)) {
        add({
          severity: "error",
          code: "empty_russian_example",
          message: "Russian example translations cannot be empty",
          path: `back.examplesRu.${index}`,
        });
      }
    }
  }

  const structuredExamples = (card as { examples?: unknown }).examples;
  if (!Array.isArray(structuredExamples) || structuredExamples.length !== 4) {
    add({
      severity: "error",
      code: "final_requires_four_structured_examples",
      message: "Final cards must have exactly 4 structured examples",
      path: "examples",
    });
  }
}

function validateLemmaShape(
  card: CardDraftRecord,
  mode: ValidationMode,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): void {
  if (mode === "draft") {
    requireString(card.lemma, "lemma", add);
    requireString(card.cyrillic, "cyrillic", add);
    requireString(card.latin, "latin", add);
    return;
  }

  if (!isPlainObject(card.lemma)) {
    add({
      severity: "error",
      code: "missing_final_lemma_object",
      message: "Corrected/final cards must use lemma object from Card Schema v1",
      path: "lemma",
    });
    return;
  }

  const lemma = card.lemma as Record<string, unknown>;
  requireString(lemma.latin, "lemma.latin", add);
  requireString(lemma.cyrillic, "lemma.cyrillic", add);
  requireString(lemma.normalized, "lemma.normalized", add);

  if (mode === "final") {
    const accentedLatin = asString(lemma.accentedLatin);
    if (!accentedLatin) {
      add({
        severity: "warning",
        code: "final_missing_lemma_accent",
        message: "Accent is missing; this is non-blocking with local-only accent lookup",
        path: "lemma.accentedLatin",
      });
    }
  } else if (typeof lemma.accentedLatin !== "string") {
    add({
      severity: "warning",
      code: "corrected_missing_accent_placeholder",
      message: "Corrected card should keep lemma.accentedLatin as an empty string until step 08",
      path: "lemma.accentedLatin",
    });
  }
}

function requireString(
  value: unknown,
  path: string,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): string | null {
  const stringValue = asString(value);
  if (!stringValue) {
    add({
      severity: "error",
      code: "missing_required_string",
      message: `${path} is required`,
      path,
    });
    return null;
  }
  return stringValue;
}

function requireNumber(
  value: unknown,
  path: string,
  add: (finding: Omit<Finding, "line" | "key" | "rank">) => void,
): number | null {
  const numberValue = asNumber(value);
  if (numberValue === null) {
    add({
      severity: "error",
      code: "missing_required_number",
      message: `${path} must be a number`,
      path,
    });
    return null;
  }
  return numberValue;
}

async function recordFinding(
  finding: FindingRecord,
  report: Report,
  errorsOut: NodeJS.WritableStream,
  warningsOut: NodeJS.WritableStream,
): Promise<void> {
  report.severityCounts[finding.severity] += 1;
  report.findingCounts[finding.code] = (report.findingCounts[finding.code] ?? 0) + 1;
  await writeJsonLine(finding.severity === "error" ? errorsOut : warningsOut, finding);
}

function inferOutDir(cards: string): string {
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "06-card-drafts") {
    return join(dirname(parent), "07-validation");
  }
  if (parentName === "11-normalize-alphabet") {
    return join(dirname(parent), "12-final-validation");
  }
  if (parentName === "05-card-drafts") {
    return join(dirname(parent), "07-validation");
  }
  return join(parent, "07-validation");
}

function getAllowedStatuses(mode: ValidationMode): Set<string> {
  if (mode === "draft") {
    return DRAFT_STATUSES;
  }
  if (mode === "corrected") {
    return CORRECTED_STATUSES;
  }
  return FINAL_STATUSES;
}

function severityWeight(severity: Severity): number {
  return severity === "error" ? 2 : 1;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return null;
  }
  return value;
}

function getLemmaLatin(card: CardDraftRecord): string | null {
  if (isPlainObject(card.lemma)) {
    return asString((card.lemma as Record<string, unknown>).latin);
  }
  return asString(card.latin);
}

function sortRecordByValue(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    mode: "draft",
    failOnError: false,
    progressEvery: 25000,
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
    } else if (arg === "--mode") {
      options.mode = parseMode(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--fail-on-error") {
      options.failOnError = true;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function parseMode(value: string, arg: string): ValidationMode {
  if (value !== "draft" && value !== "corrected" && value !== "final") {
    throw new Error(`${arg} must be draft, corrected, or final`);
  }
  return value;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/validate-cards.ts --cards <file> [options]

Options:
  --cards <file>          Input card-drafts/corrected/accented JSONL.
  --out-dir <dir>         Output directory. Default: sibling 07-validation for 06-card-drafts.
  --mode <draft|corrected|final>
                          Validation strictness. corrected requires LLM fields but not accents.
  --fail-on-error         Exit with non-zero code if validation errors are found.
  --progress-every <n>    Log progress every n rows. Default: 25000.

Output:
  <out-dir>/validation-report.json
  <out-dir>/validation-errors.jsonl
  <out-dir>/validation-warnings.jsonl
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`validate-cards failed: ${message}`);
  process.exitCode = 1;
});
