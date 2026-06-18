import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines } from "../utils/jsonl.ts";
import { escapeHtml } from "../utils/html.ts";

type Options = {
  cards?: string;
  outDir?: string;
  deckName: string;
  packageName?: string;
  progressEvery: number;
};

type CardRecord = {
  key?: unknown;
  cardId?: unknown;
  rank?: unknown;
  partOfSpeech?: unknown;
  front?: {
    dangerMarker?: unknown;
    headword?: unknown;
    accentedHeadword?: unknown;
    grammarLines?: unknown;
    examplesSr?: unknown;
  };
  back?: {
    meaningRu?: unknown;
    examplesRu?: unknown;
    dangerNoteRu?: unknown;
    usageNoteRu?: unknown;
    grammarNoteRu?: unknown;
  };
  accent?: {
    status?: unknown;
  };
  tags?: unknown;
  warnings?: unknown;
};

type RenderedCard = {
  key: string;
  cardId: string;
  rank: number;
  frontHtml: string;
  backHtml: string;
  tags: string[];
  accentStatus: string;
  warnings: string[];
};

type PackageReport = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
  };
  options: {
    deckName: string;
    packageName: string;
  };
  cardsRead: number;
  notesWritten: number;
  cardsWritten: number;
  warningCounts: Record<string, number>;
  accentStatusCounts: Record<string, number>;
  outputFiles: {
    apkg: string;
    reportJson: string;
  };
};

type CollectionIds = {
  deckId: number;
  modelId: number;
};

const FIELD_SEPARATOR = "\x1f";

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (!options.cards) {
    throw new Error("--cards is required");
  }

  const outDir = options.outDir ?? inferOutDir(options.cards);
  await mkdir(outDir, { recursive: true });

  const packageName = options.packageName ?? `${toFileSlug(options.deckName)}.apkg`;
  const report: PackageReport = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
    },
    options: {
      deckName: options.deckName,
      packageName,
    },
    cardsRead: 0,
    notesWritten: 0,
    cardsWritten: 0,
    warningCounts: {},
    accentStatusCounts: {},
    outputFiles: {
      apkg: join(outDir, packageName),
      reportJson: join(outDir, "anki-package-report.json"),
    },
  };

  const renderedCards: RenderedCard[] = [];
  for await (const line of readLines(options.cards)) {
    if (!line.trim()) {
      continue;
    }
    report.cardsRead += 1;
    if (options.progressEvery > 0 && report.cardsRead % options.progressEvery === 0) {
      console.error(`package cards=${report.cardsRead}`);
    }

    const rendered = renderCard(JSON.parse(line) as CardRecord);
    renderedCards.push(rendered);
    report.accentStatusCounts[rendered.accentStatus] = (report.accentStatusCounts[rendered.accentStatus] ?? 0) + 1;
    for (const warning of rendered.warnings) {
      report.warningCounts[warning] = (report.warningCounts[warning] ?? 0) + 1;
    }
  }

  const tempDir = await mkdtemp(join(tmpdir(), "sr-ankii-apkg-"));
  try {
    const collectionPath = join(tempDir, "collection.anki2");
    const ids = createCollection(collectionPath, options.deckName, renderedCards);
    report.notesWritten = renderedCards.length;
    report.cardsWritten = renderedCards.length;
    await writeApkg(collectionPath, report.outputFiles.apkg);
    report.finishedAt = new Date().toISOString();
    await writeFile(report.outputFiles.reportJson, `${JSON.stringify({ ...report, ids }, null, 2)}\n`, "utf8");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  console.error(`wrote ${report.cardsWritten} cards to ${report.outputFiles.apkg}`);
}

function createCollection(collectionPath: string, deckName: string, cards: RenderedCard[]): CollectionIds {
  const db = new DatabaseSync(collectionPath);
  try {
    createSchema(db);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const nowMillis = Date.now();
    const deckId = stableNumericId(`deck:${deckName}`);
    const modelId = stableNumericId(`model:${deckName}:serbian-ankii-basic`);
    const ids = { deckId, modelId };

    db.prepare(
      `insert into col values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1,
      nowSeconds,
      nowSeconds,
      nowMillis,
      11,
      0,
      -1,
      0,
      JSON.stringify(buildCollectionConfig(deckId, modelId)),
      JSON.stringify({ [modelId]: buildModel(modelId, deckId) }),
      JSON.stringify(buildDecks(deckId, deckName, nowSeconds)),
      JSON.stringify(buildDeckConfig()),
      "{}",
    );

    const insertNote = db.prepare(
      `insert into notes values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertCard = db.prepare(
      `insert into cards values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    db.exec("begin");
    try {
      for (const [index, card] of cards.entries()) {
        const noteId = nowMillis + index + 1;
        const cardId = nowMillis + cards.length + index + 1;
        const fields = [card.frontHtml, card.backHtml, card.key].join(FIELD_SEPARATOR);
        const sortField = stripHtml(card.key);
        insertNote.run(
          noteId,
          guidFor(card.cardId),
          modelId,
          nowSeconds,
          -1,
          formatTags(card.tags),
          fields,
          sortField,
          checksum(sortField),
          0,
          "",
        );
        insertCard.run(
          cardId,
          noteId,
          deckId,
          0,
          nowSeconds,
          -1,
          0,
          0,
          index + 1,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          "",
        );
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }

    return ids;
  } finally {
    db.close();
  }
}

function createSchema(db: DatabaseSync): void {
  db.exec(`
create table col (
  id integer primary key,
  crt integer not null,
  mod integer not null,
  scm integer not null,
  ver integer not null,
  dty integer not null,
  usn integer not null,
  ls integer not null,
  conf text not null,
  models text not null,
  decks text not null,
  dconf text not null,
  tags text not null
);
create table notes (
  id integer primary key,
  guid text not null,
  mid integer not null,
  mod integer not null,
  usn integer not null,
  tags text not null,
  flds text not null,
  sfld text not null,
  csum integer not null,
  flags integer not null,
  data text not null
);
create table cards (
  id integer primary key,
  nid integer not null,
  did integer not null,
  ord integer not null,
  mod integer not null,
  usn integer not null,
  type integer not null,
  queue integer not null,
  due integer not null,
  ivl integer not null,
  factor integer not null,
  reps integer not null,
  lapses integer not null,
  left integer not null,
  odue integer not null,
  odid integer not null,
  flags integer not null,
  data text not null
);
create table revlog (
  id integer primary key,
  cid integer not null,
  usn integer not null,
  ease integer not null,
  ivl integer not null,
  lastIvl integer not null,
  factor integer not null,
  time integer not null,
  type integer not null
);
create table graves (
  usn integer not null,
  oid integer not null,
  type integer not null
);
create index ix_notes_usn on notes (usn);
create index ix_cards_usn on cards (usn);
create index ix_revlog_usn on revlog (usn);
create index ix_cards_nid on cards (nid);
create index ix_cards_sched on cards (did, queue, due);
create index ix_revlog_cid on revlog (cid);
create index ix_notes_csum on notes (csum);
`);
}

function buildCollectionConfig(deckId: number, modelId: number): Record<string, unknown> {
  return {
    nextPos: 1,
    estTimes: true,
    activeDecks: [deckId],
    sortType: "noteFld",
    timeLim: 0,
    sortBackwards: false,
    addToCur: true,
    curDeck: deckId,
    newBury: true,
    newSpread: 0,
    dueCounts: true,
    curModel: modelId,
    collapseTime: 1200,
  };
}

function buildModel(modelId: number, deckId: number): Record<string, unknown> {
  return {
    id: modelId,
    name: "Serbian Ankii Basic",
    type: 0,
    mod: Math.floor(Date.now() / 1000),
    usn: -1,
    tags: [],
    vers: [],
    sortf: 2,
    did: deckId,
    tmpls: [
      {
        name: "Card 1",
        ord: 0,
        qfmt: "{{Front}}",
        afmt: "{{FrontSide}}<hr id=answer>{{Back}}",
        bqfmt: "",
        bafmt: "",
        did: null,
      },
    ],
    flds: [
      buildField("Front", 0),
      buildField("Back", 1),
      buildField("Key", 2),
    ],
    css: `.card { font-family: Georgia, "Times New Roman", serif; font-size: 18px; text-align: left; color: #211b16; background: #fffaf1; }
.sr-headword { font-size: 34px; font-weight: 700; margin-bottom: 14px; }
.sr-grammar { color: #0f6f5c; font-family: sans-serif; font-size: 14px; margin-bottom: 14px; }
.sr-meaning { font-size: 26px; font-weight: 700; margin-bottom: 14px; }
.sr-example-pairs .sr { font-weight: 700; }
.sr-note { margin-top: 14px; padding-top: 10px; border-top: 1px solid #d8cbbb; color: #75695e; font-family: sans-serif; font-size: 14px; }
.sr-danger-note { color: #a23124; font-weight: 700; }`,
    latexPre: "\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n",
    latexPost: "\\end{document}",
    req: [[0, "all", [0]]],
  };
}

function buildField(name: string, ord: number): Record<string, unknown> {
  return {
    name,
    ord,
    sticky: false,
    rtl: false,
    font: "Arial",
    size: 20,
    media: [],
  };
}

function buildDecks(deckId: number, deckName: string, nowSeconds: number): Record<string, unknown> {
  return {
    [deckId]: {
      id: deckId,
      name: deckName,
      desc: "",
      mod: nowSeconds,
      usn: -1,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      collapsed: false,
      browserCollapsed: false,
      dyn: 0,
      conf: 1,
      extendNew: 10,
      extendRev: 50,
    },
  };
}

function buildDeckConfig(): Record<string, unknown> {
  return {
    1: {
      id: 1,
      mod: 0,
      name: "Default",
      usn: 0,
      maxTaken: 60,
      autoplay: true,
      timer: 0,
      replayq: true,
      new: {
        bury: true,
        delays: [1, 10],
        initialFactor: 2500,
        ints: [1, 4, 7],
        order: 1,
        perDay: 20,
      },
      rev: {
        bury: true,
        ease4: 1.3,
        ivlFct: 1,
        maxIvl: 36500,
        perDay: 200,
      },
      lapse: {
        delays: [10],
        leechAction: 0,
        leechFails: 8,
        minInt: 1,
        mult: 0,
      },
    },
  };
}

async function writeApkg(collectionPath: string, outputPath: string): Promise<void> {
  const zip = new JSZip();
  zip.file("collection.anki2", await readFile(collectionPath));
  zip.file("media", "{}");
  const content = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
  });
  await writeFile(outputPath, content);
}

function renderCard(card: CardRecord): RenderedCard {
  const front = card.front ?? {};
  const back = card.back ?? {};
  const key = requireString(card.key, "card.key");
  const cardId = asString(card.cardId) ?? key;
  const rank = asNumber(card.rank) ?? 0;
  const headword = requireString(front.headword, "front.headword");
  const accentedHeadword = asString(front.accentedHeadword) ?? "";
  const dangerMarker = asString(front.dangerMarker) ?? "";
  const grammarLines = requireStringArray(front.grammarLines, "front.grammarLines");
  const examplesSr = requireStringArray(front.examplesSr, "front.examplesSr");
  const examplesRu = requireStringArray(back.examplesRu, "back.examplesRu");
  const meaningRu = requireString(back.meaningRu, "back.meaningRu");
  const dangerNoteRu = asString(back.dangerNoteRu) ?? "";
  const usageNoteRu = asString(back.usageNoteRu) ?? "";
  const grammarNoteRu = asString(back.grammarNoteRu) ?? "";
  const warnings = asStringArray(card.warnings) ?? [];

  if (examplesSr.length !== examplesRu.length) {
    throw new Error(`${key}: examplesSr/examplesRu count mismatch`);
  }

  const displayHeadword = buildDisplayHeadword(dangerMarker, headword, accentedHeadword);
  const pairs = examplesSr.map((sr, index) => ({ sr, ru: examplesRu[index] ?? "" }));
  const tags = unique([
    ...((asStringArray(card.tags) ?? []).map(toSafeTag)),
    toSafeTag(asString(card.partOfSpeech) ?? ""),
    asString(card.accent?.status) === "missing" ? "accent-missing" : "",
    dangerMarker === "!" ? "danger" : "",
  ].filter(Boolean));

  return {
    key,
    cardId,
    rank,
    frontHtml: renderFrontHtml(displayHeadword, grammarLines, examplesSr),
    backHtml: renderBackHtml(meaningRu, pairs, dangerNoteRu, usageNoteRu, grammarNoteRu),
    tags,
    accentStatus: asString(card.accent?.status) ?? "unknown",
    warnings,
  };
}

function buildDisplayHeadword(dangerMarker: string, headword: string, accentedHeadword: string): string {
  const marker = dangerMarker === "!" ? "! " : "";
  if (accentedHeadword && accentedHeadword !== headword) {
    return `${marker}${headword} (${accentedHeadword})`;
  }
  return `${marker}${headword}`;
}

function renderFrontHtml(headword: string, grammarLines: string[], examplesSr: string[]): string {
  return [
    `<div class="sr-card sr-card-front">`,
    `<div class="sr-headword">${escapeHtml(headword)}</div>`,
    grammarLines.length > 0
      ? `<div class="sr-grammar">${grammarLines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}</div>`
      : "",
    `<ol class="sr-examples">${examplesSr.map((example) => `<li>${escapeHtml(example)}</li>`).join("")}</ol>`,
    `</div>`,
  ].join("");
}

function renderBackHtml(
  meaningRu: string,
  examples: Array<{ sr: string; ru: string }>,
  dangerNoteRu: string,
  usageNoteRu: string,
  grammarNoteRu: string,
): string {
  return [
    `<div class="sr-card sr-card-back">`,
    `<div class="sr-meaning">${escapeHtml(meaningRu)}</div>`,
    `<ol class="sr-example-pairs">${examples.map((example) => `<li><span class="sr">${escapeHtml(example.sr)}</span><span class="sep"> - </span><span class="ru">${escapeHtml(example.ru)}</span></li>`).join("")}</ol>`,
    dangerNoteRu ? `<div class="sr-note sr-danger-note">${escapeHtml(dangerNoteRu)}</div>` : "",
    usageNoteRu ? `<div class="sr-note">${escapeHtml(usageNoteRu)}</div>` : "",
    grammarNoteRu ? `<div class="sr-note">${escapeHtml(grammarNoteRu)}</div>` : "",
    `</div>`,
  ].join("");
}

function checksum(value: string): number {
  return Number.parseInt(createHash("sha1").update(value, "utf8").digest("hex").slice(0, 8), 16);
}

function stableNumericId(value: string): number {
  const hash = createHash("sha1").update(value, "utf8").digest("hex").slice(0, 12);
  return 1_000_000_000_000 + Number.parseInt(hash, 16) % 8_000_000_000_000;
}

function guidFor(value: string): string {
  const hash = createHash("sha1").update(value, "utf8").digest("base64url");
  return hash.slice(0, 10) || randomBytes(8).toString("base64url");
}

function formatTags(tags: string[]): string {
  return tags.length > 0 ? ` ${tags.join(" ")} ` : "";
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();
}

function toSafeTag(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function toFileSlug(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "") || "serbian-ankii";
}

function requireString(value: unknown, path: string): string {
  const stringValue = asString(value);
  if (!stringValue) {
    throw new Error(`${path} is required`);
  }
  return stringValue;
}

function requireStringArray(value: unknown, path: string): string[] {
  const array = asStringArray(value);
  if (!array) {
    throw new Error(`${path} must be an array of strings`);
  }
  return array;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return null;
  }
  return value;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function inferOutDir(cards: string): string {
  const parent = dirname(cards);
  const parentName = basename(parent);
  if (parentName === "11-normalize-alphabet") {
    return join(dirname(parent), "13-export");
  }
  if (parentName === "10-normalize-alphabet" || parentName === "09-normalize-alphabet") {
    return join(dirname(parent), "13-export");
  }
  if (parentName === "09-accents" || parentName === "08-accents") {
    return join(dirname(parent), "13-export");
  }
  return join(parent, "13-export");
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    deckName: "Serbian Ankii",
    progressEvery: 10000,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    if (arg === "--cards") {
      options.cards = requireValue(arg, next);
      index += 1;
    } else if (arg === "--out-dir") {
      options.outDir = requireValue(arg, next);
      index += 1;
    } else if (arg === "--deck-name") {
      options.deckName = requireValue(arg, next);
      index += 1;
    } else if (arg === "--package-name") {
      options.packageName = requireValue(arg, next);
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
  node scripts/pipeline/export-anki-package.ts --cards <normalized-cards.jsonl> [options]

Options:
  --cards <file>          Input 11-normalize-alphabet/normalized-cards.jsonl.
  --out-dir <dir>         Output directory. Default: sibling 13-export.
  --deck-name <name>      Deck name inside Anki. Default: Serbian Ankii.
  --package-name <name>   APKG filename. Default: slugified deck name + .apkg.
  --progress-every <n>    Log progress every n rows. Default: 10000.

Outputs:
  <out-dir>/<package-name>.apkg
  <out-dir>/anki-package-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`export-anki-package failed: ${message}`);
  process.exitCode = 1;
});
