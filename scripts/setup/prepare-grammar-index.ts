import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { cyrillicToLatin, normalizeWhitespace, stripSerbianAccentMarks } from "../utils/serbian.ts";

type Options = {
  lemmas: string;
  lemmaFrequency: string;
  overrides: string;
  outDir: string;
  progressEvery: number;
};

type SupportedPos = "noun" | "verb" | "adjective";
type Gender = "m" | "f" | "n" | "unknown";
type Aspect = "perfective" | "imperfective" | "biaspectual" | "unknown";

type LemmaRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma?: string;
  posCandidates: string[];
  forms?: {
    declension?: Record<string, unknown>;
    grammarTemplates?: Array<Record<string, string>>;
  };
  confidence?: {
    score: number;
    level: string;
  };
  warnings?: string[];
  primary?: {
    title?: string;
    url?: string;
  };
};

type LemmaFrequencyRecord = {
  key: string;
  totalFrequency: number;
  topForms?: Array<{
    form: string;
    totalFrequency: number;
    status: "linked" | "ambiguous";
    matchType: "alias" | "declension" | "rule";
    rule?: string;
    confidence: number;
  }>;
};

type CasePair = {
  sg: string | null;
  pl: string | null;
};

type NounGrammar = {
  kind: "noun";
  gender: Gender;
  nominativePlural: string | null;
  cases: {
    gen: CasePair;
    acc: CasePair;
    dat: CasePair;
    loc: CasePair;
    ins: CasePair;
  };
};

type VerbGrammar = {
  kind: "verb";
  aspect: Aspect;
  present: {
    "1sg": string | null;
    "3sg": string | null;
    "3pl": string | null;
  };
  pastParticipleSg: {
    masculine: string | null;
    feminine: string | null;
  } | null;
};

type AdjectiveGrammar = {
  kind: "adjective";
  baseMasculineSg: string;
  comparative: string | null;
  superlative: string | null;
};

type Grammar = NounGrammar | VerbGrammar | AdjectiveGrammar;

type GrammarRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  normalizedLemma: string;
  pos: SupportedPos;
  grammar: Grammar;
  source: {
    primary: "manual_override" | "srwiktionary_declension" | "rules";
    evidence: string[];
  };
  confidence: number;
  missingFields: string[];
  warnings: string[];
};

type ManualOverrideRecord = Partial<GrammarRecord> & {
  key: string;
  pos?: SupportedPos;
  grammar: Grammar;
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    lemmas: string;
    lemmaFrequency: string;
    overrides: string;
  };
  supportedPos: SupportedPos[];
  lemmaFrequencyRowsRead: number;
  overridesRead: number;
  lemmaRowsRead: number;
  lemmaRowsSkippedUnsupportedPos: number;
  grammarRowsWritten: number;
  sourceCounts: Record<GrammarRecord["source"]["primary"], number>;
  posCounts: Record<SupportedPos, number>;
  recordsWithMissingFields: number;
  missingFieldCounts: Record<string, number>;
  warningCounts: Record<string, number>;
  outputFiles: {
    grammarFormsJsonl: string;
    reportJson: string;
  };
};

const SUPPORTED_POS = new Set<SupportedPos>(["noun", "verb", "adjective"]);

const PALATALS = new Set(["j", "lj", "nj", "ć", "đ", "č", "dž", "š", "ž", "c"]);
const IRREGULAR_ADJECTIVE_COMPARATIVES: Record<string, string> = {
  dobar: "bolji",
  velik: "veći",
  veliki: "veći",
  mali: "manji",
  malen: "manji",
  loš: "gori",
  zao: "gori",
  lak: "lakši",
  lep: "lepši",
  lijep: "ljepši",
  visok: "viši",
  nizak: "niži",
  kratak: "kraći",
  dug: "duži",
  mlad: "mlađi",
  star: "stariji",
  brz: "brži",
  skup: "skuplji",
  jeftin: "jeftiniji",
  blizak: "bliži",
  dalek: "dalji",
};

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
      lemmas: options.lemmas,
      lemmaFrequency: options.lemmaFrequency,
      overrides: options.overrides,
    },
    supportedPos: ["noun", "verb", "adjective"],
    lemmaFrequencyRowsRead: 0,
    overridesRead: 0,
    lemmaRowsRead: 0,
    lemmaRowsSkippedUnsupportedPos: 0,
    grammarRowsWritten: 0,
    sourceCounts: {
      manual_override: 0,
      srwiktionary_declension: 0,
      rules: 0,
    },
    posCounts: {
      noun: 0,
      verb: 0,
      adjective: 0,
    },
    recordsWithMissingFields: 0,
    missingFieldCounts: {},
    warningCounts: {},
    outputFiles: {
      grammarFormsJsonl: join(options.outDir, "grammar-forms.jsonl"),
      reportJson: join(options.outDir, "grammar-forms-report.json"),
    },
  };

  const frequencyByKey = await loadLemmaFrequency(options.lemmaFrequency, options, report);
  const overridesByKey = await loadOverrides(options.overrides, report);

  const out = createWriteStream(report.outputFiles.grammarFormsJsonl, { encoding: "utf8" });
  const seenKeys = new Set<string>();

  try {
    for await (const line of readLines(options.lemmas)) {
      if (!line.trim()) {
        continue;
      }

      report.lemmaRowsRead += 1;
      if (report.lemmaRowsRead % options.progressEvery === 0) {
        console.error(`lemma rows=${report.lemmaRowsRead} grammar_rows=${report.grammarRowsWritten}`);
      }

      const lemma = JSON.parse(line) as LemmaRecord;
      const supported = (lemma.posCandidates ?? []).filter((pos): pos is SupportedPos => SUPPORTED_POS.has(pos as SupportedPos));
      if (supported.length === 0) {
        report.lemmaRowsSkippedUnsupportedPos += 1;
        continue;
      }

      for (const pos of supported) {
        const key = grammarKey(lemma, pos);
        const override = overridesByKey.get(key);
        const record = override
          ? normalizeOverride(override, lemma, pos)
          : buildGrammarRecord(lemma, pos, frequencyByKey.get(key) ?? frequencyByKey.get(lemma.key));

        if (seenKeys.has(record.key)) {
          continue;
        }
        seenKeys.add(record.key);
        await writeJsonLine(out, record);
        updateReport(report, record);
      }
    }
  } finally {
    out.end();
    await once(out, "finish");
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(
    `grammar_forms=${report.grammarRowsWritten} missing=${report.recordsWithMissingFields} out=${options.outDir}`,
  );
}

async function loadLemmaFrequency(
  file: string,
  options: Options,
  report: Report,
): Promise<Map<string, LemmaFrequencyRecord>> {
  const records = new Map<string, LemmaFrequencyRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as LemmaFrequencyRecord;
    records.set(record.key, record);
    report.lemmaFrequencyRowsRead += 1;
    if (report.lemmaFrequencyRowsRead % options.progressEvery === 0) {
      console.error(`lemma-frequency rows=${report.lemmaFrequencyRowsRead}`);
    }
  }

  return records;
}

async function loadOverrides(file: string, report: Report): Promise<Map<string, ManualOverrideRecord>> {
  const records = new Map<string, ManualOverrideRecord>();

  try {
    for await (const line of readLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line) as ManualOverrideRecord;
      records.set(record.key, record);
      report.overridesRead += 1;
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== "ENOENT") {
      throw error;
    }
  }

  return records;
}

function normalizeOverride(override: ManualOverrideRecord, lemma: LemmaRecord, pos: SupportedPos): GrammarRecord {
  const missingFields = override.missingFields ?? collectMissingFields(override.grammar);
  return {
    key: override.key,
    lemma: override.lemma ?? lemma.lemma,
    cyrillic: override.cyrillic ?? lemma.cyrillic,
    latin: override.latin ?? normalizeSerbianWord(lemma.latin || lemma.lemma),
    normalizedLemma: override.normalizedLemma ?? normalizeSerbianWord(lemma.latin || lemma.lemma),
    pos: override.pos ?? pos,
    grammar: override.grammar,
    source: override.source ?? {
      primary: "manual_override",
      evidence: ["grammar-overrides.manual.jsonl"],
    },
    confidence: override.confidence ?? 1,
    missingFields,
    warnings: unique([...(override.warnings ?? []), ...warningIfMissing(missingFields)]),
  };
}

function buildGrammarRecord(
  lemma: LemmaRecord,
  pos: SupportedPos,
  frequency: LemmaFrequencyRecord | undefined,
): GrammarRecord {
  if (pos === "noun") {
    return buildNounRecord(lemma, frequency);
  }
  if (pos === "verb") {
    return buildVerbRecord(lemma, frequency);
  }
  return buildAdjectiveRecord(lemma);
}

function buildNounRecord(lemma: LemmaRecord, frequency: LemmaFrequencyRecord | undefined): GrammarRecord {
  const warnings = [...(lemma.warnings ?? [])];
  const evidence = [`lemma:${lemma.key}`];
  const gender = extractGender(lemma) ?? inferGender(lemma);
  let grammar: NounGrammar | null = null;
  let primary: GrammarRecord["source"]["primary"] = "rules";
  let confidence = 0.55;

  const explicit = nounFromDeclension(lemma, gender);
  if (explicit) {
    grammar = explicit;
    primary = "srwiktionary_declension";
    confidence = 0.95;
    evidence.push("srwiktionary_declension");
  } else {
    grammar = nounFromRules(lemma, gender, warnings);
    evidence.push("serbian_noun_rules");
    if (gender === "f" || gender === "n") {
      confidence = 0.72;
    }
    if (frequency?.topForms?.some((form) => form.status === "ambiguous")) {
      warnings.push("corpus_forms_include_ambiguous_links");
      confidence -= 0.05;
    }
  }

  if (gender === "unknown") {
    warnings.push("missing_noun_gender");
  }

  return finalizeRecord(lemma, "noun", grammar, primary, evidence, confidence, warnings);
}

function nounFromDeclension(lemma: LemmaRecord, gender: Gender): NounGrammar | null {
  const declension = lemma.forms?.declension;
  if (!declension || Object.keys(declension).length === 0) {
    return null;
  }

  const grammar: NounGrammar = {
    kind: "noun",
    gender,
    nominativePlural: readDeclensionValue(declension, "ном_мн"),
    cases: {
      gen: {
        sg: readDeclensionValue(declension, "ген_јед"),
        pl: readDeclensionValue(declension, "ген_мн"),
      },
      acc: {
        sg: readDeclensionValue(declension, "аку_јед"),
        pl: readDeclensionValue(declension, "аку_мн"),
      },
      dat: {
        sg: readDeclensionValue(declension, "дат_јед"),
        pl: readDeclensionValue(declension, "дат_мн"),
      },
      loc: {
        sg: readDeclensionValue(declension, "лок_јед"),
        pl: readDeclensionValue(declension, "лок_мн"),
      },
      ins: {
        sg: readDeclensionValue(declension, "инс_јед"),
        pl: readDeclensionValue(declension, "инс_мн"),
      },
    },
  };

  return grammar;
}

function nounFromRules(lemma: LemmaRecord, gender: Gender, warnings: string[]): NounGrammar {
  const latin = normalizeSerbianWord(lemma.latin || lemma.lemma);
  const base = latin;
  const emptyCases = (): NounGrammar["cases"] => ({
    gen: { sg: null, pl: null },
    acc: { sg: null, pl: null },
    dat: { sg: null, pl: null },
    loc: { sg: null, pl: null },
    ins: { sg: null, pl: null },
  });

  if (gender === "f" && base.endsWith("a") && base.length > 2) {
    const stem = base.slice(0, -1);
    warnings.push("noun_forms_from_regular_feminine_a_rule");
    return {
      kind: "noun",
      gender,
      nominativePlural: null,
      cases: {
        gen: { sg: `${stem}e`, pl: base },
        acc: { sg: `${stem}u`, pl: `${stem}e` },
        dat: { sg: `${stem}i`, pl: `${stem}ama` },
        loc: { sg: `${stem}i`, pl: `${stem}ama` },
        ins: { sg: `${stem}om`, pl: `${stem}ama` },
      },
    };
  }

  if (gender === "n" && (base.endsWith("e") || base.endsWith("o")) && base.length > 2) {
    const stem = base.slice(0, -1);
    const instrumentalEnding = base.endsWith("e") ? "em" : "om";
    warnings.push("noun_forms_from_regular_neuter_rule");
    return {
      kind: "noun",
      gender,
      nominativePlural: `${stem}a`,
      cases: {
        gen: { sg: `${stem}a`, pl: `${stem}a` },
        acc: { sg: base, pl: `${stem}a` },
        dat: { sg: `${stem}u`, pl: `${stem}ima` },
        loc: { sg: `${stem}u`, pl: `${stem}ima` },
        ins: { sg: `${stem}${instrumentalEnding}`, pl: `${stem}ima` },
      },
    };
  }

  if (gender === "m" && base.endsWith("ao") && base.length > 3) {
    const stem = `${base.slice(0, -2)}l`;
    warnings.push("noun_forms_from_masculine_ao_l_alternation_rule");
    warnings.push("masculine_accusative_singular_assumed_inanimate");
    return {
      kind: "noun",
      gender,
      nominativePlural: `${stem}ovi`,
      cases: {
        gen: { sg: `${stem}a`, pl: `${stem}ova` },
        acc: { sg: base, pl: `${stem}ove` },
        dat: { sg: `${stem}u`, pl: `${stem}ovima` },
        loc: { sg: `${stem}u`, pl: `${stem}ovima` },
        ins: { sg: `${stem}om`, pl: `${stem}ovima` },
      },
    };
  }

  if (gender === "m" && /[bcčćdđfghjklmnprsštvzž]$/u.test(base)) {
    const insEnding = endsWithPalatal(base) ? "em" : "om";
    warnings.push("noun_forms_from_masculine_consonant_rule");
    warnings.push("masculine_accusative_singular_requires_animacy_review");
    return {
      kind: "noun",
      gender,
      nominativePlural: null,
      cases: {
        gen: { sg: `${base}a`, pl: null },
        acc: { sg: null, pl: `${base}e` },
        dat: { sg: `${base}u`, pl: `${base}ima` },
        loc: { sg: `${base}u`, pl: `${base}ima` },
        ins: { sg: `${base}${insEnding}`, pl: `${base}ima` },
      },
    };
  }

  warnings.push("noun_rule_not_available");
  return {
    kind: "noun",
    gender,
    nominativePlural: null,
    cases: emptyCases(),
  };
}

function buildVerbRecord(lemma: LemmaRecord, frequency: LemmaFrequencyRecord | undefined): GrammarRecord {
  const warnings = [...(lemma.warnings ?? [])];
  const evidence = [`lemma:${lemma.key}`];
  const latin = normalizeSerbianWord(lemma.latin || lemma.lemma);
  const presentFromCorpus = extractPresentFromTopForms(frequency);
  const present = completePresent(presentFromCorpus, latin, warnings, evidence);
  const pastParticiple = extractPastParticiple(frequency, latin, warnings, evidence);
  const requiresPastParticiple = latin.endsWith("ći") || latin.endsWith("sti");

  if (requiresPastParticiple && (!pastParticiple || !pastParticiple.masculine || !pastParticiple.feminine)) {
    warnings.push("missing_required_past_participle_for_ci_or_sti_verb");
  }

  const grammar: VerbGrammar = {
    kind: "verb",
    aspect: "unknown",
    present,
    pastParticipleSg: pastParticiple,
  };

  warnings.push("verb_aspect_not_available_in_current_sources");
  let confidence = present["1sg"] && present["3sg"] && present["3pl"] ? 0.68 : 0.42;
  if (presentFromCorpus.usedCorpusForms) {
    confidence += 0.08;
  }

  return finalizeRecord(lemma, "verb", grammar, "rules", evidence, confidence, warnings);
}

function extractPresentFromTopForms(frequency: LemmaFrequencyRecord | undefined): VerbGrammar["present"] & { usedCorpusForms?: boolean } {
  const present: VerbGrammar["present"] & { usedCorpusForms?: boolean } = {
    "1sg": null,
    "3sg": null,
    "3pl": null,
  };

  for (const topForm of frequency?.topForms ?? []) {
    const rule = topForm.rule ?? "";
    const form = normalizeSerbianWord(topForm.form);
    if (!rule.startsWith("verb_present_")) {
      continue;
    }
    if (topForm.status !== "linked" || topForm.confidence < 74) {
      continue;
    }
    const slot = presentSlotFromRule(rule);
    if (!slot) {
      continue;
    }
    if (!present[slot]) {
      present[slot] = form;
      present.usedCorpusForms = true;
    }
  }

  return present;
}

function completePresent(
  present: VerbGrammar["present"],
  latin: string,
  warnings: string[],
  evidence: string[],
): VerbGrammar["present"] {
  const cleanPresent: VerbGrammar["present"] = {
    "1sg": present["1sg"],
    "3sg": present["3sg"],
    "3pl": present["3pl"],
  };
  const fallback = inferRegularPresent(latin);

  if (!fallback && cleanPresent["1sg"] && cleanPresent["3sg"] && cleanPresent["3pl"]) {
    evidence.push("corpus_top_forms_present");
    return cleanPresent;
  }

  if (!fallback) {
    warnings.push("verb_present_inference_not_available");
    return cleanPresent;
  }

  let changedByFallback = false;
  for (const slot of ["1sg", "3sg", "3pl"] as const) {
    const corpusValue = cleanPresent[slot];
    const fallbackValue = fallback.present[slot];
    if (!corpusValue) {
      cleanPresent[slot] = fallbackValue;
      changedByFallback = true;
    } else if (corpusValue !== fallbackValue) {
      cleanPresent[slot] = fallbackValue;
      changedByFallback = true;
      warnings.push(`verb_present_corpus_${slot}_conflicts_with_${fallback.rule}`);
    }
  }

  if (changedByFallback) {
    warnings.push(`verb_present_from_${fallback.rule}`);
  } else {
    evidence.push("corpus_top_forms_present");
  }
  evidence.push(fallback.rule);
  return cleanPresent;
}

function inferRegularPresent(latin: string): { rule: string; present: VerbGrammar["present"] } | null {
  if (latin.endsWith("ovati") && latin.length > 6) {
    const stem = latin.slice(0, -5);
    return {
      rule: "verb_present_regular_ovati",
      present: {
        "1sg": `${stem}ujem`,
        "3sg": `${stem}uje`,
        "3pl": `${stem}uju`,
      },
    };
  }
  if (latin.endsWith("evati") && latin.length > 6) {
    const stem = latin.slice(0, -5);
    return {
      rule: "verb_present_regular_evati",
      present: {
        "1sg": `${stem}ujem`,
        "3sg": `${stem}uje`,
        "3pl": `${stem}uju`,
      },
    };
  }
  if (latin.endsWith("ivati") && latin.length > 6) {
    const stem = latin.slice(0, -5);
    return {
      rule: "verb_present_regular_ivati",
      present: {
        "1sg": `${stem}ujem`,
        "3sg": `${stem}uje`,
        "3pl": `${stem}uju`,
      },
    };
  }
  if (latin.endsWith("nuti") && latin.length > 5) {
    const stem = latin.slice(0, -3);
    return {
      rule: "verb_present_regular_nuti",
      present: {
        "1sg": `${stem}em`,
        "3sg": `${stem}e`,
        "3pl": `${stem}u`,
      },
    };
  }
  if (latin.endsWith("iti") && latin.length > 4) {
    const stem = latin.slice(0, -3);
    return {
      rule: "verb_present_regular_iti",
      present: {
        "1sg": `${stem}im`,
        "3sg": `${stem}i`,
        "3pl": `${stem}e`,
      },
    };
  }
  return null;
}

function extractPastParticiple(
  frequency: LemmaFrequencyRecord | undefined,
  latin: string,
  warnings: string[],
  evidence: string[],
): VerbGrammar["pastParticipleSg"] {
  let masculine: string | null = null;
  let feminine: string | null = null;

  for (const topForm of frequency?.topForms ?? []) {
    const rule = topForm.rule ?? "";
    if (!rule.startsWith("verb_past_")) {
      continue;
    }
    const form = normalizeSerbianWord(topForm.form);
    if (rule.includes("_io_") || rule.includes("_ao_") || rule.includes("_eo_")) {
      masculine ??= form;
    } else if (rule.includes("_ila_") || rule.includes("_ala_") || rule.includes("_ela_")) {
      feminine ??= form;
    }
  }

  if (masculine || feminine) {
    evidence.push("corpus_top_forms_past_participle");
    return { masculine, feminine };
  }

  const inferred = inferRegularPastParticiple(latin);
  if (inferred) {
    warnings.push(`verb_past_participle_from_${inferred.rule}`);
    evidence.push(inferred.rule);
    return inferred.value;
  }

  return null;
}

function inferRegularPastParticiple(latin: string): { rule: string; value: NonNullable<VerbGrammar["pastParticipleSg"]> } | null {
  if (latin.endsWith("iti") && latin.length > 4) {
    const stem = latin.slice(0, -3);
    return {
      rule: "verb_past_regular_iti",
      value: { masculine: `${stem}io`, feminine: `${stem}ila` },
    };
  }
  if (latin.endsWith("ati") && latin.length > 4) {
    const stem = latin.slice(0, -3);
    return {
      rule: "verb_past_regular_ati",
      value: { masculine: `${stem}ao`, feminine: `${stem}ala` },
    };
  }
  if (latin.endsWith("eti") && latin.length > 4) {
    const stem = latin.slice(0, -3);
    return {
      rule: "verb_past_regular_eti",
      value: { masculine: `${stem}eo`, feminine: `${stem}ela` },
    };
  }
  return null;
}

function presentSlotFromRule(rule: string): keyof VerbGrammar["present"] | null {
  const match = /^verb_present_(.+)_to_/u.exec(rule);
  const ending = match?.[1];
  if (!ending) {
    return null;
  }
  if (ending === "im" || ending === "am" || ending === "em") {
    return "1sg";
  }
  if (ending === "i" || ending === "a") {
    return "3sg";
  }
  if (ending === "e" || ending === "aju" || ending === "u") {
    return "3pl";
  }
  return null;
}

function buildAdjectiveRecord(lemma: LemmaRecord): GrammarRecord {
  const warnings = [...(lemma.warnings ?? [])];
  const evidence = [`lemma:${lemma.key}`];
  const base = normalizeAdjectiveBase(lemma, warnings);
  const comparative = inferComparative(base, warnings);
  const grammar: AdjectiveGrammar = {
    kind: "adjective",
    baseMasculineSg: base,
    comparative,
    superlative: comparative ? `naj${comparative}` : null,
  };

  if (comparative) {
    evidence.push("serbian_adjective_comparative_rules");
  }

  return finalizeRecord(lemma, "adjective", grammar, "rules", evidence, comparative ? 0.62 : 0.45, warnings);
}

function normalizeAdjectiveBase(lemma: LemmaRecord, warnings: string[]): string {
  const latin = normalizeSerbianWord(lemma.latin || lemma.lemma);
  if (latin.endsWith("i") && latin.length > 3) {
    warnings.push("adjective_definite_i_removed_for_front_headword");
    return latin.slice(0, -1);
  }
  return latin;
}

function inferComparative(base: string, warnings: string[]): string | null {
  const irregularComparative = IRREGULAR_ADJECTIVE_COMPARATIVES[base];
  if (irregularComparative) {
    warnings.push("adjective_comparative_from_irregular_dictionary");
    return irregularComparative;
  }
  if (base.endsWith("an") && base.length > 3) {
    warnings.push("adjective_comparative_from_an_to_niji_rule");
    return `${base.slice(0, -2)}niji`;
  }
  if (base.endsWith("ak") && base.length > 3) {
    warnings.push("adjective_comparative_for_ak_requires_review");
    return null;
  }
  warnings.push("adjective_comparative_rule_not_available");
  return null;
}

function finalizeRecord(
  lemma: LemmaRecord,
  pos: SupportedPos,
  grammar: Grammar,
  primary: GrammarRecord["source"]["primary"],
  evidence: string[],
  confidence: number,
  warnings: string[],
): GrammarRecord {
  const missingFields = collectMissingFields(grammar);
  return {
    key: grammarKey(lemma, pos),
    lemma: lemma.lemma,
    cyrillic: lemma.cyrillic,
    latin: normalizeSerbianWord(lemma.latin || lemma.lemma),
    normalizedLemma: normalizeSerbianWord(lemma.normalizedLemma || lemma.latin || lemma.lemma),
    pos,
    grammar,
    source: {
      primary,
      evidence: unique(evidence),
    },
    confidence: round(Math.max(0, Math.min(1, confidence))),
    missingFields,
    warnings: unique([...warnings, ...warningIfMissing(missingFields)]),
  };
}

function collectMissingFields(grammar: Grammar): string[] {
  const missing: string[] = [];

  if (grammar.kind === "noun") {
    if (grammar.gender === "unknown") {
      missing.push("grammar.gender");
    }
    if (!grammar.nominativePlural && grammar.gender === "m") {
      missing.push("grammar.nominativePlural");
    }
    for (const [caseName, pair] of Object.entries(grammar.cases)) {
      if (!pair.sg) {
        missing.push(`grammar.cases.${caseName}.sg`);
      }
      if (!pair.pl) {
        missing.push(`grammar.cases.${caseName}.pl`);
      }
    }
  } else if (grammar.kind === "verb") {
    if (grammar.aspect === "unknown") {
      missing.push("grammar.aspect");
    }
    for (const slot of ["1sg", "3sg", "3pl"] as const) {
      if (!grammar.present[slot]) {
        missing.push(`grammar.present.${slot}`);
      }
    }
  } else {
    if (!grammar.comparative) {
      missing.push("grammar.comparative");
    }
    if (!grammar.superlative) {
      missing.push("grammar.superlative");
    }
  }

  return missing;
}

function warningIfMissing(missingFields: string[]): string[] {
  return missingFields.length > 0 ? ["grammar_has_missing_fields"] : [];
}

function readDeclensionValue(declension: Record<string, unknown>, key: string): string | null {
  const value = declension[key];
  if (Array.isArray(value)) {
    const selected = value.find((item) => typeof item === "string" && /[a-zčćšžđ]/iu.test(item)) ?? value[0];
    return typeof selected === "string" ? normalizeSerbianWord(selected) : null;
  }
  if (typeof value === "string") {
    return normalizeSerbianWord(value);
  }
  return null;
}

function extractGender(lemma: LemmaRecord): Gender | null {
  for (const template of lemma.forms?.grammarTemplates ?? []) {
    const raw = template["род"] ?? template.gender;
    if (!raw) {
      continue;
    }
    if (raw === "м" || raw === "m") {
      return "m";
    }
    if (raw === "ж" || raw === "f") {
      return "f";
    }
    if (raw === "с" || raw === "n") {
      return "n";
    }
  }
  return null;
}

function inferGender(lemma: LemmaRecord): Gender {
  const latin = normalizeSerbianWord(lemma.latin || lemma.lemma);
  if (latin.endsWith("a")) {
    return "f";
  }
  if (latin.endsWith("e") || latin.endsWith("o")) {
    return "n";
  }
  if (/^[a-zčćšžđ]+$/u.test(latin)) {
    return "m";
  }
  return "unknown";
}

function grammarKey(lemma: LemmaRecord, pos: SupportedPos): string {
  if ((lemma.posCandidates ?? []).length === 1 && lemma.key.endsWith(`|${pos}`)) {
    return lemma.key;
  }
  return `${normalizeSerbianWord(lemma.latin || lemma.lemma)}|${pos}`;
}

function endsWithPalatal(value: string): boolean {
  for (const palatal of [...PALATALS].sort((a, b) => b.length - a.length)) {
    if (value.endsWith(palatal)) {
      return true;
    }
  }
  return false;
}

function updateReport(report: Report, record: GrammarRecord): void {
  report.grammarRowsWritten += 1;
  report.sourceCounts[record.source.primary] += 1;
  report.posCounts[record.pos] += 1;

  if (record.missingFields.length > 0) {
    report.recordsWithMissingFields += 1;
  }
  for (const field of record.missingFields) {
    report.missingFieldCounts[field] = (report.missingFieldCounts[field] ?? 0) + 1;
  }
  for (const warning of record.warnings) {
    report.warningCounts[warning] = (report.warningCounts[warning] ?? 0) + 1;
  }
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
    lemmas: "data/wiktionary-sr/lemmas.merged.jsonl",
    lemmaFrequency: "data/lemma-index/lemma-frequency.jsonl",
    overrides: "data/grammar-index/grammar-overrides.manual.jsonl",
    outDir: "data/grammar-index",
    progressEvery: 50000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--lemmas") {
      options.lemmas = requireValue(arg, next);
      index += 1;
    } else if (arg === "--lemma-frequency") {
      options.lemmaFrequency = requireValue(arg, next);
      index += 1;
    } else if (arg === "--overrides") {
      options.overrides = requireValue(arg, next);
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
  node scripts/setup/prepare-grammar-index.ts [options]

Options:
  --lemmas <file>            Input merged Serbian Wiktionary lemmas. Default: data/wiktionary-sr/lemmas.merged.jsonl.
  --lemma-frequency <file>   Input lemma frequency/top forms. Default: data/lemma-index/lemma-frequency.jsonl.
  --overrides <file>         Manual grammar overrides JSONL. Default: data/grammar-index/grammar-overrides.manual.jsonl.
  --out-dir <dir>            Output directory. Default: data/grammar-index.
  --progress-every <n>       Log progress every n rows. Default: 50000.

Output:
  <out-dir>/grammar-forms.jsonl
  <out-dir>/grammar-forms-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`prepare-grammar-index failed: ${message}`);
  process.exitCode = 1;
});
