import { cyrillicToLatin, stripSerbianAccentMarks } from "./serbian.ts";

export type WordListEntry = {
  word: string;
  hint?: string;
  senseProfile?: SenseHintProfile;
};

export type SenseHintProfile = {
  pos?: PartOfSpeechHint;
  sense?: string;
  prefer: string[];
  avoid: string[];
};

export type PartOfSpeechHint = "noun" | "verb" | "adjective" | "adverb";

export function splitWordListText(value: string): string[] {
  const items: string[] = [];

  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    if (hasHintSeparator(line)) {
      items.push(line);
      continue;
    }

    items.push(
      ...line
        .split(/[;,]/u)
        .map((item) => item.trim())
        .filter(Boolean),
    );
  }

  return items;
}

export function parseWordListEntries(
  value: unknown,
  options: { allowPhrases: boolean; maxItems?: number },
): WordListEntry[] {
  const rawValues = Array.isArray(value)
    ? value.flatMap((item) => splitWordListText(String(item)))
    : typeof value === "string"
      ? splitWordListText(value)
      : [];

  const byWord = new Map<string, WordListEntry>();

  for (const rawValue of rawValues) {
    const parsed = parseRawEntry(rawValue);
    const word = normalizeSerbianWord(parsed.word);
    if (!word || !/\p{L}/u.test(word) || (!options.allowPhrases && /\s/u.test(word))) {
      continue;
    }

    const existing = byWord.get(word);
    if (!existing) {
      byWord.set(word, {
        word,
        ...(parsed.hint ? { hint: parsed.hint } : {}),
        ...(parsed.senseProfile ? { senseProfile: parsed.senseProfile } : {}),
      });
      continue;
    }

    const mergedProfile = mergeSenseProfiles(existing.senseProfile, parsed.senseProfile);
    if (!existing.hint && parsed.hint) {
      byWord.set(word, { ...existing, hint: parsed.hint, ...(mergedProfile ? { senseProfile: mergedProfile } : {}) });
    } else if (mergedProfile) {
      byWord.set(word, { ...existing, senseProfile: mergedProfile });
    }
  }

  const entries = [...byWord.values()];
  return Number.isFinite(options.maxItems) ? entries.slice(0, options.maxItems) : entries;
}

export function wordListEntriesToHints(entries: WordListEntry[]): Record<string, string> {
  const hints: Record<string, string> = {};
  for (const entry of entries) {
    const hint = entry.hint?.trim();
    if (hint) {
      hints[entry.word] = hint;
    }
  }
  return hints;
}

export function wordListEntriesToSenseProfiles(entries: WordListEntry[]): Record<string, SenseHintProfile> {
  const profiles: Record<string, SenseHintProfile> = {};
  for (const entry of entries) {
    const profile = normalizeSenseHintProfile(entry.senseProfile ?? parseSenseHintProfile(entry.hint));
    if (profile) {
      profiles[entry.word] = profile;
    }
  }
  return profiles;
}

export function wordHintMapToSenseProfiles(hints: Record<string, string> | undefined): Record<string, SenseHintProfile> {
  const profiles: Record<string, SenseHintProfile> = {};
  for (const [word, hint] of Object.entries(hints ?? {})) {
    const normalizedWord = normalizeSerbianWord(word);
    const profile = parseSenseHintProfile(hint);
    if (normalizedWord && profile) {
      profiles[normalizedWord] = profile;
    }
  }
  return profiles;
}

export function normalizeSenseProfileMap(value: unknown): Record<string, SenseHintProfile> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const profiles: Record<string, SenseHintProfile> = {};
  for (const [rawWord, rawProfile] of Object.entries(value as Record<string, unknown>)) {
    const word = normalizeSerbianWord(rawWord);
    const profile =
      typeof rawProfile === "string" ? parseSenseHintProfile(rawProfile) : normalizeRawSenseHintProfile(rawProfile);
    if (word && profile) {
      profiles[word] = profile;
    }
  }
  return profiles;
}

export function mergeSenseProfileMaps(
  ...maps: Array<Record<string, SenseHintProfile> | undefined>
): Record<string, SenseHintProfile> {
  const merged: Record<string, SenseHintProfile> = {};
  for (const map of maps) {
    for (const [word, profile] of Object.entries(map ?? {})) {
      const normalizedWord = normalizeSerbianWord(word);
      const normalizedProfile = normalizeSenseHintProfile(profile);
      if (!normalizedWord || !normalizedProfile) {
        continue;
      }
      const next = mergeSenseProfiles(merged[normalizedWord], normalizedProfile);
      if (next) {
        merged[normalizedWord] = next;
      }
    }
  }
  return merged;
}

export function filterSenseProfileMapToWords(
  profiles: Record<string, SenseHintProfile>,
  words: string[],
): Record<string, SenseHintProfile> {
  const allowed = new Set(words.map(normalizeSerbianWord).filter(Boolean));
  return Object.fromEntries(Object.entries(profiles).filter(([word]) => allowed.has(normalizeSerbianWord(word))));
}

export function parseSenseHintProfile(hint: string | undefined): SenseHintProfile | undefined {
  if (!hint) {
    return undefined;
  }

  const profile: SenseHintProfile = {
    prefer: [],
    avoid: [],
  };

  for (const rawPart of hint.split(";")) {
    const part = rawPart.trim();
    if (!part) {
      continue;
    }

    const match = /^(pos|part[-_\s]?of[-_\s]?speech|sense|prefer|avoid)\s*[:=]\s*(.+)$/iu.exec(part);
    if (!match) {
      continue;
    }

    const field = match[1].toLocaleLowerCase("en");
    const value = match[2].trim();
    if (field === "pos" || /^part[-_\s]?of[-_\s]?speech$/iu.test(field)) {
      const pos = normalizePartOfSpeechHint(value);
      if (pos) {
        profile.pos = pos;
      }
    } else if (field === "sense") {
      const sense = normalizeSenseTerm(value);
      if (sense) {
        profile.sense = sense;
      }
    } else if (field === "prefer") {
      profile.prefer.push(...splitSenseTermList(value));
    } else if (field === "avoid") {
      profile.avoid.push(...splitSenseTermList(value));
    }
  }

  return normalizeSenseHintProfile(profile);
}

export function normalizeSerbianWordList(
  value: unknown,
  options: { allowPhrases: boolean; maxItems?: number },
): string[] {
  return parseWordListEntries(value, options).map((entry) => entry.word);
}

function normalizeSerbianWord(value: string): string {
  return cyrillicToLatin(stripSerbianAccentMarks(value))
    .trim()
    .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")
    .toLocaleLowerCase("sr")
    .replace(/\s+/gu, " ");
}

function parseRawEntry(value: string): { word: string; hint?: string; senseProfile?: SenseHintProfile } {
  const trimmed = value.trim();
  const match = /^(.*?)\s*(?:::|=>|\t)\s*(.+)$/u.exec(trimmed);
  if (!match) {
    return { word: trimmed };
  }

  const word = match[1].trim();
  const hint = match[2].trim();
  const senseProfile = parseSenseHintProfile(hint);
  return hint ? { word, hint, ...(senseProfile ? { senseProfile } : {}) } : { word };
}

function hasHintSeparator(value: string): boolean {
  return /(?:::|=>|\t)/u.test(value);
}

function normalizeRawSenseHintProfile(value: unknown): SenseHintProfile | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const raw = value as Record<string, unknown>;
  return normalizeSenseHintProfile({
    pos: normalizePartOfSpeechHint(raw.pos) ?? normalizePartOfSpeechHint(raw.partOfSpeech),
    sense: typeof raw.sense === "string" ? raw.sense : undefined,
    prefer: normalizeRawTermList(raw.prefer),
    avoid: normalizeRawTermList(raw.avoid),
  });
}

function normalizeSenseHintProfile(value: SenseHintProfile | undefined): SenseHintProfile | undefined {
  if (!value) {
    return undefined;
  }

  const sense = value.sense ? normalizeSenseTerm(value.sense) : undefined;
  const pos = normalizePartOfSpeechHint(value.pos);
  const prefer = unique(value.prefer.map(normalizeSenseTerm).filter(Boolean));
  const avoid = unique(value.avoid.map(normalizeSenseTerm).filter(Boolean));

  if (!pos && !sense && prefer.length === 0 && avoid.length === 0) {
    return undefined;
  }

  return {
    ...(pos ? { pos } : {}),
    ...(sense ? { sense } : {}),
    prefer,
    avoid,
  };
}

function mergeSenseProfiles(
  left: SenseHintProfile | undefined,
  right: SenseHintProfile | undefined,
): SenseHintProfile | undefined {
  const normalizedLeft = normalizeSenseHintProfile(left);
  const normalizedRight = normalizeSenseHintProfile(right);
  if (!normalizedLeft) {
    return normalizedRight;
  }
  if (!normalizedRight) {
    return normalizedLeft;
  }
  return normalizeSenseHintProfile({
    pos: normalizedLeft.pos ?? normalizedRight.pos,
    sense: normalizedLeft.sense ?? normalizedRight.sense,
    prefer: [...normalizedLeft.prefer, ...normalizedRight.prefer],
    avoid: [...normalizedLeft.avoid, ...normalizedRight.avoid],
  });
}

function normalizeRawTermList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    return splitSenseTermList(value);
  }
  return [];
}

function splitSenseTermList(value: string): string[] {
  return value
    .split(/[,|]/u)
    .map(normalizeSenseTerm)
    .filter(Boolean);
}

function normalizeSenseTerm(value: string): string {
  return cyrillicToLatin(stripSerbianAccentMarks(value))
    .trim()
    .toLocaleLowerCase("sr")
    .replace(/\s+/gu, " ")
    .normalize("NFC");
}

function normalizePartOfSpeechHint(value: unknown): PartOfSpeechHint | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = normalizeSenseTerm(value);
  if (/\b(?:noun|n|imenica|substantive)\b/u.test(normalized) || /сущ/u.test(normalized)) {
    return "noun";
  }
  if (/\b(?:verb|v|glagol)\b/u.test(normalized) || /глаг/u.test(normalized)) {
    return "verb";
  }
  if (/\b(?:adjective|adj|pridev)\b/u.test(normalized) || /прилаг/u.test(normalized)) {
    return "adjective";
  }
  if (/\b(?:adverb|adv|prilog)\b/u.test(normalized) || /нареч/u.test(normalized)) {
    return "adverb";
  }
  return undefined;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
