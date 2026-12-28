// The recordings the user has selected, as pure functions. A click takes exactly one recording. A stretch, drawn
// with the pointer or extended with Shift, leaves out what probably does not belong: presses of the button by mistake,
// and recordings that have a topic. The screen offers to include them.

export interface Candidate {
  key: string;
  isShort: boolean;
  inTopic: boolean;
  /** A job has it, so it cannot be moved. */
  locked: boolean;
}

export interface Selection {
  keys: ReadonlySet<string>;
  /** In a selected stretch, but not taken. */
  leftOut: ReadonlySet<string>;
  /** Where Shift starts from. */
  anchor?: string;
}

export const NOTHING: Selection = { keys: new Set(), leftOut: new Set() };

const without = (set: ReadonlySet<string>, keys: string[]) => new Set([...set].filter((k) => !keys.includes(k)));

/** Takes recordings in, also those that were left out before. */
export const include = (s: Selection, keys: string[]): Selection =>
  keys.length ? { keys: new Set([...s.keys, ...keys]), leftOut: without(s.leftOut, keys), anchor: keys[keys.length - 1] } : s;

const drop = (s: Selection, keys: string[]): Selection => {
  const left = without(s.keys, keys);
  return left.size ? { ...s, keys: left, leftOut: without(s.leftOut, keys) } : NOTHING;
};

export const toggle = (s: Selection, key: string): Selection => (s.keys.has(key) ? { ...drop(s, [key]), anchor: key } : include(s, [key]));

export function collect(s: Selection, stretch: Candidate[]): Selection {
  const free = stretch.filter((c) => !c.locked);
  const open = free.filter((c) => !c.inTopic);
  const taken = [open.filter((c) => !c.isShort), open, free].find((list) => list.length > 0);
  if (!taken) return s;
  const next = include(s, taken.map((c) => c.key));
  return { ...next, leftOut: new Set([...next.leftOut, ...free.map((c) => c.key).filter((k) => !next.keys.has(k))]) };
}

/** Selects from the anchor to `to`, in the order of `all`. */
export function range(s: Selection, all: Candidate[], to: string): Selection {
  const a = all.findIndex((c) => c.key === s.anchor);
  const b = all.findIndex((c) => c.key === to);
  if (b < 0 || all[b]!.locked) return s;
  if (a < 0) return include(s, [to]);
  return include(collect(s, all.slice(Math.min(a, b), Math.max(a, b) + 1)), [to]);
}

/** Whether everything in the stretch that can be selected is selected or was left out on purpose. */
export const isCollected = (s: Selection, stretch: Candidate[]) =>
  stretch.some((c) => s.keys.has(c.key)) && stretch.every((c) => c.locked || s.keys.has(c.key) || s.leftOut.has(c.key));

export const release = (s: Selection, stretch: Candidate[]): Selection => drop(s, stretch.map((c) => c.key));

/** Without the recordings that are gone or locked meanwhile. */
export const keepOnly = (s: Selection, can: (key: string) => boolean): Selection => {
  const gone = [...s.keys, ...s.leftOut].filter((k) => !can(k));
  return gone.length ? drop(s, gone) : s;
};
