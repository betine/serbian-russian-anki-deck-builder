import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  formsFrequency: string;
  lemmas: string;
  aliases: string;
  outDir: string;
  maxForms?: number;
  minFormFrequency: number;
  maxCandidatesPerForm: number;
  maxFormsPerLemma: number;
  maxUnlinkedForms: number;
  useRules: boolean;
  progressEvery: number;
};

type LemmaRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  posCandidates: string[];
  aliases?: string[];
  forms?: Record<string, unknown>;
  confidence?: {
    score: number;
    level: "high" | "medium" | "low";
    reasons: string[];
  };
  warnings?: string[];
};

type AliasRecord = {
  alias: string;
  key: string;
};

type CorpusFormRecord = {
  form: string;
  totalFrequency: number;
  script: "cyrillic" | "latin" | "mixed" | "unknown";
  corpora: Record<string, number>;
  variants: Array<{ form: string; frequency: number }>;
};

type LemmaInfo = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  posCandidates: string[];
  confidenceScore: number;
  confidenceLevel: string;
  warnings: string[];
};

type Evidence = {
  matchType: "alias" | "declension" | "rule";
  source: string;
  rule?: string;
  slot?: string;
  confidence: number;
};

type Candidate = {
  lemmaKey: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  posCandidates: string[];
  matchType: Evidence["matchType"];
  rule?: string;
  slot?: string;
  source: string;
  confidence: number;
};

type RuleSuggestion = {
  normalizedLemma: string;
  rule: string;
  posHint: string;
  confidence: number;
};

type FormLinkRecord = {
  form: string;
  normalizedForm: string;
  totalFrequency: number;
  script: CorpusFormRecord["script"];
  corpora: Record<string, number>;
  variants: CorpusFormRecord["variants"];
  status: "linked" | "ambiguous";
  primary: Candidate;
  candidates: Candidate[];
};

type LemmaFrequencyStats = {
  lemma: LemmaInfo;
  totalFrequency: number;
  formsCount: number;
  ambiguousFormsCount: number;
  ambiguousFrequency: number;
  corpora: Record<string, number>;
  matchTypeCounts: Record<string, number>;
  topForms: Array<{
    form: string;
    totalFrequency: number;
    status: FormLinkRecord["status"];
    matchType: Candidate["matchType"];
    rule?: string;
    confidence: number;
  }>;
};

type Report = {
  formsFrequency: string;
  lemmas: string;
  aliases: string;
  outDir: string;
  startedAt: string;
  finishedAt?: string;
  options: {
    maxForms?: number;
    minFormFrequency: number;
    maxCandidatesPerForm: number;
    maxFormsPerLemma: number;
    maxUnlinkedForms: number;
    useRules: boolean;
  };
  lemmasRead: number;
  aliasesRead: number;
  aliasIndexKeys: number;
  explicitFormIndexKeys: number;
  formsRead: number;
  formsConsidered: number;
  linkedForms: number;
  ambiguousForms: number;
  unlinkedForms: number;
  writtenLemmaFrequencies: number;
  matchTypeCounts: Record<string, number>;
  posCounts: Record<string, number>;
  outputFiles: {
    formToLemmaJsonl: string;
    lemmaFrequencyJsonl: string;
    unlinkedFormsTopJsonl: string;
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
    formsFrequency: options.formsFrequency,
    lemmas: options.lemmas,
    aliases: options.aliases,
    outDir: options.outDir,
    startedAt: new Date().toISOString(),
    options: {
      maxForms: options.maxForms,
      minFormFrequency: options.minFormFrequency,
      maxCandidatesPerForm: options.maxCandidatesPerForm,
      maxFormsPerLemma: options.maxFormsPerLemma,
      maxUnlinkedForms: options.maxUnlinkedForms,
      useRules: options.useRules,
    },
    lemmasRead: 0,
    aliasesRead: 0,
    aliasIndexKeys: 0,
    explicitFormIndexKeys: 0,
    formsRead: 0,
    formsConsidered: 0,
    linkedForms: 0,
    ambiguousForms: 0,
    unlinkedForms: 0,
    writtenLemmaFrequencies: 0,
    matchTypeCounts: {},
    posCounts: {},
    outputFiles: {
      formToLemmaJsonl: join(options.outDir, "form-to-lemma.jsonl"),
      lemmaFrequencyJsonl: join(options.outDir, "lemma-frequency.jsonl"),
      unlinkedFormsTopJsonl: join(options.outDir, "unlinked-forms-top.jsonl"),
      reportJson: join(options.outDir, "lemma-link-report.json"),
    },
  };

  const lemmasByKey = new Map<string, LemmaInfo>();
  const aliasIndex = new Map<string, Candidate[]>();
  const explicitFormIndex = new Map<string, Candidate[]>();

  await loadLemmas(options, lemmasByKey, aliasIndex, explicitFormIndex, report);
  await loadAliases(options, lemmasByKey, aliasIndex, report);

  report.aliasIndexKeys = aliasIndex.size;
  report.explicitFormIndexKeys = explicitFormIndex.size;
  console.error(
    `lemmas=${report.lemmasRead} aliases=${report.aliasesRead} alias_keys=${aliasIndex.size} explicit_form_keys=${explicitFormIndex.size}`,
  );

  const formOut = createWriteStream(report.outputFiles.formToLemmaJsonl, { encoding: "utf8" });
  const lemmaStats = new Map<string, LemmaFrequencyStats>();
  const unlinkedForms: CorpusFormRecord[] = [];

  try {
    for await (const line of readLines(options.formsFrequency)) {
      if (!line.trim()) {
        continue;
      }

      if (options.maxForms !== undefined && report.formsRead >= options.maxForms) {
        break;
      }

      report.formsRead += 1;
      const formRecord = JSON.parse(line) as CorpusFormRecord;
      if (formRecord.totalFrequency < options.minFormFrequency) {
        continue;
      }

      report.formsConsidered += 1;
      const linked = linkForm(formRecord, aliasIndex, explicitFormIndex, options);
      if (!linked) {
        report.unlinkedForms += 1;
        collectUnlinkedForm(unlinkedForms, formRecord, options.maxUnlinkedForms);
      } else {
        await writeJsonLine(formOut, linked);
        aggregateLemmaFrequency(lemmaStats, linked, lemmasByKey, options);
        report.linkedForms += 1;
        if (linked.status === "ambiguous") {
          report.ambiguousForms += 1;
        }
        report.matchTypeCounts[linked.primary.matchType] = (report.matchTypeCounts[linked.primary.matchType] ?? 0) + 1;
        for (const pos of linked.primary.posCandidates) {
          report.posCounts[pos] = (report.posCounts[pos] ?? 0) + 1;
        }
      }

      if (options.progressEvery > 0 && report.formsRead % options.progressEvery === 0) {
        console.error(
          `forms=${report.formsRead} linked=${report.linkedForms} ambiguous=${report.ambiguousForms} unlinked=${report.unlinkedForms}`,
        );
      }
    }
  } finally {
    formOut.end();
    await once(formOut, "finish");
  }

  report.writtenLemmaFrequencies = await writeLemmaFrequency(report.outputFiles.lemmaFrequencyJsonl, lemmaStats);
  await writeUnlinkedForms(report.outputFiles.unlinkedFormsTopJsonl, unlinkedForms);
  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(
    `wrote linked_forms=${report.linkedForms} lemma_frequencies=${report.writtenLemmaFrequencies} unlinked=${report.unlinkedForms}`,
  );
}

async function loadLemmas(
  options: Options,
  lemmasByKey: Map<string, LemmaInfo>,
  aliasIndex: Map<string, Candidate[]>,
  explicitFormIndex: Map<string, Candidate[]>,
  report: Report,
): Promise<void> {
  for await (const line of readLines(options.lemmas)) {
    if (!line.trim()) {
      continue;
    }

    const record = JSON.parse(line) as LemmaRecord;
    report.lemmasRead += 1;

    if (!isUsefulLemma(record)) {
      continue;
    }

    const lemma: LemmaInfo = {
      key: record.key,
      lemma: record.lemma,
      cyrillic: record.cyrillic,
      latin: record.latin,
      normalizedLemma: normalizeLookup(record.latin || record.lemma || record.cyrillic),
      posCandidates: record.posCandidates ?? [],
      confidenceScore: record.confidence?.score ?? 50,
      confidenceLevel: record.confidence?.level ?? "unknown",
      warnings: record.warnings ?? [],
    };

    lemmasByKey.set(lemma.key, lemma);

    for (const alias of [record.lemma, record.latin, record.cyrillic, ...(record.aliases ?? [])]) {
      addIndexedCandidate(aliasIndex, normalizeLookup(alias), lemma, {
        matchType: "alias",
        source: "lemmas.merged",
        confidence: scoreEvidence(100, lemma),
      });
    }

    for (const { value, slot } of extractDeclensionForms(record.forms?.declension)) {
      addIndexedCandidate(explicitFormIndex, normalizeLookup(value), lemma, {
        matchType: "declension",
        source: "wiktionary_declension",
        slot,
        confidence: scoreEvidence(96, lemma),
      });
    }
  }
}

async function loadAliases(
  options: Options,
  lemmasByKey: Map<string, LemmaInfo>,
  aliasIndex: Map<string, Candidate[]>,
  report: Report,
): Promise<void> {
  for await (const line of readLines(options.aliases)) {
    if (!line.trim()) {
      continue;
    }

    const record = JSON.parse(line) as AliasRecord;
    report.aliasesRead += 1;
    const lemma = lemmasByKey.get(record.key);
    if (!lemma) {
      continue;
    }

    addIndexedCandidate(aliasIndex, normalizeLookup(record.alias), lemma, {
      matchType: "alias",
      source: "lemma-aliases",
      confidence: scoreEvidence(100, lemma),
    });
  }
}

function linkForm(
  formRecord: CorpusFormRecord,
  aliasIndex: Map<string, Candidate[]>,
  explicitFormIndex: Map<string, Candidate[]>,
  options: Options,
): FormLinkRecord | null {
  const normalizedForm = normalizeLookup(formRecord.form);
  if (!normalizedForm) {
    return null;
  }

  const candidates = new Map<string, Candidate>();
  addCandidates(candidates, explicitFormIndex.get(normalizedForm));
  addCandidates(candidates, aliasIndex.get(normalizedForm));

  if (options.useRules) {
    for (const suggestion of generateRuleSuggestions(normalizedForm)) {
      const generatedCandidates = aliasIndex.get(suggestion.normalizedLemma) ?? [];
      for (const candidate of generatedCandidates) {
        if (!candidate.posCandidates.includes(suggestion.posHint)) {
          continue;
        }

        addCandidates(candidates, [
          {
            ...candidate,
            matchType: "rule",
            rule: suggestion.rule,
            source: "serbian_heuristic",
            confidence: Math.min(candidate.confidence, suggestion.confidence),
          },
        ]);
      }
    }
  }

  const sorted = [...candidates.values()]
    .sort(compareCandidates)
    .slice(0, options.maxCandidatesPerForm);

  if (sorted.length === 0) {
    return null;
  }

  const primary = sorted[0];
  const second = sorted[1];
  const status = second && primary.confidence - second.confidence < 8 ? "ambiguous" : "linked";

  return {
    form: formRecord.form,
    normalizedForm,
    totalFrequency: formRecord.totalFrequency,
    script: formRecord.script,
    corpora: formRecord.corpora,
    variants: formRecord.variants,
    status,
    primary,
    candidates: sorted,
  };
}

function generateRuleSuggestions(form: string): RuleSuggestion[] {
  const suggestions: RuleSuggestion[] = [];
  const add = (normalizedLemma: string, rule: string, posHint: string, confidence: number): void => {
    if (!normalizedLemma || normalizedLemma === form || normalizedLemma.length < 2) {
      return;
    }
    suggestions.push({ normalizedLemma, rule, posHint, confidence });
  };

  addNounSuggestions(form, add);
  addVerbSuggestions(form, add);
  addAdjectiveSuggestions(form, add);

  return uniqueRuleSuggestions(suggestions);
}

function addNounSuggestions(
  form: string,
  add: (normalizedLemma: string, rule: string, posHint: string, confidence: number) => void,
): void {
  const feminineA: Array<[string, string, number]> = [
    ["ama", "a", 78],
    ["om", "a", 75],
    ["e", "a", 70],
    ["i", "a", 70],
    ["u", "a", 72],
  ];

  for (const [ending, replacement, confidence] of feminineA) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}${replacement}`, `noun_f_${ending}_to_a`, "noun", confidence);
    }
  }

  const consonantEndings: Array<[string, number]> = [
    ["ovima", 78],
    ["evima", 78],
    ["ima", 75],
    ["ovi", 74],
    ["evi", 74],
    ["ova", 72],
    ["eva", 72],
    ["om", 70],
    ["em", 68],
    ["a", 66],
    ["u", 66],
    ["e", 62],
    ["i", 62],
  ];

  for (const [ending, confidence] of consonantEndings) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(form.slice(0, -ending.length), `noun_consonant_drop_${ending}`, "noun", confidence);
    }
  }

  const mobileAEndings: Array<[string, number]> = [
    ["ima", 75],
    ["om", 76],
    ["em", 72],
    ["i", 62],
    ["e", 62],
    ["u", 74],
    ["a", 76],
  ];

  for (const [ending, confidence] of mobileAEndings) {
    if (form.endsWith(ending) && form.length > ending.length + 2) {
      const lemma = insertMobileABeforeFinalConsonant(form.slice(0, -ending.length));
      if (lemma && isLikelyMobileALemma(lemma)) {
        add(lemma, `noun_mobile_a_${ending}`, "noun", confidence);
      }
    }
  }

  const kPalatalPlural: Array<[string, string, number]> = [
    ["cima", "k", 82],
    ["ci", "k", 76],
  ];

  for (const [ending, replacement, confidence] of kPalatalPlural) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      const normalizedLemma = `${form.slice(0, -ending.length)}${replacement}`;
      if (isLikelyKPalatalPluralLemma(normalizedLemma)) {
        add(normalizedLemma, `noun_palatal_k_${ending}_to_k`, "noun", confidence);
      }
    }
  }

  const neuterO: Array<[string, string, number]> = [
    ["ima", "o", 68],
    ["om", "o", 66],
    ["a", "o", 62],
    ["u", "o", 62],
  ];

  for (const [ending, replacement, confidence] of neuterO) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}${replacement}`, `noun_neuter_${ending}_to_o`, "noun", confidence);
    }
  }

  const aoAlternations: Array<[string, string, number]> = [
    ["lom", "ao", 78],
    ["lu", "ao", 76],
    ["la", "ao", 74],
    ["lom", "o", 68],
    ["lu", "o", 66],
    ["la", "o", 64],
  ];

  for (const [ending, replacement, confidence] of aoAlternations) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}${replacement}`, `noun_l_alternation_${ending}_to_${replacement}`, "noun", confidence);
    }
  }
}

function insertMobileABeforeFinalConsonant(stem: string): string | null {
  const chars = [...stem];
  if (chars.length < 3) {
    return null;
  }

  const last = chars.at(-1);
  const previous = chars.at(-2);
  if (!last || !previous || !isSerbianLatinConsonant(last) || !isSerbianLatinConsonant(previous)) {
    return null;
  }

  return `${chars.slice(0, -1).join("")}a${last}`;
}

function isSerbianLatinConsonant(char: string): boolean {
  return /^[bcčćdđfghjklmnprsštvzž]$/u.test(char);
}

function isLikelyMobileALemma(normalizedLemma: string): boolean {
  return ["ak", "ac", "ar", "at", "am", "as"].some((ending) => normalizedLemma.endsWith(ending));
}

function isLikelyKPalatalPluralLemma(normalizedLemma: string): boolean {
  if (normalizedLemma.length < 5) {
    return false;
  }

  return ["nik", "lik", "njak", "čak", "ćak", "džak", "đak", "jak"].some((ending) =>
    normalizedLemma.endsWith(ending),
  );
}

function addVerbSuggestions(
  form: string,
  add: (normalizedLemma: string, rule: string, posHint: string, confidence: number) => void,
): void {
  const itiPresent: Array<[string, number]> = [
    ["imo", 78],
    ["ite", 78],
    ["iš", 78],
    ["im", 78],
    ["e", 72],
    ["i", 74],
  ];

  for (const [ending, confidence] of itiPresent) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      const stem = form.slice(0, -ending.length);
      add(`${stem}iti`, `verb_present_${ending}_to_iti`, "verb", confidence);
      add(`${stem}eti`, `verb_present_${ending}_to_eti`, "verb", confidence - 8);
    }
  }

  const atiPresent: Array<[string, number]> = [
    ["amo", 78],
    ["ate", 78],
    ["aju", 76],
    ["aš", 78],
    ["am", 78],
    ["a", 70],
  ];

  for (const [ending, confidence] of atiPresent) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}ati`, `verb_present_${ending}_to_ati`, "verb", confidence);
    }
  }

  const etiPresent: Array<[string, number]> = [
    ["emo", 72],
    ["ete", 72],
    ["eš", 72],
    ["em", 72],
    ["u", 64],
  ];

  for (const [ending, confidence] of etiPresent) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}eti`, `verb_present_${ending}_to_eti`, "verb", confidence);
    }
  }

  const itiPast: Array<[string, number]> = [
    ["ila", 76],
    ["ilo", 76],
    ["ili", 76],
    ["ile", 76],
    ["io", 76],
  ];

  for (const [ending, confidence] of itiPast) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}iti`, `verb_past_${ending}_to_iti`, "verb", confidence);
    }
  }

  const atiPast: Array<[string, number]> = [
    ["ala", 74],
    ["alo", 74],
    ["ali", 74],
    ["ale", 74],
    ["ao", 74],
  ];

  for (const [ending, confidence] of atiPast) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}ati`, `verb_past_${ending}_to_ati`, "verb", confidence);
    }
  }

  const etiPast: Array<[string, number]> = [
    ["ela", 70],
    ["elo", 70],
    ["eli", 70],
    ["ele", 70],
    ["eo", 70],
  ];

  for (const [ending, confidence] of etiPast) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      add(`${form.slice(0, -ending.length)}eti`, `verb_past_${ending}_to_eti`, "verb", confidence);
    }
  }
}

function addAdjectiveSuggestions(
  form: string,
  add: (normalizedLemma: string, rule: string, posHint: string, confidence: number) => void,
): void {
  const endings: Array<[string, number]> = [
    ["ima", 66],
    ["og", 65],
    ["eg", 65],
    ["im", 64],
    ["om", 64],
    ["ih", 64],
    ["u", 60],
    ["a", 62],
    ["o", 62],
    ["e", 60],
    ["i", 60],
  ];

  for (const [ending, confidence] of endings) {
    if (form.endsWith(ending) && form.length > ending.length + 1) {
      const stem = form.slice(0, -ending.length);
      add(stem, `adjective_drop_${ending}`, "adjective", confidence);
      add(`${stem}i`, `adjective_${ending}_to_i`, "adjective", confidence - 3);
    }
  }

  const special: Array<[RegExp, string, number]> = [
    [/ra$/, "ar", 68],
    [/ro$/, "ar", 68],
    [/ri$/, "ar", 66],
    [/re$/, "ar", 66],
    [/rog$/, "ar", 66],
    [/rom$/, "ar", 66],
    [/rim$/, "ar", 66],
    [/na$/, "an", 66],
    [/no$/, "an", 66],
    [/ni$/, "an", 64],
    [/ne$/, "an", 64],
    [/nog$/, "an", 64],
    [/nom$/, "an", 64],
    [/nim$/, "an", 64],
  ];

  for (const [pattern, replacement, confidence] of special) {
    if (pattern.test(form)) {
      add(form.replace(pattern, replacement), `adjective_special_${pattern.source}_to_${replacement}`, "adjective", confidence);
    }
  }
}

function aggregateLemmaFrequency(
  lemmaStats: Map<string, LemmaFrequencyStats>,
  linked: FormLinkRecord,
  lemmasByKey: Map<string, LemmaInfo>,
  options: Options,
): void {
  const lemma = lemmasByKey.get(linked.primary.lemmaKey);
  if (!lemma) {
    return;
  }

  const stats = lemmaStats.get(lemma.key) ?? {
    lemma,
    totalFrequency: 0,
    formsCount: 0,
    ambiguousFormsCount: 0,
    ambiguousFrequency: 0,
    corpora: {},
    matchTypeCounts: {},
    topForms: [],
  };

  stats.totalFrequency += linked.totalFrequency;
  stats.formsCount += 1;
  if (linked.status === "ambiguous") {
    stats.ambiguousFormsCount += 1;
    stats.ambiguousFrequency += linked.totalFrequency;
  }
  stats.matchTypeCounts[linked.primary.matchType] = (stats.matchTypeCounts[linked.primary.matchType] ?? 0) + 1;
  for (const [corpus, frequency] of Object.entries(linked.corpora)) {
    stats.corpora[corpus] = (stats.corpora[corpus] ?? 0) + frequency;
  }

  stats.topForms.push({
    form: linked.form,
    totalFrequency: linked.totalFrequency,
    status: linked.status,
    matchType: linked.primary.matchType,
    rule: linked.primary.rule,
    confidence: linked.primary.confidence,
  });
  stats.topForms.sort((a, b) => b.totalFrequency - a.totalFrequency || a.form.localeCompare(b.form));
  stats.topForms = stats.topForms.slice(0, options.maxFormsPerLemma);
  lemmaStats.set(lemma.key, stats);
}

async function writeLemmaFrequency(outputFile: string, lemmaStats: Map<string, LemmaFrequencyStats>): Promise<number> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });
  let written = 0;

  try {
    const sorted = [...lemmaStats.values()].sort(
      (a, b) => b.totalFrequency - a.totalFrequency || a.lemma.normalizedLemma.localeCompare(b.lemma.normalizedLemma),
    );

    for (const stats of sorted) {
      await writeJsonLine(out, {
        key: stats.lemma.key,
        lemma: stats.lemma.lemma,
        cyrillic: stats.lemma.cyrillic,
        latin: stats.lemma.latin,
        normalizedLemma: stats.lemma.normalizedLemma,
        posCandidates: stats.lemma.posCandidates,
        totalFrequency: stats.totalFrequency,
        formsCount: stats.formsCount,
        ambiguousFormsCount: stats.ambiguousFormsCount,
        ambiguousFrequency: stats.ambiguousFrequency,
        corpora: sortRecordByValue(stats.corpora),
        matchTypeCounts: sortRecordByValue(stats.matchTypeCounts),
        confidence: {
          score: stats.lemma.confidenceScore,
          level: stats.lemma.confidenceLevel,
        },
        warnings: stats.lemma.warnings,
        topForms: stats.topForms,
      });
      written += 1;
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  return written;
}

async function writeUnlinkedForms(outputFile: string, unlinkedForms: CorpusFormRecord[]): Promise<void> {
  const out = createWriteStream(outputFile, { encoding: "utf8" });

  try {
    for (const record of unlinkedForms.sort((a, b) => b.totalFrequency - a.totalFrequency || a.form.localeCompare(b.form))) {
      await writeJsonLine(out, record);
    }
  } finally {
    out.end();
    await once(out, "finish");
  }
}

function collectUnlinkedForm(unlinkedForms: CorpusFormRecord[], form: CorpusFormRecord, maxUnlinkedForms: number): void {
  unlinkedForms.push(form);
  unlinkedForms.sort((a, b) => b.totalFrequency - a.totalFrequency || a.form.localeCompare(b.form));
  if (unlinkedForms.length > maxUnlinkedForms) {
    unlinkedForms.length = maxUnlinkedForms;
  }
}

function addIndexedCandidate(
  index: Map<string, Candidate[]>,
  normalizedForm: string,
  lemma: LemmaInfo,
  evidence: Evidence,
): void {
  if (!normalizedForm || isMixedScript(normalizedForm)) {
    return;
  }

  const candidate: Candidate = {
    lemmaKey: lemma.key,
    lemma: lemma.lemma,
    cyrillic: lemma.cyrillic,
    latin: lemma.latin,
    normalizedLemma: lemma.normalizedLemma,
    posCandidates: lemma.posCandidates,
    matchType: evidence.matchType,
    rule: evidence.rule,
    slot: evidence.slot,
    source: evidence.source,
    confidence: evidence.confidence,
  };

  const existing = index.get(normalizedForm) ?? [];
  addCandidatesToArray(existing, [candidate]);
  index.set(normalizedForm, existing.sort(compareCandidates));
}

function addCandidates(target: Map<string, Candidate>, candidates: Candidate[] | undefined): void {
  for (const candidate of candidates ?? []) {
    const existing = target.get(candidate.lemmaKey);
    if (!existing || compareCandidates(candidate, existing) < 0) {
      target.set(candidate.lemmaKey, candidate);
    }
  }
}

function addCandidatesToArray(target: Candidate[], candidates: Candidate[]): void {
  for (const candidate of candidates) {
    const index = target.findIndex((existing) => existing.lemmaKey === candidate.lemmaKey);
    if (index === -1) {
      target.push(candidate);
    } else if (compareCandidates(candidate, target[index]) < 0) {
      target[index] = candidate;
    }
  }
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    b.confidence - a.confidence ||
    matchTypeRank(a.matchType) - matchTypeRank(b.matchType) ||
    b.posCandidates.length - a.posCandidates.length ||
    a.normalizedLemma.localeCompare(b.normalizedLemma)
  );
}

function matchTypeRank(matchType: Candidate["matchType"]): number {
  if (matchType === "alias") {
    return 0;
  }
  if (matchType === "declension") {
    return 1;
  }
  return 2;
}

function scoreEvidence(base: number, lemma: LemmaInfo): number {
  return Math.min(100, Math.round(base * 0.85 + lemma.confidenceScore * 0.15));
}

function isUsefulLemma(record: LemmaRecord): boolean {
  const value = `${record.lemma ?? ""}${record.latin ?? ""}${record.cyrillic ?? ""}`;
  if (!record.key || !record.posCandidates?.length) {
    return false;
  }
  if (!/\p{L}/u.test(value)) {
    return false;
  }
  if (/[⠙]|^[.\s-]+$/u.test(value)) {
    return false;
  }
  return true;
}

function extractDeclensionForms(value: unknown, slot = ""): Array<{ value: string; slot: string }> {
  if (typeof value === "string") {
    return [{ value, slot }];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) => extractDeclensionForms(item, slot || String(index)));
  }

  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) =>
      extractDeclensionForms(item, slot ? `${slot}.${key}` : key),
    );
  }

  return [];
}

function uniqueRuleSuggestions(suggestions: RuleSuggestion[]): RuleSuggestion[] {
  const byKey = new Map<string, RuleSuggestion>();
  for (const suggestion of suggestions) {
    const key = `${suggestion.normalizedLemma}|${suggestion.posHint}`;
    const existing = byKey.get(key);
    if (!existing || suggestion.confidence > existing.confidence) {
      byKey.set(key, suggestion);
    }
  }
  return [...byKey.values()];
}

function normalizeLookup(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .normalize("NFC");
}

function isMixedScript(value: string): boolean {
  return /\p{Script=Latin}/u.test(value) && /\p{Script=Cyrillic}/u.test(value);
}

function sortRecordByValue(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort(([, a], [, b]) => b - a));
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    formsFrequency: "data/corpus-index/forms-frequency.jsonl",
    lemmas: "data/wiktionary-sr/lemmas.merged.jsonl",
    aliases: "data/wiktionary-sr/lemma-aliases.jsonl",
    outDir: "data/lemma-index",
    minFormFrequency: 2,
    maxCandidatesPerForm: 8,
    maxFormsPerLemma: 80,
    maxUnlinkedForms: 1000,
    useRules: true,
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--forms-frequency") {
      options.formsFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--lemmas") {
      options.lemmas = requireValue(arg, next);
      index += 1;
    } else if (arg === "--aliases") {
      options.aliases = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--max-forms") {
      options.maxForms = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--min-form-frequency") {
      options.minFormFrequency = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-candidates-per-form") {
      options.maxCandidatesPerForm = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-forms-per-lemma") {
      options.maxFormsPerLemma = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--max-unlinked-forms") {
      options.maxUnlinkedForms = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--no-rules") {
      options.useRules = false;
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
  node scripts/setup/link-corpus-forms-to-lemmas.ts [options]

Options:
  --forms-frequency <file>       Input corpus forms. Default: data/corpus-index/forms-frequency.jsonl.
  --lemmas <file>                Input merged lemmas. Default: data/wiktionary-sr/lemmas.merged.jsonl.
  --aliases <file>               Input lemma aliases. Default: data/wiktionary-sr/lemma-aliases.jsonl.
  --out-dir <dir>                Output directory. Default: data/lemma-index.
  --max-forms <count>            Stop after reading this many forms.
  --min-form-frequency <count>   Skip corpus forms below this frequency. Default: 2.
  --max-candidates-per-form <n>  Keep top N candidates per form. Default: 8.
  --max-forms-per-lemma <n>      Keep top N linked forms per lemma. Default: 80.
  --max-unlinked-forms <n>       Keep top N unlinked forms for audit. Default: 1000.
  --no-rules                     Use exact aliases and explicit Wiktionary declension only.
  --progress-every <n>           Log progress every n forms. Default: 50000.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`link-corpus-forms-to-lemmas failed: ${message}`);
  process.exitCode = 1;
});
