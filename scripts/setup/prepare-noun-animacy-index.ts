import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  grammarForms: string;
  lemmas: string;
  dictionary: string;
  manual: string;
  outDir: string;
  progressEvery: number;
};

type Gender = "m" | "f" | "n" | "unknown";
type Animacy = "animate" | "inanimate" | "mixed" | "unknown";
type SignalValue = Exclude<Animacy, "unknown">;
type SourceName =
  | "manual"
  | "srwiktionary_declension"
  | "srwiktionary_definition"
  | "sr_ru_lexicon"
  | "suffix_rule";

type NounGrammar = {
  kind: "noun";
  gender: Gender;
  nominativePlural: string | null;
  cases: {
    gen: { sg: string | null; pl: string | null };
    acc: { sg: string | null; pl: string | null };
    dat: { sg: string | null; pl: string | null };
    loc: { sg: string | null; pl: string | null };
    ins: { sg: string | null; pl: string | null };
  };
};

type GrammarRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  pos: string;
  grammar: NounGrammar | { kind: string };
  source: {
    primary: string;
    evidence: string[];
  };
  confidence: number;
  missingFields: string[];
  warnings: string[];
};

type LemmaRecord = {
  key: string;
  lemma: string;
  latin: string;
  definitions?: string[];
  confidence?: {
    score: number;
    level: string;
  };
};

type DictionaryRecord = {
  key: string;
  lemmaLatin?: string;
  posGuesses?: string[];
  translationTokens?: string[];
  snippets?: string[];
  source?: string;
  sourceRefs?: string[];
  confidence?: {
    avgOcr?: number;
    maxOcr?: number;
    level?: string;
  };
  flags?: string[];
};

type DictionaryMatch = {
  record: DictionaryRecord;
  matchType: "exact";
};

type ManualAnimacyRecord = {
  key: string;
  animacy: Animacy;
  confidence?: number;
  evidence?: string[];
  notes?: string[];
};

type Signal = {
  source: SourceName;
  value: SignalValue;
  weight: number;
  evidence: string;
};

type NounAnimacyRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  gender: Gender;
  animacy: Animacy;
  confidence: number;
  source: {
    primary: SourceName | "none";
    evidence: string[];
  };
  signals: Signal[];
  warnings: string[];
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    grammarForms: string;
    lemmas: string;
    dictionary: string;
    manual: string;
  };
  grammarRowsRead: number;
  nounRowsRead: number;
  masculineNounRows: number;
  nonMasculineNounsSkipped: number;
  lemmaRowsRead: number;
  dictionaryRowsRead: number;
  dictionaryExactMatches: number;
  manualRowsRead: number;
  rowsWritten: number;
  animacyCounts: Record<Animacy, number>;
  sourceCounts: Record<NounAnimacyRecord["source"]["primary"], number>;
  signalCounts: Record<SourceName, number>;
  warningCounts: Record<string, number>;
  outputFiles: {
    nounAnimacyJsonl: string;
    reportJson: string;
  };
};

const ANIMATE_DEFINITION_RE = new RegExp(
  [
    "\\bosoba\\b",
    "\\bčovek\\b",
    "\\bcovek\\b",
    "\\blice\\b",
    "\\bdrug\\b",
    "\\bdrugar\\b",
    "\\bmuškarac\\b",
    "\\bmuskarac\\b",
    "\\bžena\\b",
    "\\bzena\\b",
    "\\bradnik\\b",
    "\\bučenik\\b",
    "\\bucenik\\b",
    "\\bstudent\\b",
    "\\bprofesor\\b",
    "\\blekar\\b",
    "\\bmajstor\\b",
    "\\bonaj koji\\b",
    "онај који",
    "особа",
    "човек",
    "лице",
    "друг",
    "другар",
    "жена",
    "радник",
    "ученик",
    "студент",
    "професор",
    "лекар",
    "мајстор",
    "животиња",
    "птица",
    "пас",
    "коњ",
    "риба",
  ].join("|"),
  "iu",
);

const INANIMATE_DEFINITION_RE = new RegExp(
  [
    "\\bpredmet\\b",
    "\\bstvar\\b",
    "\\bdeo\\b",
    "\\bkomad\\b",
    "\\bmesto\\b",
    "\\bprostor\\b",
    "\\buređaj\\b",
    "\\buredjaj\\b",
    "\\balat\\b",
    "\\bdokument\\b",
    "\\bugovor\\b",
    "\\bprojekat\\b",
    "\\bzadatak\\b",
    "\\bsastanak\\b",
    "\\bsto\\b",
    "ono što",
    "ono sto",
    "предмет",
    "ствар",
    "део",
    "комад",
    "место",
    "простор",
    "уређај",
    "алат",
    "документ",
    "уговор",
    "пројекат",
    "задатак",
    "састанак",
    "сто",
    "оно што",
  ].join("|"),
  "iu",
);

const ANIMATE_RU_TOKENS = new Set([
  "человек",
  "мужчина",
  "муж",
  "женщина",
  "лицо",
  "работник",
  "рабочий",
  "служащий",
  "начальник",
  "шеф",
  "коллега",
  "колега",
  "студент",
  "ученик",
  "профессор",
  "врач",
  "лекарь",
  "мастер",
  "деятель",
  "друг",
  "товарищ",
  "пес",
  "пёс",
  "собака",
  "конь",
  "вол",
  "птица",
  "рыба",
]);

const INANIMATE_RU_TOKENS = new Set([
  "задача",
  "задание",
  "проект",
  "договор",
  "контракт",
  "собрание",
  "встреча",
  "свидание",
  "стол",
  "предмет",
  "вещь",
  "документ",
  "урок",
  "дом",
  "город",
  "работа",
  "дело",
  "место",
  "пространство",
  "инструмент",
  "устройство",
  "мебель",
]);

const ANIMATE_SUFFIXES = ["nik", "telj", "džija", "dzija", "ar", "ac", "ist", "or"];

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
      grammarForms: options.grammarForms,
      lemmas: options.lemmas,
      dictionary: options.dictionary,
      manual: options.manual,
    },
    grammarRowsRead: 0,
    nounRowsRead: 0,
    masculineNounRows: 0,
    nonMasculineNounsSkipped: 0,
    lemmaRowsRead: 0,
    dictionaryRowsRead: 0,
    dictionaryExactMatches: 0,
    manualRowsRead: 0,
    rowsWritten: 0,
    animacyCounts: {
      animate: 0,
      inanimate: 0,
      mixed: 0,
      unknown: 0,
    },
    sourceCounts: {
      manual: 0,
      srwiktionary_declension: 0,
      srwiktionary_definition: 0,
      sr_ru_lexicon: 0,
      suffix_rule: 0,
      none: 0,
    },
    signalCounts: {
      manual: 0,
      srwiktionary_declension: 0,
      srwiktionary_definition: 0,
      sr_ru_lexicon: 0,
      suffix_rule: 0,
    },
    warningCounts: {},
    outputFiles: {
      nounAnimacyJsonl: join(options.outDir, "noun-animacy.jsonl"),
      reportJson: join(options.outDir, "noun-animacy-report.json"),
    },
  };

  const lemmasByKey = await loadLemmas(options.lemmas, report);
  const dictionaryByNormalizedLatin = await loadDictionary(options.dictionary, report);
  const manualByKey = await loadManual(options.manual, report);

  const out = createWriteStream(report.outputFiles.nounAnimacyJsonl, { encoding: "utf8" });

  try {
    for await (const line of readLines(options.grammarForms)) {
      if (!line.trim()) {
        continue;
      }

      report.grammarRowsRead += 1;
      if (report.grammarRowsRead % options.progressEvery === 0) {
        console.error(`grammar rows=${report.grammarRowsRead} animacy_rows=${report.rowsWritten}`);
      }

      const grammarRecord = JSON.parse(line) as GrammarRecord;
      if (grammarRecord.pos !== "noun" || grammarRecord.grammar.kind !== "noun") {
        continue;
      }

      const nounGrammarRecord = grammarRecord as GrammarRecord & { grammar: NounGrammar };
      report.nounRowsRead += 1;
      if (nounGrammarRecord.grammar.gender !== "m") {
        report.nonMasculineNounsSkipped += 1;
        continue;
      }

      report.masculineNounRows += 1;
      const record = buildRecord(nounGrammarRecord, {
        lemma: lemmasByKey.get(nounGrammarRecord.key),
        dictionary: dictionaryByNormalizedLatin.get(normalizeSerbianWord(nounGrammarRecord.latin || nounGrammarRecord.normalizedLemma)),
        manual: manualByKey.get(nounGrammarRecord.key),
      });

      report.rowsWritten += 1;
      report.animacyCounts[record.animacy] += 1;
      report.sourceCounts[record.source.primary] += 1;
      for (const signal of record.signals) {
        report.signalCounts[signal.source] += 1;
      }
      for (const warning of record.warnings) {
        report.warningCounts[warning] = (report.warningCounts[warning] ?? 0) + 1;
      }
      await writeJsonLine(out, record);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `wrote ${report.rowsWritten} noun animacy rows to ${report.outputFiles.nounAnimacyJsonl}; ` +
      `animate=${report.animacyCounts.animate} inanimate=${report.animacyCounts.inanimate} ` +
      `mixed=${report.animacyCounts.mixed} unknown=${report.animacyCounts.unknown}`,
  );
}

function buildRecord(
  grammarRecord: GrammarRecord & { grammar: NounGrammar },
  sources: {
    lemma?: LemmaRecord;
    dictionary?: DictionaryMatch[];
    manual?: ManualAnimacyRecord;
  },
): NounAnimacyRecord {
  const warnings: string[] = [];
  const signals: Signal[] = [];

  if (sources.manual) {
    const animacy = sources.manual.animacy;
    const confidence = sources.manual.confidence ?? 1;
    const record: NounAnimacyRecord = {
      key: grammarRecord.key,
      lemma: grammarRecord.lemma,
      cyrillic: grammarRecord.cyrillic,
      latin: grammarRecord.latin,
      normalizedLemma: grammarRecord.normalizedLemma,
      gender: grammarRecord.grammar.gender,
      animacy,
      confidence: round(confidence),
      source: {
        primary: "manual",
        evidence: sources.manual.evidence ?? ["noun-animacy.manual.jsonl"],
      },
      signals: animacy === "animate" || animacy === "inanimate" || animacy === "mixed"
        ? [{
            source: "manual",
            value: animacy === "mixed" ? "animate" : animacy,
            weight: 1,
            evidence: (sources.manual.evidence ?? sources.manual.notes ?? ["manual override"])[0],
          }]
        : [],
      warnings: sources.manual.notes ?? [],
    };
    return record;
  }

  const declensionSignal = inferFromDeclension(grammarRecord);
  if (declensionSignal) {
    signals.push(declensionSignal);
  }

  const definitionSignal = inferFromDefinitions(sources.lemma);
  if (definitionSignal) {
    signals.push(definitionSignal);
  }

  for (const dictionaryRecord of sources.dictionary ?? []) {
    const dictionarySignal = inferFromDictionary(dictionaryRecord);
    if (dictionarySignal) {
      signals.push(dictionarySignal);
    }
  }

  const suffixSignal = inferFromSuffix(grammarRecord.normalizedLemma);
  if (suffixSignal) {
    signals.push(suffixSignal);
  }

  const decision = decideAnimacy(signals, warnings);
  return {
    key: grammarRecord.key,
    lemma: grammarRecord.lemma,
    cyrillic: grammarRecord.cyrillic,
    latin: grammarRecord.latin,
    normalizedLemma: grammarRecord.normalizedLemma,
    gender: grammarRecord.grammar.gender,
    animacy: decision.animacy,
    confidence: decision.confidence,
    source: {
      primary: decision.primary,
      evidence: signals
        .filter((signal) => signal.value === decision.signalValue)
        .sort((left, right) => right.weight - left.weight)
        .slice(0, 4)
        .map((signal) => `${signal.source}:${signal.evidence}`),
    },
    signals: signals.sort((left, right) => right.weight - left.weight),
    warnings,
  };
}

function inferFromDeclension(record: GrammarRecord & { grammar: NounGrammar }): Signal | null {
  if (record.source.primary !== "srwiktionary_declension") {
    return null;
  }

  const accSg = normalizeSerbianWord(record.grammar.cases.acc.sg ?? "");
  const genSg = normalizeSerbianWord(record.grammar.cases.gen.sg ?? "");
  const lemma = normalizeSerbianWord(record.latin || record.normalizedLemma);

  if (!accSg || !lemma) {
    return null;
  }

  if (genSg && accSg === genSg && accSg !== lemma) {
    return {
      source: "srwiktionary_declension",
      value: "animate",
      weight: 0.95,
      evidence: `acc.sg=${record.grammar.cases.acc.sg}; gen.sg=${record.grammar.cases.gen.sg}`,
    };
  }

  if (accSg === lemma) {
    return {
      source: "srwiktionary_declension",
      value: "inanimate",
      weight: 0.95,
      evidence: `acc.sg=${record.grammar.cases.acc.sg}; lemma=${record.latin}`,
    };
  }

  return null;
}

function inferFromDefinitions(lemma: LemmaRecord | undefined): Signal | null {
  const definitions = lemma?.definitions ?? [];
  if (definitions.length === 0) {
    return null;
  }

  const joined = definitions.join(" | ");
  const animate = ANIMATE_DEFINITION_RE.test(joined);
  const inanimate = INANIMATE_DEFINITION_RE.test(joined);

  if (animate && !inanimate) {
    return {
      source: "srwiktionary_definition",
      value: "animate",
      weight: 0.82,
      evidence: truncate(joined, 140),
    };
  }

  if (inanimate && !animate) {
    return {
      source: "srwiktionary_definition",
      value: "inanimate",
      weight: 0.82,
      evidence: truncate(joined, 140),
    };
  }

  if (animate && inanimate) {
    return {
      source: "srwiktionary_definition",
      value: "mixed",
      weight: 0.45,
      evidence: truncate(joined, 140),
    };
  }

  return null;
}

function inferFromDictionary(match: DictionaryMatch): Signal | null {
  const record = match.record;
  const translationTokens = (record.translationTokens ?? [])
    .map((token) => normalizeRussianToken(token))
    .filter(Boolean);
  const snippetTokens = extractRussianTokensFromText((record.snippets ?? []).join(" | "));
  const tokens = unique([...translationTokens, ...snippetTokens]);
  const animateHits = tokens.filter((token) => ANIMATE_RU_TOKENS.has(token));
  const inanimateHits = tokens.filter((token) => INANIMATE_RU_TOKENS.has(token));

  if (animateHits.length === 0 && inanimateHits.length === 0) {
    return null;
  }

  const confidenceFactor = dictionaryConfidenceFactor(match);
  const matchEvidence = record.source ? `source=${record.source};` : "";
  if (animateHits.length > 0 && inanimateHits.length === 0) {
    return {
      source: "sr_ru_lexicon",
      value: "animate",
      weight: round(0.86 * confidenceFactor),
      evidence: `${matchEvidence}ru=${animateHits.slice(0, 5).join(",")}`,
    };
  }
  if (inanimateHits.length > 0 && animateHits.length === 0) {
    return {
      source: "sr_ru_lexicon",
      value: "inanimate",
      weight: round(0.86 * confidenceFactor),
      evidence: `${matchEvidence}ru=${inanimateHits.slice(0, 5).join(",")}`,
    };
  }

  return {
    source: "sr_ru_lexicon",
    value: "mixed",
    weight: round(0.35 * confidenceFactor),
    evidence: `${matchEvidence}ru animate=${animateHits.slice(0, 3).join(",")} inanimate=${inanimateHits.slice(0, 3).join(",")}`,
  };
}

function inferFromSuffix(normalizedLemma: string): Signal | null {
  if (!ANIMATE_SUFFIXES.some((suffix) => normalizedLemma.endsWith(suffix))) {
    return null;
  }

  return {
    source: "suffix_rule",
    value: "animate",
    weight: 0.35,
    evidence: `animate-looking suffix in ${normalizedLemma}`,
  };
}

function decideAnimacy(
  signals: Signal[],
  warnings: string[],
): {
  animacy: Animacy;
  confidence: number;
  primary: NounAnimacyRecord["source"]["primary"];
  signalValue: SignalValue | null;
} {
  if (signals.length === 0) {
    warnings.push("animacy_not_detected");
    return {
      animacy: "unknown",
      confidence: 0,
      primary: "none",
      signalValue: null,
    };
  }

  const animateWeight = signals
    .filter((signal) => signal.value === "animate")
    .reduce((sum, signal) => sum + signal.weight, 0);
  const inanimateWeight = signals
    .filter((signal) => signal.value === "inanimate")
    .reduce((sum, signal) => sum + signal.weight, 0);
  const mixedWeight = signals
    .filter((signal) => signal.value === "mixed")
    .reduce((sum, signal) => sum + signal.weight, 0);

  if (animateWeight > 0.55 && inanimateWeight > 0.55) {
    warnings.push("conflicting_animacy_signals");
    return {
      animacy: "mixed",
      confidence: round(Math.max(mixedWeight, Math.min(animateWeight, inanimateWeight))),
      primary: topSignal(signals).source,
      signalValue: topSignal(signals).value,
    };
  }

  if (mixedWeight > 0.4 && Math.max(animateWeight, inanimateWeight) < 0.9) {
    warnings.push("mixed_animacy_signal_without_strong_tiebreaker");
    return {
      animacy: "mixed",
      confidence: round(mixedWeight),
      primary: topSignal(signals).source,
      signalValue: topSignal(signals).value,
    };
  }

  if (mixedWeight > 0.4) {
    warnings.push("mixed_animacy_signal_ignored_due_to_strong_tiebreaker");
  }

  const winnerValue: SignalValue = animateWeight >= inanimateWeight ? "animate" : "inanimate";
  const winnerWeight = Math.max(animateWeight, inanimateWeight);
  const loserWeight = Math.min(animateWeight, inanimateWeight);
  const winnerSignals = signals.filter((signal) => signal.value === winnerValue);

  if (winnerWeight === 0 || winnerSignals.length === 0) {
    warnings.push("animacy_has_only_weak_mixed_signals");
    return {
      animacy: "unknown",
      confidence: round(mixedWeight),
      primary: topSignal(signals).source,
      signalValue: topSignal(signals).value,
    };
  }

  const primarySignal = topSignal(winnerSignals);

  if (winnerWeight < 0.75) {
    warnings.push("animacy_confidence_below_runtime_threshold");
    return {
      animacy: "unknown",
      confidence: round(Math.max(0, winnerWeight - loserWeight)),
      primary: primarySignal.source,
      signalValue: winnerValue,
    };
  }

  return {
    animacy: winnerValue,
    confidence: round(Math.min(1, winnerWeight - loserWeight * 0.35)),
    primary: primarySignal.source,
    signalValue: winnerValue,
  };
}

async function loadLemmas(file: string, report: Report): Promise<Map<string, LemmaRecord>> {
  const records = new Map<string, LemmaRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as LemmaRecord;
    records.set(record.key, record);
    report.lemmaRowsRead += 1;
  }

  return records;
}

async function loadDictionary(file: string, report: Report): Promise<Map<string, DictionaryMatch[]>> {
  const records = new Map<string, DictionaryMatch[]>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as DictionaryRecord;
    report.dictionaryRowsRead += 1;
    const keys = unique([
      normalizeSerbianWord(record.key),
      normalizeSerbianWord(record.lemmaLatin ?? ""),
    ]).filter(Boolean);
    for (const key of keys) {
      addDictionaryMatch(records, key, { record, matchType: "exact" });
      report.dictionaryExactMatches += 1;
    }
  }

  return records;
}

function addDictionaryMatch(
  records: Map<string, DictionaryMatch[]>,
  key: string,
  match: DictionaryMatch,
): void {
  const bucket = records.get(key) ?? [];
  const duplicate = bucket.some((existing) =>
    existing.record === match.record &&
    existing.matchType === match.matchType
  );
  if (!duplicate) {
    bucket.push(match);
    records.set(key, bucket);
  }
}

async function loadManual(file: string, report: Report): Promise<Map<string, ManualAnimacyRecord>> {
  const records = new Map<string, ManualAnimacyRecord>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualAnimacyRecord;
      records.set(record.key, record);
      report.manualRowsRead += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return records;
}

function topSignal(signals: Signal[]): Signal {
  return signals.reduce((best, current) => (current.weight > best.weight ? current : best), signals[0]);
}

function normalizeSerbianWordWithOcrFixes(value: string | undefined): string {
  return normalizeSerbianWord((value ?? "").replace(/[ёѐ]/giu, "e"));
}

function normalizeSerbianWord(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .replace(/[^a-zčćšžđ\s-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
}

function normalizeRussianToken(value: string): string {
  return value
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е")
    .replace(/[^а-я-]/gu, "")
    .trim();
}

function extractRussianTokensFromText(value: string): string[] {
  const normalized = value.toLocaleLowerCase("ru").replace(/ё/gu, "е");
  return unique([...normalized.matchAll(/[а-я]+(?:-[а-я]+)?/gu)]
    .map((match) => normalizeRussianToken(match[0]))
    .filter(Boolean));
}

function dictionaryConfidenceFactor(match: DictionaryMatch): number {
  const record = match.record;
  const numericConfidence = record.confidence?.maxOcr ?? record.confidence?.avgOcr;
  if (typeof numericConfidence === "number") {
    return Math.min(1, Math.max(0.5, numericConfidence / 100));
  }
  if (record.confidence?.level === "high") {
    return 0.95;
  }
  if (record.confidence?.level === "low") {
    return 0.65;
  }
  return 0.8;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function truncate(value: string, maxLength: number): string {
  const normalized = normalizeWhitespace(value);
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    grammarForms: "data/grammar-index/grammar-forms.jsonl",
    lemmas: "data/wiktionary-sr/lemmas.merged.jsonl",
    dictionary: "data/dictionaries/sr-ru-lexicon.jsonl",
    manual: "data/grammar-index/noun-animacy.manual.jsonl",
    outDir: "data/grammar-index",
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--grammar-forms") {
      options.grammarForms = requireValue(arg, next);
      index += 1;
    } else if (arg === "--lemmas") {
      options.lemmas = requireValue(arg, next);
      index += 1;
    } else if (arg === "--dictionary") {
      options.dictionary = requireValue(arg, next);
      index += 1;
    } else if (arg === "--manual") {
      options.manual = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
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
  node scripts/setup/prepare-noun-animacy-index.ts [options]

Options:
  --grammar-forms <file>   Input grammar forms. Default: data/grammar-index/grammar-forms.jsonl.
  --lemmas <file>          Input merged Serbian Wiktionary lemmas. Default: data/wiktionary-sr/lemmas.merged.jsonl.
  --dictionary <file>      Input Serbian-Russian lexical index. Default: data/dictionaries/sr-ru-lexicon.jsonl.
  --manual <file>          Manual animacy overrides JSONL. Default: data/grammar-index/noun-animacy.manual.jsonl.
  --out-dir <dir>          Output directory. Default: data/grammar-index.
  --progress-every <n>     Log progress every n grammar rows. Default: 50000.

Output:
  <out-dir>/noun-animacy.jsonl
  <out-dir>/noun-animacy-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-noun-animacy-index failed: ${message}`);
  process.exitCode = 1;
});
