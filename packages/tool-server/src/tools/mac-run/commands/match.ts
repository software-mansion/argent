import { SAME_CONCEPT, similarity, wordsOf, type Word } from "./words";

/** How well a label says what a sentence asks for, by the words of both. */

const CARRIER_WEIGHT = 0.1;
const LIGHT_WEIGHT = 0.03;
const TURN_WEIGHT = 1.5;
/** A verb that the label leaves out, as "show" in "show as columns". */
const IMPLIED_VERB_WEIGHT = 0.06;
/** The submenu that holds an item says what the item is about: "Sort By > Name". */
const HOLDER_WEIGHT = 0.35;
const KNOWN_HOLDER_WEIGHT = 0.03;
const HOLDER_MATCH = 0.98;
const SUBJECT_WEIGHT = 0.08;
/** "Mail" said in Mail matches "About Mail" by nothing that tells the command. */
const ONLY_SUBJECT = 0.5;
/** A single word that only means about the same as the label: "next" and "Forward". */
const ONE_WORD_ALIKE = 0.85;
/** "Note that down" starts with what "page" is in "rotate the page". */
const LEADING_OBJECT_WEIGHT = 0.3;

/** "Next tab" is enough of a name to ask for "Show Next Tab", and "tab" is not. */
const MANY_WORDS = 2;
const SHOWS: ReadonlySet<string> = new Set(["show", "go"]);

const IMPLIED: ReadonlySet<string> = new Set(["show", "open", "go", "on", "off", "hide"]);
const ON: ReadonlySet<string> = new Set(["show", "on"]);
const OFF: ReadonlySet<string> = new Set(["hide", "off"]);

export type Direction = "on" | "off";

const holdsAny = (word: Word, concepts: ReadonlySet<string>) =>
  [...word.concepts].some((concept) => concepts.has(concept));

/** Whether the words turn something on or off, or neither. */
export function directionOf(words: readonly Word[]): Direction | undefined {
  if (words.some((word) => holdsAny(word, OFF))) return "off";
  return words.some((word) => holdsAny(word, ON)) ? "on" : undefined;
}

export function hasConcept(words: readonly Word[], ...concepts: string[]): boolean {
  return words.some((word) => concepts.some((concept) => word.concepts.has(concept)));
}

export interface Label {
  words: Word[];
  /** The words of the submenus above it, without the menu of the menu bar. */
  holders: Word[];
  /** Its title alone does not tell what it does, as "Name" in "Sort By". */
  needsHolder: boolean;
}

export function labelOf(
  title: string,
  holders: readonly string[] = [],
  needsHolder = false
): Label {
  return { words: wordsOf(title), holders: holders.flatMap(wordsOf), needsHolder };
}

function bestAgainst(word: Word, others: readonly Word[]): number {
  let best = 0;
  for (const other of others) {
    best = Math.max(best, similarity(word, other));
    if (best === 1) break;
  }
  return best;
}

function weightOf(word: Word, isImplied: boolean): number {
  if (word.role === "turn") return TURN_WEIGHT;
  if (word.role === "carrier") return CARRIER_WEIGHT;
  if (word.role === "light") return LIGHT_WEIGHT;
  return isImplied ? IMPLIED_VERB_WEIGHT : 1;
}

/** The share of the weight of the words that has a counterpart. */
function covered(weighted: ReadonlyArray<[weight: number, match: number]>): number {
  const total = weighted.reduce((sum, [weight]) => sum + weight, 0);
  const matched = weighted.reduce((sum, [weight, match]) => sum + weight * match, 0);
  return total === 0 ? 0 : matched / total;
}

const SAME_WORD = 0.94;
const isSameWord = (a: Word, b: Word) => {
  const match = similarity(a, b);
  return match >= SAME_WORD && match !== SAME_CONCEPT;
};

/** "Left", "next", or "open it" is often an answer, or half of a sentence. */
function isSentence(said: readonly Word[]): boolean {
  const telling = said.filter(({ role }) => role === "content" || role === "object");
  return telling.length > 1 || said.some(({ role }) => role === "carrier");
}

/** Whether the sentence is the label and nothing else, apart from endings and "please make it". */
export function saysExactly(
  said: readonly Word[],
  { words, holders, needsHolder }: Label
): boolean {
  const spoken = said.filter(({ role }) => role !== "carrier");
  const named = words.filter(({ role }) => role !== "carrier");
  const around = needsHolder ? holders.filter(({ role }) => role === "content") : [];
  const isIn = (word: Word, others: readonly Word[]) =>
    others.some((other) => isSameWord(word, other));
  return (
    isSentence(said) &&
    named.length > 0 &&
    [...named, ...around].every((word) => isIn(word, spoken)) &&
    spoken.every((word) => isIn(word, [...named, ...holders]))
  );
}

/**
 * From 0 to 1. Every word that only one side has counts against it: one that was said and that
 * the label does not hold is something else the user wants, and one that only the label holds
 * makes it a different command. `subject` names what is in front, which a sentence may repeat.
 */
export function scoreOf(
  said: readonly Word[],
  { words, holders, needsHolder }: Label,
  subject: readonly Word[] = []
): number {
  const labelDirection = directionOf(words);
  const verb = said.find((word) => holdsAny(word, IMPLIED));
  const isVerbLeftOut = (word: Word) =>
    word === verb && (labelDirection === undefined || !holdsAny(word, ON));
  const isForNew = hasConcept(said, "new");
  const isSubject = (word: Word) => bestAgainst(word, subject) > 0;
  const ofSaid = said.map((word, at): [number, number] => {
    const match = Math.max(bestAgainst(word, words), HOLDER_MATCH * bestAgainst(word, holders));
    if (match === 0 && isSubject(word)) return [SUBJECT_WEIGHT, 0];
    if (match === 0 && word.role === "object" && !isForNew)
      return [at === 0 ? LEADING_OBJECT_WEIGHT : CARRIER_WEIGHT, 0];
    return [weightOf(word, match === 0 && isVerbLeftOut(word)), match];
  });
  const isNamedInFull = words.length > MANY_WORDS && directionOf(said) === undefined;
  const ofLabel = words.map((word): [number, number] => {
    const match = bestAgainst(word, said);
    if (match === 0 && isNamedInFull && holdsAny(word, SHOWS)) return [CARRIER_WEIGHT, 0];
    return [match === 0 && isSubject(word) ? SUBJECT_WEIGHT : weightOf(word, false), match];
  });
  const holderWeight = needsHolder ? HOLDER_WEIGHT : KNOWN_HOLDER_WEIGHT;
  const ofHolders = holders.map((word): [number, number] => [
    word.role === "content" ? holderWeight : 0,
    bestAgainst(word, said),
  ]);
  const isAboutMore = words.some((word, at) => ofLabel[at]![1] > 0 && !isSubject(word));
  const share = subject.length === 0 || isAboutMore ? 1 : ONLY_SUBJECT;
  const isAlike = ofSaid.length === 1 && ofSaid[0]![1] === SAME_CONCEPT;
  const sure = isAlike ? ONE_WORD_ALIKE : 1;
  return sure * share * covered(ofSaid) * covered([...ofLabel, ...ofHolders]);
}
