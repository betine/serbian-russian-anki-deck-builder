import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  grammarForms: string;
  lemmaFrequency: string;
  manual: string;
  outDir: string;
  progressEvery: number;
};

type Gender = "m" | "f" | "n" | "unknown";
type SlotName =
  | "nominativePlural"
  | "genitivePlural"
  | "accusativePlural"
  | "dativePlural"
  | "locativePlural"
  | "instrumentalPlural"
  | "genitiveSingular"
  | "accusativeSingular"
  | "dativeSingular"
  | "locativeSingular"
  | "instrumentalSingular";

type ParadigmSourceName =
  | "manual"
  | "srwiktionary_declension"
  | "grammar_forms_rule"
  | "corpus_attested_rule"
  | "none";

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

type LemmaFrequencyRecord = {
  key: string;
  normalizedLemma: string;
  posCandidates?: string[];
  totalFrequency: number;
  ambiguousFrequency?: number;
  confidence?: {
    score: number;
    level: string;
  };
  topForms?: Array<{
    form: string;
    totalFrequency: number;
    status: "linked" | "ambiguous";
    matchType: "alias" | "declension" | "rule";
    rule?: string;
    confidence: number;
  }>;
};

type ManualParadigmRecord = {
  key: string;
  forms?: Partial<Record<SlotName, string | null>>;
  confidence?: number;
  evidence?: string[];
  notes?: string[];
};

type SlotSource = {
  source: Exclude<ParadigmSourceName, "none">;
  confidence: number;
  evidence: string;
};

type NounParadigmRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  gender: Gender;
  forms: Record<SlotName, string | null>;
  confidence: number;
  source: {
    primary: ParadigmSourceName;
    evidence: string[];
  };
  slotSources: Partial<Record<SlotName, SlotSource>>;
  missingFields: string[];
  warnings: string[];
};

type LemmaFrequencyIndex = {
  byKey: Map<string, LemmaFrequencyRecord>;
  byNormalizedLemma: Map<string, LemmaFrequencyRecord[]>;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    grammarForms: string;
    lemmaFrequency: string;
    manual: string;
  };
  lemmaFrequencyRowsRead: number;
  manualRowsRead: number;
  grammarRowsRead: number;
  nounRowsRead: number;
  rowsWritten: number;
  sourceCounts: Record<ParadigmSourceName, number>;
  recordsWithAnyForm: number;
  recordsWithPluralForms: number;
  recordsWithCorpusPluralGroup: number;
  missingFieldCounts: Record<string, number>;
  warningCounts: Record<string, number>;
  slotSourceCounts: Record<Exclude<ParadigmSourceName, "none">, number>;
  outputFiles: {
    nounParadigmsJsonl: string;
    reportJson: string;
  };
};

const SLOT_NAMES: SlotName[] = [
  "nominativePlural",
  "genitivePlural",
  "accusativePlural",
  "dativePlural",
  "locativePlural",
  "instrumentalPlural",
  "genitiveSingular",
  "accusativeSingular",
  "dativeSingular",
  "locativeSingular",
  "instrumentalSingular",
];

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
      lemmaFrequency: options.lemmaFrequency,
      manual: options.manual,
    },
    lemmaFrequencyRowsRead: 0,
    manualRowsRead: 0,
    grammarRowsRead: 0,
    nounRowsRead: 0,
    rowsWritten: 0,
    sourceCounts: {
      manual: 0,
      srwiktionary_declension: 0,
      grammar_forms_rule: 0,
      corpus_attested_rule: 0,
      none: 0,
    },
    recordsWithAnyForm: 0,
    recordsWithPluralForms: 0,
    recordsWithCorpusPluralGroup: 0,
    missingFieldCounts: {},
    warningCounts: {},
    slotSourceCounts: {
      manual: 0,
      srwiktionary_declension: 0,
      grammar_forms_rule: 0,
      corpus_attested_rule: 0,
    },
    outputFiles: {
      nounParadigmsJsonl: join(options.outDir, "noun-paradigms.jsonl"),
      reportJson: join(options.outDir, "noun-paradigms-report.json"),
    },
  };

  const frequencyIndex = await loadLemmaFrequency(options.lemmaFrequency, report);
  const manualByKey = await loadManual(options.manual, report);
  const out = createWriteStream(report.outputFiles.nounParadigmsJsonl, { encoding: "utf8" });

  try {
    for await (const line of readLines(options.grammarForms)) {
      if (!line.trim()) {
        continue;
      }

      report.grammarRowsRead += 1;
      if (report.grammarRowsRead % options.progressEvery === 0) {
        console.error(`grammar rows=${report.grammarRowsRead} paradigm_rows=${report.rowsWritten}`);
      }

      const grammarRecord = JSON.parse(line) as GrammarRecord;
      if (grammarRecord.pos !== "noun" || grammarRecord.grammar.kind !== "noun") {
        continue;
      }

      report.nounRowsRead += 1;
      const frequency = frequencyIndex.byKey.get(grammarRecord.key);
      const record = buildRecord(grammarRecord as GrammarRecord & { grammar: NounGrammar }, {
        frequency,
        siblingFrequencies: frequencyIndex.byNormalizedLemma.get(grammarRecord.normalizedLemma) ?? [],
        manual: manualByKey.get(grammarRecord.key),
      });

      report.rowsWritten += 1;
      report.sourceCounts[record.source.primary] += 1;
      if (Object.values(record.forms).some((value) => value !== null)) {
        report.recordsWithAnyForm += 1;
      }
      if (hasPluralForms(record)) {
        report.recordsWithPluralForms += 1;
      }
      if (Object.values(record.slotSources).some((slotSource) => slotSource?.source === "corpus_attested_rule")) {
        report.recordsWithCorpusPluralGroup += 1;
      }
      for (const slotSource of Object.values(record.slotSources)) {
        if (slotSource) {
          report.slotSourceCounts[slotSource.source] += 1;
        }
      }
      for (const missingField of record.missingFields) {
        report.missingFieldCounts[missingField] = (report.missingFieldCounts[missingField] ?? 0) + 1;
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
    `wrote ${report.rowsWritten} noun paradigm rows to ${report.outputFiles.nounParadigmsJsonl}; ` +
      `any_forms=${report.recordsWithAnyForm} plural_forms=${report.recordsWithPluralForms} ` +
      `corpus_plural_groups=${report.recordsWithCorpusPluralGroup}`,
  );
}

function buildRecord(
  grammarRecord: GrammarRecord & { grammar: NounGrammar },
  sources: {
    frequency?: LemmaFrequencyRecord;
    siblingFrequencies: LemmaFrequencyRecord[];
    manual?: ManualParadigmRecord;
  },
): NounParadigmRecord {
  const forms = emptyForms();
  const slotSources: Partial<Record<SlotName, SlotSource>> = {};
  const warnings = [...grammarRecord.warnings];

  if (grammarRecord.source.primary === "srwiktionary_declension") {
    copyGrammarForms(grammarRecord, forms, slotSources, "srwiktionary_declension", grammarRecord.confidence, "grammar-forms:srwiktionary_declension");
  } else if (isSafeGrammarRuleRecord(grammarRecord)) {
    copyGrammarForms(grammarRecord, forms, slotSources, "grammar_forms_rule", grammarRecord.confidence, "grammar-forms:safe-rule");
  } else if (grammarRecord.warnings.includes("noun_forms_from_masculine_consonant_rule")) {
    copySafeSingularFromRiskyMasculineRecord(grammarRecord, forms, slotSources);
    warnings.push("risky_masculine_consonant_plural_requires_attestation");
  }

  const corpusResult = applyCorpusForms(grammarRecord, sources.frequency, forms, slotSources, warnings);
  applyDerivedPluralForms(grammarRecord.normalizedLemma, forms, slotSources, warnings);
  if (sources.manual) {
    applyManual(sources.manual, forms, slotSources, warnings);
  }

  const missingFields = collectMissingFields(forms);
  if (missingFields.length > 0) {
    warnings.push("noun_paradigm_has_missing_fields");
  }

  const primary = determinePrimarySource(slotSources);
  const confidence = determineConfidence(slotSources);
  addQualityWarnings(sources.frequency, sources.siblingFrequencies, primary, slotSources, warnings);

  return {
    key: grammarRecord.key,
    lemma: grammarRecord.lemma,
    cyrillic: grammarRecord.cyrillic,
    latin: grammarRecord.latin,
    normalizedLemma: grammarRecord.normalizedLemma,
    gender: grammarRecord.grammar.gender,
    forms,
    confidence,
    source: {
      primary,
      evidence: Object.entries(slotSources)
        .slice(0, 8)
        .map(([slot, slotSource]) => `${slot}:${slotSource?.source}:${slotSource?.evidence}`),
    },
    slotSources,
    missingFields,
    warnings: unique([...warnings, ...corpusResult.warnings]),
  };
}

function copyGrammarForms(
  record: GrammarRecord & { grammar: NounGrammar },
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  source: Exclude<ParadigmSourceName, "none">,
  confidence: number,
  evidence: string,
): void {
  setSlot(forms, slotSources, "nominativePlural", record.grammar.nominativePlural, source, confidence, evidence);
  setSlot(forms, slotSources, "genitivePlural", record.grammar.cases.gen.pl, source, confidence, evidence);
  setSlot(forms, slotSources, "accusativePlural", record.grammar.cases.acc.pl, source, confidence, evidence);
  setSlot(forms, slotSources, "dativePlural", record.grammar.cases.dat.pl, source, confidence, evidence);
  setSlot(forms, slotSources, "locativePlural", record.grammar.cases.loc.pl, source, confidence, evidence);
  setSlot(forms, slotSources, "instrumentalPlural", record.grammar.cases.ins.pl, source, confidence, evidence);
  setSlot(forms, slotSources, "genitiveSingular", record.grammar.cases.gen.sg, source, confidence, evidence);
  setSlot(forms, slotSources, "accusativeSingular", record.grammar.cases.acc.sg, source, confidence, evidence);
  setSlot(forms, slotSources, "dativeSingular", record.grammar.cases.dat.sg, source, confidence, evidence);
  setSlot(forms, slotSources, "locativeSingular", record.grammar.cases.loc.sg, source, confidence, evidence);
  setSlot(forms, slotSources, "instrumentalSingular", record.grammar.cases.ins.sg, source, confidence, evidence);
}

function copySafeSingularFromRiskyMasculineRecord(
  record: GrammarRecord & { grammar: NounGrammar },
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
): void {
  setSlot(forms, slotSources, "genitiveSingular", record.grammar.cases.gen.sg, "grammar_forms_rule", 0.55, "grammar-forms:risky-masc-singular");
  setSlot(forms, slotSources, "dativeSingular", record.grammar.cases.dat.sg, "grammar_forms_rule", 0.55, "grammar-forms:risky-masc-singular");
  setSlot(forms, slotSources, "locativeSingular", record.grammar.cases.loc.sg, "grammar_forms_rule", 0.55, "grammar-forms:risky-masc-singular");
  setSlot(forms, slotSources, "instrumentalSingular", record.grammar.cases.ins.sg, "grammar_forms_rule", 0.55, "grammar-forms:risky-masc-singular");
}

function applyCorpusForms(
  grammarRecord: GrammarRecord & { grammar: NounGrammar },
  frequency: LemmaFrequencyRecord | undefined,
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  warnings: string[],
): { warnings: string[] } {
  const localWarnings: string[] = [];
  if (!frequency?.topForms) {
    localWarnings.push("no_lemma_frequency_record_for_paradigm");
    return { warnings: localWarnings };
  }

  const candidates = collectCorpusCandidates(frequency);
  const pluralCandidates = candidates.filter((candidate) => isPluralSlot(candidate.slot));
  const pluralEvidenceWeight = pluralCandidates.reduce((sum, candidate) => sum + Math.min(1, candidate.totalFrequency / 80), 0);
  const distinctPluralSlots = new Set(pluralCandidates.map((candidate) => candidate.slot)).size;
  const hasTrustedPluralGroup = distinctPluralSlots >= 2 || pluralEvidenceWeight >= 1.5;

  if (pluralCandidates.length > 0 && !hasTrustedPluralGroup) {
    warnings.push("corpus_plural_candidates_below_group_threshold");
  }

  for (const candidate of candidates) {
    if (isPluralSlot(candidate.slot) && !hasTrustedPluralGroup && candidate.confidence < 0.9) {
      continue;
    }
    if (isAmbiguousPluralCandidate(candidate) && !hasTrustedPluralGroup) {
      continue;
    }

    setSlot(
      forms,
      slotSources,
      candidate.slot,
      candidate.form,
      "corpus_attested_rule",
      candidate.confidence,
      `${candidate.status === "ambiguous" ? "topFormAmbiguous" : "topForm"}:${candidate.rule ?? candidate.matchType}:freq=${candidate.totalFrequency}`,
    );
  }

  if (hasTrustedPluralGroup) {
    warnings.push("corpus_plural_group_attested");
  }

  return { warnings: localWarnings };
}

function collectCorpusCandidates(frequency: LemmaFrequencyRecord): Array<{
  slot: SlotName;
  form: string;
  totalFrequency: number;
  confidence: number;
  status: "linked" | "ambiguous";
  matchType: "alias" | "declension" | "rule";
  rule?: string;
}> {
  const candidates: Array<{
    slot: SlotName;
    form: string;
    totalFrequency: number;
    confidence: number;
    status: "linked" | "ambiguous";
    matchType: "alias" | "declension" | "rule";
    rule?: string;
  }> = [];
  const allowAmbiguousMobileAGenitive = hasStrongMobileAContext(frequency);

  for (const topForm of frequency.topForms ?? []) {
    if (!isUsableTopForm(topForm, allowAmbiguousMobileAGenitive)) {
      continue;
    }
    const form = normalizeSerbianWord(topForm.form);
    if (!form) {
      continue;
    }
    const confidence = topForm.matchType === "declension" ? 0.97 : round(topForm.confidence / 100);
    const slots = slotsForTopForm(topForm.rule, topForm.matchType);
    for (const slot of slots) {
      if (topForm.totalFrequency < minFrequencyForSlot(slot, topForm.matchType, topForm.rule)) {
        continue;
      }
      candidates.push({
        slot,
        form,
        totalFrequency: topForm.totalFrequency,
        confidence,
        status: topForm.status,
        matchType: topForm.matchType,
        rule: topForm.rule,
      });
    }
  }

  return candidates.sort((left, right) => {
    if (left.slot !== right.slot) {
      return SLOT_NAMES.indexOf(left.slot) - SLOT_NAMES.indexOf(right.slot);
    }
    return right.totalFrequency - left.totalFrequency;
  });
}

function isUsableTopForm(
  topForm: NonNullable<LemmaFrequencyRecord["topForms"]>[number],
  allowAmbiguousMobileAGenitive: boolean,
): boolean {
  if (topForm.status === "linked") {
    return true;
  }

  return allowAmbiguousMobileAGenitive && topForm.status === "ambiguous" && topForm.rule === "noun_mobile_a_a";
}

function hasStrongMobileAContext(frequency: LemmaFrequencyRecord): boolean {
  const evidence = new Set<string>();
  let weight = 0;

  for (const topForm of frequency.topForms ?? []) {
    if (topForm.status !== "linked" || !topForm.rule?.startsWith("noun_mobile_a_") || topForm.rule === "noun_mobile_a_a") {
      continue;
    }

    for (const slot of slotsForTopForm(topForm.rule, topForm.matchType)) {
      if (slot === "genitiveSingular") {
        continue;
      }
      evidence.add(slot);
    }
    weight += Math.min(1, topForm.totalFrequency / 80);
  }

  return evidence.size >= 2 || weight >= 1.5;
}

function slotsForTopForm(rule: string | undefined, matchType: "alias" | "declension" | "rule"): SlotName[] {
  if (matchType === "declension") {
    return [];
  }

  if (!rule) {
    return [];
  }

  if (rule === "noun_consonant_drop_ovi" || rule === "noun_consonant_drop_i") {
    return ["nominativePlural"];
  }
  if (rule === "noun_palatal_k_ci_to_k") {
    return ["nominativePlural"];
  }
  if (rule === "noun_consonant_drop_ova" || rule === "noun_consonant_drop_eva") {
    return ["genitivePlural"];
  }
  if (rule === "noun_consonant_drop_ovima" || rule === "noun_consonant_drop_ima") {
    return ["dativePlural", "locativePlural", "instrumentalPlural"];
  }
  if (rule === "noun_palatal_k_cima_to_k") {
    return ["dativePlural", "locativePlural", "instrumentalPlural"];
  }
  if (rule === "noun_consonant_drop_e") {
    return ["accusativePlural"];
  }
  if (rule === "noun_consonant_drop_u") {
    return ["dativeSingular", "locativeSingular"];
  }
  if (rule === "noun_consonant_drop_om" || rule === "noun_consonant_drop_em") {
    return ["instrumentalSingular"];
  }
  if (rule === "noun_consonant_drop_a") {
    return ["genitiveSingular"];
  }
  if (rule === "noun_mobile_a_i") {
    return ["nominativePlural"];
  }
  if (rule === "noun_mobile_a_ima") {
    return ["dativePlural", "locativePlural", "instrumentalPlural"];
  }
  if (rule === "noun_mobile_a_e") {
    return ["accusativePlural"];
  }
  if (rule === "noun_mobile_a_a") {
    return ["genitiveSingular"];
  }
  if (rule === "noun_mobile_a_u") {
    return ["dativeSingular", "locativeSingular"];
  }
  if (rule === "noun_mobile_a_om" || rule === "noun_mobile_a_em") {
    return ["instrumentalSingular"];
  }

  if (rule === "noun_f_e_to_a") {
    return ["genitiveSingular", "nominativePlural", "accusativePlural"];
  }
  if (rule === "noun_f_ama_to_a") {
    return ["dativePlural", "locativePlural", "instrumentalPlural"];
  }
  if (rule === "noun_f_u_to_a") {
    return ["accusativeSingular"];
  }
  if (rule === "noun_f_i_to_a") {
    return ["dativeSingular", "locativeSingular"];
  }
  if (rule === "noun_f_om_to_a") {
    return ["instrumentalSingular"];
  }

  if (rule === "noun_l_alternation_la_to_ao") {
    return ["genitiveSingular"];
  }
  if (rule === "noun_l_alternation_lu_to_ao") {
    return ["dativeSingular", "locativeSingular"];
  }
  if (rule === "noun_l_alternation_lom_to_ao") {
    return ["instrumentalSingular"];
  }

  return [];
}

function minFrequencyForSlot(slot: SlotName, matchType: "alias" | "declension" | "rule", rule: string | undefined): number {
  if (matchType === "declension") {
    return 1;
  }
  if (rule?.startsWith("noun_f_")) {
    return isPluralSlot(slot) ? 20 : 10;
  }
  if (isPluralSlot(slot)) {
    return 8;
  }
  return 2;
}

function isAmbiguousPluralCandidate(candidate: { slot: SlotName; rule?: string }): boolean {
  return candidate.slot === "accusativePlural" && candidate.rule === "noun_consonant_drop_e";
}

function applyManual(
  manual: ManualParadigmRecord,
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  warnings: string[],
): void {
  for (const slot of SLOT_NAMES) {
    const value = manual.forms?.[slot];
    if (value === undefined) {
      continue;
    }
    setSlot(forms, slotSources, slot, value, "manual", manual.confidence ?? 1, (manual.evidence ?? ["noun-paradigms.manual.jsonl"])[0], true);
  }
  warnings.push(...(manual.notes ?? []));
}

function applyDerivedPluralForms(
  normalizedLemma: string,
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  warnings: string[],
): void {
  deriveKPalatalNominativePluralFromDli(normalizedLemma, forms, slotSources, warnings);

  const nominativePlural = forms.nominativePlural;
  const nominativeSource = slotSources.nominativePlural;
  if (!nominativePlural || !nominativeSource) {
    return;
  }

  const currentAccusativePluralSource = slotSources.accusativePlural;
  if (
    (nominativePlural.endsWith("ovi") || nominativePlural.endsWith("evi")) &&
    (!forms.accusativePlural ||
      !currentAccusativePluralSource ||
      currentAccusativePluralSource.confidence < 0.72 ||
      currentAccusativePluralSource.evidence.includes("noun_consonant_drop_e"))
  ) {
    setSlot(
      forms,
      slotSources,
      "accusativePlural",
      `${nominativePlural.slice(0, -1)}e`,
      nominativeSource.source,
      Math.min(nominativeSource.confidence, 0.72),
      `derived_from_attested_nom_pl:${nominativePlural}`,
      true,
    );
    warnings.push("accusative_plural_derived_from_attested_ovi_evi_plural");
  }

  const hasKPalatalPluralGroup =
    nominativePlural.endsWith("ci") &&
    forms.dativePlural?.endsWith("cima") &&
    forms.locativePlural === forms.dativePlural &&
    forms.instrumentalPlural === forms.dativePlural;

  if (forms.genitivePlural === null && hasKPalatalPluralGroup && forms.genitiveSingular?.endsWith("a")) {
    setSlot(
      forms,
      slotSources,
      "genitivePlural",
      forms.genitiveSingular,
      nominativeSource.source,
      Math.min(nominativeSource.confidence, slotSources.genitiveSingular?.confidence ?? 0.62),
      `derived_from_attested_k_palatal_plural:${nominativePlural}`,
    );
    warnings.push("genitive_plural_derived_from_attested_k_palatal_plural");
  }

  const hasMobileAPluralGroup =
    slotSources.nominativePlural?.evidence.includes("noun_mobile_a_i") &&
    forms.nominativePlural?.endsWith("i") &&
    slotSources.dativePlural?.evidence.includes("noun_mobile_a_ima") &&
    forms.dativePlural?.endsWith("ima") &&
    forms.locativePlural === forms.dativePlural &&
    forms.instrumentalPlural === forms.dativePlural;

  if (forms.genitivePlural === null && hasMobileAPluralGroup && normalizedLemma.endsWith("a") === false) {
    setSlot(
      forms,
      slotSources,
      "genitivePlural",
      `${normalizedLemma}a`,
      nominativeSource.source,
      Math.min(nominativeSource.confidence, slotSources.dativePlural?.confidence ?? 0.82),
      `derived_from_attested_mobile_a_plural:${nominativePlural}`,
    );
    warnings.push("genitive_plural_derived_from_attested_mobile_a_plural");
  }
}

function deriveKPalatalNominativePluralFromDli(
  normalizedLemma: string,
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  warnings: string[],
): void {
  if (forms.nominativePlural || !normalizedLemma.endsWith("k")) {
    return;
  }

  const dativePlural = forms.dativePlural;
  const dativeSource = slotSources.dativePlural;
  const accusativeSource = slotSources.accusativePlural;
  if (
    !dativePlural ||
    !dativeSource?.evidence.includes("noun_palatal_k_cima_to_k") ||
    !dativePlural.endsWith("cima") ||
    forms.locativePlural !== dativePlural ||
    forms.instrumentalPlural !== dativePlural ||
    !forms.accusativePlural?.endsWith("ke") ||
    !accusativeSource?.evidence.includes("noun_consonant_drop_e") ||
    !forms.genitiveSingular?.endsWith("ka")
  ) {
    return;
  }

  const nominativePlural = `${dativePlural.slice(0, -"cima".length)}ci`;
  setSlot(
    forms,
    slotSources,
    "nominativePlural",
    nominativePlural,
    dativeSource.source,
    Math.min(dativeSource.confidence, accusativeSource.confidence, 0.74),
    `derived_from_attested_k_palatal_dli_plural:${dativePlural}`,
  );
  warnings.push("nominative_plural_derived_from_attested_k_palatal_dli_plural");
}

function isSafeGrammarRuleRecord(record: GrammarRecord): boolean {
  return (
    record.source.primary === "rules" &&
    !record.warnings.includes("noun_forms_from_masculine_consonant_rule") &&
    !record.warnings.includes("noun_rule_not_available")
  );
}

function setSlot(
  forms: Record<SlotName, string | null>,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  slot: SlotName,
  value: string | null,
  source: Exclude<ParadigmSourceName, "none">,
  confidence: number,
  evidence: string,
  force = false,
): void {
  if (value === undefined || value === null || value === "") {
    if (force) {
      forms[slot] = null;
      delete slotSources[slot];
    }
    return;
  }

  const normalized = normalizeSerbianWord(value);
  if (!normalized) {
    return;
  }

  const current = slotSources[slot];
  if (!force && current && current.confidence >= confidence) {
    return;
  }

  forms[slot] = normalized;
  slotSources[slot] = {
    source,
    confidence: round(confidence),
    evidence,
  };
}

function collectMissingFields(forms: Record<SlotName, string | null>): string[] {
  return SLOT_NAMES
    .filter((slot) => forms[slot] === null)
    .map((slot) => `forms.${slot}`);
}

function determinePrimarySource(slotSources: Partial<Record<SlotName, SlotSource>>): ParadigmSourceName {
  const sources = Object.values(slotSources);
  if (sources.length === 0) {
    return "none";
  }

  const priority: ParadigmSourceName[] = ["manual", "srwiktionary_declension", "corpus_attested_rule", "grammar_forms_rule"];
  for (const source of priority) {
    if (sources.some((slotSource) => slotSource?.source === source)) {
      return source;
    }
  }

  return "none";
}

function determineConfidence(slotSources: Partial<Record<SlotName, SlotSource>>): number {
  const values = Object.values(slotSources).map((slotSource) => slotSource?.confidence ?? 0);
  if (values.length === 0) {
    return 0;
  }
  return round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function addQualityWarnings(
  frequency: LemmaFrequencyRecord | undefined,
  siblingFrequencies: LemmaFrequencyRecord[],
  primary: ParadigmSourceName,
  slotSources: Partial<Record<SlotName, SlotSource>>,
  warnings: string[],
): void {
  const ambiguityRatio = lemmaAmbiguityRatio(frequency);
  if (frequency && ambiguityRatio > 0.85 && (frequency.ambiguousFrequency ?? 0) >= 100) {
    warnings.push("noun_paradigm_review_high_ambiguity");
  }

  if (primary === "manual" || primary === "srwiktionary_declension") {
    return;
  }

  if (frequency && ambiguityRatio > 0.85 && hasCompetingBetterPos(frequency, siblingFrequencies)) {
    warnings.push("noun_paradigm_unsafe_competing_better_pos");
  }

  if (
    slotHasEvidence(slotSources, "nominativePlural", "noun_palatal_k_ci_to_k") &&
    slotHasEvidence(slotSources, "dativePlural", "noun_consonant_drop_ima")
  ) {
    warnings.push("noun_paradigm_unsafe_conflicting_plural_rules");
  }
}

function hasCompetingBetterPos(current: LemmaFrequencyRecord, siblings: LemmaFrequencyRecord[]): boolean {
  const currentFrequency = Math.max(1, current.totalFrequency);
  return siblings.some((sibling) => {
    if (sibling.key === current.key || !sibling.posCandidates?.some((pos) => pos !== "noun")) {
      return false;
    }
    if ((sibling.confidence?.score ?? 0) < 70) {
      return false;
    }
    if (sibling.totalFrequency < Math.max(100, currentFrequency * 0.15)) {
      return false;
    }
    return lemmaAmbiguityRatio(sibling) <= 0.3;
  });
}

function lemmaAmbiguityRatio(record: LemmaFrequencyRecord | undefined): number {
  if (!record || record.totalFrequency <= 0) {
    return 0;
  }
  return (record.ambiguousFrequency ?? 0) / record.totalFrequency;
}

function slotHasEvidence(slotSources: Partial<Record<SlotName, SlotSource>>, slot: SlotName, evidence: string): boolean {
  return slotSources[slot]?.evidence.includes(evidence) ?? false;
}

function hasPluralForms(record: NounParadigmRecord): boolean {
  return [
    record.forms.nominativePlural,
    record.forms.genitivePlural,
    record.forms.accusativePlural,
    record.forms.dativePlural,
    record.forms.locativePlural,
    record.forms.instrumentalPlural,
  ].some((value) => value !== null);
}

function isPluralSlot(slot: SlotName): boolean {
  return slot === "nominativePlural" ||
    slot === "genitivePlural" ||
    slot === "accusativePlural" ||
    slot === "dativePlural" ||
    slot === "locativePlural" ||
    slot === "instrumentalPlural";
}

function emptyForms(): Record<SlotName, string | null> {
  return {
    nominativePlural: null,
    genitivePlural: null,
    accusativePlural: null,
    dativePlural: null,
    locativePlural: null,
    instrumentalPlural: null,
    genitiveSingular: null,
    accusativeSingular: null,
    dativeSingular: null,
    locativeSingular: null,
    instrumentalSingular: null,
  };
}

async function loadLemmaFrequency(file: string, report: Report): Promise<LemmaFrequencyIndex> {
  const byKey = new Map<string, LemmaFrequencyRecord>();
  const byNormalizedLemma = new Map<string, LemmaFrequencyRecord[]>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as LemmaFrequencyRecord;
    byKey.set(record.key, record);
    const normalizedLemma = record.normalizedLemma || record.key.split("|")[0] || "";
    if (normalizedLemma) {
      const siblings = byNormalizedLemma.get(normalizedLemma) ?? [];
      siblings.push(record);
      byNormalizedLemma.set(normalizedLemma, siblings);
    }
    report.lemmaFrequencyRowsRead += 1;
  }

  return { byKey, byNormalizedLemma };
}

async function loadManual(file: string, report: Report): Promise<Map<string, ManualParadigmRecord>> {
  const records = new Map<string, ManualParadigmRecord>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualParadigmRecord;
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

function normalizeSerbianWord(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .replace(/[^a-zčćšžđ\s-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    grammarForms: "data/grammar-index/grammar-forms.jsonl",
    lemmaFrequency: "data/lemma-index/lemma-frequency.jsonl",
    manual: "data/grammar-index/noun-paradigms.manual.jsonl",
    outDir: "data/grammar-index",
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--grammar-forms") {
      options.grammarForms = requireValue(arg, next);
      index += 1;
    } else if (arg === "--lemma-frequency") {
      options.lemmaFrequency = requireValue(arg, next);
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
  node scripts/setup/prepare-noun-paradigm-index.ts [options]

Options:
  --grammar-forms <file>       Input grammar forms. Default: data/grammar-index/grammar-forms.jsonl.
  --lemma-frequency <file>     Input lemma frequency/top forms. Default: data/lemma-index/lemma-frequency.jsonl.
  --manual <file>              Manual paradigm overrides JSONL. Default: data/grammar-index/noun-paradigms.manual.jsonl.
  --out-dir <dir>              Output directory. Default: data/grammar-index.
  --progress-every <n>         Log progress every n grammar rows. Default: 50000.

Output:
  <out-dir>/noun-paradigms.jsonl
  <out-dir>/noun-paradigms-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-noun-paradigm-index failed: ${message}`);
  process.exitCode = 1;
});
