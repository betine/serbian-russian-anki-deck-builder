import { createWriteStream } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  inputDir: string;
  outDir: string;
  includeCorpora: string[];
  maxCorpora?: number;
  maxWordLinesPerCorpus?: number;
  maxInvLinesPerCorpus?: number;
  maxSentenceLinesPerCorpus?: number;
  maxCoLinesPerCorpus?: number;
  minFormFrequency: number;
  minFormLength: number;
  maxSentenceLength: number;
  maxExamplesPerForm: number;
  maxExampleForms: number;
  exampleCandidateMultiplier: number;
  maxCollocationsPerForm: number;
  maxCollocationForms: number;
  progressEvery: number;
};

type CorpusFiles = {
  name: string;
  dir: string;
  words: string;
  sentences: string;
  invW: string;
  coS?: string;
  coN?: string;
};

type FormStats = {
  form: string;
  totalFrequency: number;
  corpora: Record<string, number>;
  variants: Map<string, number>;
};

type ExampleRecord = {
  sentence: string;
  source: string;
  sentenceId: number;
  score: number;
};

type CollocationStats = {
  form: string;
  totalFrequency: number;
  maxSignificance: number;
  sourceCount: number;
  sources: Set<string>;
  types: Set<"co_s" | "co_n">;
};

type CorpusReport = {
  name: string;
  dir: string;
  wordRowsRead: number;
  wordRowsAccepted: number;
  invRowsRead: number;
  sentenceRowsRead: number;
  coRowsRead: number;
  examplesCollected: number;
  collocationPairsSeen: number;
};

type Report = {
  inputDir: string;
  outDir: string;
  startedAt: string;
  finishedAt?: string;
  options: {
    includeCorpora: string[];
    maxCorpora?: number;
    minFormFrequency: number;
    minFormLength: number;
    maxSentenceLength: number;
    maxExamplesPerForm: number;
    maxExampleForms: number;
    maxCollocationsPerForm: number;
    maxCollocationForms: number;
  };
  corporaDiscovered: number;
  corporaProcessed: number;
  formStats: number;
  writtenForms: number;
  writtenExampleForms: number;
  writtenExamples: number;
  writtenCollocationForms: number;
  writtenCollocations: number;
  corpusReports: CorpusReport[];
  outputFiles: {
    formsFrequencyJsonl: string;
    examplesByFormJsonl: string;
    collocationsJsonl: string;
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
    inputDir: options.inputDir,
    outDir: options.outDir,
    startedAt: new Date().toISOString(),
    options: {
      includeCorpora: options.includeCorpora,
      maxCorpora: options.maxCorpora,
      minFormFrequency: options.minFormFrequency,
      minFormLength: options.minFormLength,
      maxSentenceLength: options.maxSentenceLength,
      maxExamplesPerForm: options.maxExamplesPerForm,
      maxExampleForms: options.maxExampleForms,
      maxCollocationsPerForm: options.maxCollocationsPerForm,
      maxCollocationForms: options.maxCollocationForms,
    },
    corporaDiscovered: 0,
    corporaProcessed: 0,
    formStats: 0,
    writtenForms: 0,
    writtenExampleForms: 0,
    writtenExamples: 0,
    writtenCollocationForms: 0,
    writtenCollocations: 0,
    corpusReports: [],
    outputFiles: {
      formsFrequencyJsonl: join(options.outDir, "forms-frequency.jsonl"),
      examplesByFormJsonl: join(options.outDir, "examples-by-form.jsonl"),
      collocationsJsonl: join(options.outDir, "collocations.jsonl"),
      reportJson: join(options.outDir, "corpus-index-report.json"),
    },
  };

  const corpora = await discoverCorpora(options);
  report.corporaDiscovered = corpora.length;
  report.corporaProcessed = corpora.length;

  if (corpora.length === 0) {
    throw new Error(`No Leipzig corpora found in ${options.inputDir}`);
  }

  console.error(`corpora=${corpora.map((corpus) => corpus.name).join(", ")}`);

  const formStats = new Map<string, FormStats>();
  for (const corpus of corpora) {
    const corpusReport = createCorpusReport(corpus);
    report.corpusReports.push(corpusReport);
    await readWords(corpus, options, formStats, corpusReport);
  }

  report.formStats = formStats.size;

  const sortedUsefulForms = [...formStats.values()]
    .filter((entry) => entry.totalFrequency >= options.minFormFrequency)
    .sort((a, b) => b.totalFrequency - a.totalFrequency || a.form.localeCompare(b.form));

  const exampleForms = new Set(sortedUsefulForms.slice(0, options.maxExampleForms).map((entry) => entry.form));
  const collocationForms = new Set(sortedUsefulForms.slice(0, options.maxCollocationForms).map((entry) => entry.form));

  const examplesByForm = new Map<string, ExampleRecord[]>();
  for (const corpus of corpora) {
    const corpusReport = mustGetCorpusReport(report, corpus.name);
    await collectExamples(corpus, options, exampleForms, examplesByForm, corpusReport);
  }

  const collocationsByForm = new Map<string, Map<string, CollocationStats>>();
  for (const corpus of corpora) {
    const corpusReport = mustGetCorpusReport(report, corpus.name);
    await collectCollocations(corpus, options, collocationForms, collocationsByForm, corpusReport);
    pruneAllCollocations(collocationsByForm, options.maxCollocationsPerForm * 4);
  }

  report.writtenForms = await writeFormsFrequency(report.outputFiles.formsFrequencyJsonl, sortedUsefulForms);
  const examplesCounts = await writeExamples(report.outputFiles.examplesByFormJsonl, sortedUsefulForms, examplesByForm);
  report.writtenExampleForms = examplesCounts.forms;
  report.writtenExamples = examplesCounts.examples;
  const collocationCounts = await writeCollocations(
    report.outputFiles.collocationsJsonl,
    sortedUsefulForms,
    collocationsByForm,
    options,
  );
  report.writtenCollocationForms = collocationCounts.forms;
  report.writtenCollocations = collocationCounts.collocations;

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(
    `wrote forms=${report.writtenForms} example_forms=${report.writtenExampleForms} collocation_forms=${report.writtenCollocationForms}`,
  );
}

async function discoverCorpora(options: Options): Promise<CorpusFiles[]> {
  const entries = await readdir(options.inputDir, { withFileTypes: true });
  const corpora: CorpusFiles[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const dir = join(options.inputDir, entry.name);
    if (options.includeCorpora.length > 0 && !options.includeCorpora.some((needle) => entry.name.includes(needle))) {
      continue;
    }

    const files = await readdir(dir);
    const findSuffix = (suffix: string): string | undefined => {
      const file = files.find((candidate) => candidate.endsWith(suffix));
      return file ? join(dir, file) : undefined;
    };

    const words = findSuffix("-words.txt");
    const sentences = findSuffix("-sentences.txt");
    const invW = findSuffix("-inv_w.txt");
    if (!words || !sentences || !invW) {
      continue;
    }

    corpora.push({
      name: entry.name,
      dir,
      words,
      sentences,
      invW,
      coS: findSuffix("-co_s.txt"),
      coN: findSuffix("-co_n.txt"),
    });
  }

  return corpora.sort(compareCorpora).slice(0, options.maxCorpora);
}

function compareCorpora(a: CorpusFiles, b: CorpusFiles): number {
  return corpusPriority(a.name) - corpusPriority(b.name) || a.name.localeCompare(b.name);
}

function corpusPriority(name: string): number {
  if (/news_2023/i.test(name)) {
    return 10;
  }
  if (/news_2022/i.test(name)) {
    return 20;
  }
  if (/news_2019/i.test(name)) {
    return 30;
  }
  if (/web/i.test(name)) {
    return 40;
  }
  if (/wikipedia/i.test(name)) {
    return 50;
  }
  return 100;
}

function createCorpusReport(corpus: CorpusFiles): CorpusReport {
  return {
    name: corpus.name,
    dir: corpus.dir,
    wordRowsRead: 0,
    wordRowsAccepted: 0,
    invRowsRead: 0,
    sentenceRowsRead: 0,
    coRowsRead: 0,
    examplesCollected: 0,
    collocationPairsSeen: 0,
  };
}

async function readWords(
  corpus: CorpusFiles,
  options: Options,
  formStats: Map<string, FormStats>,
  corpusReport: CorpusReport,
): Promise<void> {
  for await (const line of readLines(corpus.words)) {
    if (options.maxWordLinesPerCorpus !== undefined && corpusReport.wordRowsRead >= options.maxWordLinesPerCorpus) {
      break;
    }

    corpusReport.wordRowsRead += 1;
    const parsed = parseWordLine(line, options);
    if (!parsed) {
      continue;
    }

    corpusReport.wordRowsAccepted += 1;
    const entry = formStats.get(parsed.form) ?? {
      form: parsed.form,
      totalFrequency: 0,
      corpora: {},
      variants: new Map<string, number>(),
    };
    entry.totalFrequency += parsed.frequency;
    entry.corpora[corpus.name] = (entry.corpora[corpus.name] ?? 0) + parsed.frequency;
    entry.variants.set(parsed.variant, (entry.variants.get(parsed.variant) ?? 0) + parsed.frequency);
    formStats.set(parsed.form, entry);

    if (options.progressEvery > 0 && corpusReport.wordRowsRead % options.progressEvery === 0) {
      console.error(`${corpus.name} words=${corpusReport.wordRowsRead} accepted=${corpusReport.wordRowsAccepted}`);
    }
  }
}

async function collectExamples(
  corpus: CorpusFiles,
  options: Options,
  exampleForms: Set<string>,
  examplesByForm: Map<string, ExampleRecord[]>,
  corpusReport: CorpusReport,
): Promise<void> {
  const wordIdToForm = await loadWordIdToForm(corpus.words, exampleForms, options, true);
  const sentenceForms = new Map<number, Set<string>>();
  const candidateCounts = new Map<string, number>();
  const maxCandidatesPerForm = Math.max(options.maxExamplesPerForm, options.maxExamplesPerForm * options.exampleCandidateMultiplier);

  for await (const line of readLines(corpus.invW)) {
    if (options.maxInvLinesPerCorpus !== undefined && corpusReport.invRowsRead >= options.maxInvLinesPerCorpus) {
      break;
    }

    corpusReport.invRowsRead += 1;
    const parts = line.split("\t");
    if (parts.length < 2) {
      continue;
    }

    const wordId = parseSafeInt(parts[0]);
    const sentenceId = parseSafeInt(parts[1]);
    if (wordId === null || sentenceId === null) {
      continue;
    }

    const form = wordIdToForm.get(wordId);
    if (!form || (examplesByForm.get(form)?.length ?? 0) >= options.maxExamplesPerForm) {
      continue;
    }

    const currentCandidates = candidateCounts.get(form) ?? 0;
    if (currentCandidates >= maxCandidatesPerForm) {
      continue;
    }

    const forms = sentenceForms.get(sentenceId) ?? new Set<string>();
    if (!forms.has(form)) {
      forms.add(form);
      sentenceForms.set(sentenceId, forms);
      candidateCounts.set(form, currentCandidates + 1);
    }

    if (options.progressEvery > 0 && corpusReport.invRowsRead % options.progressEvery === 0) {
      console.error(`${corpus.name} inv_w=${corpusReport.invRowsRead} candidate_sentences=${sentenceForms.size}`);
    }
  }

  for await (const line of readLines(corpus.sentences)) {
    if (
      options.maxSentenceLinesPerCorpus !== undefined &&
      corpusReport.sentenceRowsRead >= options.maxSentenceLinesPerCorpus
    ) {
      break;
    }

    corpusReport.sentenceRowsRead += 1;
    const parsed = parseSentenceLine(line);
    if (!parsed) {
      continue;
    }

    const forms = sentenceForms.get(parsed.sentenceId);
    if (!forms) {
      continue;
    }

    for (const form of forms) {
      const existing = examplesByForm.get(form) ?? [];
      if (existing.length >= options.maxExamplesPerForm) {
        continue;
      }

      const score = scoreExampleSentence(parsed.sentence, form, options);
      if (score <= 0 || existing.some((example) => example.sentence === parsed.sentence)) {
        continue;
      }

      existing.push({
        sentence: parsed.sentence,
        source: corpus.name,
        sentenceId: parsed.sentenceId,
        score,
      });
      existing.sort((a, b) => b.score - a.score || a.sentence.length - b.sentence.length);
      examplesByForm.set(form, existing.slice(0, options.maxExamplesPerForm));
      corpusReport.examplesCollected += 1;
    }

    if (options.progressEvery > 0 && corpusReport.sentenceRowsRead % options.progressEvery === 0) {
      console.error(`${corpus.name} sentences=${corpusReport.sentenceRowsRead} examples=${corpusReport.examplesCollected}`);
    }
  }
}

async function collectCollocations(
  corpus: CorpusFiles,
  options: Options,
  collocationForms: Set<string>,
  collocationsByForm: Map<string, Map<string, CollocationStats>>,
  corpusReport: CorpusReport,
): Promise<void> {
  if (!corpus.coS && !corpus.coN) {
    return;
  }

  const wordIdToForm = await loadWordIdToForm(corpus.words, undefined, options, false);
  if (corpus.coS) {
    await readCollocationFile(corpus.coS, "co_s", corpus, options, collocationForms, wordIdToForm, collocationsByForm, corpusReport);
  }
  if (corpus.coN) {
    await readCollocationFile(corpus.coN, "co_n", corpus, options, collocationForms, wordIdToForm, collocationsByForm, corpusReport);
  }
}

async function readCollocationFile(
  file: string,
  type: "co_s" | "co_n",
  corpus: CorpusFiles,
  options: Options,
  collocationForms: Set<string>,
  wordIdToForm: Map<number, string>,
  collocationsByForm: Map<string, Map<string, CollocationStats>>,
  corpusReport: CorpusReport,
): Promise<void> {
  let fileRowsRead = 0;
  for await (const line of readLines(file)) {
    if (options.maxCoLinesPerCorpus !== undefined && fileRowsRead >= options.maxCoLinesPerCorpus) {
      break;
    }

    fileRowsRead += 1;
    corpusReport.coRowsRead += 1;
    const parts = line.split("\t");
    if (parts.length < 4) {
      continue;
    }

    const w1 = parseSafeInt(parts[0]);
    const w2 = parseSafeInt(parts[1]);
    const frequency = parseSafeInt(parts[2]);
    const significance = Number.parseFloat(parts[3]);
    if (w1 === null || w2 === null || frequency === null || !Number.isFinite(significance)) {
      continue;
    }

    const form1 = wordIdToForm.get(w1);
    const form2 = wordIdToForm.get(w2);
    if (!form1 || !form2 || form1 === form2) {
      continue;
    }

    if (collocationForms.has(form1)) {
      addCollocation(collocationsByForm, form1, form2, frequency, significance, corpus.name, type);
      corpusReport.collocationPairsSeen += 1;
    }
    if (collocationForms.has(form2)) {
      addCollocation(collocationsByForm, form2, form1, frequency, significance, corpus.name, type);
      corpusReport.collocationPairsSeen += 1;
    }

    if (options.progressEvery > 0 && corpusReport.coRowsRead % options.progressEvery === 0) {
      console.error(`${corpus.name} ${basename(file)} rows=${corpusReport.coRowsRead}`);
    }
  }
}

function addCollocation(
  collocationsByForm: Map<string, Map<string, CollocationStats>>,
  form: string,
  collocate: string,
  frequency: number,
  significance: number,
  corpusName: string,
  type: "co_s" | "co_n",
): void {
  if (form === collocate) {
    return;
  }

  const formMap = collocationsByForm.get(form) ?? new Map<string, CollocationStats>();
  const entry = formMap.get(collocate) ?? {
    form: collocate,
    totalFrequency: 0,
    maxSignificance: 0,
    sourceCount: 0,
    sources: new Set<string>(),
    types: new Set<"co_s" | "co_n">(),
  };
  entry.totalFrequency += frequency;
  entry.maxSignificance = Math.max(entry.maxSignificance, significance);
  entry.sources.add(corpusName);
  entry.sourceCount = entry.sources.size;
  entry.types.add(type);
  formMap.set(collocate, entry);
  collocationsByForm.set(form, formMap);
}

function pruneAllCollocations(collocationsByForm: Map<string, Map<string, CollocationStats>>, maxPerForm: number): void {
  for (const [form, formMap] of collocationsByForm) {
    if (formMap.size <= maxPerForm) {
      continue;
    }

    const pruned = new Map(
      [...formMap.entries()]
        .sort(([, a], [, b]) => scoreCollocation(b) - scoreCollocation(a) || a.form.localeCompare(b.form))
        .slice(0, maxPerForm),
    );
    collocationsByForm.set(form, pruned);
  }
}

async function loadWordIdToForm(
  wordsFile: string,
  allowedForms: Set<string> | undefined,
  options: Options,
  respectWordLineLimit: boolean,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  let rowsRead = 0;

  for await (const line of readLines(wordsFile)) {
    if (respectWordLineLimit && options.maxWordLinesPerCorpus !== undefined && rowsRead >= options.maxWordLinesPerCorpus) {
      break;
    }

    rowsRead += 1;
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }

    const wordId = parseSafeInt(parts[0]);
    const parsed = parseWordLine(line, options);
    if (wordId === null || !parsed) {
      continue;
    }

    if (!allowedForms || allowedForms.has(parsed.form)) {
      result.set(wordId, parsed.form);
    }
  }

  return result;
}

async function writeFormsFrequency(outputFile: string, sortedUsefulForms: FormStats[]): Promise<number> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });
  let written = 0;

  try {
    for (const entry of sortedUsefulForms) {
      await writeJsonLine(out, {
        form: entry.form,
        totalFrequency: entry.totalFrequency,
        script: detectScript(entry.form),
        corpora: sortRecordByValue(entry.corpora),
        variants: sortedVariants(entry.variants),
      });
      written += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  return written;
}

async function writeExamples(
  outputFile: string,
  sortedUsefulForms: FormStats[],
  examplesByForm: Map<string, ExampleRecord[]>,
): Promise<{ forms: number; examples: number }> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });
  let forms = 0;
  let examples = 0;

  try {
    for (const entry of sortedUsefulForms) {
      const formExamples = examplesByForm.get(entry.form) ?? [];
      if (formExamples.length === 0) {
        continue;
      }

      await writeJsonLine(out, {
        form: entry.form,
        totalFrequency: entry.totalFrequency,
        examples: formExamples.sort((a, b) => b.score - a.score || a.sentence.length - b.sentence.length),
      });
      forms += 1;
      examples += formExamples.length;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  return { forms, examples };
}

async function writeCollocations(
  outputFile: string,
  sortedUsefulForms: FormStats[],
  collocationsByForm: Map<string, Map<string, CollocationStats>>,
  options: Options,
): Promise<{ forms: number; collocations: number }> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });
  let forms = 0;
  let collocations = 0;

  try {
    for (const entry of sortedUsefulForms) {
      const formMap = collocationsByForm.get(entry.form);
      if (!formMap || formMap.size === 0) {
        continue;
      }

      const sorted = [...formMap.values()]
        .sort((a, b) => scoreCollocation(b) - scoreCollocation(a) || a.form.localeCompare(b.form))
        .slice(0, options.maxCollocationsPerForm);

      if (sorted.length === 0) {
        continue;
      }

      await writeJsonLine(out, {
        form: entry.form,
        totalFrequency: entry.totalFrequency,
        collocations: sorted.map((collocation) => ({
          form: collocation.form,
          totalFrequency: collocation.totalFrequency,
          maxSignificance: round(collocation.maxSignificance, 3),
          sourceCount: collocation.sourceCount,
          sources: [...collocation.sources].sort(),
          types: [...collocation.types].sort(),
        })),
      });
      forms += 1;
      collocations += sorted.length;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  return { forms, collocations };
}

function parseWordLine(line: string, options: Options): { form: string; variant: string; frequency: number } | null {
  const parts = line.split("\t");
  if (parts.length < 3) {
    return null;
  }

  const variant = normalizeWhitespace(parts[1]);
  const form = normalizeForm(variant);
  const frequency = parseSafeInt(parts[2]);
  if (frequency === null || !isUsefulForm(form, options)) {
    return null;
  }

  return { form, variant, frequency };
}

function parseSentenceLine(line: string): { sentenceId: number; sentence: string } | null {
  const tab = line.indexOf("\t");
  if (tab === -1) {
    return null;
  }

  const sentenceId = parseSafeInt(line.slice(0, tab));
  const sentence = normalizeWhitespace(line.slice(tab + 1));
  if (sentenceId === null || !sentence) {
    return null;
  }

  return { sentenceId, sentence };
}

function scoreExampleSentence(sentence: string, form: string, options: Options): number {
  const length = [...sentence].length;
  if (length < 18 || length > options.maxSentenceLength || !containsWholeForm(sentence, form)) {
    return 0;
  }

  if (/https?:\/\/|www\.|@/.test(sentence)) {
    return 0;
  }

  const tokenCount = sentence.split(/\s+/).filter(Boolean).length;
  if (tokenCount < 4 || tokenCount > 36) {
    return 0;
  }

  let score = 100;
  score -= Math.abs(95 - Math.min(length, 190)) * 0.18;
  if (/["“”„]/.test(sentence)) {
    score -= 4;
  }
  if (/[!?]$/.test(sentence)) {
    score += 3;
  }
  if (/[.!?]$/.test(sentence)) {
    score += 4;
  }
  if (/[,;:]/.test(sentence)) {
    score += 2;
  }
  if (/\d/.test(sentence)) {
    score -= 6;
  }
  if (/[A-Za-z]{4,}/.test(sentence) && detectScript(form) === "cyrillic") {
    score -= 6;
  }

  return Math.max(1, round(score, 3));
}

function containsWholeForm(sentence: string, form: string): boolean {
  const normalizedSentence = stripSerbianAccentMarks(sentence.toLocaleLowerCase("sr")).normalize("NFC");
  const escaped = escapeRegex(form);
  return new RegExp(`(^|[^\\p{L}\\p{M}])${escaped}([^\\p{L}\\p{M}]|$)`, "u").test(normalizedSentence);
}

function isUsefulForm(form: string, options: Options): boolean {
  if ([...form].length < options.minFormLength) {
    return false;
  }
  if (!/\p{L}/u.test(form) || /\p{N}/u.test(form)) {
    return false;
  }
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'’.-]*$/u.test(form)) {
    return false;
  }
  if (/^[.'’-]+$/.test(form)) {
    return false;
  }
  return true;
}

function normalizeForm(value: string): string {
  return stripSerbianAccentMarks(normalizeWhitespace(value).toLocaleLowerCase("sr")).normalize("NFC");
}

function detectScript(value: string): "cyrillic" | "latin" | "mixed" | "unknown" {
  const hasCyrillic = /\p{Script=Cyrillic}/u.test(value);
  const hasLatin = /\p{Script=Latin}/u.test(value);
  if (hasCyrillic && hasLatin) {
    return "mixed";
  }
  if (hasCyrillic) {
    return "cyrillic";
  }
  if (hasLatin) {
    return "latin";
  }
  return "unknown";
}

function sortedVariants(variants: Map<string, number>): Array<{ form: string; frequency: number }> {
  return [...variants.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 12)
    .map(([form, frequency]) => ({ form, frequency }));
}

function sortRecordByValue(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort(([, a], [, b]) => b - a));
}

function scoreCollocation(collocation: CollocationStats): number {
  return collocation.totalFrequency * Math.log2(collocation.maxSignificance + 2) * (1 + collocation.sourceCount * 0.15);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseSafeInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mustGetCorpusReport(report: Report, corpusName: string): CorpusReport {
  const corpusReport = report.corpusReports.find((entry) => entry.name === corpusName);
  if (!corpusReport) {
    throw new Error(`Missing corpus report for ${corpusName}`);
  }
  return corpusReport;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    inputDir: "D:/srb-ankii/corpus",
    outDir: "data/corpus-index",
    includeCorpora: [],
    minFormFrequency: 2,
    minFormLength: 2,
    maxSentenceLength: 260,
    maxExamplesPerForm: 8,
    maxExampleForms: 250000,
    exampleCandidateMultiplier: 6,
    maxCollocationsPerForm: 30,
    maxCollocationForms: 50000,
    progressEvery: 250000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--input-dir") {
      options.inputDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--include-corpus") {
      options.includeCorpora.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--max-corpora") {
      options.maxCorpora = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-word-lines-per-corpus") {
      options.maxWordLinesPerCorpus = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-inv-lines-per-corpus") {
      options.maxInvLinesPerCorpus = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-sentence-lines-per-corpus") {
      options.maxSentenceLinesPerCorpus = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-co-lines-per-corpus") {
      options.maxCoLinesPerCorpus = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-form-frequency") {
      options.minFormFrequency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-form-length") {
      options.minFormLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-sentence-length") {
      options.maxSentenceLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-examples-per-form") {
      options.maxExamplesPerForm = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-example-forms") {
      options.maxExampleForms = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--example-candidate-multiplier") {
      options.exampleCandidateMultiplier = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-collocations-per-form") {
      options.maxCollocationsPerForm = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-collocation-forms") {
      options.maxCollocationForms = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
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
  node scripts/setup/prepare-leipzig-corpus-index.ts [options]

Options:
  --input-dir <dir>                  Leipzig corpus root. Default: D:/srb-ankii/corpus.
  --out-dir <dir>                    Output directory. Default: data/corpus-index.
  --include-corpus <substring>       Include matching corpus directory. Can be repeated.
  --max-corpora <count>              Process only first N discovered corpora.
  --min-form-frequency <count>       Write forms with total frequency >= count. Default: 2.
  --min-form-length <count>          Skip shorter forms. Default: 2.
  --max-sentence-length <chars>      Skip longer examples. Default: 260.
  --max-examples-per-form <count>    Examples to keep per form. Default: 8.
  --max-example-forms <count>        Collect examples for top N forms. Default: 250000.
  --max-collocations-per-form <n>    Collocations to keep per form. Default: 30.
  --max-collocation-forms <count>    Collect collocations for top N forms. Default: 50000.
  --progress-every <n>               Log progress every n rows. Default: 250000.

Test-only limits:
  --max-word-lines-per-corpus <n>
  --max-inv-lines-per-corpus <n>
  --max-sentence-lines-per-corpus <n>
  --max-co-lines-per-corpus <n>
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-leipzig-corpus-index failed: ${message}`);
  process.exitCode = 1;
});
