import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines, writeJsonLine } from "../utils/jsonl.ts";
import { normalizeWhitespace } from "../utils/serbian.ts";
import type { SenseHintProfile } from "../utils/word-list.ts";

type Options = {
  usageExamples?: string;
  dangerousWords?: string;
  grammarForms: string;
  nounParadigms: string;
  nounAnimacy: string;
  outDir?: string;
  examplesPerCard: number;
  candidateExamplesPerCard: number;
  progressEvery: number;
};

type UsageExample = {
  form: string;
  normalizedForm: string;
  sentence: string;
  source: string;
  sentenceId: number;
  corpusScore: number;
  selectionScore: number;
  qualityFlags: string[];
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
  examples: UsageExample[];
  status: "ok" | "few_examples" | "no_examples";
};

type DangerousCandidate = {
  ruFalseFriend: string;
  risk: "high" | "medium" | "low";
  evidence?: {
    sharedMeaningTokens?: string[];
    reasons?: string[];
  };
};

type DangerousWordRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  dangerStatus: "confirmed_dangerous" | "unknown";
  dangerMarker: "!" | "";
  confirmed: DangerousCandidate[];
  notes: string[];
};

type GrammarCasePair = {
  sg: string | null;
  pl: string | null;
};

type NounGrammar = {
  kind: "noun";
  gender: "m" | "f" | "n" | "unknown";
  nominativePlural: string | null;
  cases: {
    gen: GrammarCasePair;
    acc: GrammarCasePair;
    dat: GrammarCasePair;
    loc: GrammarCasePair;
    ins: GrammarCasePair;
  };
};

type VerbGrammar = {
  kind: "verb";
  aspect: "perfective" | "imperfective" | "biaspectual" | "unknown";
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
  latin?: string;
  pos: string;
  grammar: Grammar;
  source: {
    primary: string;
    evidence: string[];
  };
  confidence: number;
  missingFields: string[];
  warnings: string[];
};

type NounParadigmForms = {
  nominativePlural: string | null;
  genitivePlural: string | null;
  accusativePlural: string | null;
  dativePlural: string | null;
  locativePlural: string | null;
  instrumentalPlural: string | null;
  genitiveSingular: string | null;
  accusativeSingular: string | null;
  dativeSingular: string | null;
  locativeSingular: string | null;
  instrumentalSingular: string | null;
};

type NounParadigmRecord = {
  key: string;
  latin: string;
  gender: NounGrammar["gender"];
  forms: NounParadigmForms;
  confidence: number;
  source: {
    primary: string;
    evidence: string[];
  };
  missingFields: string[];
  warnings: string[];
};

type NounAnimacyRecord = {
  key: string;
  animacy: "animate" | "inanimate" | "mixed" | "unknown";
  confidence: number;
  source: {
    primary: string;
    evidence: string[];
  };
  warnings: string[];
};

type CardGrammar = {
  key: string | null;
  source: GrammarRecord["source"] | null;
  confidence: number | null;
  record: Grammar | null;
  nounParadigmKey: string | null;
  nounAnimacyKey: string | null;
  frontLines: string[];
  missingFields: string[];
  warnings: string[];
};

type CardDraftStatus = "needs_llm" | "blocked_no_examples";

type CardDraftRecord = {
  rank: number;
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  frontDraft: string;
  front: {
    dangerMarker: "!" | "";
    headword: string;
    grammarLines: string[];
    examplesSr: string[];
  };
  status: CardDraftStatus;
  danger: {
    status: DangerousWordRecord["dangerStatus"];
    marker: "!" | "";
    confirmed: DangerousCandidate[];
    noteRu: string | null;
  };
  grammar: CardGrammar;
  sourceExamples: UsageExample[];
  candidateExamples: UsageExample[];
  fields: {
    translationRu: null;
    meaningNoteRu: null;
    finalExamples: [];
    grammarNoteRu: null;
  };
  llmTask: {
    required: boolean;
    reason: string;
    outputFields: string[];
  };
  sourceRefs: {
    usageExamplesKey: string;
    dangerousWordsKey: string | null;
    grammarKey: string | null;
    nounParadigmKey: string | null;
    nounAnimacyKey: string | null;
  };
  warnings: string[];
};

type LlmPacketRecord = {
  key: string;
  lemma: string;
  cyrillic: string;
  latin: string;
  selectedPos: string;
  requiredHint?: string;
  requiredSenseProfile?: SenseHintProfile;
  danger: CardDraftRecord["danger"];
  grammar: {
    frontLines: string[];
    missingFields: string[];
    warnings: string[];
    instruction: string;
  };
  examplesToConsider: UsageExample[];
  requestedOutput: {
    translationRu: string;
    meaningNoteRu: string;
    finalExamples: Array<{
      sr: string;
      ru: string;
    }>;
    grammarNoteRu: string;
  };
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    usageExamples: string;
    dangerousWords: string;
    grammarForms: string;
    nounParadigms: string;
    nounAnimacy: string;
  };
  options: {
    examplesPerCard: number;
    candidateExamplesPerCard: number;
  };
  usageRowsRead: number;
  dangerousRowsRead: number;
  grammarRowsRead: number;
  grammarRowsMatched: number;
  grammarRowsMissing: number;
  nounParadigmRowsRead: number;
  nounParadigmRowsMatched: number;
  nounAnimacyRowsRead: number;
  nounAnimacyRowsMatched: number;
  nounAccusativeSingularDerivedFromAnimacy: number;
  draftsWritten: number;
  llmPacketRowsWritten: number;
  sourceExamplesAttached: number;
  candidateExamplesAttached: number;
  frontGrammarLinesWritten: number;
  draftsWithGrammarWarnings: number;
  statusCounts: Record<CardDraftStatus, number>;
  dangerCounts: Record<DangerousWordRecord["dangerStatus"], number>;
  outputFiles: {
    cardDraftsJsonl: string;
    llmPacketJsonl: string;
    reportJson: string;
  };
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.usageExamples) {
    throw new Error("--usage-examples is required");
  }

  const dangerousWordsPath = options.dangerousWords ?? inferDangerousWordsPath(options.usageExamples);
  const outDir = options.outDir ?? inferOutDir(options.usageExamples);
  await mkdir(outDir, { recursive: true });

  const report: Report = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      usageExamples: options.usageExamples,
      dangerousWords: dangerousWordsPath,
      grammarForms: options.grammarForms,
      nounParadigms: options.nounParadigms,
      nounAnimacy: options.nounAnimacy,
    },
    options: {
      examplesPerCard: options.examplesPerCard,
      candidateExamplesPerCard: options.candidateExamplesPerCard,
    },
    usageRowsRead: 0,
    dangerousRowsRead: 0,
    grammarRowsRead: 0,
    grammarRowsMatched: 0,
    grammarRowsMissing: 0,
    nounParadigmRowsRead: 0,
    nounParadigmRowsMatched: 0,
    nounAnimacyRowsRead: 0,
    nounAnimacyRowsMatched: 0,
    nounAccusativeSingularDerivedFromAnimacy: 0,
    draftsWritten: 0,
    llmPacketRowsWritten: 0,
    sourceExamplesAttached: 0,
    candidateExamplesAttached: 0,
    frontGrammarLinesWritten: 0,
    draftsWithGrammarWarnings: 0,
    statusCounts: {
      needs_llm: 0,
      blocked_no_examples: 0,
    },
    dangerCounts: {
      confirmed_dangerous: 0,
      unknown: 0,
    },
    outputFiles: {
      cardDraftsJsonl: join(outDir, "card-drafts.jsonl"),
      llmPacketJsonl: join(outDir, "card-drafts.llm-packet.jsonl"),
      reportJson: join(outDir, "card-drafts-report.json"),
    },
  };

  const dangerousByKey = await loadDangerousWords(dangerousWordsPath, report);
  const grammarByKey = await loadGrammarForms(options.grammarForms, report);
  const nounParadigmsByKey = await loadNounParadigms(options.nounParadigms, report);
  const nounAnimacyByKey = await loadNounAnimacy(options.nounAnimacy, report);
  const usageRecords = await loadUsageExamples(options.usageExamples, report);
  const drafts = buildDrafts(
    usageRecords,
    dangerousByKey,
    grammarByKey,
    nounParadigmsByKey,
    nounAnimacyByKey,
    options,
    report,
  );

  await writeJsonl(report.outputFiles.cardDraftsJsonl, drafts);
  report.draftsWritten = drafts.length;

  const llmPacket = drafts.filter((draft) => draft.llmTask.required).map(toLlmPacketRecord);
  await writeJsonl(report.outputFiles.llmPacketJsonl, llmPacket);
  report.llmPacketRowsWritten = llmPacket.length;

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(`card_drafts=${report.draftsWritten} llm_packet=${report.llmPacketRowsWritten} out=${outDir}`);
}

async function loadDangerousWords(file: string, report: Report): Promise<Map<string, DangerousWordRecord>> {
  const records = new Map<string, DangerousWordRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as DangerousWordRecord;
    records.set(record.key, record);
    report.dangerousRowsRead += 1;
  }

  return records;
}

async function loadGrammarForms(file: string, report: Report): Promise<Map<string, GrammarRecord>> {
  const records = new Map<string, GrammarRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as GrammarRecord;
    records.set(record.key, record);
    report.grammarRowsRead += 1;
  }

  return records;
}

async function loadNounParadigms(file: string, report: Report): Promise<Map<string, NounParadigmRecord>> {
  const records = new Map<string, NounParadigmRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as NounParadigmRecord;
    records.set(record.key, record);
    report.nounParadigmRowsRead += 1;
  }

  return records;
}

async function loadNounAnimacy(file: string, report: Report): Promise<Map<string, NounAnimacyRecord>> {
  const records = new Map<string, NounAnimacyRecord>();

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    const record = JSON.parse(line) as NounAnimacyRecord;
    records.set(record.key, record);
    report.nounAnimacyRowsRead += 1;
  }

  return records;
}

async function loadUsageExamples(file: string, report: Report): Promise<UsageExamplesRecord[]> {
  const records: UsageExamplesRecord[] = [];

  for await (const line of readLines(file)) {
    if (!line.trim()) {
      continue;
    }
    records.push(JSON.parse(line) as UsageExamplesRecord);
    report.usageRowsRead += 1;
    if (report.usageRowsRead % optionsProgressEvery === 0) {
      console.error(`usage rows=${report.usageRowsRead}`);
    }
  }

  return records.sort((a, b) => a.rank - b.rank);
}

function buildDrafts(
  usageRecords: UsageExamplesRecord[],
  dangerousByKey: Map<string, DangerousWordRecord>,
  grammarByKey: Map<string, GrammarRecord>,
  nounParadigmsByKey: Map<string, NounParadigmRecord>,
  nounAnimacyByKey: Map<string, NounAnimacyRecord>,
  options: Options,
  report: Report,
): CardDraftRecord[] {
  const drafts: CardDraftRecord[] = [];

  for (const usage of usageRecords) {
    const danger = dangerousByKey.get(usage.key);
    const sourceExamples = (usage.examples ?? []).slice(0, options.examplesPerCard);
    const candidateExamples = (usage.examples ?? []).slice(0, options.candidateExamplesPerCard);
    const status = draftStatus(usage, danger);
    const dangerStatus = danger?.dangerStatus ?? "unknown";
    const grammar = buildCardGrammar(usage, grammarByKey, nounParadigmsByKey, nounAnimacyByKey, report);
    const warnings = buildDraftWarnings(grammar, dangerStatus);

    report.statusCounts[status] += 1;
    report.dangerCounts[dangerStatus] += 1;
    report.sourceExamplesAttached += sourceExamples.length;
    report.candidateExamplesAttached += candidateExamples.length;
    report.frontGrammarLinesWritten += grammar.frontLines.length;
    if (grammar.key) {
      report.grammarRowsMatched += 1;
    } else if (grammarIndexAppliesTo(usage.selectedPos)) {
      report.grammarRowsMissing += 1;
    }
    if (grammar.nounParadigmKey) {
      report.nounParadigmRowsMatched += 1;
    }
    if (grammar.nounAnimacyKey) {
      report.nounAnimacyRowsMatched += 1;
    }
    if (grammar.warnings.includes("noun_accusative_singular_derived_from_animacy")) {
      report.nounAccusativeSingularDerivedFromAnimacy += 1;
    }
    if (warnings.length > 0) {
      report.draftsWithGrammarWarnings += 1;
    }

    const dangerInfo: CardDraftRecord["danger"] = {
      status: dangerStatus,
      marker: danger?.dangerMarker ?? "",
      confirmed: danger?.confirmed ?? [],
      noteRu: buildDangerNote(danger),
    };

    drafts.push({
      rank: usage.rank,
      key: usage.key,
      lemma: usage.lemma,
      cyrillic: usage.cyrillic,
      latin: usage.latin,
      selectedPos: usage.selectedPos,
      ...(usage.requiredHint ? { requiredHint: usage.requiredHint } : {}),
      ...(usage.requiredSenseProfile ? { requiredSenseProfile: usage.requiredSenseProfile } : {}),
      frontDraft: `${dangerInfo.marker ? `${dangerInfo.marker} ` : ""}${usage.latin}`,
      front: {
        dangerMarker: dangerInfo.marker,
        headword: usage.latin,
        grammarLines: grammar.frontLines,
        examplesSr: sourceExamples.map((example) => example.sentence),
      },
      status,
      danger: dangerInfo,
      grammar,
      sourceExamples,
      candidateExamples,
      fields: {
        translationRu: null,
        meaningNoteRu: null,
        finalExamples: [],
        grammarNoteRu: null,
      },
      llmTask: buildLlmTask(status, dangerInfo),
      sourceRefs: {
        usageExamplesKey: usage.key,
        dangerousWordsKey: danger?.key ?? null,
        grammarKey: grammar.key,
        nounParadigmKey: grammar.nounParadigmKey,
        nounAnimacyKey: grammar.nounAnimacyKey,
      },
      warnings,
    });
  }

  return drafts;
}

function buildCardGrammar(
  usage: UsageExamplesRecord,
  grammarByKey: Map<string, GrammarRecord>,
  nounParadigmsByKey: Map<string, NounParadigmRecord>,
  nounAnimacyByKey: Map<string, NounAnimacyRecord>,
  report: Report,
): CardGrammar {
  const fallbackKey = `${usage.latin}|${usage.selectedPos}`;
  const record = grammarByKey.get(usage.key) ?? grammarByKey.get(fallbackKey);

  if (!record) {
    const warnings = grammarIndexAppliesTo(usage.selectedPos) ? ["grammar_record_not_found"] : [];
    return {
      key: null,
      source: null,
      confidence: null,
      record: null,
      nounParadigmKey: null,
      nounAnimacyKey: null,
      frontLines: [],
      missingFields: [],
      warnings,
    };
  }

  const nounParadigm =
    record.grammar.kind === "noun"
      ? nounParadigmsByKey.get(usage.key) ?? nounParadigmsByKey.get(fallbackKey) ?? null
      : null;
  const nounAnimacy =
    record.grammar.kind === "noun" ? nounAnimacyByKey.get(usage.key) ?? nounAnimacyByKey.get(fallbackKey) ?? null : null;
  const rendered = renderGrammarLines(record, nounParadigm, nounAnimacy);
  const warnings = unique([
    ...record.warnings.filter((warning) => warning !== "missing_sr_naslov_template"),
    ...(nounParadigm?.warnings ?? []).filter((warning) => warning !== "missing_sr_naslov_template"),
    ...(nounAnimacy?.warnings ?? []),
    ...rendered.warnings,
    ...rendered.missingFields.map((field) => `missing:${field}`),
  ]);

  return {
    key: record.key,
    source: record.source,
    confidence: record.confidence,
    record: record.grammar,
    nounParadigmKey: nounParadigm?.key ?? null,
    nounAnimacyKey: nounAnimacy?.key ?? null,
    frontLines: rendered.frontLines,
    missingFields: rendered.missingFields,
    warnings,
  };
}

function buildDraftWarnings(grammar: CardGrammar, _dangerStatus: DangerousWordRecord["dangerStatus"] | "unknown"): string[] {
  const warnings: string[] = [];
  if (grammar.warnings.includes("grammar_record_not_found")) {
    warnings.push("grammar_record_not_found");
  }
  if (grammar.missingFields.length > 0) {
    warnings.push("grammar_has_missing_fields");
  }
  return warnings;
}

function grammarIndexAppliesTo(pos: string): boolean {
  return pos === "noun" || pos === "verb" || pos === "adjective";
}

type RenderedGrammar = {
  frontLines: string[];
  missingFields: string[];
  warnings: string[];
};

function renderGrammarLines(
  record: GrammarRecord,
  nounParadigm: NounParadigmRecord | null,
  nounAnimacy: NounAnimacyRecord | null,
): RenderedGrammar {
  const grammar = record.grammar;
  if (grammar.kind === "noun") {
    return renderNounGrammarLines(record, grammar, nounParadigm, nounAnimacy);
  }
  if (grammar.kind === "verb") {
    return {
      frontLines: renderVerbGrammarLines(grammar),
      missingFields: record.missingFields,
      warnings: [],
    };
  }
  return {
    frontLines: renderAdjectiveGrammarLines(grammar),
    missingFields: record.missingFields,
    warnings: [],
  };
}

function renderNounGrammarLines(
  record: GrammarRecord,
  grammar: NounGrammar,
  nounParadigm: NounParadigmRecord | null,
  nounAnimacy: NounAnimacyRecord | null,
): RenderedGrammar {
  const lines: string[] = [];
  const warnings: string[] = [];
  if (grammar.gender !== "unknown") {
    lines.push(`rod: ${grammar.gender}`);
  }

  if (nounParadigm) {
    if (hasUnsafeNounParadigmWarning(nounParadigm)) {
      return {
        frontLines: lines,
        missingFields: [],
        warnings: ["noun_paradigm_hidden_as_unsafe"],
      };
    }

    if (nounParadigm.forms.nominativePlural) {
      lines.push(`nom.pl: ${nounParadigm.forms.nominativePlural}`);
    }

    const cases = buildNounCasesFromParadigm(record, grammar, nounParadigm, nounAnimacy, warnings);
    lines.push(...renderNounCaseLines(cases));

    return {
      frontLines: lines,
      missingFields: filterRenderedNounMissingFields(nounParadigm.missingFields, cases),
      warnings,
    };
  }

  if (record.warnings.includes("noun_forms_from_masculine_consonant_rule")) {
    return {
      frontLines: lines,
      missingFields: record.missingFields,
      warnings: ["noun_paradigm_record_not_found"],
    };
  }

  if (grammar.nominativePlural) {
    lines.push(`nom.pl: ${grammar.nominativePlural}`);
  }

  lines.push(...renderNounCaseLines(grammar.cases));
  return {
    frontLines: lines,
    missingFields: record.missingFields,
    warnings: ["noun_paradigm_record_not_found"],
  };
}

function buildNounCasesFromParadigm(
  record: GrammarRecord,
  grammar: NounGrammar,
  nounParadigm: NounParadigmRecord,
  nounAnimacy: NounAnimacyRecord | null,
  warnings: string[],
): NounGrammar["cases"] {
  const accusativeSingular = buildMasculineAccusativeSingular(record, grammar, nounParadigm, nounAnimacy, warnings);
  return {
    gen: {
      sg: nounParadigm.forms.genitiveSingular,
      pl: nounParadigm.forms.genitivePlural,
    },
    acc: {
      sg: grammar.gender === "m" ? accusativeSingular : nounParadigm.forms.accusativeSingular,
      pl: nounParadigm.forms.accusativePlural,
    },
    dat: {
      sg: nounParadigm.forms.dativeSingular,
      pl: nounParadigm.forms.dativePlural,
    },
    loc: {
      sg: nounParadigm.forms.locativeSingular,
      pl: nounParadigm.forms.locativePlural,
    },
    ins: {
      sg: nounParadigm.forms.instrumentalSingular,
      pl: nounParadigm.forms.instrumentalPlural,
    },
  };
}

function hasUnsafeNounParadigmWarning(nounParadigm: NounParadigmRecord): boolean {
  return nounParadigm.warnings.some((warning) => warning.startsWith("noun_paradigm_unsafe_"));
}

function buildMasculineAccusativeSingular(
  record: GrammarRecord,
  grammar: NounGrammar,
  nounParadigm: NounParadigmRecord,
  nounAnimacy: NounAnimacyRecord | null,
  warnings: string[],
): string | null {
  if (grammar.gender !== "m") {
    return nounParadigm.forms.accusativeSingular;
  }

  if (!isReliableAnimacy(nounAnimacy)) {
    warnings.push("noun_animacy_not_confirmed_for_accusative_singular");
    return null;
  }

  if (nounParadigm.forms.accusativeSingular) {
    return nounParadigm.forms.accusativeSingular;
  }

  if (nounAnimacy.animacy === "animate") {
    if (nounParadigm.forms.genitiveSingular) {
      warnings.push("noun_accusative_singular_derived_from_animacy");
      return nounParadigm.forms.genitiveSingular;
    }
    warnings.push("noun_accusative_singular_missing_genitive_source");
    return null;
  }

  warnings.push("noun_accusative_singular_derived_from_animacy");
  return normalizeWhitespace(record.latin ?? nounParadigm.latin);
}

function isReliableAnimacy(nounAnimacy: NounAnimacyRecord | null): nounAnimacy is NounAnimacyRecord {
  return Boolean(
    nounAnimacy &&
      nounAnimacy.confidence >= 0.75 &&
      (nounAnimacy.animacy === "animate" || nounAnimacy.animacy === "inanimate"),
  );
}

function filterRenderedNounMissingFields(missingFields: string[], cases: NounGrammar["cases"]): string[] {
  return missingFields.filter((field) => {
    if (field === "forms.accusativeSingular" && cases.acc.sg) {
      return false;
    }
    return true;
  });
}

function renderNounCaseLines(cases: NounGrammar["cases"]): string[] {
  const lines: string[] = [];
  const dat = formatCasePair("dat", cases.dat);
  const loc = formatCasePair("loc", cases.loc);

  for (const caseName of ["gen", "acc"] as const) {
    const line = formatCasePair(caseName, cases[caseName]);
    if (line) {
      lines.push(line);
    }
  }

  if (dat && loc && sameCasePair(cases.dat, cases.loc)) {
    lines.push(`dat+loc: ${formatCasePairValue(cases.dat)}`);
  } else {
    if (dat) {
      lines.push(dat);
    }
    if (loc) {
      lines.push(loc);
    }
  }

  const ins = formatCasePair("ins", cases.ins);
  if (ins) {
    lines.push(ins);
  }
  return lines;
}

function renderVerbGrammarLines(grammar: VerbGrammar): string[] {
  const lines: string[] = [];
  const presentLine = formatPresent(grammar.present);
  if (presentLine) {
    lines.push(`prezent: ${presentLine}`);
  }
  const aspect = formatAspect(grammar.aspect);
  if (aspect) {
    lines.push(`vid: ${aspect}`);
  }
  const pastParticiple = formatPastParticiple(grammar.pastParticipleSg);
  if (pastParticiple) {
    lines.push(`radni prid.: ${pastParticiple}`);
  }
  return lines;
}

function renderAdjectiveGrammarLines(grammar: AdjectiveGrammar): string[] {
  const lines: string[] = [];
  if (grammar.comparative) {
    lines.push(`komp.: ${grammar.comparative}`);
  }
  if (grammar.superlative) {
    lines.push(`superl.: ${grammar.superlative}`);
  }
  return lines;
}

function formatCasePair(label: string, pair: GrammarCasePair): string | null {
  const value = formatCasePairValue(pair);
  return value ? `${label}: ${value}` : null;
}

function formatCasePairValue(pair: GrammarCasePair): string | null {
  if (pair.sg && pair.pl) {
    if (pair.sg === pair.pl) {
      return pair.sg;
    }
    return `${pair.sg}/${pair.pl}`;
  }
  if (pair.sg) {
    return `sg ${pair.sg}`;
  }
  if (pair.pl) {
    return `pl ${pair.pl}`;
  }
  return null;
}

function sameCasePair(left: GrammarCasePair, right: GrammarCasePair): boolean {
  return left.sg === right.sg && left.pl === right.pl;
}

function formatPresent(present: VerbGrammar["present"]): string | null {
  const values = [present["1sg"], present["3sg"], present["3pl"]];
  if (values.every(Boolean)) {
    return values.join(" / ");
  }

  const parts = [
    present["1sg"] ? `1sg ${present["1sg"]}` : null,
    present["3sg"] ? `3sg ${present["3sg"]}` : null,
    present["3pl"] ? `3pl ${present["3pl"]}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" / ") : null;
}

function formatAspect(aspect: VerbGrammar["aspect"]): string | null {
  if (aspect === "perfective") {
    return "svrš.";
  }
  if (aspect === "imperfective") {
    return "nesvrš.";
  }
  if (aspect === "biaspectual") {
    return "dvovid.";
  }
  return null;
}

function formatPastParticiple(value: VerbGrammar["pastParticipleSg"]): string | null {
  if (!value) {
    return null;
  }
  if (value.masculine && value.feminine) {
    return `${value.masculine} / ${value.feminine}`;
  }
  if (value.masculine) {
    return `m ${value.masculine}`;
  }
  if (value.feminine) {
    return `f ${value.feminine}`;
  }
  return null;
}

function draftStatus(
  usage: UsageExamplesRecord,
  _danger: DangerousWordRecord | undefined,
): CardDraftStatus {
  if (usage.status === "no_examples" || (usage.examples ?? []).length === 0) {
    return "blocked_no_examples";
  }
  return "needs_llm";
}

function buildDangerNote(danger: DangerousWordRecord | undefined): string | null {
  return danger?.dangerStatus === "confirmed_dangerous" ? "" : null;
}

function buildLlmTask(status: CardDraftStatus, danger: CardDraftRecord["danger"]): CardDraftRecord["llmTask"] {
  if (status === "blocked_no_examples") {
    return {
      required: false,
      reason: "No corpus examples were found; this card needs deterministic example repair before LLM drafting.",
      outputFields: [],
    };
  }
  const outputFields = ["translationRu", "meaningNoteRu", "finalExamples", "grammarNoteRu"];
  const baseReason =
    danger.status === "confirmed_dangerous"
      ? "Translate and choose final natural examples from corpus candidates. The false-friend marker is already set; do not write an explanatory false-friend note unless it is needed for ordinary usage."
      : "Translate and choose final natural examples from corpus candidates.";
  const reason = `${baseReason} Do not generate missing Serbian grammar forms.`;

  return {
    required: true,
    reason,
    outputFields,
  };
}

function toLlmPacketRecord(draft: CardDraftRecord): LlmPacketRecord {
  return {
    key: draft.key,
    lemma: draft.lemma,
    cyrillic: draft.cyrillic,
    latin: draft.latin,
    selectedPos: draft.selectedPos,
    ...(draft.requiredHint ? { requiredHint: draft.requiredHint } : {}),
    ...(draft.requiredSenseProfile ? { requiredSenseProfile: draft.requiredSenseProfile } : {}),
    danger: draft.danger,
    grammar: {
      frontLines: draft.grammar.frontLines,
      missingFields: draft.grammar.missingFields,
      warnings: draft.grammar.warnings,
      instruction:
        "Use provided Serbian grammar lines as fixed source data. Do not generate, guess, or repair missing Serbian grammar forms; if a form is missing, leave it absent.",
    },
    examplesToConsider: draft.candidateExamples,
    requestedOutput: {
      translationRu: "",
      meaningNoteRu: "",
      finalExamples: [],
      grammarNoteRu: "",
    },
  };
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

function inferDangerousWordsPath(usageExamples: string): string {
  const parent = dirname(usageExamples);
  const parentName = basename(parent);
  if (parentName === "04-semantic-fit") {
    return join(dirname(parent), "05-dangerous-words", "dangerous-words.jsonl");
  }
  if (parentName === "03-usage-examples") {
    return join(dirname(parent), "05-dangerous-words", "dangerous-words.jsonl");
  }
  return join(parent, "05-dangerous-words", "dangerous-words.jsonl");
}

function inferOutDir(usageExamples: string): string {
  const parent = dirname(usageExamples);
  const parentName = basename(parent);
  if (parentName === "04-semantic-fit" || parentName === "03-usage-examples") {
    return join(dirname(parent), "06-card-drafts");
  }
  return join(parent, "06-card-drafts");
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

let optionsProgressEvery = 10000;

function parseArgs(args: string[]): Options {
  const options: Options = {
    grammarForms: "data/grammar-index/grammar-forms.jsonl",
    nounParadigms: "data/grammar-index/noun-paradigms.jsonl",
    nounAnimacy: "data/grammar-index/noun-animacy.jsonl",
    examplesPerCard: 4,
    candidateExamplesPerCard: 8,
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--usage-examples") {
      options.usageExamples = requireValue(arg, next);
      index += 1;
    } else if (arg === "--dangerous-words") {
      options.dangerousWords = requireValue(arg, next);
      index += 1;
    } else if (arg === "--grammar-forms") {
      options.grammarForms = requireValue(arg, next);
      index += 1;
    } else if (arg === "--noun-paradigms") {
      options.nounParadigms = requireValue(arg, next);
      index += 1;
    } else if (arg === "--noun-animacy") {
      options.nounAnimacy = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--examples-per-card") {
      options.examplesPerCard = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--candidate-examples-per-card") {
      options.candidateExamplesPerCard = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--progress-every") {
      options.progressEvery = parsePositiveInt(requireValue(arg, next), arg);
      optionsProgressEvery = options.progressEvery;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node scripts/pipeline/draft-cards.ts --usage-examples <file> [options]

Options:
  --usage-examples <file>              Input 04-semantic-fit/usage-examples.jsonl.
  --dangerous-words <file>             Input 05-dangerous-words/dangerous-words.jsonl. Default: infer next to 04-semantic-fit.
  --grammar-forms <file>               Input data/grammar-index/grammar-forms.jsonl. Default: data/grammar-index/grammar-forms.jsonl.
  --noun-paradigms <file>              Input data/grammar-index/noun-paradigms.jsonl. Default: data/grammar-index/noun-paradigms.jsonl.
  --noun-animacy <file>                Input data/grammar-index/noun-animacy.jsonl. Default: data/grammar-index/noun-animacy.jsonl.
  --out-dir <dir>                      Output directory. Default: infer 06-card-drafts next to 04-semantic-fit.
  --examples-per-card <n>              Attach top source examples to each draft. Default: 4.
  --candidate-examples-per-card <n>    Attach broader candidate examples for LLM/editor packet. Default: 8.
  --progress-every <n>                 Log progress every n usage rows. Default: 10000.

Output:
  <out-dir>/card-drafts.jsonl
  <out-dir>/card-drafts.llm-packet.jsonl
  <out-dir>/card-drafts-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`draft-cards failed: ${message}`);
  process.exitCode = 1;
});
