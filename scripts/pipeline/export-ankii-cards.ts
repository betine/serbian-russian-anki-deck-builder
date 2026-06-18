import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { parsePositiveInt, requireValue } from "../utils/args.ts";
import { readLines } from "../utils/jsonl.ts";
import { escapeHtml } from "../utils/html.ts";

type Options = {
  cards?: string;
  outDir?: string;
  deckName: string;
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
  examples?: unknown;
  accent?: {
    status?: unknown;
    source?: unknown;
  };
  tags?: unknown;
  warnings?: unknown;
};

type RenderedCard = {
  cardId: string;
  key: string;
  rank: number;
  partOfSpeech: string;
  frontText: string;
  backText: string;
  frontHtml: string;
  backHtml: string;
  tags: string[];
  accentStatus: string;
  danger: boolean;
  warnings: string[];
};

type ExportReport = {
  startedAt: string;
  finishedAt?: string;
  inputFiles: {
    cards: string;
  };
  options: {
    deckName: string;
  };
  cardsRead: number;
  cardsWritten: number;
  warningCounts: Record<string, number>;
  accentStatusCounts: Record<string, number>;
  outputFiles: {
    ankiTsv: string;
    previewHtml: string;
    reportJson: string;
  };
};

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

  const report: ExportReport = {
    startedAt: new Date().toISOString(),
    inputFiles: {
      cards: options.cards,
    },
    options: {
      deckName: options.deckName,
    },
    cardsRead: 0,
    cardsWritten: 0,
    warningCounts: {},
    accentStatusCounts: {},
    outputFiles: {
      ankiTsv: join(outDir, "cards.tsv"),
      previewHtml: join(outDir, "cards-preview.html"),
      reportJson: join(outDir, "export-report.json"),
    },
  };

  const renderedCards: RenderedCard[] = [];
  const tsvOut = createWriteStream(report.outputFiles.ankiTsv, { encoding: "utf8" });

  try {
    await writeLine(tsvOut, "#separator:tab");
    await writeLine(tsvOut, "#html:true");
    await writeLine(tsvOut, "#notetype:Basic");
    await writeLine(tsvOut, "#deck column:1");
    await writeLine(tsvOut, "#tags column:4");

    for await (const line of readLines(options.cards)) {
      if (!line.trim()) {
        continue;
      }

      report.cardsRead += 1;
      if (options.progressEvery > 0 && report.cardsRead % options.progressEvery === 0) {
        console.error(`export cards=${report.cardsRead}`);
      }

      const card = JSON.parse(line) as CardRecord;
      const rendered = renderCard(card);
      renderedCards.push(rendered);
      report.cardsWritten += 1;
      report.accentStatusCounts[rendered.accentStatus] = (report.accentStatusCounts[rendered.accentStatus] ?? 0) + 1;
      for (const warning of rendered.warnings) {
        report.warningCounts[warning] = (report.warningCounts[warning] ?? 0) + 1;
      }

      await writeLine(tsvOut, toTsvRow([
        options.deckName,
        rendered.frontHtml,
        rendered.backHtml,
        rendered.tags.join(" "),
      ]));
    }
  } finally {
    tsvOut.end();
    await once(tsvOut, "finish");
  }

  report.finishedAt = new Date().toISOString();
  await writeFile(report.outputFiles.previewHtml, buildPreviewHtml(renderedCards, report), "utf8");
  await writeFile(report.outputFiles.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.error(
    `exported ${report.cardsWritten} cards; tsv=${report.outputFiles.ankiTsv} ` +
      `preview=${report.outputFiles.previewHtml}`,
  );
}

function renderCard(card: CardRecord): RenderedCard {
  const front = card.front ?? {};
  const back = card.back ?? {};
  const headword = requireString(front.headword, "front.headword");
  const accentedHeadword = asString(front.accentedHeadword) ?? "";
  const dangerMarker = asString(front.dangerMarker) ?? "";
  const grammarLines = requireStringArray(front.grammarLines, "front.grammarLines");
  const examplesSr = requireStringArray(front.examplesSr, "front.examplesSr");
  const examplesRu = requireStringArray(back.examplesRu, "back.examplesRu");
  const meaningRu = requireString(back.meaningRu, "back.meaningRu");
  const usageNoteRu = asString(back.usageNoteRu) ?? "";
  const grammarNoteRu = asString(back.grammarNoteRu) ?? "";
  const dangerNoteRu = asString(back.dangerNoteRu) ?? "";
  const warnings = asStringArray(card.warnings) ?? [];
  const tags = unique([
    ...((asStringArray(card.tags) ?? []).map(toSafeTag)),
    toSafeTag(asString(card.partOfSpeech) ?? ""),
    asString(card.accent?.status) === "missing" ? "accent-missing" : "",
    dangerMarker === "!" ? "danger" : "",
  ].filter(Boolean));

  if (examplesSr.length !== examplesRu.length) {
    throw new Error(`${asString(card.key) ?? "<unknown>"}: examplesSr/examplesRu count mismatch`);
  }

  const displayHeadword = buildDisplayHeadword(dangerMarker, headword, accentedHeadword);
  const examplePairs = examplesSr.map((sr, index) => ({
    sr,
    ru: examplesRu[index] ?? "",
  }));

  const frontText = [
    displayHeadword,
    ...grammarLines,
    "",
    ...examplesSr.map((example, index) => `${index + 1}. ${example}`),
  ].join("\n").trim();

  const backText = [
    meaningRu,
    "",
    ...examplePairs.map((example, index) => `${index + 1}. ${example.sr} - ${example.ru}`),
    dangerNoteRu ? `\n${dangerNoteRu}` : "",
    usageNoteRu ? `\n${usageNoteRu}` : "",
    grammarNoteRu ? `\n${grammarNoteRu}` : "",
  ].filter((part) => part !== "").join("\n").trim();

  return {
    cardId: asString(card.cardId) ?? asString(card.key) ?? headword,
    key: asString(card.key) ?? headword,
    rank: asNumber(card.rank) ?? 0,
    partOfSpeech: asString(card.partOfSpeech) ?? "",
    frontText,
    backText,
    frontHtml: renderFrontHtml(displayHeadword, grammarLines, examplesSr),
    backHtml: renderBackHtml(meaningRu, examplePairs, dangerNoteRu, usageNoteRu, grammarNoteRu),
    tags,
    accentStatus: asString(card.accent?.status) ?? "unknown",
    danger: dangerMarker === "!",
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

function buildPreviewHtml(cards: RenderedCard[], report: ExportReport): string {
  const generatedAt = escapeHtml(report.finishedAt ?? new Date().toISOString());
  const accentFound = report.accentStatusCounts.found ?? 0;
  const accentMissing = report.accentStatusCounts.missing ?? 0;

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Serbian Ankii Preview</title>
  <style>
    :root {
      --paper: #f4efe6;
      --ink: #211b16;
      --muted: #75695e;
      --line: #d8cbbb;
      --accent: #0f6f5c;
      --warn: #a65f00;
      --danger: #a23124;
      --card: #fffaf1;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at top left, #fff8db 0, transparent 34rem), linear-gradient(135deg, #efe4d2, #f7f0e5 48%, #e5d9c6);
      color: var(--ink);
      font: 16px/1.5 Georgia, "Times New Roman", serif;
    }
    header {
      padding: 32px clamp(18px, 4vw, 56px) 18px;
      border-bottom: 1px solid var(--line);
    }
    h1 {
      margin: 0;
      font-size: clamp(30px, 5vw, 58px);
      line-height: 0.95;
      letter-spacing: -0.04em;
    }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 18px;
      color: var(--muted);
      font-family: "Trebuchet MS", sans-serif;
      font-size: 14px;
    }
    .pill {
      border: 1px solid var(--line);
      background: rgba(255, 250, 241, 0.75);
      border-radius: 999px;
      padding: 6px 10px;
    }
    main {
      padding: 24px clamp(14px, 3vw, 44px) 56px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 430px), 1fr));
      gap: 18px;
    }
    .preview-card {
      background: var(--card);
      border: 1px solid var(--line);
      box-shadow: 0 18px 50px rgba(72, 50, 31, 0.12);
      border-radius: 22px;
      overflow: hidden;
    }
    .preview-card.missing-accent { border-color: rgba(166, 95, 0, 0.45); }
    .preview-card.danger { border-color: rgba(162, 49, 36, 0.55); }
    .card-top {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--line);
      color: var(--muted);
      font-family: "Trebuchet MS", sans-serif;
      font-size: 13px;
    }
    .faces {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0;
    }
    .face {
      padding: 18px;
      min-width: 0;
    }
    .face + .face {
      border-left: 1px dashed var(--line);
      background: rgba(15, 111, 92, 0.035);
    }
    .face-label {
      margin-bottom: 10px;
      color: var(--muted);
      font: 700 12px/1 "Trebuchet MS", sans-serif;
      letter-spacing: 0.12em;
      text-transform: uppercase;
    }
    .sr-headword {
      font-size: clamp(28px, 4vw, 44px);
      line-height: 1;
      font-weight: 700;
      letter-spacing: -0.03em;
      margin-bottom: 14px;
    }
    .sr-grammar {
      color: var(--accent);
      font-family: "Trebuchet MS", sans-serif;
      font-size: 14px;
      margin-bottom: 14px;
    }
    ol {
      margin: 0;
      padding-left: 1.25rem;
    }
    li + li { margin-top: 8px; }
    .sr-meaning {
      font-size: 24px;
      font-weight: 700;
      margin-bottom: 14px;
    }
    .sr-example-pairs .sr {
      color: var(--ink);
      font-weight: 700;
    }
    .sr-example-pairs .ru {
      color: #463a30;
    }
    .sr-note {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--line);
      color: var(--muted);
      font-family: "Trebuchet MS", sans-serif;
      font-size: 14px;
    }
    .sr-danger-note {
      color: var(--danger);
      font-weight: 700;
    }
    .warnings {
      padding: 0 16px 14px;
      color: var(--warn);
      font: 13px/1.35 "Trebuchet MS", sans-serif;
    }
    @media (max-width: 760px) {
      .faces { grid-template-columns: 1fr; }
      .face + .face {
        border-left: 0;
        border-top: 1px dashed var(--line);
      }
    }
  </style>
</head>
<body>
  <header>
    <h1>Serbian Ankii Preview</h1>
    <div class="meta">
      <span class="pill">${cards.length} cards</span>
      <span class="pill">accent found: ${accentFound}</span>
      <span class="pill">accent missing: ${accentMissing}</span>
      <span class="pill">generated: ${generatedAt}</span>
    </div>
  </header>
  <main>
    <section class="grid">
      ${cards.map(renderPreviewCard).join("\n")}
    </section>
  </main>
</body>
</html>
`;
}

function renderPreviewCard(card: RenderedCard): string {
  const classes = [
    "preview-card",
    card.accentStatus === "missing" ? "missing-accent" : "",
    card.danger ? "danger" : "",
  ].filter(Boolean).join(" ");
  return `<article class="${classes}" id="${escapeHtml(card.cardId)}">
  <div class="card-top">
    <span>#${card.rank || ""} ${escapeHtml(card.key)}</span>
    <span>${escapeHtml(card.partOfSpeech)} · accent: ${escapeHtml(card.accentStatus)}</span>
  </div>
  <div class="faces">
    <section class="face">
      <div class="face-label">Front</div>
      ${card.frontHtml}
    </section>
    <section class="face">
      <div class="face-label">Back</div>
      ${card.backHtml}
    </section>
  </div>
  ${card.warnings.length > 0 ? `<div class="warnings">${escapeHtml(card.warnings.join(", "))}</div>` : ""}
</article>`;
}

function toTsvRow(values: string[]): string {
  return values.map((value) => value.replace(/\t/gu, " ").replace(/\r?\n/gu, "<br>")).join("\t");
}

function toSafeTag(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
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

async function writeLine(out: NodeJS.WritableStream, line: string): Promise<void> {
  if (!out.write(`${line}\n`)) {
    await once(out, "drain");
  }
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
  node scripts/pipeline/export-ankii-cards.ts --cards <normalized-cards.jsonl> [options]

Options:
  --cards <file>          Input 11-normalize-alphabet/normalized-cards.jsonl.
  --out-dir <dir>         Output directory. Default: sibling 13-export.
  --deck-name <name>      Deck name in Anki TSV. Default: Serbian Ankii.
  --progress-every <n>    Log progress every n rows. Default: 10000.

Outputs:
  <out-dir>/cards.tsv
  <out-dir>/cards-preview.html
  <out-dir>/export-report.json
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`export-ankii-cards failed: ${message}`);
  process.exitCode = 1;
});
