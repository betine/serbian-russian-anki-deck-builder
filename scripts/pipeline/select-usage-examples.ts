import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type Options = {
  selectedWords?: string;
  formToLemma: string;
  examplesByForm: string;
  outDir?: string;
  maxFormsPerLemma: number;
  maxExamplesPerWord: number;
  maxCandidateExamplesPerWord: number;
  minExampleScore: number;
  maxSentenceLength: number;
  progressEvery: number;
};

type SelectedWordRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  selectedPos: string;
  posCandidates: string[];
  totalFrequency: number;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  topForms: Array<{
    form: string;
    totalFrequency: number;
    status: "linked" | "ambiguous";
    matchType: string;
    rule?: string;
    confidence: number;
  }>;
};

type FormToLemmaRecord = {
  form: string;
  normalizedForm: string;
  totalFrequency: number;
  status: "linked" | "ambiguous";
  primary?: {
    lemmaKey: string;
    lemma: string;
    matchType: string;
    confidence: number;
  };
  candidates?: Array<{
    lemmaKey: string;
    lemma: string;
    matchType: string;
    confidence: number;
  }>;
};

type ExamplesByFormRecord = {
  form: string;
  totalFrequency: number;
  examples: Array<{
    sentence: string;
    source: string;
    sentenceId: number;
    score: number;
  }>;
};

type FormSource = "selected_top_form" | "form_to_lemma_primary" | "form_to_lemma_candidate" | "exact_required_fallback";

type SearchForm = {
  form: string;
  normalizedForm: string;
  totalFrequency: number;
  source: FormSource;
  matchType?: string;
  confidence?: number;
};

type PhraseSearchForm = {
  lemmaKey: string;
  form: SearchForm;
  regex: RegExp;
  triggerForms: string[];
};

type ComponentSearchForm = {
  lemmaKey: string;
  phraseForm: SearchForm;
  componentForm: SearchForm;
  regex: RegExp;
  triggerForms: string[];
  componentToken: string;
};

type CandidateExample = {
  key: string;
  lemma: string;
  selectedPos: string;
  form: string;
  normalizedForm: string;
  sentence: string;
  source: string;
  sentenceId: number;
  corpusScore: number;
  selectionScore: number;
  qualityFlags: string[];
  scoreParts: {
    corpus: number;
    source: number;
    length: number;
    occurrence: number;
    noisePenalty: number;
    formFrequency: number;
    formReliability: number;
    semanticHint?: number;
  };
};

type UsageExamplesRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  searchedForms: SearchForm[];
  formsUsed: Array<{
    form: string;
    normalizedForm: string;
    totalFrequency: number;
    examples: number;
  }>;
  examples: Array<Omit<CandidateExample, "key" | "lemma" | "selectedPos">>;
  status: "ok" | "few_examples" | "no_examples";
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    selectedWords: string;
    formToLemma: string;
    examplesByForm: string;
  };
  options: {
    maxFormsPerLemma: number;
    maxExamplesPerWord: number;
    maxCandidateExamplesPerWord: number;
    minExampleScore: number;
    maxSentenceLength: number;
    componentFallbackMinExamples: number;
  };
  selectedWords: number;
  selectedFormsFromSelection: number;
  linkedFormsFromIndex: number;
  neededForms: number;
  formToLemmaRowsRead: number;
  exampleFormRowsRead: number;
  exampleFormRowsMatched: number;
  candidateExamplesCollected: number;
  candidateExamplesWritten: number;
  selectedExamples: number;
  phraseSearchForms: number;
  phraseExampleMatches: number;
  componentFallbackSearchForms: number;
  componentFallbackExamplesCollected: number;
  componentFallbackExamplesAttached: number;
  statusCounts: Record<UsageExamplesRecord["status"], number>;
  outputFiles: {
    usageExamplesJsonl: string;
    candidateExamplesJsonl: string;
    reportJson: string;
  };
};

const COMPONENT_FALLBACK_MIN_EXAMPLES = 4;
const COMPONENT_FALLBACK_SCORE_PENALTY = 28;

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.selectedWords) {
    throw new Error("--selected-words is required");
  }

  const selectedWordsPath = options.selectedWords;
  const outDir = options.outDir ?? inferOutDir(selectedWordsPath);
  await mkdir(outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      selectedWords: selectedWordsPath,
      formToLemma: options.formToLemma,
      examplesByForm: options.examplesByForm,
    },
    options: {
      maxFormsPerLemma: options.maxFormsPerLemma,
      maxExamplesPerWord: options.maxExamplesPerWord,
      maxCandidateExamplesPerWord: options.maxCandidateExamplesPerWord,
      minExampleScore: options.minExampleScore,
      maxSentenceLength: options.maxSentenceLength,
      componentFallbackMinExamples: COMPONENT_FALLBACK_MIN_EXAMPLES,
    },
    selectedWords: 0,
    selectedFormsFromSelection: 0,
    linkedFormsFromIndex: 0,
    neededForms: 0,
    formToLemmaRowsRead: 0,
    exampleFormRowsRead: 0,
    exampleFormRowsMatched: 0,
    candidateExamplesCollected: 0,
    candidateExamplesWritten: 0,
    selectedExamples: 0,
    phraseSearchForms: 0,
    phraseExampleMatches: 0,
    componentFallbackSearchForms: 0,
    componentFallbackExamplesCollected: 0,
    componentFallbackExamplesAttached: 0,
    statusCounts: {
      ok: 0,
      few_examples: 0,
      no_examples: 0,
    },
    outputFiles: {
      usageExamplesJsonl: join(outDir, "usage-examples.jsonl"),
      candidateExamplesJsonl: join(outDir, "candidate-examples.jsonl"),
      reportJson: join(outDir, "usage-examples-report.json"),
    },
  };

  const selectedWords = await loadSelectedWords(selectedWordsPath);
  report.selectedWords = selectedWords.length;

  const formsByLemma = new Map<string, Map<string, SearchForm>>();
  const selectedByKey = new Map(selectedWords.map((word) => [word.key, word]));

  for (const word of selectedWords) {
    const forms = ensureLemmaFormMap(formsByLemma, word.key);
    for (const form of word.topForms ?? []) {
      addSearchForm(forms, {
        form: form.form,
        normalizedForm: normalizeLookup(form.form),
        totalFrequency: form.totalFrequency,
        source: "selected_top_form",
        matchType: form.matchType,
        confidence: form.confidence,
      });
      report.selectedFormsFromSelection += 1;
    }
  }

  await addLinkedForms(options, selectedByKey, formsByLemma, report);
  trimFormsByLemma(formsByLemma, options.maxFormsPerLemma);

  const formToLemmaKeys = buildNeededForms(formsByLemma);
  report.neededForms = formToLemmaKeys.size;
  const phraseSearchForms = buildPhraseSearchForms(formsByLemma);
  const phraseTriggersByForm = buildPhraseTriggersByForm(phraseSearchForms);
  const componentSearchForms = buildComponentSearchForms(phraseSearchForms);
  const componentTriggersByForm = buildComponentTriggersByForm(componentSearchForms);
  report.phraseSearchForms = phraseSearchForms.length;
  report.componentFallbackSearchForms = componentSearchForms.length;

  const candidatesByLemma = await collectCandidateExamples(
    options,
    selectedByKey,
    formsByLemma,
    formToLemmaKeys,
    phraseTriggersByForm,
    componentTriggersByForm,
    report,
  );
  const usageRecords = buildUsageRecords(selectedWords, formsByLemma, candidatesByLemma, options, report);

  await writeUsageRecords(report.outputFiles.usageExamplesJsonl, usageRecords);
  report.candidateExamplesWritten = await writeCandidateRecords(
    report.outputFiles.candidateExamplesJsonl,
    selectedWords,
    candidatesByLemma,
    options,
  );

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `usage_examples=${report.selectedExamples} candidate_examples=${report.candidateExamplesWritten} words=${report.selectedWords} out=${outDir}`,
  );
}

async function loadSelectedWords(file: string): Promise<SelectedWordRecord[]> {
  const selected: SelectedWordRecord[] = [];

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    selected.push(JSON.parse(line) as SelectedWordRecord);
  }

  return selected.sort((a, b) => (a.rank || 0) - (b.rank || 0));
}

async function addLinkedForms(
  options: Options,
  selectedByKey: Map<string, SelectedWordRecord>,
  formsByLemma: Map<string, Map<string, SearchForm>>,
  report: Report,
): Promise<void> {
  for await (const line of readLines(options.formToLemma)) {
    if (!line.trim()) {
      continue;
    }

    report.formToLemmaRowsRead += 1;
    if (report.formToLemmaRowsRead % options.progressEvery === 0) {
      console.error(`form_to_lemma rows=${report.formToLemmaRowsRead} linked_forms=${report.linkedFormsFromIndex}`);
    }

    const record = JSON.parse(line) as FormToLemmaRecord;
    const primaryKey = record.primary?.lemmaKey;
    if (primaryKey && selectedByKey.has(primaryKey)) {
      const forms = ensureLemmaFormMap(formsByLemma, primaryKey);
      addSearchForm(forms, {
        form: record.form,
        normalizedForm: normalizeLookup(record.normalizedForm || record.form),
        totalFrequency: record.totalFrequency,
        source: "form_to_lemma_primary",
        matchType: record.primary?.matchType,
        confidence: record.primary?.confidence,
      });
      report.linkedFormsFromIndex += 1;
      continue;
    }

    for (const candidate of record.candidates ?? []) {
      if (!selectedByKey.has(candidate.lemmaKey)) {
        continue;
      }

      const forms = ensureLemmaFormMap(formsByLemma, candidate.lemmaKey);
      addSearchForm(forms, {
        form: record.form,
        normalizedForm: normalizeLookup(record.normalizedForm || record.form),
        totalFrequency: record.totalFrequency,
        source: "form_to_lemma_candidate",
        matchType: candidate.matchType,
        confidence: candidate.confidence,
      });
      report.linkedFormsFromIndex += 1;
    }
  }
}

async function collectCandidateExamples(
  options: Options,
  selectedByKey: Map<string, SelectedWordRecord>,
  formsByLemma: Map<string, Map<string, SearchForm>>,
  formToLemmaKeys: Map<string, Set<string>>,
  phraseTriggersByForm: Map<string, PhraseSearchForm[]>,
  componentTriggersByForm: Map<string, ComponentSearchForm[]>,
  report: Report,
): Promise<Map<string, CandidateExample[]>> {
  const candidatesByLemma = new Map<string, CandidateExample[]>();
  const seenSentencesByLemma = new Map<string, Set<string>>();
  const componentCandidatesByLemma = new Map<string, CandidateExample[]>();
  const seenComponentSentencesByLemma = new Map<string, Set<string>>();

  for (const key of selectedByKey.keys()) {
    candidatesByLemma.set(key, []);
    seenSentencesByLemma.set(key, new Set());
    componentCandidatesByLemma.set(key, []);
    seenComponentSentencesByLemma.set(key, new Set());
  }

  for await (const line of readLines(options.examplesByForm)) {
    if (!line.trim()) {
      continue;
    }

    report.exampleFormRowsRead += 1;
    if (report.exampleFormRowsRead % options.progressEvery === 0) {
      console.error(`example_form rows=${report.exampleFormRowsRead} matched=${report.exampleFormRowsMatched}`);
    }

    const record = JSON.parse(line) as ExamplesByFormRecord;
    const normalizedForm = normalizeLookup(record.form);
    const lemmaKeys = formToLemmaKeys.get(normalizedForm);
    const phraseSearchForms = phraseTriggersByForm.get(normalizedForm) ?? [];
    const componentSearchForms = componentTriggersByForm.get(normalizedForm) ?? [];
    const shouldScanPhrases = phraseSearchForms.some(
      (phrase) => (candidatesByLemma.get(phrase.lemmaKey)?.length ?? 0) < options.maxCandidateExamplesPerWord,
    );
    const shouldScanComponents = componentSearchForms.some(
      (component) =>
        (candidatesByLemma.get(component.lemmaKey)?.length ?? 0) < COMPONENT_FALLBACK_MIN_EXAMPLES &&
        (componentCandidatesByLemma.get(component.lemmaKey)?.length ?? 0) < options.maxCandidateExamplesPerWord,
    );
    if (!lemmaKeys && !shouldScanPhrases && !shouldScanComponents) {
      continue;
    }

    if (lemmaKeys) {
      report.exampleFormRowsMatched += 1;
    }

    if (lemmaKeys) {
      for (const lemmaKey of lemmaKeys) {
        const word = selectedByKey.get(lemmaKey);
        if (!word) {
          continue;
        }

        const searchForm = formsByLemma.get(lemmaKey)?.get(normalizedForm);
        for (const example of record.examples ?? []) {
          const normalizedSentence = normalizeWhitespace(example.sentence);
          if (!normalizedSentence || normalizedSentence.length > options.maxSentenceLength) {
            continue;
          }

          const sentenceKey = normalizeLookup(normalizedSentence);
          const seen = seenSentencesByLemma.get(lemmaKey);
          if (seen?.has(sentenceKey)) {
            continue;
          }

          const candidate = scoreExample({
            word,
            record,
            example,
            normalizedForm,
            searchForm,
            maxSentenceLength: options.maxSentenceLength,
          });

          if (candidate.selectionScore < options.minExampleScore) {
            continue;
          }

          seen?.add(sentenceKey);
          candidatesByLemma.get(lemmaKey)?.push(candidate);
          report.candidateExamplesCollected += 1;
        }
      }
    }

    collectPhraseCandidateExamples({
      options,
      selectedByKey,
      candidatesByLemma,
      seenSentencesByLemma,
      phraseSearchForms,
      record,
      report,
    });

    collectComponentCandidateExamples({
      options,
      selectedByKey,
      candidatesByLemma,
      seenSentencesByLemma,
      componentCandidatesByLemma,
      seenComponentSentencesByLemma,
      componentSearchForms,
      record,
      report,
    });
  }

  attachComponentFallbackExamples(candidatesByLemma, componentCandidatesByLemma, report, options);

  for (const [lemmaKey, candidates] of candidatesByLemma) {
    candidatesByLemma.set(
      lemmaKey,
      candidates
        .sort(compareCandidateExamples)
        .slice(0, options.maxCandidateExamplesPerWord),
    );
  }

  return candidatesByLemma;
}

function collectPhraseCandidateExamples(input: {
  options: Options;
  selectedByKey: Map<string, SelectedWordRecord>;
  candidatesByLemma: Map<string, CandidateExample[]>;
  seenSentencesByLemma: Map<string, Set<string>>;
  phraseSearchForms: PhraseSearchForm[];
  record: ExamplesByFormRecord;
  report: Report;
}): void {
  if (input.phraseSearchForms.length === 0) {
    return;
  }

  for (const example of input.record.examples ?? []) {
    const sentence = normalizeWhitespace(example.sentence);
    if (!sentence || sentence.length > input.options.maxSentenceLength) {
      continue;
    }

    const normalizedSentence = normalizeLookup(sentence);
    const sentenceKey = normalizeLookup(sentence);
    for (const phrase of input.phraseSearchForms) {
      const existingCandidates = input.candidatesByLemma.get(phrase.lemmaKey);
      if (!existingCandidates || existingCandidates.length >= input.options.maxCandidateExamplesPerWord) {
        continue;
      }
      if (!phrase.regex.test(normalizedSentence)) {
        continue;
      }

      const seen = input.seenSentencesByLemma.get(phrase.lemmaKey);
      if (seen?.has(sentenceKey)) {
        continue;
      }

      const word = input.selectedByKey.get(phrase.lemmaKey);
      if (!word) {
        continue;
      }

      const candidate = scoreExample({
        word,
        record: {
          form: phrase.form.form,
          totalFrequency: phrase.form.totalFrequency,
          examples: [],
        },
        example,
        normalizedForm: phrase.form.normalizedForm,
        searchForm: phrase.form,
        maxSentenceLength: input.options.maxSentenceLength,
        occurrenceRegex: phrase.regex,
      });

      if (candidate.selectionScore < input.options.minExampleScore) {
        continue;
      }

      seen?.add(sentenceKey);
      existingCandidates.push(candidate);
      input.report.candidateExamplesCollected += 1;
      input.report.phraseExampleMatches += 1;
    }
  }
}

function collectComponentCandidateExamples(input: {
  options: Options;
  selectedByKey: Map<string, SelectedWordRecord>;
  candidatesByLemma: Map<string, CandidateExample[]>;
  seenSentencesByLemma: Map<string, Set<string>>;
  componentCandidatesByLemma: Map<string, CandidateExample[]>;
  seenComponentSentencesByLemma: Map<string, Set<string>>;
  componentSearchForms: ComponentSearchForm[];
  record: ExamplesByFormRecord;
  report: Report;
}): void {
  if (input.componentSearchForms.length === 0) {
    return;
  }

  for (const example of input.record.examples ?? []) {
    const sentence = normalizeWhitespace(example.sentence);
    if (!sentence || sentence.length > input.options.maxSentenceLength) {
      continue;
    }

    const normalizedSentence = normalizeLookup(sentence);
    const sentenceKey = normalizeLookup(sentence);
    for (const component of input.componentSearchForms) {
      const existingCandidates = input.candidatesByLemma.get(component.lemmaKey);
      if (!existingCandidates || existingCandidates.length >= COMPONENT_FALLBACK_MIN_EXAMPLES) {
        continue;
      }

      const componentCandidates = input.componentCandidatesByLemma.get(component.lemmaKey);
      if (!componentCandidates || componentCandidates.length >= input.options.maxCandidateExamplesPerWord) {
        continue;
      }

      if (!component.regex.test(normalizedSentence)) {
        continue;
      }

      const seenMain = input.seenSentencesByLemma.get(component.lemmaKey);
      const seenComponent = input.seenComponentSentencesByLemma.get(component.lemmaKey);
      if (seenMain?.has(sentenceKey) || seenComponent?.has(sentenceKey)) {
        continue;
      }

      const word = input.selectedByKey.get(component.lemmaKey);
      if (!word) {
        continue;
      }

      const normalizedForm = normalizeLookup(input.record.form);
      const searchForm: SearchForm = {
        ...component.componentForm,
        form: input.record.form,
        normalizedForm,
        totalFrequency: input.record.totalFrequency,
      };
      const candidate = scoreExample({
        word,
        record: input.record,
        example,
        normalizedForm,
        searchForm,
        maxSentenceLength: input.options.maxSentenceLength,
        occurrenceRegex: component.regex,
      });

      if (candidate.selectionScore < input.options.minExampleScore) {
        continue;
      }

      candidate.qualityFlags.push("compound_component_fallback", `component:${component.componentToken}`);
      candidate.selectionScore = round(candidate.selectionScore - COMPONENT_FALLBACK_SCORE_PENALTY, 3);

      seenComponent?.add(sentenceKey);
      componentCandidates.push(candidate);
      input.report.candidateExamplesCollected += 1;
      input.report.componentFallbackExamplesCollected += 1;
    }
  }
}

function attachComponentFallbackExamples(
  candidatesByLemma: Map<string, CandidateExample[]>,
  componentCandidatesByLemma: Map<string, CandidateExample[]>,
  report: Report,
  options: Options,
): void {
  const targetCount = Math.min(COMPONENT_FALLBACK_MIN_EXAMPLES, options.maxCandidateExamplesPerWord);

  for (const [lemmaKey, componentCandidates] of componentCandidatesByLemma) {
    const candidates = candidatesByLemma.get(lemmaKey);
    if (!candidates || candidates.length >= targetCount || componentCandidates.length === 0) {
      continue;
    }

    const seenSentences = new Set(candidates.map((candidate) => normalizeLookup(candidate.sentence)));
    for (const candidate of componentCandidates.sort(
      (a, b) => b.selectionScore - a.selectionScore || b.corpusScore - a.corpusScore,
    )) {
      if (candidates.length >= targetCount || candidates.length >= options.maxCandidateExamplesPerWord) {
        break;
      }

      const sentenceKey = normalizeLookup(candidate.sentence);
      if (seenSentences.has(sentenceKey)) {
        continue;
      }

      seenSentences.add(sentenceKey);
      candidates.push(candidate);
      report.componentFallbackExamplesAttached += 1;
    }
  }
}

function compareCandidateExamples(a: CandidateExample, b: CandidateExample): number {
  const componentFallbackDelta = Number(isComponentFallbackCandidate(a)) - Number(isComponentFallbackCandidate(b));
  return componentFallbackDelta || b.selectionScore - a.selectionScore || b.corpusScore - a.corpusScore;
}

function isComponentFallbackCandidate(candidate: CandidateExample): boolean {
  return candidate.qualityFlags.includes("compound_component_fallback");
}

function scoreExample(input: {
  word: SelectedWordRecord;
  record: ExamplesByFormRecord;
  example: ExamplesByFormRecord["examples"][number];
  normalizedForm: string;
  searchForm?: SearchForm;
  maxSentenceLength: number;
  occurrenceRegex?: RegExp;
}): CandidateExample {
  const sentence = normalizeWhitespace(input.example.sentence);
  const qualityFlags: string[] = [];
  const corpus = clamp(input.example.score, 0, 120);
  const source = scoreSource(input.example.source);
  const length = scoreLength(sentence.length, input.maxSentenceLength, qualityFlags);
  const occurrence = hasWholeFormOccurrence(sentence, input.normalizedForm, input.occurrenceRegex) ? 10 : -22;
  if (occurrence < 0) {
    qualityFlags.push("form_not_detected_after_normalization");
  }

  const noisePenalty = scoreNoise(sentence, qualityFlags);
  const formReliability = scoreFormReliability(input.searchForm, input.word.selectedPos, sentence, input.normalizedForm, qualityFlags);
  const formFrequency = Math.min(12, Math.log2((input.searchForm?.totalFrequency ?? input.record.totalFrequency) + 1) * 1.5);
  const semanticHint = scoreSemanticHint(input.word, sentence, input.example.source, qualityFlags);
  const selectionScore = corpus * 0.62 + source + length + occurrence + formFrequency + formReliability + semanticHint - noisePenalty;

  return {
    key: input.word.key,
    lemma: input.word.lemma,
    selectedPos: input.word.selectedPos,
    form: input.record.form,
    normalizedForm: input.normalizedForm,
    sentence,
    source: input.example.source,
    sentenceId: input.example.sentenceId,
    corpusScore: round(input.example.score, 3),
    selectionScore: round(selectionScore, 3),
    qualityFlags,
    scoreParts: {
      corpus: round(corpus * 0.62, 3),
      source,
      length,
      occurrence,
      noisePenalty: round(noisePenalty, 3),
      formFrequency: round(formFrequency, 3),
      formReliability: round(formReliability, 3),
      ...(semanticHint ? { semanticHint: round(semanticHint, 3) } : {}),
    },
  };
}

function buildUsageRecords(
  selectedWords: SelectedWordRecord[],
  formsByLemma: Map<string, Map<string, SearchForm>>,
  candidatesByLemma: Map<string, CandidateExample[]>,
  options: Options,
  report: Report,
): UsageExamplesRecord[] {
  const records: UsageExamplesRecord[] = [];

  for (const word of selectedWords) {
    const searchedForms = [...(formsByLemma.get(word.key)?.values() ?? [])].sort(
      (a, b) => b.totalFrequency - a.totalFrequency,
    );
    const selectedExamples = (candidatesByLemma.get(word.key) ?? []).slice(0, options.maxExamplesPerWord);
    report.selectedExamples += selectedExamples.length;

    const status: UsageExamplesRecord["status"] =
      selectedExamples.length === 0 ? "no_examples" : selectedExamples.length < Math.min(3, options.maxExamplesPerWord) ? "few_examples" : "ok";
    report.statusCounts[status] += 1;

    const examplesByForm = countExamplesByForm(selectedExamples, searchedForms);
    const examples = selectedExamples.map(({ key: _key, lemma: _lemma, selectedPos: _selectedPos, ...example }) => example);

    records.push({
      rank: word.rank,
      key: word.key,
      lemma: word.lemma,
      cyrillic: word.cyrillic,
      latin: word.latin,
      selectedPos: word.selectedPos,
      ...(word.requiredHint ? { requiredHint: word.requiredHint } : {}),
      ...(word.requiredSenseProfile ? { requiredSenseProfile: word.requiredSenseProfile } : {}),
      searchedForms,
      formsUsed: examplesByForm,
      examples,
      status,
    });
  }

  return records;
}

function countExamplesByForm(
  examples: CandidateExample[],
  searchedForms: SearchForm[],
): UsageExamplesRecord["formsUsed"] {
  const formStats = new Map<string, { form: string; normalizedForm: string; totalFrequency: number; examples: number }>();
  const searchedByNormalized = new Map(searchedForms.map((form) => [form.normalizedForm, form]));

  for (const example of examples) {
    const searched = searchedByNormalized.get(example.normalizedForm);
    const existing = formStats.get(example.normalizedForm);
    if (existing) {
      existing.examples += 1;
    } else {
      formStats.set(example.normalizedForm, {
        form: searched?.form ?? example.form,
        normalizedForm: example.normalizedForm,
        totalFrequency: searched?.totalFrequency ?? 0,
        examples: 1,
      });
    }
  }

  return [...formStats.values()].sort((a, b) => b.examples - a.examples || b.totalFrequency - a.totalFrequency);
}

async function writeUsageRecords(file: string, records: UsageExamplesRecord[]): Promise<void> {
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

async function writeCandidateRecords(
  file: string,
  selectedWords: SelectedWordRecord[],
  candidatesByLemma: Map<string, CandidateExample[]>,
  options: Options,
): Promise<number> {
  const out = createWriteStream(file, { encoding: "utf8" });
  let written = 0;

  try {
    for (const word of selectedWords) {
      const candidates = (candidatesByLemma.get(word.key) ?? []).slice(0, options.maxCandidateExamplesPerWord);
      let rank = 1;
      for (const candidate of candidates) {
        await writeJsonLine(out, { rank, ...candidate });
        rank += 1;
        written += 1;
      }
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  return written;
}

function ensureLemmaFormMap(formsByLemma: Map<string, Map<string, SearchForm>>, lemmaKey: string): Map<string, SearchForm> {
  const existing = formsByLemma.get(lemmaKey);
  if (existing) {
    return existing;
  }
  const created = new Map<string, SearchForm>();
  formsByLemma.set(lemmaKey, created);
  return created;
}

function addSearchForm(forms: Map<string, SearchForm>, form: SearchForm): void {
  if (!form.normalizedForm) {
    return;
  }

  const existing = forms.get(form.normalizedForm);
  if (!existing || rankFormSource(form.source) > rankFormSource(existing.source) || form.totalFrequency > existing.totalFrequency) {
    forms.set(form.normalizedForm, form);
  }
}

function trimFormsByLemma(formsByLemma: Map<string, Map<string, SearchForm>>, maxFormsPerLemma: number): void {
  for (const [lemmaKey, forms] of formsByLemma) {
    const trimmed = [...forms.values()]
      .sort((a, b) => b.totalFrequency - a.totalFrequency || rankFormSource(b.source) - rankFormSource(a.source))
      .slice(0, maxFormsPerLemma);
    formsByLemma.set(lemmaKey, new Map(trimmed.map((form) => [form.normalizedForm, form])));
  }
}

function buildNeededForms(formsByLemma: Map<string, Map<string, SearchForm>>): Map<string, Set<string>> {
  const formToLemmaKeys = new Map<string, Set<string>>();

  for (const [lemmaKey, forms] of formsByLemma) {
    for (const normalizedForm of forms.keys()) {
      const lemmaKeys = formToLemmaKeys.get(normalizedForm) ?? new Set<string>();
      lemmaKeys.add(lemmaKey);
      formToLemmaKeys.set(normalizedForm, lemmaKeys);
    }
  }

  return formToLemmaKeys;
}

function buildPhraseSearchForms(formsByLemma: Map<string, Map<string, SearchForm>>): PhraseSearchForm[] {
  const phraseForms: PhraseSearchForm[] = [];
  for (const [lemmaKey, forms] of formsByLemma) {
    for (const form of forms.values()) {
      if (/\s/u.test(form.normalizedForm)) {
        const matcher = buildPhraseMatcher(form.normalizedForm);
        phraseForms.push({
          lemmaKey,
          form,
          regex: matcher.regex,
          triggerForms: matcher.triggerForms,
        });
      }
    }
  }
  return phraseForms;
}

function buildComponentSearchForms(phraseSearchForms: PhraseSearchForm[]): ComponentSearchForm[] {
  const componentForms: ComponentSearchForm[] = [];
  const seen = new Set<string>();

  for (const phrase of phraseSearchForms) {
    const tokens = phrase.form.normalizedForm.split(/\s+/u).filter(isPhraseContentToken);
    for (const token of tokens) {
      const key = `${phrase.lemmaKey}\u0000${token}`;
      if (seen.has(key)) {
        continue;
      }

      const matcher = buildPhraseTokenMatcher(token);
      const triggerForms = matcher.triggerForms.filter((trigger) => trigger.length >= 2 && !PHRASE_TRIGGER_STOPWORDS.has(trigger));
      if (triggerForms.length === 0) {
        continue;
      }

      seen.add(key);
      componentForms.push({
        lemmaKey: phrase.lemmaKey,
        phraseForm: phrase.form,
        componentForm: {
          form: token,
          normalizedForm: token,
          totalFrequency: 0,
          source: "exact_required_fallback",
          matchType: "compound_component_fallback",
          confidence: 75,
        },
        regex: new RegExp(`(?<!\\p{L})${matcher.pattern}(?!\\p{L})`, "u"),
        triggerForms,
        componentToken: token,
      });
    }
  }

  return componentForms;
}

const PHRASE_TRIGGER_STOPWORDS = new Set(["i", "u", "na", "za", "sa", "se", "od", "do", "po", "a"]);

function isPhraseContentToken(token: string): boolean {
  return token.length >= 2 && !PHRASE_TRIGGER_STOPWORDS.has(token);
}

type PhraseMatcher = {
  regex: RegExp;
  triggerForms: string[];
};

function buildPhraseMatcher(normalizedPhrase: string): PhraseMatcher {
  const tokens = normalizedPhrase.split(/\s+/u).filter(Boolean);
  const tokenMatchers = tokens.map(buildPhraseTokenMatcher);
  const pattern = tokenMatchers.map((matcher) => matcher.pattern).join("[\\s-]*");
  const triggerForms = unique(
    tokenMatchers
      .flatMap((matcher) => matcher.triggerForms)
      .filter((trigger) => trigger.length >= 2 && !PHRASE_TRIGGER_STOPWORDS.has(trigger)),
  );

  return {
    regex: new RegExp(`(?<!\\p{L})${pattern}(?!\\p{L})`, "u"),
    triggerForms,
  };
}

type PhraseTokenMatcher = {
  pattern: string;
  triggerForms: string[];
};

function buildPhraseTokenMatcher(token: string): PhraseTokenMatcher {
  const variants = phraseTokenVariants(token);
  const patterns = unique(
    variants.map((variant) =>
      escapeRegex(variant)
        .replace(/-/gu, "[\\s-]*")
        .replace(/\s+/gu, "[\\s-]*"),
    ),
  );
  return {
    pattern: `(?:${patterns.join("|")})`,
    triggerForms: unique(variants.filter((variant) => !/[\s-]/u.test(variant))),
  };
}

const PHRASE_TOKEN_VARIANTS: Record<string, string[]> = {
  "ve-ce": ["ve-ce", "ve ce", "vece", "wc", "vc", "toalet", "toaletni", "toaletnog", "toaletnom", "toaletnim"],
  wc: ["wc", "vc", "ve-ce", "ve ce", "vece", "toalet", "toaletni", "toaletnog", "toaletnom", "toaletnim"],
  vc: ["vc", "wc", "ve-ce", "ve ce", "vece", "toalet", "toaletni", "toaletnog", "toaletnom", "toaletnim"],
  šolja: ["šolja", "šolje", "šolji", "šolju", "šoljom", "šoljama"],
  kanta: ["kanta", "kantu", "kante", "kanti", "kantom", "kantama"],
  smeće: ["smeće", "smeća", "smeću", "smećem"],
  soba: ["soba", "sobu", "sobe", "sobi", "sobom", "sobama"],
  dnevna: ["dnevna", "dnevne", "dnevnu", "dnevnoj", "dnevnom", "dnevnim", "dnevnih"],
  spavaća: ["spavaća", "spavaće", "spavaću", "spavaćoj", "spavaćom", "spavaćim", "spavaćih"],
  četka: ["četka", "četku", "četke", "četki", "četkom", "četkama"],
  četkica: ["četkica", "četkicu", "četkice", "četkici", "četkicom", "četkicama"],
  polica: ["polica", "policu", "police", "polici", "policom", "policama"],
  papir: ["papir", "papira", "papiru", "papirom", "papire", "papiri"],
  veš: ["veš", "veša", "vešu", "vešom"],
};

function phraseTokenVariants(token: string): string[] {
  if (PHRASE_TRIGGER_STOPWORDS.has(token)) {
    return [token];
  }

  const explicit = PHRASE_TOKEN_VARIANTS[token] ?? [];
  return unique([token, ...explicit, ...genericPhraseTokenVariants(token)]);
}

function genericPhraseTokenVariants(token: string): string[] {
  if (token.length < 4) {
    return [];
  }

  if (token.endsWith("a")) {
    const stem = token.slice(0, -1);
    return ["a", "e", "u", "i", "om", "ama", "oj", "im", "ih", "og", "o"].map((ending) => `${stem}${ending}`);
  }

  if (token.endsWith("e")) {
    const stem = token.slice(0, -1);
    return ["e", "a", "u", "em", "ima"].map((ending) => `${stem}${ending}`);
  }

  if (/[bcčćdđfghjklmnpprsštvzž]$/u.test(token)) {
    return ["", "a", "u", "om", "em", "e", "i", "ima", "ovima"].map((ending) => `${token}${ending}`);
  }

  return [];
}

function buildPhraseTriggersByForm(phraseSearchForms: PhraseSearchForm[]): Map<string, PhraseSearchForm[]> {
  const triggers = new Map<string, PhraseSearchForm[]>();

  for (const phrase of phraseSearchForms) {
    for (const triggerForm of phrase.triggerForms) {
      const existing = triggers.get(triggerForm) ?? [];
      existing.push(phrase);
      triggers.set(triggerForm, existing);
    }
  }

  return triggers;
}

function buildComponentTriggersByForm(componentSearchForms: ComponentSearchForm[]): Map<string, ComponentSearchForm[]> {
  const triggers = new Map<string, ComponentSearchForm[]>();

  for (const component of componentSearchForms) {
    for (const triggerForm of component.triggerForms) {
      const existing = triggers.get(triggerForm) ?? [];
      existing.push(component);
      triggers.set(triggerForm, existing);
    }
  }

  return triggers;
}

function rankFormSource(source: FormSource): number {
  if (source === "form_to_lemma_primary") {
    return 3;
  }
  if (source === "selected_top_form") {
    return 2;
  }
  if (source === "exact_required_fallback") {
    return 2;
  }
  return 1;
}

function scoreSemanticHint(
  word: SelectedWordRecord,
  sentence: string,
  source: string,
  qualityFlags: string[],
): number {
  let score = scoreSenseProfile(word.requiredSenseProfile, sentence, source, qualityFlags);
  const hint = word.requiredHint?.trim();
  if (!hint) {
    return score;
  }

  const normalizedHint = normalizeLookup(hint);
  const rawHint = hint.toLocaleLowerCase("ru");
  const normalizedSentence = normalizeLookup(sentence);

  if (
    word.selectedPos === "adverb" &&
    (/\b(?:adverb|adv|prilog|straight|direct|direction|napred|pravo)\b/u.test(normalizedHint) ||
      /(?:нареч|прям)/u.test(rawHint))
  ) {
    if (
      /\b(?:idi|idite|idem|ideš|ides|ide|ići|ici|kreni|krenite|nastavi|nastavite|hodaj|hodajte|vozi|vozite|produži|produzite|pođi|podi|pođite|podite|odbi[ojilae]*)\b.{0,48}\bpravo\b/u.test(
        normalizedSentence,
      ) ||
      /\bpravo\s+(?:napred|ka|prema)\b/u.test(normalizedSentence)
    ) {
      score += 28;
      qualityFlags.push("hint_aligned_direction_context");
    }
    if (
      /\b(?:ljudska prava|osnovna prava|pravni|pravna|pravne|pravnog|pravno|zakon|zakona|u pravu|po pravu|pravo ima|pravo da|pravo izmene|pravo raspolaganja|pravo nastupa|pravo glasa|pravo učešća|pravo ucesca|pravo na\s+(?:dnevnice|subvenciju|okrepu|izbor|suđenje|sudenje|rad|život|zivot|naknadu|pomoć|pomoc|žalbu|zalbu)|(?:ima|imaju|imau|nema|nemaju|dobije|dobiju|ostvari|ostvaruju|zadržava|zadrzava)\s+pravo)\b/u.test(
        normalizedSentence,
      )
    ) {
      score -= 45;
      qualityFlags.push("hint_conflicting_legal_context");
    }
    if (/\bpravo\s+(?:vreme|zimsko|mesto|rešenje|resenje|pitanje|lice|čudo|cudo)\b/u.test(normalizedSentence)) {
      score -= 24;
      qualityFlags.push("hint_conflicting_non_direction_context");
    }
    return score;
  }

  return score;
}

function scoreSenseProfile(
  profile: SenseHintProfile | undefined,
  sentence: string,
  source: string,
  qualityFlags: string[],
): number {
  if (!profile) {
    return 0;
  }

  const normalizedSentence = normalizeLookup(sentence);
  const preferHits = profile.prefer.filter((term) => senseTermMatches(normalizedSentence, term));
  const avoidHits = profile.avoid.filter((term) => senseTermMatches(normalizedSentence, term));
  let score = 0;

  if (preferHits.length > 0) {
    score += Math.min(48, preferHits.length * 22);
    for (const term of preferHits.slice(0, 4)) {
      qualityFlags.push(`hint_prefer:${formatSenseFlagTerm(term)}`);
    }
    if (!/wikipedia|wiki/iu.test(source)) {
      score += 4;
      qualityFlags.push("hint_prefer_non_wiki_source");
    }
  }

  if (avoidHits.length > 0) {
    score -= Math.min(120, avoidHits.length * 60);
    for (const term of avoidHits.slice(0, 4)) {
      qualityFlags.push(`hint_avoid:${formatSenseFlagTerm(term)}`);
    }
  }

  return score;
}

function senseTermMatches(normalizedSentence: string, term: string): boolean {
  const normalizedTerm = normalizeLookup(term);
  if (!normalizedTerm) {
    return false;
  }

  if (!/^[\p{L}\p{N}\s-]+$/u.test(normalizedTerm)) {
    return normalizedSentence.includes(normalizedTerm);
  }

  const tokens = normalizedTerm.split(/[\s-]+/u).filter(Boolean);
  if (tokens.length === 0) {
    return false;
  }

  const tokenPatterns = tokens.map((token) => {
    const suffix = token.length >= 4 ? "\\p{L}{0,8}" : "";
    return `${escapeRegex(token)}${suffix}`;
  });
  const pattern = tokenPatterns.join("[\\s-]+");
  return new RegExp(`(?<!\\p{L})${pattern}(?!\\p{L})`, "u").test(normalizedSentence);
}

function formatSenseFlagTerm(term: string): string {
  return normalizeLookup(term)
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 40);
}

function scoreSource(source: string): number {
  if (/news_2023/i.test(source)) {
    return 11;
  }
  if (/news_2022/i.test(source)) {
    return 9;
  }
  if (/news_2019/i.test(source)) {
    return 7;
  }
  if (/web/i.test(source)) {
    return 3;
  }
  if (/wikipedia|wiki/i.test(source)) {
    return -3;
  }
  return 0;
}

function scoreLength(length: number, maxSentenceLength: number, qualityFlags: string[]): number {
  if (length < 28) {
    qualityFlags.push("too_short");
    return -12;
  }
  if (length <= 150) {
    return 14;
  }
  if (length <= 210) {
    return 6;
  }
  qualityFlags.push("long_sentence");
  return Math.max(-18, 6 - (length - 210) * 0.35 - Math.max(0, length - maxSentenceLength) * 0.5);
}

function scoreNoise(sentence: string, qualityFlags: string[]): number {
  let penalty = 0;
  const normalized = sentence.trim();

  if (/https?:\/\/|www\./i.test(normalized)) {
    qualityFlags.push("url");
    penalty += 25;
  }
  if (/\d/.test(normalized)) {
    qualityFlags.push("contains_digit");
    penalty += 5;
  }
  if (/^[\p{Lu}\s.,:;!?()[\]„”"'-]{16,}$/u.test(normalized)) {
    qualityFlags.push("all_caps_like");
    penalty += 20;
  }
  if (/^[\p{Lu}\p{Script=Cyrillic}\s-]{3,24}\s+[–-]\s/u.test(normalized)) {
    qualityFlags.push("news_dateline");
    penalty += 9;
  }
  if ((normalized.match(/[;:]/g) ?? []).length >= 3) {
    qualityFlags.push("punctuation_heavy");
    penalty += 5;
  }
  if ((normalized.match(/["„”]/g) ?? []).length >= 4) {
    qualityFlags.push("quote_heavy");
    penalty += 4;
  }

  return penalty;
}

function scoreFormReliability(
  searchForm: SearchForm | undefined,
  selectedPos: string,
  sentence: string,
  normalizedForm: string,
  qualityFlags: string[],
): number {
  let score = 0;

  if (searchForm?.source === "form_to_lemma_candidate") {
    qualityFlags.push("candidate_form_link");
    score -= 18;
  }

  const confidence = searchForm?.confidence ?? 100;
  if (confidence < 80) {
    qualityFlags.push("low_confidence_form_link");
    score -= (80 - confidence) * 0.8;
  }

  if (selectedPos !== "verb" && hasDaVerbContext(sentence, normalizedForm)) {
    qualityFlags.push("verb_context_for_non_verb_card");
    score -= 32;
  }

  return score;
}

function hasDaVerbContext(sentence: string, normalizedForm: string): boolean {
  const normalizedSentence = normalizeLookup(sentence);
  const escaped = escapeRegex(normalizedForm);
  const regex = new RegExp(`(?<!\\p{L})da\\s+(?:se\\s+)?${escaped}(?!\\p{L})`, "u");
  return regex.test(normalizedSentence);
}

function hasWholeFormOccurrence(sentence: string, normalizedForm: string, occurrenceRegex?: RegExp): boolean {
  const normalizedSentence = normalizeLookup(sentence);
  if (occurrenceRegex) {
    return occurrenceRegex.test(normalizedSentence);
  }
  const escaped = escapeRegex(normalizedForm);
  const regex = new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, "u");
  return regex.test(normalizedSentence);
}

function inferOutDir(selectedWords: string): string {
  const parent = dirname(selectedWords);
  if (parent.endsWith("02-word-selection") || parent.endsWith("02-word-selection\\")) {
    return join(dirname(parent), "03-usage-examples");
  }
  return join(parent, "03-usage-examples");
}

function normalizeLookup(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .normalize("NFC");
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    formToLemma: "data/lemma-index/form-to-lemma.jsonl",
    examplesByForm: "data/corpus-index/examples-by-form.jsonl",
    maxFormsPerLemma: 24,
    maxExamplesPerWord: 8,
    maxCandidateExamplesPerWord: 30,
    minExampleScore: 55,
    maxSentenceLength: 240,
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--selected-words") {
      options.selectedWords = requireValue(arg, next);
      index += 1;
    } else if (arg === "--form-to-lemma") {
      options.formToLemma = requireValue(arg, next);
      index += 1;
    } else if (arg === "--examples-by-form") {
      options.examplesByForm = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--max-forms-per-lemma") {
      options.maxFormsPerLemma = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-examples-per-word") {
      options.maxExamplesPerWord = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-candidate-examples-per-word") {
      options.maxCandidateExamplesPerWord = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-example-score") {
      options.minExampleScore = parseNumber(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-sentence-length") {
      options.maxSentenceLength = parsePositiveInt(requireValue(arg, next), arg);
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

function parseNumber(value: string, arg: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${arg} must be a number`);
  }
  return parsed;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/select-usage-examples.ts --selected-words <file> [options]

Options:
  --selected-words <file>              Input 02-word-selection/selected-words.jsonl.
  --form-to-lemma <file>               Input data/lemma-index/form-to-lemma.jsonl.
  --examples-by-form <file>            Input data/corpus-index/examples-by-form.jsonl.
  --out-dir <dir>                      Output directory. Default: infer 03-usage-examples next to 02-word-selection.
  --max-forms-per-lemma <count>        Search top forms per selected lemma. Default: 24.
  --max-examples-per-word <count>      Keep selected examples per word. Default: 8.
  --max-candidate-examples-per-word <n> Keep audit candidates per word. Default: 30.
  --min-example-score <score>          Drop weak examples. Default: 55.
  --max-sentence-length <chars>        Drop longer sentences. Default: 240.
  --progress-every <n>                 Log progress every n rows. Default: 50000.

Output:
  <out-dir>/usage-examples.jsonl
  <out-dir>/candidate-examples.jsonl
  <out-dir>/usage-examples-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`select-usage-examples failed: ${message}`);
  process.exitCode = 1;
});
