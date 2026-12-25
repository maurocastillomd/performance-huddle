import type { Athlete, StaffUser } from '../../shared/types.js';

/**
 * Staff write names into notes ("Bassett lifts at one"), so labelling the
 * athlete field alone is not enough. Every roster and staff name found in the
 * text is swapped for a label before a request is built, and swapped back in
 * whatever the provider returns.
 *
 * This is matching, not understanding. A nickname, a misspelling, or a single
 * name typed in lower case still gets through. See docs/DATA-HANDLING.md.
 */
export interface NameLabels {
  /** The label for an athlete, used in place of the name. */
  athleteLabel(athleteId: string): string;
  /** Removes names. `athleteId` settles a name two people share. */
  hide(text: string, athleteId: string): string;
  /** Puts full names back where the labels are. */
  restore(text: string): string;
}

const SHARED = 'a colleague';
const CLUB = 'the club';
const SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole words only, in any alphabet. */
const wholeWord = (phrases: string[], flags: string): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${[...phrases].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`,
    `gu${flags}`,
  );

function partsOf(name: string): string[] {
  const words = name.split(/\s+/).filter((w) => w && !SUFFIX.test(w));
  if (words.length < 2) return words;
  return [words[0]!, words.slice(1).join(' '), words[words.length - 1]!].filter((w) => w.length > 1);
}

export function buildNameLabels(input: {
  /** Athletes the sources are about. They are numbered first. */
  sourceAthleteIds: string[];
  athletes: Athlete[];
  staff: StaffUser[];
  organizationName: string | null;
}): NameLabels {
  const labels = new Map<string, string>();
  const nameOfLabel = new Map<string, string>();
  const rosterIds = input.athletes.map((a) => a.id).sort();
  const ordered = new Set([...[...new Set(input.sourceAthleteIds)].sort(), ...rosterIds]);
  [...ordered].forEach((id, i) => labels.set(id, `Athlete ${i + 1}`));
  input.staff
    .map((u) => u.id)
    .sort()
    .forEach((id, i) => labels.set(id, `Staff ${i + 1}`));

  const full = new Map<string, Set<string>>();
  const parts = new Map<string, Set<string>>();
  const put = (map: Map<string, Set<string>>, key: string, id: string): void => {
    map.set(key, (map.get(key) ?? new Set()).add(id));
  };
  for (const person of [...input.athletes, ...input.staff]) {
    if (!person.name.trim()) continue;
    nameOfLabel.set(labels.get(person.id)!, person.name);
    put(full, person.name.toLowerCase(), person.id);
    for (const part of partsOf(person.name)) {
      put(parts, part, person.id);
      put(parts, part.toUpperCase(), person.id);
    }
  }

  const fullPattern = full.size > 0 ? wholeWord([...full.keys()], 'i') : null;
  const partPattern = parts.size > 0 ? wholeWord([...parts.keys()], '') : null;
  const clubPattern = input.organizationName?.trim() ? wholeWord([input.organizationName.trim()], 'i') : null;

  const labelFor = (ids: Set<string> | undefined, athleteId: string): string => {
    if (!ids) return SHARED;
    if (ids.has(athleteId)) return labels.get(athleteId)!;
    return ids.size === 1 ? labels.get([...ids][0]!)! : SHARED;
  };

  return {
    athleteLabel: (id) => labels.get(id) ?? 'Athlete',
    hide(text, athleteId) {
      let out = text;
      if (clubPattern) out = out.replace(clubPattern, CLUB);
      if (fullPattern) out = out.replace(fullPattern, (m) => labelFor(full.get(m.toLowerCase()), athleteId));
      if (partPattern) out = out.replace(partPattern, (m) => labelFor(parts.get(m), athleteId));
      return out;
    },
    // One pass over whole numbers, so "Athlete 1" is never found inside "Athlete 12".
    restore: (text) => text.replace(/\b(?:Athlete|Staff) \d+\b/g, (label) => nameOfLabel.get(label) ?? label),
  };
}
