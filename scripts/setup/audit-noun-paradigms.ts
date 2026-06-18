import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  nounParadigms: string;
  lemmaFrequency: string;
  outDir: string;
  top: number;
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

type LemmaFrequencyRecord = {
  key: string;
  totalFrequency: number;
  formsCount: number;
  ambiguousFormsCount: number;
  ambiguousFrequency: number;
  topForms?: Array<{
    form: string;
    totalFrequency: number;
    status: "linked" | "ambiguous";
    matchType: "alias" | "declension" | "rule";
    rule?: string;
    confidence: number;
  }>;
};

type Severity = "error" | "warning" | "review";

type Finding = {
  code: string;
  severity: Severity;
  message: string;
  evidence?: string;
  score: number;
};

type SuspiciousRecord = {
  key: string;
  lemma: string;
  normalizedLemma: string;
  gender: Gender;
  confidence: number;
  totalFrequency: number | null;
  sourcePrimary: ParadigmSourceName;
  riskScore: number;
  severity: Severity;
  findings: Finding[];
  forms: Partial<Record<SlotName, string | null>>;
  slotEvidence: Partial<Record<SlotName, string>>;
  warnings: string[];
  topForms: LemmaFrequencyRecord["topForms"];
};

type RuleStat = {
  rule: string;
  family: string;
  records: Set<string>;
  slotCounts: Record<string, number>;
  evidenceCount: number;
  totalEvidenceFrequency: number;
  minConfidence: number;
  maxConfidence: number;
};

type RuleStatOutput = Omit<RuleStat, "records"> & {
  records: number;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    nounParadigms: string;
    lemmaFrequency: string;
  };
  options: {
    top: number;
  };
  lemmaFrequencyRowsRead: number;
  nounParadigmRowsRead: number;
  badJsonRows: number;
  rowsWithFindings: number;
  severityCounts: Record<Severity, number>;
  findingCounts: Record<string, number>;
  sourceCounts: Record<ParadigmSourceName, number>;
  genderCounts: Record<Gender, number>;
  ruleFamilyCounts: Record<string, number>;
  mobileAHypothesisCounts: {
    recordsWithMobileAEvidence: number;
    recordsWithMobileAPluralGroup: number;
    recordsWithMobileASingularButNonMobileGenitive: number;
  };
  coverage: {
    rowsWithAnyPlural: number;
    rowsWithFullPluralSet: number;
    rowsWithAnySingularOblique: number;
    rowsWithAllSingularObliqueExceptAccusative: number;
  };
  outputFiles: {
    reportJson: string;
    suspiciousJsonl: string;
    ruleSummaryJsonl: string;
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

const PLURAL_SLOTS: SlotName[] = [
  "nominativePlural",
  "genitivePlural",
  "accusativePlural",
  "dativePlural",
  "locativePlural",
  "instrumentalPlural",
];

const SINGULAR_OBLIQUE_EXCEPT_ACCUSATIVE: SlotName[] = [
  "genitiveSingular",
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
      nounParadigms: options.nounParadigms,
      lemmaFrequency: options.lemmaFrequency,
    },
    options: {
      top: options.top,
    },
    lemmaFrequencyRowsRead: 0,
    nounParadigmRowsRead: 0,
    badJsonRows: 0,
    rowsWithFindings: 0,
    severityCounts: {
      error: 0,
      warning: 0,
      review: 0,
    },
    findingCounts: {},
    sourceCounts: {
      manual: 0,
      srwiktionary_declension: 0,
      grammar_forms_rule: 0,
      corpus_attested_rule: 0,
      none: 0,
    },
    genderCounts: {
      m: 0,
      f: 0,
      n: 0,
      unknown: 0,
    },
    ruleFamilyCounts: {},
    mobileAHypothesisCounts: {
      recordsWithMobileAEvidence: 0,
      recordsWithMobileAPluralGroup: 0,
      recordsWithMobileASingularButNonMobileGenitive: 0,
    },
    coverage: {
      rowsWithAnyPlural: 0,
      rowsWithFullPluralSet: 0,
      rowsWithAnySingularOblique: 0,
      rowsWithAllSingularObliqueExceptAccusative: 0,
    },
    outputFiles: {
      reportJson: join(options.outDir, "noun-paradigms-audit-report.json"),
      suspiciousJsonl: join(options.outDir, "noun-paradigms-suspicious.jsonl"),
      ruleSummaryJsonl: join(options.outDir, "noun-paradigms-rule-summary.jsonl"),
    },
  };

  const lemmaFrequency = await loadLemmaFrequency(options.lemmaFrequency, report);
  const ruleStats = new Map<string, RuleStat>();
  const suspicious: SuspiciousRecord[] = [];

  for await (const line of readLines(options.nounParadigms)) {
    if (!line.trim()) {
      continue;
    }
    report.nounParadigmRowsRead += 1;
    if (report.nounParadigmRowsRead % options.progressEvery === 0) {
      console.error(`audit noun paradigms rows=${report.nounParadigmRowsRead}`);
    }

    let record: NounParadigmRecord;
    try {
      record = JSON.parse(line) as NounParadigmRecord;
    } catch {
      report.badJsonRows += 1;
      continue;
    }

    report.sourceCounts[record.source.primary] += 1;
    report.genderCounts[record.gender] += 1;
    updateCoverage(report, record);
    updateRuleStats(ruleStats, report, record);
    updateMobileAHypothesisCounts(report, record);

    const frequency = lemmaFrequency.get(record.key);
    const findings = auditRecord(record, frequency);
    if (findings.length === 0) {
      continue;
    }

    report.rowsWithFindings += 1;
    const severity = maxSeverity(findings);
    report.severityCounts[severity] += 1;
    for (const finding of findings) {
      report.findingCounts[finding.code] = (report.findingCounts[finding.code] ?? 0) + 1;
    }

    suspicious.push({
      key: record.key,
      lemma: record.lemma,
      normalizedLemma: record.normalizedLemma,
      gender: record.gender,
      confidence: record.confidence,
      totalFrequency: frequency?.totalFrequency ?? null,
      sourcePrimary: record.source.primary,
      riskScore: findings.reduce((sum, finding) => sum + finding.score, 0),
      severity,
      findings,
      forms: compactForms(record.forms),
      slotEvidence: compactSlotEvidence(record.slotSources),
      warnings: record.warnings,
      topForms: (frequency?.topForms ?? []).slice(0, 12),
    });
  }

  suspicious.sort((left, right) =>
    right.riskScore - left.riskScore ||
    (right.totalFrequency ?? 0) - (left.totalFrequency ?? 0) ||
    left.key.localeCompare(right.key),
  );

  const ruleSummary = [...ruleStats.values()]
    .map((stat): RuleStatOutput => ({
      rule: stat.rule,
      family: stat.family,
      records: stat.records.size,
      slotCounts: sortRecordByValue(stat.slotCounts),
      evidenceCount: stat.evidenceCount,
      totalEvidenceFrequency: stat.totalEvidenceFrequency,
      minConfidence: round(stat.minConfidence),
      maxConfidence: round(stat.maxConfidence),
    }))
    .sort((left, right) => right.records - left.records || left.rule.localeCompare(right.rule));

  await writeJsonl(report.outputFiles.suspiciousJsonl, suspicious.slice(0, options.top));
  await writeJsonl(report.outputFiles.ruleSummaryJsonl, ruleSummary);

  report.findingCounts = sortRecordByValue(report.findingCounts);
  report.ruleFamilyCounts = sortRecordByValue(report.ruleFamilyCounts);
  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `audited ${report.nounParadigmRowsRead} noun paradigms; findings=${report.rowsWithFindings}; ` +
      `top=${Math.min(options.top, suspicious.length)} out=${options.outDir}`,
  );
}

function updateMobileAHypothesisCounts(report: Report, record: NounParadigmRecord): void {
  const hasMobileAEvidence = recordUsesRulePrefix(record, "noun_mobile_a_");
  const hasMobileAPluralGroup = hasRuleEvidence(record, "nominativePlural", "noun_mobile_a_i") &&
    hasRuleEvidence(record, "dativePlural", "noun_mobile_a_ima");
  const hasMobileASingularButNonMobileGenitive = hasMobileASingularGroup(record) &&
    !hasRuleEvidence(record, "genitiveSingular", "noun_mobile_a_a");

  if (hasMobileAEvidence) {
    report.mobileAHypothesisCounts.recordsWithMobileAEvidence += 1;
  }
  if (hasMobileAPluralGroup) {
    report.mobileAHypothesisCounts.recordsWithMobileAPluralGroup += 1;
  }
  if (hasMobileASingularButNonMobileGenitive) {
    report.mobileAHypothesisCounts.recordsWithMobileASingularButNonMobileGenitive += 1;
  }
}

async function loadLemmaFrequency(file: string, report: Report): Promise<Map<string, LemmaFrequencyRecord>> {
  const records = new Map<string, LemmaFrequencyRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as LemmaFrequencyRecord;
    records.set(record.key, record);
    report.lemmaFrequencyRowsRead += 1;
  }

  return records;
}

function auditRecord(record: NounParadigmRecord, frequency: LemmaFrequencyRecord | undefined): Finding[] {
  const findings: Finding[] = [];
  const add = (finding: Finding): void => {
    findings.push(finding);
  };

  if (looksLikeBadLemma(record.normalizedLemma) || looksLikeBadLemma(record.latin)) {
    add({
      code: "bad_lemma_shape",
      severity: "review",
      message: "lemma contains spaces, punctuation, or extraction noise",
      evidence: `lemma=${record.lemma}; normalized=${record.normalizedLemma}`,
      score: 12,
    });
  }

  if (!frequency && record.source.primary !== "srwiktionary_declension") {
    add({
      code: "missing_lemma_frequency",
      severity: "review",
      message: "paradigm has no lemma-frequency record; corpus cannot confirm rule forms",
      score: 4,
    });
  }

  if (frequency && frequency.ambiguousFrequency > Math.max(100, frequency.totalFrequency * 0.25)) {
    add({
      code: "high_ambiguous_frequency",
      severity: "warning",
      message: "large share of corpus evidence for this lemma is ambiguous",
      evidence: `ambiguous=${frequency.ambiguousFrequency}; total=${frequency.totalFrequency}`,
      score: 18,
    });
  }

  const unsafeWarnings = record.warnings.filter((warning) => warning.startsWith("noun_paradigm_unsafe_"));
  if (unsafeWarnings.length > 0) {
    add({
      code: "unsafe_noun_paradigm",
      severity: "warning",
      message: "runtime must hide noun paradigm forms for this entry",
      evidence: unsafeWarnings.join(","),
      score: 26,
    });
  }

  if (record.forms.dativeSingular && record.forms.locativeSingular && record.forms.dativeSingular !== record.forms.locativeSingular) {
    add({
      code: "dat_loc_singular_mismatch",
      severity: "warning",
      message: "dative singular and locative singular differ",
      evidence: `dat.sg=${record.forms.dativeSingular}; loc.sg=${record.forms.locativeSingular}`,
      score: 18,
    });
  }

  const pluralDli = [record.forms.dativePlural, record.forms.locativePlural, record.forms.instrumentalPlural].filter(Boolean);
  if (new Set(pluralDli).size > 1) {
    add({
      code: "dli_plural_mismatch",
      severity: "warning",
      message: "dative/locative/instrumental plural forms differ",
      evidence: `dat.pl=${record.forms.dativePlural}; loc.pl=${record.forms.locativePlural}; ins.pl=${record.forms.instrumentalPlural}`,
      score: 20,
    });
  }

  if (record.forms.nominativePlural && !record.forms.accusativePlural && record.gender !== "n") {
    add({
      code: "nom_plural_without_acc_plural",
      severity: "review",
      message: "nominative plural exists but accusative plural is missing",
      evidence: `nom.pl=${record.forms.nominativePlural}`,
      score: 10,
    });
  }

  if (hasRuleEvidence(record, "accusativePlural", "noun_consonant_drop_e") && !hasTrustedPluralGroup(record)) {
    add({
      code: "weak_accusative_plural_e_without_group",
      severity: "warning",
      message: "accusative plural from weak consonant-drop e rule without a trusted plural group",
      evidence: record.slotSources.accusativePlural?.evidence,
      score: 24,
    });
  }

  auditMobileA(record, frequency, add);
  auditPalatalK(record, add);

  if (record.source.primary === "grammar_forms_rule" && record.warnings.includes("noun_forms_from_masculine_consonant_rule")) {
    const pluralCount = PLURAL_SLOTS.filter((slot) => record.forms[slot]).length;
    if (pluralCount > 0) {
      add({
        code: "risky_grammar_rule_kept_plural",
        severity: "warning",
        message: "risky masculine consonant grammar rule still has plural forms",
        evidence: `pluralSlots=${pluralCount}`,
        score: 18,
      });
    }
  }

  if (record.confidence < 0.6 && record.source.primary !== "none") {
    add({
      code: "low_confidence_paradigm",
      severity: "review",
      message: "paradigm has low confidence but still contains forms",
      evidence: `confidence=${record.confidence}; primary=${record.source.primary}`,
      score: 8,
    });
  }

  return findings.sort((left, right) => right.score - left.score || left.code.localeCompare(right.code));
}

function auditMobileA(
  record: NounParadigmRecord,
  frequency: LemmaFrequencyRecord | undefined,
  add: (finding: Finding) => void,
): void {
  const mobileSlots = SLOT_NAMES.filter((slot) => record.slotSources[slot]?.evidence.includes("noun_mobile_a_"));
  if (mobileSlots.length === 0) {
    return;
  }

  const mobilePluralGroup = hasRuleEvidence(record, "nominativePlural", "noun_mobile_a_i") &&
    hasRuleEvidence(record, "dativePlural", "noun_mobile_a_ima");
  const mobileSingularGroup = hasMobileASingularGroup(record);
  const expectedStem = mobileAStem(record.normalizedLemma);
  const expectedGenitiveSingular = expectedStem ? `${expectedStem}a` : null;

  if (mobilePluralGroup && !record.forms.genitivePlural) {
    add({
      code: "mobile_a_plural_without_genitive_plural",
      severity: "warning",
      message: "mobile-a plural group is attested but genitive plural is missing",
      evidence: `nom.pl=${record.forms.nominativePlural}; dat.pl=${record.forms.dativePlural}`,
      score: 18,
    });
  }

  if (mobileSingularGroup && expectedGenitiveSingular && record.forms.genitiveSingular !== expectedGenitiveSingular) {
    add({
      code: "mobile_a_singular_genitive_conflict",
      severity: "warning",
      message: "mobile-a singular group conflicts with genitive singular",
      evidence: `expected gen.sg=${expectedGenitiveSingular}; actual gen.sg=${record.forms.genitiveSingular}`,
      score: 30,
    });
  }

  const hypothesis = compareMobileAHypotheses(record.normalizedLemma, frequency);
  if (hypothesis && hypothesis.noDropDistinctFrequency > hypothesis.mobileDistinctFrequency * 0.5 && hypothesis.noDropDistinctFrequency >= 20) {
    add({
      code: "mobile_a_competing_no_drop_evidence",
      severity: "review",
      message: "corpus has substantial competing no-drop evidence for a mobile-a lemma",
      evidence: `mobile=${hypothesis.mobileDistinctFrequency}; noDrop=${hypothesis.noDropDistinctFrequency}`,
      score: 16,
    });
  }

  if (!mobilePluralGroup && mobileSlots.some((slot) => PLURAL_SLOTS.includes(slot))) {
    add({
      code: "partial_mobile_a_plural_group",
      severity: "review",
      message: "mobile-a plural evidence exists but does not form a full group",
      evidence: `slots=${mobileSlots.join(",")}`,
      score: 12,
    });
  }
}

function auditPalatalK(record: NounParadigmRecord, add: (finding: Finding) => void): void {
  const hasNomCi = hasKPalatalNominativeEvidence(record);
  const hasDliCima = hasRuleEvidence(record, "dativePlural", "noun_palatal_k_cima_to_k");

  if (hasNomCi !== hasDliCima) {
    add({
      code: "partial_k_palatal_plural_group",
      severity: "review",
      message: "k-palatal plural has only one side of the expected ci/cima group",
      evidence: `nom.pl=${record.forms.nominativePlural}; dat.pl=${record.forms.dativePlural}`,
      score: 14,
    });
  }

  if (hasNomCi && hasDliCima && !record.forms.genitivePlural) {
    add({
      code: "k_palatal_group_without_genitive_plural",
      severity: "warning",
      message: "k-palatal plural group is attested but genitive plural is missing",
      evidence: `nom.pl=${record.forms.nominativePlural}; dat.pl=${record.forms.dativePlural}`,
      score: 16,
    });
  }
}

function compareMobileAHypotheses(
  normalizedLemma: string,
  frequency: LemmaFrequencyRecord | undefined,
): { mobileDistinctFrequency: number; noDropDistinctFrequency: number } | null {
  const stem = mobileAStem(normalizedLemma);
  if (!stem || !frequency?.topForms?.length) {
    return null;
  }

  const frequencies = new Map<string, number>();
  for (const topForm of frequency.topForms) {
    const normalized = normalizeSerbianWord(topForm.form);
    frequencies.set(normalized, (frequencies.get(normalized) ?? 0) + topForm.totalFrequency);
  }

  const mobileDistinct = [`${stem}u`, `${stem}om`, `${stem}i`, `${stem}e`, `${stem}ima`];
  const noDropDistinct = [`${normalizedLemma}u`, `${normalizedLemma}om`, `${normalizedLemma}i`, `${normalizedLemma}e`, `${normalizedLemma}ima`];

  return {
    mobileDistinctFrequency: mobileDistinct.reduce((sum, form) => sum + (frequencies.get(form) ?? 0), 0),
    noDropDistinctFrequency: noDropDistinct.reduce((sum, form) => sum + (frequencies.get(form) ?? 0), 0),
  };
}

function updateCoverage(report: Report, record: NounParadigmRecord): void {
  const pluralCount = PLURAL_SLOTS.filter((slot) => record.forms[slot]).length;
  if (pluralCount > 0) {
    report.coverage.rowsWithAnyPlural += 1;
  }
  if (pluralCount === PLURAL_SLOTS.length) {
    report.coverage.rowsWithFullPluralSet += 1;
  }

  const singularObliqueCount = SINGULAR_OBLIQUE_EXCEPT_ACCUSATIVE.filter((slot) => record.forms[slot]).length;
  if (singularObliqueCount > 0) {
    report.coverage.rowsWithAnySingularOblique += 1;
  }
  if (singularObliqueCount === SINGULAR_OBLIQUE_EXCEPT_ACCUSATIVE.length) {
    report.coverage.rowsWithAllSingularObliqueExceptAccusative += 1;
  }
}

function updateRuleStats(
  ruleStats: Map<string, RuleStat>,
  report: Report,
  record: NounParadigmRecord,
): void {
  const rulesInRecord = new Set<string>();
  for (const [slot, source] of Object.entries(record.slotSources) as Array<[SlotName, SlotSource | undefined]>) {
    if (!source) {
      continue;
    }

    for (const rule of extractRules(source.evidence)) {
      rulesInRecord.add(rule);
      const stat = ruleStats.get(rule) ?? {
        rule,
        family: ruleFamily(rule),
        records: new Set<string>(),
        slotCounts: {},
        evidenceCount: 0,
        totalEvidenceFrequency: 0,
        minConfidence: Number.POSITIVE_INFINITY,
        maxConfidence: 0,
      };
      stat.records.add(record.key);
      stat.slotCounts[slot] = (stat.slotCounts[slot] ?? 0) + 1;
      stat.evidenceCount += 1;
      stat.totalEvidenceFrequency += extractEvidenceFrequency(source.evidence);
      stat.minConfidence = Math.min(stat.minConfidence, source.confidence);
      stat.maxConfidence = Math.max(stat.maxConfidence, source.confidence);
      ruleStats.set(rule, stat);
    }
  }

  for (const rule of rulesInRecord) {
    const family = ruleFamily(rule);
    report.ruleFamilyCounts[family] = (report.ruleFamilyCounts[family] ?? 0) + 1;
  }
}

function extractRules(evidence: string): string[] {
  const rules: string[] = [];
  const topFormMatch = evidence.match(/topForm:([^:]+):freq=/u);
  if (topFormMatch) {
    rules.push(topFormMatch[1]);
  }

  for (const match of evidence.matchAll(/(noun_[a-z0-9_]+?)(?::|$)/gu)) {
    rules.push(match[1]);
  }

  if (evidence.includes("derived_from_attested_nom_pl")) {
    rules.push("derived_from_attested_nom_pl");
  }
  if (evidence.includes("derived_from_attested_k_palatal_plural")) {
    rules.push("derived_from_attested_k_palatal_plural");
  }
  if (evidence.includes("derived_from_attested_k_palatal_dli_plural")) {
    rules.push("derived_from_attested_k_palatal_dli_plural");
  }
  if (evidence.includes("derived_from_attested_mobile_a_plural")) {
    rules.push("derived_from_attested_mobile_a_plural");
  }

  return unique(rules);
}

function extractEvidenceFrequency(evidence: string): number {
  const match = evidence.match(/:freq=(\d+)/u);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function ruleFamily(rule: string): string {
  if (rule.startsWith("noun_mobile_a_")) {
    return "noun_mobile_a";
  }
  if (rule.startsWith("noun_palatal_k_") || rule.includes("k_palatal")) {
    return "noun_palatal_k";
  }
  if (rule.startsWith("noun_consonant_drop_")) {
    return "noun_consonant_drop";
  }
  if (rule.startsWith("noun_f_")) {
    return "noun_feminine";
  }
  if (rule.startsWith("noun_neuter_")) {
    return "noun_neuter";
  }
  if (rule.startsWith("noun_l_alternation_")) {
    return "noun_l_alternation";
  }
  if (rule.startsWith("derived_")) {
    return "derived";
  }
  return "other";
}

function hasRuleEvidence(record: NounParadigmRecord, slot: SlotName, rule: string): boolean {
  return record.slotSources[slot]?.evidence.includes(rule) ?? false;
}

function hasKPalatalNominativeEvidence(record: NounParadigmRecord): boolean {
  return hasRuleEvidence(record, "nominativePlural", "noun_palatal_k_ci_to_k") ||
    hasRuleEvidence(record, "nominativePlural", "derived_from_attested_k_palatal_dli_plural");
}

function recordUsesRulePrefix(record: NounParadigmRecord, prefix: string): boolean {
  return Object.values(record.slotSources).some((source) => source?.evidence.includes(prefix));
}

function hasMobileASingularGroup(record: NounParadigmRecord): boolean {
  return (
    hasRuleEvidence(record, "dativeSingular", "noun_mobile_a_u") &&
    hasRuleEvidence(record, "instrumentalSingular", "noun_mobile_a_om")
  ) || (
    hasRuleEvidence(record, "genitiveSingular", "noun_mobile_a_a") &&
    hasRuleEvidence(record, "dativeSingular", "noun_mobile_a_u")
  );
}

function hasTrustedPluralGroup(record: NounParadigmRecord): boolean {
  return record.warnings.includes("corpus_plural_group_attested") ||
    hasRuleEvidence(record, "nominativePlural", "noun_mobile_a_i") ||
    hasKPalatalNominativeEvidence(record) ||
    hasRuleEvidence(record, "nominativePlural", "noun_consonant_drop_ovi") ||
    hasRuleEvidence(record, "nominativePlural", "noun_consonant_drop_evi");
}

function mobileAStem(normalizedLemma: string): string | null {
  const chars = [...normalizedLemma];
  if (chars.length < 4 || !isLikelyMobileALemma(normalizedLemma)) {
    return null;
  }
  return `${chars.slice(0, -2).join("")}${chars.at(-1) ?? ""}`;
}

function isLikelyMobileALemma(normalizedLemma: string): boolean {
  return ["ak", "ac", "ar", "at", "am", "as"].some((ending) => normalizedLemma.endsWith(ending));
}

function looksLikeBadLemma(value: string): boolean {
  const normalized = normalizeWhitespace(value);
  return normalized.length === 0 ||
    normalized.startsWith(".") ||
    normalized.includes(" ") ||
    /[0-9]/u.test(normalized) ||
    /[^a-zčćšžđ-]/u.test(normalized);
}

function compactForms(forms: Record<SlotName, string | null>): Partial<Record<SlotName, string | null>> {
  const result: Partial<Record<SlotName, string | null>> = {};
  for (const slot of SLOT_NAMES) {
    if (forms[slot]) {
      result[slot] = forms[slot];
    }
  }
  return result;
}

function compactSlotEvidence(slotSources: Partial<Record<SlotName, SlotSource>>): Partial<Record<SlotName, string>> {
  const result: Partial<Record<SlotName, string>> = {};
  for (const [slot, source] of Object.entries(slotSources) as Array<[SlotName, SlotSource | undefined]>) {
    if (source) {
      result[slot] = `${source.source}:${source.confidence}:${source.evidence}`;
    }
  }
  return result;
}

function maxSeverity(findings: Finding[]): Severity {
  if (findings.some((finding) => finding.severity === "error")) {
    return "error";
  }
  if (findings.some((finding) => finding.severity === "warning")) {
    return "warning";
  }
  return "review";
}

function normalizeSerbianWord(value: string | undefined): string {
  return stripSerbianAccentMarks(cyrillicToLatin(normalizeWhitespace(value ?? "")))
    .toLocaleLowerCase("sr")
    .replace(/[^a-zčćšžđ\s-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
}

function sortRecordByValue<T extends number>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort((left, right) => right[1] - left[1]));
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function writeJsonl(file: string, records: unknown[]): Promise<void> {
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

function parseArgs(args: string[]): Options {
  const options: Options = {
    nounParadigms: "data/grammar-index/noun-paradigms.jsonl",
    lemmaFrequency: "data/lemma-index/lemma-frequency.jsonl",
    outDir: "data/grammar-index/audit",
    top: 300,
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];
    if (arg === "--noun-paradigms") {
      options.nounParadigms = requireValue(arg, next);
      index += 1;
    } else if (arg === "--lemma-frequency") {
      options.lemmaFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--top") {
      options.top = parsePositiveInt(requireValue(arg, next), arg);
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
  node scripts/setup/audit-noun-paradigms.ts [options]

Options:
  --noun-paradigms <file>    Input noun paradigms JSONL. Default: data/grammar-index/noun-paradigms.jsonl.
  --lemma-frequency <file>   Input lemma frequency JSONL. Default: data/lemma-index/lemma-frequency.jsonl.
  --out-dir <dir>            Output audit directory. Default: data/grammar-index/audit.
  --top <n>                  Write top suspicious records. Default: 300.
  --progress-every <n>       Progress log interval. Default: 50000.

Outputs:
  <out-dir>/noun-paradigms-audit-report.json
  <out-dir>/noun-paradigms-suspicious.jsonl
  <out-dir>/noun-paradigms-rule-summary.jsonl
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
