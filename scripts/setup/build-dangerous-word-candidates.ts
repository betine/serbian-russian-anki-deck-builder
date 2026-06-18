import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { normalizeRussian, russianToLatin } from "../utils/russian.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  lemmaFrequency: string;
  srRuIndex: string;
  ruLemmas: string;
  manual: string;
  safeManual: string;
  outDir: string;
  minSrFrequency: number;
  minSimilarity: number;
  minLength: number;
  maxLength: number;
  maxCandidatesPerLemma: number;
  maxOutputCandidates: number;
  autoConfirmThreshold: number;
  includeSafe: boolean;
  progressEvery: number;
};

type LemmaFrequencyRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  posCandidates: string[];
  totalFrequency: number;
  confidence?: {
    score: number;
    level: string;
  };
};

type RussianLemmaRecord = {
  lemma: string;
  normalizedLemma: string;
  latin: string;
  source: string;
};

type SrRuDictionaryRecord = {
  key: string;
  lemma: string;
  lemmaLatin: string;
  sourceLemmas: string[];
  translationTokens: string[];
  source?: string;
  sourceRefs?: string[];
  confidence?: {
    avgOcr: number | null;
    maxOcr: number | null;
    level?: string;
  };
  flags?: string[];
};

type ManualDangerRecord = {
  sr: string;
  srCyrillic?: string;
  ruFalseFriend: string;
  actualRu: string[];
  risk: "high" | "medium" | "low";
  status?: "confirmed_dangerous";
  reason: string;
};

type ManualSafeRecord = {
  sr: string;
  srCyrillic?: string;
  ruLookalike?: string;
  actualRu?: string[];
  reason: string;
};

type CandidateRecord = {
  srKey: string;
  srLemma: string;
  srCyrillic: string;
  srLatin: string;
  posCandidates: string[];
  totalFrequency: number;
  ruFalseFriend: string;
  ruNormalized: string;
  ruLatin: string;
  similarity: {
    score: number;
    surfaceScore: number;
    variantScore: number;
    editDistance: number;
    commonPrefix: number;
  };
  status: "confirmed_dangerous" | "suspected_dangerous" | "safe_or_shared_meaning";
  risk: "high" | "medium" | "low";
  dangerScore: number;
  scoreParts: DangerScoreParts;
  evidence: {
    source: "manual" | "auto_similarity";
    ruSource?: string;
    srRuLexicon: boolean;
    srRuLexiconSource?: string;
    sharedMeaningTokens: string[];
    reasons: string[];
  };
};

type DangerScoreParts = {
  strongSimilarity: number;
  suffixNormalizedMatch: number;
  editDistanceClose: number;
  russianCandidateExists: number;
  hasSrRuTranslations: number;
  noSharedMeaning: number;
  adequateLength: number;
  shortWordPenalty: number;
  prefixOnlyPenalty: number;
  weakTranslationPenalty: number;
};

type RuCandidate = {
  lemma: string;
  normalizedLemma: string;
  latin: string;
  source: string;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    lemmaFrequency: string;
    srRuIndex: string;
    ruLemmas: string;
    manual: string;
    safeManual: string;
  };
  options: {
    minSrFrequency: number;
    minSimilarity: number;
    minLength: number;
    maxLength: number;
    maxCandidatesPerLemma: number;
    maxOutputCandidates: number;
    autoConfirmThreshold: number;
    includeSafe: boolean;
  };
  russianLemmasRead: number;
  russianLemmasIndexed: number;
  srRuEntriesRead: number;
  srLemmasRead: number;
  srLemmasConsidered: number;
  manualRecords: number;
  manualConfirmedRecords: number;
  manualSafeRecords: number;
  manualSafeOverridesApplied: number;
  autoCandidatesBuilt: number;
  autoCandidatesConfirmed: number;
  autoCandidatesSafe: number;
  autoCandidatesDroppedWeak: number;
  duplicateSrKeysDropped: number;
  candidatesWritten: number;
  uniqueSrKeysWritten: number;
  statusCounts: Record<CandidateRecord["status"], number>;
  riskCounts: Record<CandidateRecord["risk"], number>;
  outputFiles: {
    candidatesJsonl: string;
    reportJson: string;
  };
};

const CONTENT_POS = new Set(["noun", "verb", "adjective", "adverb"]);

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      lemmaFrequency: options.lemmaFrequency,
      srRuIndex: options.srRuIndex,
      ruLemmas: options.ruLemmas,
      manual: options.manual,
      safeManual: options.safeManual,
    },
    options: {
      minSrFrequency: options.minSrFrequency,
      minSimilarity: options.minSimilarity,
      minLength: options.minLength,
      maxLength: options.maxLength,
      maxCandidatesPerLemma: options.maxCandidatesPerLemma,
      maxOutputCandidates: options.maxOutputCandidates,
      autoConfirmThreshold: options.autoConfirmThreshold,
      includeSafe: options.includeSafe,
    },
    russianLemmasRead: 0,
    russianLemmasIndexed: 0,
    srRuEntriesRead: 0,
    srLemmasRead: 0,
    srLemmasConsidered: 0,
    manualRecords: 0,
    manualConfirmedRecords: 0,
    manualSafeRecords: 0,
    manualSafeOverridesApplied: 0,
    autoCandidatesBuilt: 0,
    autoCandidatesConfirmed: 0,
    autoCandidatesSafe: 0,
    autoCandidatesDroppedWeak: 0,
    duplicateSrKeysDropped: 0,
    candidatesWritten: 0,
    uniqueSrKeysWritten: 0,
    statusCounts: {
      confirmed_dangerous: 0,
      suspected_dangerous: 0,
      safe_or_shared_meaning: 0,
    },
    riskCounts: {
      high: 0,
      medium: 0,
      low: 0,
    },
    outputFiles: {
      candidatesJsonl: join(options.outDir, "dangerous-word-candidates.jsonl"),
      reportJson: join(options.outDir, "dangerous-word-candidates-report.json"),
    },
  };

  console.error("stage=load_sr_ru_index");
  const srRuByKey = await loadSrRuIndex(options.srRuIndex, report);
  console.error(`stage=load_sr_lemmas sr_ru_entries=${report.srRuEntriesRead}`);
  const srLemmas = await loadSerbianLemmas(options, report);
  console.error(`stage=build_needed_ru_variants sr_lemmas=${srLemmas.length}`);
  const neededRussianVariants = buildNeededRussianVariants(srLemmas, options);
  console.error(`stage=load_ru_variant_index needed_variants=${neededRussianVariants.size}`);
  const ruVariantIndex = await loadRussianVariantIndex(options, report, neededRussianVariants);
  console.error(`stage=load_manual ru_indexed=${report.russianLemmasIndexed}`);
  const manualByKey = await loadManual(options.manual, report);
  const manualSafeByKey = await loadManualSafe(options.safeManual, report);
  console.error(`stage=build_auto_candidates manual=${report.manualRecords} safe_manual=${report.manualSafeRecords}`);
  const rawAutoCandidates = buildAutoCandidates(options, srLemmas, ruVariantIndex, srRuByKey, report);
  const autoCandidates: CandidateRecord[] = [];
  for (const candidate of rawAutoCandidates) {
    if (hasManualDecision(candidate, manualByKey)) {
      continue;
    }
    if (hasManualSafeDecision(candidate, manualSafeByKey)) {
      report.manualSafeOverridesApplied += 1;
      continue;
    }
    autoCandidates.push(candidate);
  }
  console.error(`stage=write_candidates auto=${autoCandidates.length}`);
  const manualCandidates = buildManualCandidates(manualByKey, autoCandidates, srLemmas);
  const filteredCandidates = [...manualCandidates, ...autoCandidates]
    .filter((candidate) =>
      candidate.status === "confirmed_dangerous" || (options.includeSafe && candidate.status === "safe_or_shared_meaning"),
    )
    .sort(compareCandidates);
  const allCandidates = uniqueBySrKey(filteredCandidates, report).slice(0, options.maxOutputCandidates);

  const out = createWriteStream(report.outputFiles.candidatesJsonl, { encoding: "utf8" });

  try {
    for (const candidate of allCandidates) {
      await writeJsonLine(out, candidate);
      report.candidatesWritten += 1;
      report.statusCounts[candidate.status] += 1;
      report.riskCounts[candidate.risk] += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  report.finishedAt = new Date().toISOString();
  report.uniqueSrKeysWritten = new Set(allCandidates.map((candidate) => candidate.srKey)).size;
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(`dangerous_candidates=${report.candidatesWritten} out=${options.outDir}`);
}

async function loadRussianVariantIndex(
  options: Options,
  report: Report,
  neededVariants: Set<string>,
): Promise<Map<string, RuCandidate[]>> {
  const index = new Map<string, RuCandidate[]>();
  const seen = new Set<string>();

  for await (const line of readLines(options.ruLemmas)) {
    if (!line.trim()) {
      continue;
    }

    report.russianLemmasRead += 1;
    if (report.russianLemmasRead % options.progressEvery === 0) {
      console.error(`ru lemmas read=${report.russianLemmasRead} indexed=${report.russianLemmasIndexed}`);
    }

    const record = JSON.parse(line) as RussianLemmaRecord;
    const latin = normalizeLatin(record.latin);
    if (latin.length < options.minLength || latin.length > options.maxLength || seen.has(latin)) {
      continue;
    }

    const candidate: RuCandidate = {
      lemma: record.lemma,
      normalizedLemma: normalizeRussian(record.normalizedLemma),
      latin,
      source: record.source,
    };

    let indexed = false;
    for (const variant of similarityVariants(latin)) {
      if (variant.length < options.minLength || !neededVariants.has(variant)) {
        continue;
      }
      const variants = index.get(variant) ?? [];
      variants.push(candidate);
      index.set(variant, variants);
      indexed = true;
    }

    if (indexed) {
      seen.add(latin);
      report.russianLemmasIndexed += 1;
    }
  }

  return index;
}

async function loadSrRuIndex(file: string, report: Report): Promise<Map<string, SrRuDictionaryRecord>> {
  const index = new Map<string, SrRuDictionaryRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as SrRuDictionaryRecord;
    index.set(record.key, record);
    index.set(normalizeSerbianLookup(record.lemma), record);
    index.set(normalizeSerbianLookup(record.lemmaLatin), record);
    report.srRuEntriesRead += 1;
  }

  return index;
}

async function loadManual(file: string, report: Report): Promise<Map<string, ManualDangerRecord[]>> {
  const byKey = new Map<string, ManualDangerRecord[]>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualDangerRecord;
      if (record.status && record.status !== "confirmed_dangerous") {
        throw new Error(
          `Manual dangerous dictionary accepts only confirmed dangerous records; got status=${record.status} sr=${record.sr}`,
        );
      }
      const key = normalizeSerbianLookup(record.sr);
      const records = byKey.get(key) ?? [];
      records.push(record);
      byKey.set(key, records);
      report.manualRecords += 1;
      report.manualConfirmedRecords += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return byKey;
}

async function loadManualSafe(file: string, report: Report): Promise<Map<string, ManualSafeRecord[]>> {
  const byKey = new Map<string, ManualSafeRecord[]>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualSafeRecord;
      if (!record.sr) {
        throw new Error(`Manual safe dictionary record must include sr: ${line}`);
      }
      if (!record.reason) {
        throw new Error(`Manual safe dictionary record must include reason: ${line}`);
      }
      const key = normalizeSerbianLookup(record.sr);
      const records = byKey.get(key) ?? [];
      records.push(record);
      byKey.set(key, records);
      report.manualSafeRecords += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return byKey;
}

function hasManualDecision(
  candidate: CandidateRecord,
  manualByKey: Map<string, ManualDangerRecord[]>,
): boolean {
  const records = manualByKey.get(normalizeSerbianLookup(candidate.srLatin || candidate.srLemma)) ?? [];
  return records.some((record) => manualDecisionMatchesCandidate(record, candidate));
}

function hasManualSafeDecision(
  candidate: CandidateRecord,
  manualSafeByKey: Map<string, ManualSafeRecord[]>,
): boolean {
  const records = manualSafeByKey.get(normalizeSerbianLookup(candidate.srLatin || candidate.srLemma)) ?? [];
  return records.some((record) => manualSafeDecisionMatchesCandidate(record, candidate));
}

function manualDecisionMatchesCandidate(record: ManualDangerRecord, candidate: CandidateRecord): boolean {
  if (normalizeSerbianLookup(record.sr) !== normalizeSerbianLookup(candidate.srLatin || candidate.srLemma)) {
    return false;
  }

  return manualRuMatchesCandidate(record.ruFalseFriend, candidate);
}

function manualSafeDecisionMatchesCandidate(record: ManualSafeRecord, candidate: CandidateRecord): boolean {
  if (normalizeSerbianLookup(record.sr) !== normalizeSerbianLookup(candidate.srLatin || candidate.srLemma)) {
    return false;
  }
  if (!record.ruLookalike) {
    return true;
  }

  return manualRuMatchesCandidate(record.ruLookalike, candidate);
}

function manualRuMatchesCandidate(ruLookalike: string, candidate: CandidateRecord): boolean {
  const manualRu = normalizeRussian(ruLookalike);
  const candidateRu = normalizeRussian(candidate.ruFalseFriend);
  if (manualRu === candidateRu) {
    return true;
  }

  const manualLatin = russianToLatin(manualRu);
  const candidateLatin = candidate.ruLatin || russianToLatin(candidateRu);
  const similarity = scoreSimilarity(manualLatin, candidateLatin);
  if (similarity.score >= 0.84 && similarity.commonPrefix >= 4) {
    return true;
  }

  const manualVariants = new Set(similarityVariants(manualLatin).filter((variant) => variant.length >= 4));
  return similarityVariants(candidateLatin).some((variant) => manualVariants.has(variant));
}

async function loadSerbianLemmas(options: Options, report: Report): Promise<LemmaFrequencyRecord[]> {
  const lemmas: LemmaFrequencyRecord[] = [];

  for await (const line of readLines(options.lemmaFrequency)) {
    if (!line.trim()) {
      continue;
    }

    report.srLemmasRead += 1;
    const lemma = JSON.parse(line) as LemmaFrequencyRecord;
    if (!isEligibleSerbianLemma(lemma, options)) {
      continue;
    }
    lemmas.push(lemma);
    report.srLemmasConsidered += 1;
  }

  return lemmas;
}

function buildNeededRussianVariants(lemmas: LemmaFrequencyRecord[], options: Options): Set<string> {
  const variants = new Set<string>();

  for (const lemma of lemmas) {
    const srLatin = normalizeLatin(lemma.latin || lemma.lemma || lemma.normalizedLemma);
    for (const variant of similarityVariants(srLatin)) {
      if (variant.length >= options.minLength && variant.length <= options.maxLength) {
        variants.add(variant);
      }
    }
  }

  return variants;
}

function buildAutoCandidates(
  options: Options,
  srLemmas: LemmaFrequencyRecord[],
  ruVariantIndex: Map<string, RuCandidate[]>,
  srRuByKey: Map<string, SrRuDictionaryRecord>,
  report: Report,
): CandidateRecord[] {
  const results: CandidateRecord[] = [];

  let processed = 0;
  for (const lemma of srLemmas) {
    processed += 1;
    if (processed % Math.max(1, Math.floor(options.progressEvery / 50)) === 0) {
      console.error(`sr lemmas compared=${processed}/${srLemmas.length} candidates=${results.length}`);
    }
    const srLatin = normalizeLatin(lemma.latin || lemma.lemma || lemma.normalizedLemma);
    const block: RuCandidate[] = [];
    const seenRu = new Set<string>();
    for (const variant of similarityVariants(srLatin)) {
      const candidates = ruVariantIndex.get(variant);
      if (candidates) {
        for (const candidate of candidates) {
          if (!seenRu.has(candidate.latin)) {
            block.push(candidate);
            seenRu.add(candidate.latin);
          }
        }
      }
    }
    if (block.length === 0) {
      continue;
    }

    const srRu =
      srRuByKey.get(lemma.key) ??
      srRuByKey.get(normalizeSerbianLookup(lemma.latin)) ??
      srRuByKey.get(normalizeSerbianLookup(lemma.normalizedLemma)) ??
      srRuByKey.get(normalizeSerbianLookup(lemma.lemma));
    const perLemma: CandidateRecord[] = [];

    for (const ru of block) {
      const similarity = scoreSimilarity(srLatin, ru.latin);
      if (!isCandidateSimilarity(similarity, options.minSimilarity)) {
        continue;
      }

      const sharedMeaningTokens = findSharedMeaningTokens(ru, srRu, lemma);
      const safeCognateReasons = safeInternationalCognateReasons(srLatin, ru.latin);
      const score = scoreDangerCandidate(similarity, sharedMeaningTokens, srRu, lemma, ru, srLatin);
      const status: CandidateRecord["status"] =
        sharedMeaningTokens.length > 0 || safeCognateReasons.length > 0
          ? "safe_or_shared_meaning"
          : score.total >= options.autoConfirmThreshold
            ? "confirmed_dangerous"
            : "suspected_dangerous";
      const risk = classifyRisk(similarity, status);
      const reasons = [
        ...buildReasons(similarity, status, sharedMeaningTokens, score.total, options.autoConfirmThreshold),
        ...safeCognateReasons,
      ];
      report.autoCandidatesBuilt += 1;
      if (status === "confirmed_dangerous") {
        report.autoCandidatesConfirmed += 1;
      } else if (status === "safe_or_shared_meaning") {
        report.autoCandidatesSafe += 1;
      } else {
        report.autoCandidatesDroppedWeak += 1;
      }

      perLemma.push({
        srKey: lemma.key,
        srLemma: lemma.lemma,
        srCyrillic: lemma.cyrillic,
        srLatin: lemma.latin,
        posCandidates: lemma.posCandidates ?? [],
        totalFrequency: lemma.totalFrequency,
        ruFalseFriend: ru.lemma,
        ruNormalized: ru.normalizedLemma,
        ruLatin: ru.latin,
        similarity,
        status,
        risk,
        dangerScore: score.total,
        scoreParts: score.parts,
        evidence: {
          source: "auto_similarity",
          ruSource: ru.source,
          srRuLexicon: Boolean(srRu),
          srRuLexiconSource: srRu?.source,
          sharedMeaningTokens,
          reasons,
        },
      });
    }

    results.push(
      ...perLemma
        .sort(compareCandidates)
        .slice(0, options.maxCandidatesPerLemma),
    );
  }

  return results;
}

function buildManualCandidates(
  manualByKey: Map<string, ManualDangerRecord[]>,
  autoCandidates: CandidateRecord[],
  srLemmas: LemmaFrequencyRecord[],
): CandidateRecord[] {
  const autoByKey = new Map(autoCandidates.map((candidate) => [candidate.srKey, candidate]));
  const srLemmaByNormalized = new Map(srLemmas.map((lemma) => [lemma.normalizedLemma, lemma]));
  const results: CandidateRecord[] = [];

  for (const [key, records] of manualByKey) {
    const lemma = srLemmaByNormalized.get(key);
    const auto = autoByKey.get(lemma?.key ?? key);
    for (const record of records) {
      const ruNormalized = normalizeRussian(record.ruFalseFriend);
      const srLatin = lemma?.latin ?? auto?.srLatin ?? normalizeSerbianLookup(record.sr);
      const similarity = scoreSimilarity(normalizeLatin(srLatin), russianToLatin(ruNormalized));
      results.push({
        srKey: lemma?.key ?? auto?.srKey ?? key,
        srLemma: lemma?.lemma ?? auto?.srLemma ?? record.sr,
        srCyrillic: lemma?.cyrillic ?? auto?.srCyrillic ?? record.srCyrillic ?? "",
        srLatin,
        posCandidates: lemma?.posCandidates ?? auto?.posCandidates ?? [],
        totalFrequency: lemma?.totalFrequency ?? auto?.totalFrequency ?? 0,
        ruFalseFriend: record.ruFalseFriend,
        ruNormalized,
        ruLatin: russianToLatin(ruNormalized),
        similarity,
        status: "confirmed_dangerous",
        risk: record.risk,
        dangerScore: 999,
        scoreParts: manualDangerScoreParts(),
        evidence: {
          source: "manual",
          srRuLexicon: false,
          sharedMeaningTokens: record.actualRu,
          reasons: [record.reason],
        },
      });
    }
  }

  return results;
}

function manualDangerScoreParts(): DangerScoreParts {
  return {
    strongSimilarity: 0,
    suffixNormalizedMatch: 0,
    editDistanceClose: 0,
    russianCandidateExists: 0,
    hasSrRuTranslations: 0,
    noSharedMeaning: 0,
    adequateLength: 0,
    shortWordPenalty: 0,
    prefixOnlyPenalty: 0,
    weakTranslationPenalty: 0,
  };
}

function isEligibleSerbianLemma(lemma: LemmaFrequencyRecord, options: Options): boolean {
  const srLatin = normalizeLatin(lemma.latin || lemma.lemma || lemma.normalizedLemma);
  if (lemma.totalFrequency < options.minSrFrequency) {
    return false;
  }
  if (srLatin.length < options.minLength || srLatin.length > options.maxLength) {
    return false;
  }
  if (!/^[a-zčćšžđ]+$/u.test(srLatin)) {
    return false;
  }
  if (!(lemma.posCandidates ?? []).some((pos) => CONTENT_POS.has(pos))) {
    return false;
  }
  return true;
}

function findSharedMeaningTokens(
  ru: RuCandidate,
  srRu: SrRuDictionaryRecord | undefined,
  _lemma: LemmaFrequencyRecord,
): string[] {
  if (!srRu) {
    return [];
  }

  const shared: string[] = [];

  for (const token of srRu.translationTokens ?? []) {
    const normalizedToken = normalizeRussian(token);
    if (hasSharedRussianMeaning(normalizedToken, ru.normalizedLemma)) {
      shared.push(normalizedToken);
    }
    if (shared.length >= 8) {
      break;
    }
  }

  return [...new Set(shared)];
}

function hasSharedRussianMeaning(left: string, right: string): boolean {
  const normalizedLeft = normalizeRussian(left);
  const normalizedRight = normalizeRussian(right);
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }
  if (normalizedLeft === normalizedRight) {
    return true;
  }

  const leftVariants = russianMeaningVariants(normalizedLeft);
  const rightVariants = russianMeaningVariants(normalizedRight);
  return [...leftVariants].some((variant) => rightVariants.has(variant));
}

function safeInternationalCognateReasons(srLatin: string, ruLatin: string): string[] {
  const reasons: string[] = [];
  if (sameInternationalSuffixFamily(srLatin, ruLatin, ["cija"], ["cija", "ciju", "cii", "ciej", "cij"])) {
    reasons.push("safe_international_cognate:cija");
  }
  if (srLatin.endsWith("cija") && isNearStem(srLatin.slice(0, -2), ruLatin)) {
    reasons.push("safe_international_cognate:cija_stem");
  }
  if (sameInternationalSuffixFamily(srLatin, ruLatin, ["ija"], ["ija", "iju", "ii", "iej", "ij"])) {
    reasons.push("safe_international_cognate:ija");
  }
  if (srLatin.endsWith("ija") && isNearStem(srLatin.slice(0, -3), ruLatin)) {
    reasons.push("safe_international_cognate:ija_stem");
  }
  if (sameInternationalSuffixFamily(srLatin, ruLatin, ["izam"], ["izm", "izma", "izmu", "izme"])) {
    reasons.push("safe_international_cognate:izam");
  }
  return reasons;
}

function isNearStem(left: string, right: string): boolean {
  return left.length >= 4 && right.length >= 4 && levenshtein(left, right) <= 1;
}

function sameInternationalSuffixFamily(srLatin: string, ruLatin: string, srSuffixes: string[], ruSuffixes: string[]): boolean {
  const srSuffix = srSuffixes.find((suffix) => srLatin.endsWith(suffix));
  const ruSuffix = ruSuffixes.find((suffix) => ruLatin.endsWith(suffix));
  if (!srSuffix || !ruSuffix) {
    return false;
  }
  const srStem = srLatin.slice(0, -srSuffix.length);
  const ruStem = ruLatin.slice(0, -ruSuffix.length);
  return srStem.length >= 4 && levenshtein(srStem, ruStem) <= 1;
}

function russianMeaningVariants(value: string): Set<string> {
  const latin = russianToLatin(normalizeRussian(value));
  const variants = new Set<string>();
  for (const variant of similarityVariants(latin)) {
    if (variant.length >= 4) {
      variants.add(variant);
      variants.add(collapseDoubleConsonants(variant));
    }
  }
  return variants;
}

function collapseDoubleConsonants(value: string): string {
  return value.replace(/([bcdfghjklmnpqrstvwxzčćšžđ])\1+/gu, "$1");
}

function scoreDangerCandidate(
  similarity: CandidateRecord["similarity"],
  sharedMeaningTokens: string[],
  srRu: SrRuDictionaryRecord | undefined,
  _lemma: LemmaFrequencyRecord,
  ru: RuCandidate,
  srLatin: string,
): { total: number; parts: DangerScoreParts } {
  const translationTokens = (srRu?.translationTokens ?? []).map(normalizeRussian).filter(Boolean);
  const hasTranslations = translationTokens.length > 0;
  const minLength = Math.min(srLatin.length, ru.latin.length);
  const parts: DangerScoreParts = {
    strongSimilarity: similarity.surfaceScore >= 0.98 ? 3 : similarity.surfaceScore >= 0.9 ? 2 : 0,
    suffixNormalizedMatch: similarity.variantScore >= 0.98 ? 2 : similarity.variantScore >= 0.94 ? 1 : 0,
    editDistanceClose: similarity.editDistance <= 1 ? 2 : 0,
    russianCandidateExists: 2,
    hasSrRuTranslations: hasTranslations ? 2 : 0,
    noSharedMeaning: hasTranslations && sharedMeaningTokens.length === 0 ? 2 : 0,
    adequateLength: minLength >= 6 ? 1 : 0,
    shortWordPenalty: minLength < 5 ? -3 : 0,
    prefixOnlyPenalty: isPrefixOnlyMatch(srLatin, ru.latin, similarity) ? -2 : 0,
    weakTranslationPenalty: !hasTranslations ? -2 : translationTokens.length < 2 ? -1 : 0,
  };

  const total = Object.values(parts).reduce((sum, value) => sum + value, 0);
  return { total, parts };
}

function buildReasons(
  similarity: CandidateRecord["similarity"],
  status: CandidateRecord["status"],
  sharedMeaningTokens: string[],
  dangerScore: number,
  threshold: number,
): string[] {
  const reasons: string[] = [];
  if (similarity.surfaceScore >= 0.98) {
    reasons.push("latin_surface_almost_exact");
  } else if (similarity.variantScore >= 0.94) {
    reasons.push("latin_stem_or_variant_match");
  } else {
    reasons.push("latin_edit_similarity");
  }
  reasons.push(`edit_distance:${similarity.editDistance}`);
  reasons.push(`common_prefix:${similarity.commonPrefix}`);
  reasons.push(`danger_score:${dangerScore}`);
  if (status === "safe_or_shared_meaning") {
    reasons.push(`shared_translation_token:${sharedMeaningTokens.slice(0, 3).join(",")}`);
  } else if (status === "confirmed_dangerous") {
    reasons.push(`score_threshold_met:${threshold}`);
  } else {
    reasons.push(`score_below_threshold:${threshold}`);
  }
  return reasons;
}

function classifyRisk(
  similarity: CandidateRecord["similarity"],
  status: CandidateRecord["status"],
): CandidateRecord["risk"] {
  if (status === "safe_or_shared_meaning") {
    return "low";
  }
  if (similarity.surfaceScore >= 0.98) {
    return "high";
  }
  if (similarity.score >= 0.9) {
    return "medium";
  }
  return "low";
}

function isCandidateSimilarity(similarity: CandidateRecord["similarity"], minSimilarity: number): boolean {
  if (similarity.surfaceScore >= 0.98 && similarity.commonPrefix >= 3) {
    return true;
  }
  if (similarity.score >= minSimilarity && similarity.commonPrefix >= 3) {
    return true;
  }
  if (similarity.variantScore >= 0.94 && similarity.commonPrefix >= 4) {
    return true;
  }
  return false;
}

function isPrefixOnlyMatch(srLatin: string, ruLatin: string, similarity: CandidateRecord["similarity"]): boolean {
  const prefixes = ["pre", "pro", "pri", "raz", "ras", "po", "za", "na", "iz", "od", "do", "u", "s"];
  return prefixes.some(
    (prefix) =>
      srLatin.startsWith(prefix) &&
      ruLatin.startsWith(prefix) &&
      similarity.commonPrefix <= prefix.length + 1 &&
      similarity.surfaceScore < 0.9 &&
      similarity.variantScore < 0.98,
  );
}

function scoreSimilarity(a: string, b: string): CandidateRecord["similarity"] {
  const editDistance = levenshtein(a, b);
  const surfaceScore = ratioFromDistance(editDistance, Math.max(a.length, b.length));
  let bestVariantScore = 0;

  for (const left of similarityVariants(a)) {
    for (const right of similarityVariants(b)) {
      const distance = levenshtein(left, right);
      const score = ratioFromDistance(distance, Math.max(left.length, right.length));
      if (score > bestVariantScore) {
        bestVariantScore = score;
      }
    }
  }

  const commonPrefix = countCommonPrefix(a, b);
  const score = Math.max(surfaceScore, bestVariantScore >= 0.94 ? bestVariantScore - 0.02 : bestVariantScore);

  return {
    score: round(score, 3),
    surfaceScore: round(surfaceScore, 3),
    variantScore: round(bestVariantScore, 3),
    editDistance,
    commonPrefix,
  };
}

function similarityVariants(value: string): string[] {
  const variants = new Set([value]);
  const suffixes = [
    "anje",
    "enje",
    "ski",
    "ska",
    "sko",
    "skih",
    "skog",
    "nyj",
    "naja",
    "noe",
    "nye",
    "ogo",
    "ego",
    "omu",
    "emu",
    "ymi",
    "imi",
    "ych",
    "ich",
    "ati",
    "iti",
    "eti",
    "ovati",
    "evati",
    "irovka",
    "irovku",
    "irovke",
    "irovki",
    "irovkoj",
    "irovat",
    "ovat",
    "evat",
    "ivši",
    "ost",
    "ostj",
    "ija",
    "ije",
    "ama",
    "ima",
    "anj",
    "enj",
    "yj",
    "ij",
    "oj",
    "aja",
    "ja",
    "je",
    "ti",
    "at",
    "jat",
    "it",
    "et",
    "yt",
    "ut",
    "an",
    "en",
    "ni",
    "na",
    "no",
    "ne",
    "om",
    "em",
    "og",
    "eg",
    "ih",
    "im",
    "ih",
    "ov",
    "ev",
    "a",
    "e",
    "i",
    "o",
    "u",
    "j",
    "t",
  ].sort((left, right) => right.length - left.length);

  for (const suffix of suffixes) {
    if (value.length - suffix.length >= 4 && value.endsWith(suffix)) {
      const stem = value.slice(0, -suffix.length);
      variants.add(stem);
      if (stem.endsWith("n") && stem.length >= 5) {
        variants.add(stem.slice(0, -1));
      }
    }
  }

  return [...variants];
}

function lightRussianStem(value: string): string {
  const latin = russianToLatin(normalizeRussian(value));
  return similarityVariants(latin).sort((a, b) => a.length - b.length)[0] ?? latin;
}

function candidateBlockKey(latin: string, length: number): string {
  return `${latin.slice(0, Math.min(2, latin.length))}:${length}`;
}

function compareCandidates(a: CandidateRecord, b: CandidateRecord): number {
  const statusRank = rankStatus(b.status) - rankStatus(a.status);
  if (statusRank !== 0) {
    return statusRank;
  }
  const dangerScoreRank = b.dangerScore - a.dangerScore;
  if (dangerScoreRank !== 0) {
    return dangerScoreRank;
  }
  const riskRank = rankRisk(b.risk) - rankRisk(a.risk);
  if (riskRank !== 0) {
    return riskRank;
  }
  return b.similarity.score - a.similarity.score || b.totalFrequency - a.totalFrequency;
}

function uniqueBySrKey(candidates: CandidateRecord[], report: Report): CandidateRecord[] {
  const selected = new Map<string, CandidateRecord>();

  for (const candidate of candidates) {
    const existing = selected.get(candidate.srKey);
    if (!existing) {
      selected.set(candidate.srKey, candidate);
      continue;
    }
    report.duplicateSrKeysDropped += 1;
    if (compareCandidates(candidate, existing) < 0) {
      selected.set(candidate.srKey, candidate);
    }
  }

  return [...selected.values()].sort(compareCandidates);
}

function rankStatus(status: CandidateRecord["status"]): number {
  if (status === "confirmed_dangerous") {
    return 3;
  }
  if (status === "suspected_dangerous") {
    return 2;
  }
  return 1;
}

function rankRisk(risk: CandidateRecord["risk"]): number {
  if (risk === "high") {
    return 3;
  }
  if (risk === "medium") {
    return 2;
  }
  return 1;
}

function ratioFromDistance(distance: number, length: number): number {
  if (length === 0) {
    return 1;
  }
  return Math.max(0, 1 - distance / length);
}

function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }

  const previous = Array.from({ length: b.length + 1 }, (_value, index) => index);
  const current = Array.from({ length: b.length + 1 }, () => 0);

  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    for (let j = 0; j < previous.length; j += 1) {
      previous[j] = current[j];
    }
  }

  return previous[b.length];
}

function countCommonPrefix(a: string, b: string): number {
  let count = 0;
  while (count < a.length && count < b.length && a[count] === b[count]) {
    count += 1;
  }
  return count;
}

function normalizeLatin(value: string | undefined): string {
  return normalizeSerbianLookup(value ?? "").replace(/[^a-zčćšžđ]/gu, "");
}

function normalizeSerbianLookup(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .normalize("NFC");
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    lemmaFrequency: "data/lemma-index/lemma-frequency.jsonl",
    srRuIndex: "data/dictionaries/sr-ru-lexicon.jsonl",
    ruLemmas: "data/dictionaries/ru-lemmas.jsonl",
    manual: "data/dictionaries/dangerous-words.manual.jsonl",
    safeManual: "data/dictionaries/dangerous-words.safe.manual.jsonl",
    outDir: "data/dictionaries",
    minSrFrequency: 10,
    minSimilarity: 0.84,
    minLength: 4,
    maxLength: 16,
    maxCandidatesPerLemma: 5,
    maxOutputCandidates: 50000,
    autoConfirmThreshold: 10,
    includeSafe: false,
    progressEvery: 250000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--lemma-frequency") {
      options.lemmaFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--sr-ru-index") {
      options.srRuIndex = requireValue(arg, next);
      index += 1;
    } else if (arg === "--ru-lemmas") {
      options.ruLemmas = requireValue(arg, next);
      index += 1;
    } else if (arg === "--manual") {
      options.manual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--safe-manual") {
      options.safeManual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--min-sr-frequency") {
      options.minSrFrequency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-similarity") {
      options.minSimilarity = parseRatio(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-length") {
      options.minLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-length") {
      options.maxLength = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-candidates-per-lemma") {
      options.maxCandidatesPerLemma = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-output-candidates") {
      options.maxOutputCandidates = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--auto-confirm-threshold") {
      options.autoConfirmThreshold = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--include-safe") {
      options.includeSafe = true;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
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
  node scripts/setup/build-dangerous-word-candidates.ts [options]

Options:
  --lemma-frequency <file>         Input data/lemma-index/lemma-frequency.jsonl.
  --sr-ru-index <file>             Input data/dictionaries/sr-ru-lexicon.jsonl.
  --ru-lemmas <file>               Input data/dictionaries/ru-lemmas.jsonl.
  --manual <file>                  Input manual dangerous words JSONL.
  --safe-manual <file>             Input manual safe false-positive JSONL.
  --out-dir <dir>                  Output directory. Default: data/dictionaries.
  --min-sr-frequency <n>           Minimum Serbian lemma frequency. Default: 10.
  --min-similarity <0..1>          Minimum similarity score. Default: 0.84.
  --min-length <n>                 Minimum normalized length. Default: 4.
  --max-length <n>                 Maximum normalized length. Default: 16.
  --max-candidates-per-lemma <n>   Candidate cap per Serbian lemma. Default: 5.
  --max-output-candidates <n>      Global output cap. Default: 50000.
  --auto-confirm-threshold <n>     Minimum auto danger score for confirmed output. Default: 10.
  --include-safe                   Include safe/shared-meaning audit records.
  --progress-every <n>             Log progress every n rows. Default: 250000.

Output:
  <out-dir>/dangerous-word-candidates.jsonl
  <out-dir>/dangerous-word-candidates-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`build-dangerous-word-candidates failed: ${message}`);
  process.exitCode = 1;
});
