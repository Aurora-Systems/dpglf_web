import { formatDate, formatNumber } from './format';

/**
 * Competition rules that pages, forms, actions, the cron and the tests share.
 * Pure: no database and no request context, so client components can use it.
 *
 * Year-round entries and the Perspectives collection. An open competition with
 * no closing date accepts entries all year. The Foundation names the anthology
 * entries are currently considered for (`collection_name`, e.g. "Perspectives
 * 2027") and the date it stops considering new entries for it
 * (`collection_deadline`). Each entry is stamped with the collection when the
 * writer submits. One that arrives after the deadline is stamped NULL and waits
 * for the next collection, which it joins when an admin names that collection.
 */

/** Word limits a new competition starts with. */
export const DEFAULT_WORD_MIN = 3000;
export const DEFAULT_WORD_MAX = 5000;

/** "3,000 to 5,000 words". */
export function wordRange(min: number, max: number): string {
  return `${formatNumber(min)} to ${formatNumber(max)} words`;
}

export interface CollectionWindow {
  collection_name: string | null;
  collection_deadline: string | Date | null;
}

function name(c: CollectionWindow): string | null {
  const n = c.collection_name?.trim();
  return n ? n : null;
}

function deadline(c: CollectionWindow): Date | null {
  if (!c.collection_deadline) return null;
  const d = new Date(c.collection_deadline);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function hasCollection(c: CollectionWindow): boolean {
  return name(c) !== null;
}

/**
 * The collection an entry submitted at `at` is considered for, or null for the
 * next collection (or when the competition has no collection at all).
 * `CONSIDERED_FOR_SQL` is the same rule for the database to apply on submit.
 */
export function consideredFor(c: CollectionWindow, at: Date = new Date()): string | null {
  const n = name(c);
  if (!n) return null;
  const d = deadline(c);
  return !d || at.getTime() <= d.getTime() ? n : null;
}

/**
 * SQL twin of consideredFor() for a competitions row aliased `c`, evaluated at
 * the statement's now(), so the stamp and the submission time agree.
 */
export const CONSIDERED_FOR_SQL = `(CASE WHEN NULLIF(btrim(c.collection_name), '') IS NOT NULL
        AND (c.collection_deadline IS NULL OR now() <= c.collection_deadline)
      THEN btrim(c.collection_name) END)`;

export function collectionDeadlinePassed(c: CollectionWindow, now: Date = new Date()): boolean {
  const d = deadline(c);
  return name(c) !== null && d !== null && d.getTime() < now.getTime();
}

/** "31 March 2027" that never breaks across lines, for the collection lines below. */
function day(d: Date): string {
  return formatDate(d).replace(/ /g, ' ');
}

/**
 * Where entries go, shown beside the deadline on programme pages and cards.
 * Null when the competition has no collection.
 */
export function collectionLine(c: CollectionWindow, now: Date = new Date()): string | null {
  const n = name(c);
  if (!n) return null;
  const d = deadline(c);
  if (!d) return `Entries are considered for ${n}`;
  if (d.getTime() < now.getTime()) {
    return `The ${n} deadline has passed. New entries are considered for the next collection`;
  }
  return `Entries received by ${day(d)} are considered for ${n}`;
}

/**
 * The same for a key and value row ("Collection: Perspectives 2027"): the
 * collection's name, and beneath it which entries it takes. Null when the
 * competition has no collection.
 */
export function collectionSummary(
  c: CollectionWindow,
  now: Date = new Date(),
): { name: string; detail: string | null } | null {
  const n = name(c);
  if (!n) return null;
  const d = deadline(c);
  if (!d) return { name: n, detail: null };
  if (d.getTime() < now.getTime()) {
    return { name: n, detail: `Deadline passed on ${day(d)}. New entries are considered for the next collection` };
  }
  return { name: n, detail: `For entries received by ${day(d)}` };
}

/**
 * The same, addressed to a writer with a draft: what submitting now leads to.
 * Also the deadline reminder's wording.
 */
export function submitByLine(c: CollectionWindow, now: Date = new Date()): string | null {
  const n = name(c);
  if (!n) return null;
  const d = deadline(c);
  if (!d) return `Entries submitted now are considered for ${n}`;
  if (d.getTime() < now.getTime()) {
    return `The ${n} deadline has passed, so entries submitted now are considered for the next collection`;
  }
  return `Submit by ${formatDate(d)} to be considered for ${n}`;
}

/** A sent entry as far as its collection is concerned. */
export interface CollectionEntry {
  considered_for: string | null;
  submitted_at: string | Date | null;
}

/**
 * Whether an entry with no collection stamp is waiting for the next
 * collection: it was submitted after the competition's current collection
 * deadline. An unstamped entry from before that deadline was sent before the
 * competition had a collection at all, so it belongs to none and is neither
 * shown as waiting, counted in that bucket, nor moved by a rollover.
 * `WAITING_SQL` is the same rule for the database.
 */
export function waitingForNextCollection(s: CollectionEntry, c: CollectionWindow): boolean {
  if (s.considered_for || !s.submitted_at) return false;
  const d = deadline(c);
  if (!name(c) || !d) return false;
  const at = new Date(s.submitted_at);
  return !Number.isNaN(at.getTime()) && at.getTime() > d.getTime();
}

/** SQL twin of waitingForNextCollection() for a submissions row `s` in a competitions row `c`. */
export const WAITING_SQL = `(s.considered_for IS NULL AND s.submitted_at IS NOT NULL
        AND NULLIF(btrim(c.collection_name), '') IS NOT NULL
        AND c.collection_deadline IS NOT NULL AND s.submitted_at > c.collection_deadline)`;

/**
 * What a sent entry is considered for, in a sentence for the writer's
 * confirmation and receipt. Null when it belongs to no collection.
 */
export function considerationNote(s: CollectionEntry, c: CollectionWindow): string | null {
  if (s.considered_for) return `Considered for ${s.considered_for}`;
  if (!waitingForNextCollection(s, c)) return null;
  return `Arrived after the ${name(c)} deadline, so it will be considered for the next collection`;
}

/** Short form for tables and exports: the collection, "Next collection", or null when there is none. */
export function consideredForLabel(s: CollectionEntry, c: CollectionWindow): string | null {
  if (s.considered_for) return s.considered_for;
  return waitingForNextCollection(s, c) ? 'Next collection' : null;
}

/** The filter value for entries waiting for the next collection (a collection name is never this). */
export const NEXT_COLLECTION_FILTER = '__next';

/** "1", or "1 per collection" once entries are counted per collection. */
export function entriesAllowedLabel(maxEntries: number, c: CollectionWindow): string {
  return hasCollection(c) ? `${formatNumber(maxEntries)} per collection` : formatNumber(maxEntries);
}

/**
 * Why a writer cannot start or submit another entry. `bucket` is the collection
 * the new entry would be considered for (null: the next collection);
 * `collection` is the competition's window, or null when it has none and
 * entries are counted for the competition as a whole.
 */
export function entryLimitMessage(o: {
  maxEntries: number;
  competition: string;
  bucket: string | null;
  collection: CollectionWindow | null;
}): string {
  const entries = `${formatNumber(o.maxEntries)} entr${o.maxEntries === 1 ? 'y' : 'ies'}`;
  if (!o.collection || !hasCollection(o.collection)) {
    return `You have already used your ${entries} for ${o.competition}.`;
  }
  if (!o.bucket) {
    return `You have already used your ${entries} for the next collection. You can enter again after that collection's deadline.`;
  }
  const d = deadline(o.collection);
  return d && name(o.collection) === o.bucket
    ? `You have already used your ${entries} for ${o.bucket}. Entries received after ${formatDate(d)} are considered for the next collection, so you can enter again then.`
    : `You have already used your ${entries} for ${o.bucket}.`;
}

/** Who may enter by age: "All ages", "13 to 17", "Up to 17" or "18 and over". */
export function ageRange(min: number | null | undefined, max: number | null | undefined): string {
  if (min && max) return `${min} to ${max}`;
  if (max) return `Up to ${max}`;
  return min ? `${min} and over` : 'All ages';
}
