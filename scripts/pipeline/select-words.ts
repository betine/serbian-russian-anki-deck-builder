import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, parsePositiveNumber, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, latinToCyrillic, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";
import {
  filterSenseProfileMapToWords,
  mergeSenseProfileMaps,
  normalizeSenseProfileMap,
  wordHintMapToSenseProfiles,
} from "../utils/word-list.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type Options = {
  requestJson?: string;
  task?: string;
  targetCount: number;
  targetAlphabet: TargetAlphabet;
  topicSeeds: string[];
  requiredWords: string[];
  requiredWordHints?: Record<string, string>;
  requiredWordProfiles?: Record<string, SenseHintProfile>;
  avoidWords: string[];
  posTargets?: Record<string, number>;
  runId?: string;
  runsDir: string;
  outDir?: string;
  lemmaFrequency: string;
  formsFrequency: string;
  collocations: string;
  minFrequency: number;
  minConfidence: number;
  maxAmbiguityRatio: number;
  minTopicScore: number;
  maxRelatedForms: number;
  maxCandidates: number;
  progressEvery: number;
  allowEmptyTopic: boolean;
  exactList: boolean;
  selectionMultiplier: number;
  candidateTargetCount?: number;
};

type TargetAlphabet = "latin" | "cyrillic";

type RequestConfig = {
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
  strictPos?: boolean;
  strictPosReason?: string;
  createdAt: string;
  source: "cli" | "request_json";
  notes: string[];
};

type LemmaFrequencyRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  posCandidates: string[];
  totalFrequency: number;
  formsCount: number;
  ambiguousFormsCount?: number;
  ambiguousFrequency?: number;
  corpora: Record<string, number>;
  matchTypeCounts: Record<string, number>;
  confidence: {
    score: number;
    level: string;
  };
  warnings: string[];
  topForms: Array<{
    form: string;
    totalFrequency: number;
    status: "linked" | "ambiguous";
    matchType: string;
    rule?: string;
    confidence: number;
  }>;
};

type CollocationRecord = {
  form: string;
  totalFrequency: number;
  collocations: Array<{
    form: string;
    totalFrequency: number;
    maxSignificance: number;
    sourceCount: number;
    sources: string[];
    types: string[];
  }>;
};

type FormsFrequencyRecord = {
  form: string;
  totalFrequency: number;
  script: "latin" | "cyrillic" | string;
  corpora: Record<string, number>;
  variants: Array<{
    form: string;
    frequency: number;
  }>;
};

type ScoredCandidate = {
  record: LemmaFrequencyRecord;
  eligiblePos: string[];
  selectedPos?: string;
  score: number;
  scoreParts: {
    topic: number;
    frequency: number;
    reliability: number;
    ambiguityPenalty: number;
    forms: number;
  };
  topicMatches: string[];
  reasons: string[];
  ambiguityRatio: number;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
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
  formsCount: number;
  ambiguity: {
    formsCount: number;
    frequency: number;
    ratio: number;
  };
  confidence: LemmaFrequencyRecord["confidence"];
  matchTypeCounts: Record<string, number>;
  topForms: LemmaFrequencyRecord["topForms"];
  score: ScoredCandidate["scoreParts"] & { total: number };
  topicMatches: string[];
  selectionReasons: string[];
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
};

type Report = {
  request: RequestConfig;
  runDir: string;
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    lemmaFrequency: string;
    formsFrequency: string;
    collocations: string;
  };
  forms: {
    seedForms: string[];
    requiredForms: string[];
    avoidForms: string[];
    matchedSeedForms: string[];
    missingSeedForms: string[];
    matchedRequiredForms: string[];
    missingRequiredForms: string[];
    relatedForms: number;
  };
  candidatesRead: number;
  candidatesEligible: number;
  requestedTargetCount: number;
  candidateTargetCount: number;
  selectionMultiplier: number;
  selectedWords: number;
  posTargets: Record<string, number>;
  candidatePosTargets: Record<string, number>;
  posSelected: Record<string, number>;
  outputFiles: {
    requestJson: string;
    selectedWordsJsonl: string;
    candidatePoolJsonl: string;
    reportJson: string;
  };
  exactList: boolean;
  exactFallback: {
    selected: number;
    withCorpusForm: number;
    requiredOnly: number;
  };
  requiredFallback: {
    selected: number;
    withCorpusForm: number;
    requiredOnly: number;
    skippedWrongPos: number;
  };
  partial: boolean;
};

const DEFAULT_POS_RATIOS: Record<string, number> = {
  noun: 45,
  verb: 30,
  adjective: 15,
  adverb: 10,
};

const CONTENT_POS = new Set(["noun", "verb", "adjective", "adverb"]);
const GENERIC_LEMMAS = new Set([
  "biti",
  "imati",
  "moći",
  "hteti",
  "morati",
  "trebati",
  "treba",
  "taj",
  "ovaj",
  "on",
  "ona",
  "ono",
  "koji",
  "šta",
  "što",
  "kako",
  "kada",
  "gde",
  "srbija",
  "pitanje",
  "dalj",
  "nov",
  "prvi",
  "već",
  "tako",
  "srpski",
  "osnovni",
  "povodom",
  "svi",
  "pre",
  "danas",
  "bački",
  "život",
  "dan",
  "više",
  "manje",
  "nakon",
]);

const TOPIC_STOP_FORMS = new Set([
  "je",
  "sam",
  "si",
  "smo",
  "ste",
  "su",
  "da",
  "se",
  "na",
  "za",
  "u",
  "i",
  "a",
  "od",
  "do",
  "po",
  "sa",
  "kao",
  "koji",
  "koje",
  "koja",
  "to",
  "će",
  "nije",
  "ili",
  "ali",
  "jer",
]);

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  const request = await buildRequest(options);
  if (request.topicSeeds.length === 0 && request.requiredWords.length === 0 && !options.allowEmptyTopic) {
    throw new Error(
      "No topicSeeds or requiredWords found. Run scripts/pipeline/prepare-semantic-request.ts first, pass --request-json, or use --allow-empty-topic for an intentional frequency deck.",
    );
  }
  if (options.exactList && request.requiredWords.length === 0) {
    throw new Error("--exact-list requires request.requiredWords or --required-word");
  }
  const runDir = options.outDir ?? join(options.runsDir, options.runId ?? createRunId(request));
  const candidateTargetCount = options.exactList
    ? Math.max(request.targetCount, request.requiredWords.length)
    : options.candidateTargetCount ?? Math.max(request.targetCount, Math.ceil(request.targetCount * options.selectionMultiplier));
  const candidatePosTargets = scalePosTargets(request.posTargets, candidateTargetCount);
  const requestDir = join(runDir, "01-request");
  const selectionDir = join(runDir, "02-word-selection");
  await mkdir(requestDir, { recursive: true });
  await mkdir(selectionDir, { recursive: true });

  const report: Report = {
    request,
    runDir,
    startedAt: new Date().toISOString(),
    inputFiles: {
      lemmaFrequency: options.lemmaFrequency,
      formsFrequency: options.formsFrequency,
      collocations: options.collocations,
    },
    forms: {
      seedForms: request.topicSeeds.map(normalizeLookup),
      requiredForms: request.requiredWords.map(normalizeLookup),
      avoidForms: request.avoidWords.map(normalizeLookup),
      matchedSeedForms: [],
      missingSeedForms: [],
      matchedRequiredForms: [],
      missingRequiredForms: [],
      relatedForms: 0,
    },
    candidatesRead: 0,
    candidatesEligible: 0,
    requestedTargetCount: request.targetCount,
    candidateTargetCount,
    selectionMultiplier: round(candidateTargetCount / request.targetCount, 3),
    selectedWords: 0,
    posTargets: request.posTargets,
    candidatePosTargets,
    posSelected: {},
    outputFiles: {
      requestJson: join(requestDir, "semantic-request.json"),
      selectedWordsJsonl: join(selectionDir, "selected-words.jsonl"),
      candidatePoolJsonl: join(selectionDir, "candidate-pool.jsonl"),
      reportJson: join(selectionDir, "word-selection-report.json"),
    },
    exactList: options.exactList,
    exactFallback: {
      selected: 0,
      withCorpusForm: 0,
      requiredOnly: 0,
    },
    requiredFallback: {
      selected: 0,
      withCorpusForm: 0,
      requiredOnly: 0,
      skippedWrongPos: 0,
    },
    partial: false,
  };

  await writeFile(report.outputFiles.requestJson, `${JSON.stringify(request, null, 2)}\n`, "utf8");

  const relatedForms = options.exactList
    ? buildExactRequiredForms(request.requiredWords)
    : await loadRelatedForms(options.collocations, request.topicSeeds, options.maxRelatedForms);
  report.forms.relatedForms = relatedForms.size;

  const candidates = await loadCandidates(options, request, relatedForms, report);
  if (!options.exactList) {
    await addMissingRequiredFallbackCandidates(candidates, request, options, report);
    candidates.sort((a, b) => b.score - a.score || a.record.normalizedLemma.localeCompare(b.record.normalizedLemma));
  }
  const seedCoverage = summarizeWordCoverage(candidates, request.topicSeeds);
  const requiredCoverage = summarizeWordCoverage(candidates, request.requiredWords);
  report.forms.matchedSeedForms = seedCoverage.matched;
  report.forms.missingSeedForms = seedCoverage.missing;
  report.forms.matchedRequiredForms = requiredCoverage.matched;
  report.forms.missingRequiredForms = requiredCoverage.missing;

  const selected = options.exactList
    ? await selectExactRequiredCandidatesWithFallback(candidates, request, options, report)
    : selectCandidates(candidates, candidatePosTargets, candidateTargetCount, request);
  report.selectedWords = selected.length;
  report.partial = selected.length < request.targetCount;

  for (const candidate of selected) {
    const pos = candidate.selectedPos ?? candidate.eligiblePos[0] ?? "unknown";
    report.posSelected[pos] = (report.posSelected[pos] ?? 0) + 1;
  }

  await writeCandidatePool(report.outputFiles.candidatePoolJsonl, candidates, options.maxCandidates);
  await writeSelectedWords(report.outputFiles.selectedWordsJsonl, selected);
  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `selected=${report.selectedWords} eligible=${report.candidatesEligible} related_forms=${report.forms.relatedForms} run=${runDir}`,
  );
}

async function buildRequest(options: Options): Promise<RequestConfig> {
  if (options.requestJson) {
    const parsed = JSON.parse(await readFile(options.requestJson, "utf8")) as Partial<RequestConfig>;
    const task = normalizeWhitespace(parsed.task ?? options.task ?? "");
    const targetCount = parsed.targetCount ?? options.targetCount;
    const requiredWords = unique([...(parsed.requiredWords ?? []), ...options.requiredWords]);
    const requiredWordHints = filterHintMapToWords(normalizeWordHintMap(parsed.requiredWordHints), requiredWords);
    const requiredWordProfiles = filterSenseProfileMapToWords(
      mergeSenseProfileMaps(
        normalizeSenseProfileMap(parsed.requiredWordProfiles),
        wordHintMapToSenseProfiles(requiredWordHints),
        normalizeSenseProfileMap(options.requiredWordProfiles),
      ),
      requiredWords,
    );
    const topicSeeds = options.exactList
      ? unique([...(parsed.topicSeeds ?? []), ...options.topicSeeds])
      : unique([...(parsed.topicSeeds ?? []), ...options.topicSeeds, ...requiredWords]);
    const avoidWords = unique([...(parsed.avoidWords ?? []), ...options.avoidWords]);
    const notes = unique(parsed.notes ?? []);
    const posTargets = normalizePosTargets(parsed.posTargets ?? options.posTargets, targetCount);
    const allowedPos = normalizeAllowedPos(parsed.allowedPos, posTargets);
    const targetAlphabet = parseTargetAlphabetValue(parsed.targetAlphabet) ?? options.targetAlphabet;
    return {
      task,
      targetCount,
      targetAlphabet,
      topicSeeds,
      requiredWords,
      requiredWordHints,
      requiredWordProfiles,
      avoidWords,
      posTargets,
      allowedPos,
      strictPos: parsed.strictPos === true,
      strictPosReason: typeof parsed.strictPosReason === "string" ? parsed.strictPosReason : undefined,
      createdAt: parsed.createdAt ?? new Date().toISOString(),
      source: "request_json",
      notes,
    };
  }

  const task = normalizeWhitespace(options.task ?? "");
  const requiredWords = unique(options.requiredWords);
  const requiredWordHints = filterHintMapToWords(normalizeWordHintMap(options.requiredWordHints), requiredWords);
  const requiredWordProfiles = filterSenseProfileMapToWords(
    mergeSenseProfileMaps(normalizeSenseProfileMap(options.requiredWordProfiles), wordHintMapToSenseProfiles(requiredWordHints)),
    requiredWords,
  );
  const topicSeeds = options.exactList ? unique(options.topicSeeds) : unique([...options.topicSeeds, ...requiredWords]);
  const avoidWords = unique(options.avoidWords);
  const posTargets = normalizePosTargets(options.posTargets, options.targetCount);
  const allowedPos = normalizeAllowedPos(undefined, posTargets);

  return {
    task,
    targetCount: options.targetCount,
    targetAlphabet: options.targetAlphabet,
    topicSeeds,
    requiredWords,
    requiredWordHints,
    requiredWordProfiles,
    avoidWords,
    posTargets,
    allowedPos,
    strictPos: false,
    createdAt: new Date().toISOString(),
    source: "cli",
    notes: [],
  };
}

function buildExactRequiredForms(requiredWords: string[]): Map<string, { score: number; reasons: string[] }> {
  const related = new Map<string, { score: number; reasons: string[] }>();
  for (const word of unique(requiredWords.map(normalizeLookup).filter(Boolean))) {
    related.set(word, { score: 220, reasons: [`required_word:${word}`] });
  }
  return related;
}

async function loadRelatedForms(
  collocationsFile: string,
  topicSeeds: string[],
  maxRelatedForms: number,
): Promise<Map<string, { score: number; reasons: string[] }>> {
  const related = new Map<string, { score: number; reasons: string[] }>();
  const seedSet = new Set(topicSeeds.map(normalizeLookup).filter(Boolean));

  for (const seed of seedSet) {
    related.set(seed, { score: 220, reasons: [`seed:${seed}`] });
  }

  if (seedSet.size === 0) {
    return related;
  }

  for await (const line of readLines(collocationsFile)) {
    if (!line.trim()) {
      continue;
    }

    const record = JSON.parse(line) as CollocationRecord;
    const form = normalizeLookup(record.form);
    if (!seedSet.has(form)) {
      continue;
    }

    for (const collocation of record.collocations ?? []) {
      const relatedForm = normalizeLookup(collocation.form);
      if (!relatedForm || TOPIC_STOP_FORMS.has(relatedForm)) {
        continue;
      }

      const score = Math.min(
        170,
        45 +
          Math.log2(collocation.totalFrequency + 1) * 7 +
          Math.log2(collocation.maxSignificance + 2) * 2 +
          collocation.sourceCount * 5,
      );
      mergeRelatedScore(related, relatedForm, score, `collocation:${form}`);
    }
  }

  return new Map(
    [...related.entries()]
      .sort(([, a], [, b]) => b.score - a.score)
      .slice(0, Math.max(maxRelatedForms, seedSet.size)),
  );
}

async function loadCandidates(
  options: Options,
  request: RequestConfig,
  relatedForms: Map<string, { score: number; reasons: string[] }>,
  report: Report,
): Promise<ScoredCandidate[]> {
  const allowedPos = new Set(request.allowedPos);
  const avoidSet = new Set(request.avoidWords.map(normalizeLookup).filter(Boolean));
  const requiredSet = new Set(request.requiredWords.map(normalizeLookup).filter(Boolean));
  const candidates: ScoredCandidate[] = [];

  for await (const line of readLines(options.lemmaFrequency)) {
    if (!line.trim()) {
      continue;
    }

    const record = JSON.parse(line) as LemmaFrequencyRecord;
    report.candidatesRead += 1;

    if (options.progressEvery > 0 && report.candidatesRead % options.progressEvery === 0) {
      console.error(`lemmas=${report.candidatesRead} eligible=${report.candidatesEligible}`);
    }

    const eligiblePos = record.posCandidates.filter((pos) => allowedPos.has(pos));
    if (eligiblePos.length === 0 || !isUsableLemma(record, options)) {
      continue;
    }

    if (recordMatchesAnyWord(record, avoidSet) && !recordMatchesAnyWord(record, requiredSet)) {
      continue;
    }

    const scored = scoreCandidate(record, eligiblePos, relatedForms, options);
    if (!scored) {
      continue;
    }

    report.candidatesEligible += 1;
    candidates.push(scored);
  }

  return candidates.sort((a, b) => b.score - a.score || a.record.normalizedLemma.localeCompare(b.record.normalizedLemma));
}

function scoreCandidate(
  record: LemmaFrequencyRecord,
  eligiblePos: string[],
  relatedForms: Map<string, { score: number; reasons: string[] }>,
  options: Options,
): ScoredCandidate | null {
  const normalizedLemma = normalizeLookup(record.normalizedLemma || record.latin || record.lemma);
  const directSeed = relatedForms.get(normalizedLemma);
  const topicMatches: string[] = [];
  const reasons: string[] = [];
  let topic = directSeed?.score ?? 0;

  if (directSeed) {
    topicMatches.push(normalizedLemma);
    reasons.push(...directSeed.reasons);
  }

  for (const form of record.topForms ?? []) {
    const normalizedForm = normalizeLookup(form.form);
    const related = relatedForms.get(normalizedForm);
    if (related && related.score > topic) {
      topic = related.score;
    }
    if (related) {
      topicMatches.push(normalizedForm);
      reasons.push(...related.reasons);
    }
  }

  if (relatedForms.size > 0 && topic <= 0) {
    return null;
  }
  if (relatedForms.size > 0 && topic < options.minTopicScore) {
    return null;
  }

  const ambiguityFrequency = record.ambiguousFrequency ?? 0;
  const ambiguityRatio = record.totalFrequency > 0 ? ambiguityFrequency / record.totalFrequency : 0;
  const frequency = Math.log10(record.totalFrequency + 1) * 24;
  const reliability = record.confidence.score * 0.42;
  const ambiguityPenalty = ambiguityRatio * 45;
  const forms = Math.min(24, Math.log2((record.formsCount ?? 0) + 1) * 6);
  const total = topic * 2.4 + frequency + reliability + forms - ambiguityPenalty;

  return {
    record,
    eligiblePos,
    score: round(total, 3),
    scoreParts: {
      topic: round(topic, 3),
      frequency: round(frequency, 3),
      reliability: round(reliability, 3),
      ambiguityPenalty: round(ambiguityPenalty, 3),
      forms: round(forms, 3),
    },
    topicMatches: unique(topicMatches),
    reasons: unique(reasons),
    ambiguityRatio: round(ambiguityRatio, 6),
  };
}

function selectCandidates(
  candidates: ScoredCandidate[],
  posTargets: Record<string, number>,
  targetCount: number,
  request: RequestConfig,
): ScoredCandidate[] {
  const selected = new Map<string, ScoredCandidate>();

  for (const candidate of selectRequiredCandidates(candidates, request)) {
    selected.set(candidate.record.key, { ...candidate, selectedPos: candidate.eligiblePos[0] });
  }

  for (const [pos, quota] of Object.entries(posTargets)) {
    const alreadySelectedForPos = [...selected.values()].filter((candidate) => candidate.selectedPos === pos).length;
    const remainingQuota = Math.max(0, quota - alreadySelectedForPos);
    const pool = candidates.filter((candidate) => candidate.eligiblePos.includes(pos) && !selected.has(candidate.record.key));
    for (const candidate of pool.slice(0, remainingQuota)) {
      selected.set(candidate.record.key, { ...candidate, selectedPos: pos });
    }
  }

  if (selected.size < targetCount) {
    for (const candidate of candidates) {
      if (selected.size >= targetCount) {
        break;
      }
      if (!selected.has(candidate.record.key)) {
        selected.set(candidate.record.key, { ...candidate, selectedPos: candidate.eligiblePos[0] });
      }
    }
  }

  return [...selected.values()]
    .sort((a, b) => b.score - a.score || a.record.normalizedLemma.localeCompare(b.record.normalizedLemma))
    .slice(0, targetCount);
}

function selectRequiredCandidates(candidates: ScoredCandidate[], request: RequestConfig): ScoredCandidate[] {
  const selected = new Map<string, ScoredCandidate>();

  for (const requiredWord of request.requiredWords.map(normalizeLookup).filter(Boolean)) {
    const requiredHint = getRequiredHint(request, requiredWord);
    const requiredSenseProfile = getRequiredSenseProfile(request, requiredWord);
    const hintedPos = getRequiredPos(request, requiredWord);
    const exactMatches = candidates.filter((candidate) => candidateMatchesRequiredWord(candidate, requiredWord));
    const eligibleMatches = hintedPos ? exactMatches.filter((candidate) => candidateHasPos(candidate, hintedPos)) : exactMatches;
    const rankedMatches = eligibleMatches.length > 0 ? eligibleMatches : exactMatches;
    rankedMatches.sort(compareExactRequiredCandidates(requiredWord, hintedPos));

    const best = rankedMatches[0];
    if (!best) {
      continue;
    }

    selected.set(best.record.key, {
      ...best,
      selectedPos: hintedPos ?? best.eligiblePos[0],
      requiredHint,
      requiredSenseProfile,
      reasons: unique([
        ...best.reasons,
        `required_word:${requiredWord}`,
        ...(hintedPos ? [`hint_pos:${hintedPos}`] : []),
        ...(hintedPos && eligibleMatches.length === 0 ? [`hint_pos_unmatched:${hintedPos}`] : []),
      ]),
    });
  }

  return [...selected.values()];
}

function selectExactRequiredCandidates(candidates: ScoredCandidate[], request: RequestConfig): ScoredCandidate[] {
  const selected = new Map<string, ScoredCandidate>();

  for (const requiredWord of unique(request.requiredWords.map(normalizeLookup).filter(Boolean))) {
    const requiredHint = getRequiredHint(request, requiredWord);
    const requiredSenseProfile = getRequiredSenseProfile(request, requiredWord);
    const hintedPos = getRequiredPos(request, requiredWord);
    const matches = candidates.filter((candidate) => candidateMatchesRequiredWord(candidate, requiredWord));
    const eligibleMatches = hintedPos ? matches.filter((candidate) => candidateHasPos(candidate, hintedPos)) : matches;
    eligibleMatches.sort(compareExactRequiredCandidates(requiredWord, hintedPos));

    const best = eligibleMatches[0];
    if (!best || selected.has(best.record.key)) {
      continue;
    }

    selected.set(best.record.key, {
      ...best,
      selectedPos: hintedPos ?? best.eligiblePos[0],
      requiredHint,
      requiredSenseProfile,
      reasons: unique([
        ...best.reasons,
        `required_word:${requiredWord}`,
        "exact_list",
        ...(hintedPos ? [`hint_pos:${hintedPos}`] : []),
      ]),
    });
  }

  return [...selected.values()];
}

async function selectExactRequiredCandidatesWithFallback(
  candidates: ScoredCandidate[],
  request: RequestConfig,
  options: Options,
  report: Report,
): Promise<ScoredCandidate[]> {
  const selected = selectExactRequiredCandidates(candidates, request);
  const selectedRequiredForms = new Set<string>();

  for (const requiredWord of unique(request.requiredWords.map(normalizeLookup).filter(Boolean))) {
    if (selected.some((candidate) => candidateMatchesRequiredWord(candidate, requiredWord))) {
      selectedRequiredForms.add(requiredWord);
    }
  }

  const missingRequiredWords = unique(request.requiredWords.map(normalizeLookup).filter(Boolean)).filter(
    (requiredWord) => !selectedRequiredForms.has(requiredWord),
  );
  if (missingRequiredWords.length === 0) {
    return selected;
  }

  const fallbackForms = await loadExactFallbackCorpusForms(options.formsFrequency, missingRequiredWords);
  const selectedKeys = new Set(selected.map((candidate) => candidate.record.key));

  for (const requiredWord of missingRequiredWords) {
    const requiredHint = getRequiredHint(request, requiredWord);
    const requiredSenseProfile = getRequiredSenseProfile(request, requiredWord);
    const fallback = buildRequiredFallbackCandidate(
      requiredWord,
      fallbackForms.get(requiredWord),
      "exact_list",
      requiredHint,
      requiredSenseProfile,
    );
    if (selectedKeys.has(fallback.record.key)) {
      continue;
    }
    selected.push(fallback);
    selectedKeys.add(fallback.record.key);
    report.exactFallback.selected += 1;
    if (fallbackForms.has(requiredWord)) {
      report.exactFallback.withCorpusForm += 1;
    } else {
      report.exactFallback.requiredOnly += 1;
    }
  }

  return selected;
}

async function addMissingRequiredFallbackCandidates(
  candidates: ScoredCandidate[],
  request: RequestConfig,
  options: Options,
  report: Report,
): Promise<void> {
  const selectedRequiredForms = new Set<string>();

  for (const requiredWord of unique(request.requiredWords.map(normalizeLookup).filter(Boolean))) {
    if (candidates.some((candidate) => candidateMatchesRequiredWord(candidate, requiredWord))) {
      selectedRequiredForms.add(requiredWord);
    }
  }

  const missingRequiredWords = unique(request.requiredWords.map(normalizeLookup).filter(Boolean)).filter(
    (requiredWord) => !selectedRequiredForms.has(requiredWord),
  );
  if (missingRequiredWords.length === 0) {
    return;
  }

  const allowedPos = new Set(request.allowedPos);
  const fallbackForms = await loadExactFallbackCorpusForms(options.formsFrequency, missingRequiredWords);
  const candidateKeys = new Set(candidates.map((candidate) => candidate.record.key));

  for (const requiredWord of missingRequiredWords) {
    const fallback = buildRequiredFallbackCandidate(
      requiredWord,
      fallbackForms.get(requiredWord),
      "required_word",
      getRequiredHint(request, requiredWord),
      getRequiredSenseProfile(request, requiredWord),
    );
    if (!fallback.eligiblePos.some((pos) => allowedPos.has(pos))) {
      report.requiredFallback.skippedWrongPos += 1;
      continue;
    }
    if (candidateKeys.has(fallback.record.key)) {
      continue;
    }
    candidates.push(fallback);
    candidateKeys.add(fallback.record.key);
    report.requiredFallback.selected += 1;
    if (fallbackForms.has(requiredWord)) {
      report.requiredFallback.withCorpusForm += 1;
    } else {
      report.requiredFallback.requiredOnly += 1;
    }
  }
}

async function loadExactFallbackCorpusForms(
  formsFrequencyFile: string,
  requiredWords: string[],
): Promise<Map<string, FormsFrequencyRecord>> {
  const required = new Set(requiredWords);
  const matched = new Map<string, FormsFrequencyRecord>();

  for await (const line of readLines(formsFrequencyFile)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as FormsFrequencyRecord;
    const normalizedForm = normalizeLookup(record.form);
    if (!required.has(normalizedForm)) {
      continue;
    }
    const existing = matched.get(normalizedForm);
    if (!existing || record.totalFrequency > existing.totalFrequency) {
      matched.set(normalizedForm, record);
    }
    if (matched.size === required.size) {
      break;
    }
  }

  return matched;
}

function buildRequiredFallbackCandidate(
  requiredWord: string,
  corpusForm: FormsFrequencyRecord | undefined,
  context: "exact_list" | "required_word",
  requiredHint?: string,
  requiredSenseProfile?: SenseHintProfile,
): ScoredCandidate {
  const hintedPos = requiredSenseProfile?.pos ?? inferHintedPos(requiredHint);
  const selectedPos = hintedPos ?? inferExactFallbackPos(requiredWord);
  const form = corpusForm?.form ?? requiredWord;
  const totalFrequency = corpusForm?.totalFrequency ?? 0;
  const confidence = corpusForm ? 62 : 45;
  const latin = requiredWord;
  const record: LemmaFrequencyRecord = {
    key: `${requiredWord}|${selectedPos}`,
    lemma: latin,
    cyrillic: corpusForm?.script === "cyrillic" ? corpusForm.form : latinToCyrillic(latin),
    latin,
    normalizedLemma: requiredWord,
    posCandidates: [selectedPos],
    totalFrequency,
    formsCount: 1,
    ambiguousFormsCount: 0,
    ambiguousFrequency: 0,
    corpora: corpusForm?.corpora ?? {},
    matchTypeCounts: {
      [`${context}_fallback`]: 1,
    },
    confidence: {
      score: confidence,
      level: corpusForm ? "medium" : "low",
    },
    warnings: [
      corpusForm ? `${context}_fallback_from_corpus_form` : `${context}_fallback_without_corpus_form`,
      "grammar_may_be_missing",
    ],
    topForms: [
      {
        form,
        totalFrequency,
        status: "linked",
        matchType: `${context}_fallback`,
        confidence,
      },
    ],
  };
  const frequency = Math.log10(totalFrequency + 1) * 24;
  const reliability = confidence * 0.42;
  const forms = 6;

  return {
    record,
    eligiblePos: [selectedPos],
    selectedPos,
    score: round(220 * 2.4 + frequency + reliability + forms, 3),
    scoreParts: {
      topic: 220,
      frequency: round(frequency, 3),
      reliability: round(reliability, 3),
      ambiguityPenalty: 0,
      forms,
    },
    topicMatches: [requiredWord],
    reasons: [
      `required_word:${requiredWord}`,
      context,
      ...(hintedPos ? [`hint_pos:${hintedPos}`] : []),
      corpusForm ? `${context}_fallback:corpus_form` : `${context}_fallback:required_form_only`,
    ],
    ambiguityRatio: 0,
    requiredHint,
    requiredSenseProfile,
  };
}

function inferExactFallbackPos(requiredWord: string): string {
  if (/\s/u.test(requiredWord)) {
    return "noun";
  }
  if (/(?:ti|ći)$/u.test(requiredWord)) {
    return "verb";
  }
  return "noun";
}

function getRequiredHint(request: RequestConfig, requiredWord: string): string | undefined {
  return request.requiredWordHints[normalizeLookup(requiredWord)]?.trim() || undefined;
}

function getRequiredSenseProfile(request: RequestConfig, requiredWord: string): SenseHintProfile | undefined {
  return request.requiredWordProfiles[normalizeLookup(requiredWord)];
}

function getRequiredPos(request: RequestConfig, requiredWord: string): string | undefined {
  return getRequiredSenseProfile(request, requiredWord)?.pos ?? inferHintedPos(getRequiredHint(request, requiredWord));
}

function inferHintedPos(hint: string | undefined): string | undefined {
  if (!hint) {
    return undefined;
  }

  const normalized = normalizeLookup(hint);
  const rawLower = hint.toLocaleLowerCase("ru");
  if (
    /\b(?:adverb|adv|prilog|straight|direct|direction|napred|pravo)\b/u.test(normalized) ||
    /(?:нареч|прям)/u.test(rawLower)
  ) {
    return "adverb";
  }
  if (/\b(?:verb|glagol)\b/u.test(normalized) || /глагол/u.test(rawLower)) {
    return "verb";
  }
  if (/\b(?:adjective|adj|pridev)\b/u.test(normalized) || /прилаг/u.test(rawLower)) {
    return "adjective";
  }
  if (/\b(?:noun|imenica)\b/u.test(normalized) || /сущ/u.test(rawLower)) {
    return "noun";
  }
  return undefined;
}

function candidateHasPos(candidate: ScoredCandidate, pos: string): boolean {
  return candidate.eligiblePos.includes(pos) || candidate.record.posCandidates.includes(pos);
}

function compareExactRequiredCandidates(
  requiredWord: string,
  hintedPos?: string,
): (a: ScoredCandidate, b: ScoredCandidate) => number {
  return (a, b) =>
    (hintedPos ? Number(!candidateHasPos(a, hintedPos)) - Number(!candidateHasPos(b, hintedPos)) : 0) ||
    exactMatchRank(a.record, requiredWord) - exactMatchRank(b.record, requiredWord) ||
    b.score - a.score ||
    b.record.confidence.score - a.record.confidence.score ||
    a.record.normalizedLemma.localeCompare(b.record.normalizedLemma);
}

function exactMatchRank(record: LemmaFrequencyRecord, requiredWord: string): number {
  if (normalizeLookup(record.normalizedLemma) === requiredWord || normalizeLookup(record.latin) === requiredWord) {
    return 0;
  }
  if (record.topForms.some((form) => normalizeLookup(form.form) === requiredWord && form.status === "linked")) {
    return 1;
  }
  return 2;
}

function summarizeWordCoverage(
  candidates: ScoredCandidate[],
  words: string[],
): { matched: string[]; missing: string[] } {
  const matched: string[] = [];
  const missing: string[] = [];

  for (const word of unique(words.map(normalizeLookup).filter(Boolean))) {
    if (candidates.some((candidate) => candidateMatchesRequiredWord(candidate, word))) {
      matched.push(word);
    } else {
      missing.push(word);
    }
  }

  return { matched, missing };
}

function candidateMatchesRequiredWord(candidate: ScoredCandidate, requiredWord: string): boolean {
  return recordMatchesWord(candidate.record, requiredWord);
}

function recordMatchesAnyWord(record: LemmaFrequencyRecord, words: Set<string>): boolean {
  for (const word of words) {
    if (recordMatchesWord(record, word)) {
      return true;
    }
  }
  return false;
}

function recordMatchesWord(record: LemmaFrequencyRecord, word: string): boolean {
  if (normalizeLookup(record.normalizedLemma) === word || normalizeLookup(record.latin) === word) {
    return true;
  }

  return record.topForms.some((form) => normalizeLookup(form.form) === word);
}

async function writeCandidatePool(outputFile: string, candidates: ScoredCandidate[], maxCandidates: number): Promise<void> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });

  try {
    for (const candidate of candidates.slice(0, maxCandidates)) {
      await writeJsonLine(out, toCandidateRecord(candidate, 0));
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

async function writeSelectedWords(outputFile: string, selected: ScoredCandidate[]): Promise<void> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });

  try {
    let rank = 1;
    for (const candidate of selected) {
      await writeJsonLine(out, toCandidateRecord(candidate, rank));
      rank += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function toCandidateRecord(candidate: ScoredCandidate, rank: number): SelectedWordRecord {
  const record = candidate.record;
  return {
    rank,
    key: record.key,
    lemma: record.lemma,
    cyrillic: record.cyrillic,
    latin: record.latin,
    normalizedLemma: record.normalizedLemma,
    selectedPos: candidate.selectedPos ?? candidate.eligiblePos[0] ?? record.posCandidates[0] ?? "unknown",
    posCandidates: record.posCandidates,
    totalFrequency: record.totalFrequency,
    formsCount: record.formsCount,
    ambiguity: {
      formsCount: record.ambiguousFormsCount ?? 0,
      frequency: record.ambiguousFrequency ?? 0,
      ratio: candidate.ambiguityRatio,
    },
    confidence: record.confidence,
    matchTypeCounts: record.matchTypeCounts,
    topForms: record.topForms,
    score: {
      ...candidate.scoreParts,
      total: candidate.score,
    },
    topicMatches: candidate.topicMatches,
    selectionReasons: candidate.reasons,
    ...(candidate.requiredHint ? { requiredHint: candidate.requiredHint } : {}),
    ...(candidate.requiredSenseProfile ? { requiredSenseProfile: candidate.requiredSenseProfile } : {}),
  };
}

function isUsableLemma(record: LemmaFrequencyRecord, options: Options): boolean {
  const normalizedLemma = normalizeLookup(record.normalizedLemma || record.latin || record.lemma);
  const ambiguityRatio = record.totalFrequency > 0 ? (record.ambiguousFrequency ?? 0) / record.totalFrequency : 0;

  if (record.totalFrequency < options.minFrequency || record.confidence.score < options.minConfidence) {
    return false;
  }
  if (ambiguityRatio > options.maxAmbiguityRatio) {
    return false;
  }
  if (GENERIC_LEMMAS.has(normalizedLemma)) {
    return false;
  }
  if (normalizedLemma.length < 2 || !/\p{L}/u.test(normalizedLemma)) {
    return false;
  }
  if (!/^[\p{L}\p{M}' .-]+$/u.test(normalizedLemma)) {
    return false;
  }
  if (!record.posCandidates.some((pos) => CONTENT_POS.has(pos))) {
    return false;
  }
  return true;
}

function normalizePosTargets(raw: Record<string, number> | undefined, targetCount: number): Record<string, number> {
  const source = raw && Object.keys(raw).length > 0 ? raw : DEFAULT_POS_RATIOS;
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

function normalizeAllowedPos(raw: unknown, posTargets: Record<string, number>): string[] {
  const fromRaw = Array.isArray(raw)
    ? raw
        .map((value) => String(value).trim())
        .filter((pos) => CONTENT_POS.has(pos))
    : [];
  const allowed = fromRaw.length > 0 ? fromRaw : Object.keys(posTargets).filter((pos) => CONTENT_POS.has(pos));
  return unique(allowed);
}

function scalePosTargets(posTargets: Record<string, number>, targetCount: number): Record<string, number> {
  return normalizePosTargets(posTargets, targetCount);
}

function parsePosTargets(value: string): Record<string, number> {
  const result: Record<string, number> = {};
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  for (const part of parts) {
    const [pos, rawCount] = part.split(/[:=]/).map((item) => item.trim());
    if (!pos) {
      continue;
    }
    result[pos] = rawCount ? parsePositiveInt(rawCount, "--pos") : 1;
  }

  return result;
}

function parseTargetAlphabetValue(value: unknown): TargetAlphabet | null {
  return typeof value === "string" && (value === "latin" || value === "cyrillic") ? value : null;
}

function parseTargetAlphabet(value: string, arg: string): TargetAlphabet {
  const parsed = parseTargetAlphabetValue(value);
  if (!parsed) {
    throw new Error(`${arg} must be latin or cyrillic`);
  }
  return parsed;
}

function mergeRelatedScore(
  related: Map<string, { score: number; reasons: string[] }>,
  form: string,
  score: number,
  reason: string,
): void {
  const existing = related.get(form);
  if (!existing || score > existing.score) {
    related.set(form, { score: round(score, 3), reasons: unique([...(existing?.reasons ?? []), reason]) });
  } else {
    existing.reasons = unique([...existing.reasons, reason]);
  }
}

function createRunId(request: RequestConfig): string {
  const date = new Date().toISOString().slice(0, 10);
  const topic = request.topicSeeds[0] ?? request.task.split(/\s+/)[0] ?? "request";
  return `${date}-${slugify(topic)}-${request.targetCount}`;
}

function slugify(value: string): string {
  return normalizeLookup(value).replace(/[^a-z0-9čćšžđ]+/gi, "-").replace(/^-+|-+$/g, "") || "request";
}

function normalizeLookup(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .normalize("NFC");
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
    const word = normalizeLookup(rawWord);
    const hint = rawHint.trim();
    if (word && hint) {
      hints[word] = hint;
    }
  }
  return hints;
}

function filterHintMapToWords(hints: Record<string, string>, words: string[]): Record<string, string> {
  const allowed = new Set(words.map(normalizeLookup).filter(Boolean));
  return Object.fromEntries(Object.entries(hints).filter(([word]) => allowed.has(normalizeLookup(word))));
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    targetCount: 100,
    targetAlphabet: "latin",
    topicSeeds: [],
    requiredWords: [],
    requiredWordHints: {},
    requiredWordProfiles: {},
    avoidWords: [],
    runsDir: "runs",
    lemmaFrequency: "data/lemma-index/lemma-frequency.jsonl",
    formsFrequency: "data/corpus-index/forms-frequency.jsonl",
    collocations: "data/corpus-index/collocations.jsonl",
    minFrequency: 20,
    minConfidence: 70,
    maxAmbiguityRatio: 0.85,
    minTopicScore: 115,
    maxRelatedForms: 2000,
    maxCandidates: 2000,
    progressEvery: 25000,
    allowEmptyTopic: false,
    exactList: false,
    selectionMultiplier: 10,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--request-json") {
      options.requestJson = requireValue(arg, next);
      index += 1;
    } else if (arg === "--task") {
      options.task = requireValue(arg, next);
      index += 1;
    } else if (arg === "--target-count") {
      options.targetCount = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--target-alphabet") {
      options.targetAlphabet = parseTargetAlphabet(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--topic-seed") {
      options.topicSeeds.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--required-word") {
      options.requiredWords.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--exact-list") {
      options.exactList = true;
    } else if (arg === "--avoid-word") {
      options.avoidWords.push(requireValue(arg, next));
      index += 1;
    } else if (arg === "--pos") {
      options.posTargets = parsePosTargets(requireValue(arg, next));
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
    } else if (arg === "--lemma-frequency") {
      options.lemmaFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--forms-frequency") {
      options.formsFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--collocations") {
      options.collocations = requireValue(arg, next);
      index += 1;
    } else if (arg === "--min-frequency") {
      options.minFrequency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-confidence") {
      options.minConfidence = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-ambiguity-ratio") {
      options.maxAmbiguityRatio = parseRatio(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-topic-score") {
      options.minTopicScore = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-related-forms") {
      options.maxRelatedForms = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-candidates") {
      options.maxCandidates = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--selection-multiplier") {
      options.selectionMultiplier = parsePositiveNumber(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--candidate-target-count") {
      options.candidateTargetCount = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--allow-empty-topic") {
      options.allowEmptyTopic = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function parseRatio(value: string, arg: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${arg} must be a number between 0 and 1`);
  }
  return parsed;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/select-words.ts [options]

Options:
  --request-json <file>          Semantic/normalized request, usually 01-request/semantic-request.json.
  --task <text>                  User task text. Used when request JSON is not provided.
  --target-count <count>         Number of words to select. Default: 100.
  --target-alphabet <alphabet>   Card display alphabet: latin or cyrillic. Default: latin.
  --topic-seed <word>            Serbian seed word. Can be repeated.
  --required-word <word>         Serbian lemma that must be selected if found. Can be repeated.
  --exact-list                   Strict required-list mode: select only required words found in the index.
  --avoid-word <word>            Serbian lemma to exclude unless also required. Can be repeated.
  --pos <spec>                   POS balance, e.g. noun:45,verb:30,adjective:15,adverb:10.
  --run-id <id>                  Run id under --runs-dir.
  --runs-dir <dir>               Runs root. Default: runs.
  --out-dir <dir>                Exact run directory. Overrides --runs-dir/--run-id.
  --lemma-frequency <file>       Input data/lemma-index/lemma-frequency.jsonl.
  --forms-frequency <file>       Input data/corpus-index/forms-frequency.jsonl for exact-list fallback.
  --collocations <file>          Input data/corpus-index/collocations.jsonl.
  --min-frequency <count>        Minimum lemma frequency. Default: 20.
  --min-confidence <count>       Minimum source confidence. Default: 70.
  --max-ambiguity-ratio <0..1>   Drop very ambiguous lemmas. Default: 0.85.
  --min-topic-score <count>      Drop weak topic matches. Default: 115.
  --max-related-forms <count>    Topic expansion cap. Default: 2000.
  --max-candidates <count>       Candidate audit output cap. Default: 2000.
  --progress-every <n>           Log progress every n lemmas. Default: 25000.
  --selection-multiplier <n>     Select target-count * n candidates before semantic-fit. Default: 10.
  --candidate-target-count <n>   Exact candidate count override. Overrides --selection-multiplier.
  --allow-empty-topic            Allow frequency-only selection without topicSeeds/requiredWords.

Output:
  <run-dir>/01-request/semantic-request.json
  <run-dir>/02-word-selection/selected-words.jsonl
  <run-dir>/02-word-selection/candidate-pool.jsonl
  <run-dir>/02-word-selection/word-selection-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`select-words failed: ${message}`);
  process.exitCode = 1;
});
