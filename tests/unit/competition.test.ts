import { describe, expect, it } from 'vitest';
import {
  CONSIDERED_FOR_SQL,
  DEFAULT_WORD_MAX,
  DEFAULT_WORD_MIN,
  NEXT_COLLECTION_FILTER,
  WAITING_SQL,
  ageRange,
  collectionDeadlinePassed,
  collectionLine,
  collectionSummary,
  considerationNote,
  consideredFor,
  consideredForLabel,
  entriesAllowedLabel,
  entryLimitMessage,
  hasCollection,
  submitByLine,
  waitingForNextCollection,
  wordRange,
} from '@/lib/competition';

// 31 March 2027, 23:59 in Harare (UTC+2).
const DEADLINE = '2027-03-31T21:59:00Z';
const BEFORE = new Date('2027-03-01T10:00:00Z');
const AFTER = new Date('2027-04-01T10:00:00Z');
const P27 = { collection_name: 'Perspectives 2027', collection_deadline: DEADLINE };
const NONE = { collection_name: null, collection_deadline: null };

describe('word limits', () => {
  it('defaults new competitions to 3,000 to 5,000 words, with no dashes', () => {
    expect([DEFAULT_WORD_MIN, DEFAULT_WORD_MAX]).toEqual([3000, 5000]);
    expect(wordRange(DEFAULT_WORD_MIN, DEFAULT_WORD_MAX)).toBe('3,000 to 5,000 words');
    expect(wordRange(500, 3000)).not.toMatch(/[–—]/);
  });
});

describe('consideredFor', () => {
  it('is the collection on or before its deadline, and the next collection (null) after it', () => {
    expect(consideredFor(P27, BEFORE)).toBe('Perspectives 2027');
    expect(consideredFor(P27, new Date(DEADLINE))).toBe('Perspectives 2027');
    expect(consideredFor(P27, new Date(new Date(DEADLINE).getTime() + 1))).toBeNull();
    expect(consideredFor(P27, AFTER)).toBeNull();
  });

  it('takes every entry when the collection has no deadline', () => {
    expect(consideredFor({ collection_name: 'Perspectives 2027', collection_deadline: null }, AFTER)).toBe(
      'Perspectives 2027',
    );
  });

  it('is null when there is no collection, whatever the deadline says', () => {
    expect(consideredFor(NONE, BEFORE)).toBeNull();
    expect(consideredFor({ collection_name: '   ', collection_deadline: DEADLINE }, BEFORE)).toBeNull();
    expect(hasCollection({ collection_name: '  ', collection_deadline: null })).toBe(false);
  });

  it('trims the name the same way the SQL twin does', () => {
    expect(consideredFor({ collection_name: ' Perspectives 2027 ', collection_deadline: null })).toBe(
      'Perspectives 2027',
    );
    expect(CONSIDERED_FOR_SQL).toContain('btrim(c.collection_name)');
    expect(CONSIDERED_FOR_SQL).toContain('now() <= c.collection_deadline');
  });
});

describe('collection copy', () => {
  it('tells visitors where entries go, in Harare dates', () => {
    // The date never breaks across lines.
    expect(collectionLine(P27, BEFORE)).toBe(
      'Entries received by 31 March 2027 are considered for Perspectives 2027',
    );
    expect(collectionLine(P27, AFTER)).toBe(
      'The Perspectives 2027 deadline has passed. New entries are considered for the next collection',
    );
    expect(collectionLine({ collection_name: 'Perspectives 2027', collection_deadline: null })).toBe(
      'Entries are considered for Perspectives 2027',
    );
    expect(collectionLine(NONE)).toBeNull();
  });

  it('splits the collection into a name and a detail for key and value rows', () => {
    expect(collectionSummary(P27, BEFORE)).toEqual({
      name: 'Perspectives 2027',
      detail: 'For entries received by 31 March 2027',
    });
    expect(collectionSummary(P27, AFTER)).toEqual({
      name: 'Perspectives 2027',
      detail: 'Deadline passed on 31 March 2027. New entries are considered for the next collection',
    });
    expect(collectionSummary({ collection_name: ' Perspectives 2027 ', collection_deadline: null })).toEqual({
      name: 'Perspectives 2027',
      detail: null,
    });
    expect(collectionSummary(NONE)).toBeNull();
  });

  it('tells a writer with a draft what submitting now leads to', () => {
    expect(submitByLine(P27, BEFORE)).toBe('Submit by 31 March 2027 to be considered for Perspectives 2027');
    expect(submitByLine(P27, AFTER)).toMatch(/next collection$/);
    expect(submitByLine(NONE)).toBeNull();
  });

  it('records what a submitted entry is considered for', () => {
    const stamped = { considered_for: 'Perspectives 2027', submitted_at: BEFORE };
    const late = { considered_for: null, submitted_at: AFTER };
    expect(considerationNote(stamped, P27)).toBe('Considered for Perspectives 2027');
    expect(considerationNote(late, P27)).toBe(
      'Arrived after the Perspectives 2027 deadline, so it will be considered for the next collection',
    );
    expect(considerationNote(late, NONE)).toBeNull();
    expect(consideredForLabel({ considered_for: 'Perspectives 2026', submitted_at: BEFORE }, P27)).toBe(
      'Perspectives 2026',
    );
    expect(consideredForLabel(late, P27)).toBe('Next collection');
    expect(consideredForLabel(late, NONE)).toBeNull();
  });

  it('does not treat an entry from before the competition had a collection as waiting', () => {
    // Sent in the dated 2026 round, never stamped: it belongs to no collection.
    const legacy = { considered_for: null, submitted_at: '2026-08-28T11:58:13Z' };
    expect(waitingForNextCollection(legacy, P27)).toBe(false);
    expect(consideredForLabel(legacy, P27)).toBeNull();
    expect(considerationNote(legacy, P27)).toBeNull();
    // Nothing waits without a deadline (every entry gets the collection) or without a collection.
    const late = { considered_for: null, submitted_at: AFTER };
    expect(waitingForNextCollection(late, { collection_name: 'Perspectives 2027', collection_deadline: null })).toBe(
      false,
    );
    expect(waitingForNextCollection(late, NONE)).toBe(false);
    expect(waitingForNextCollection({ considered_for: null, submitted_at: null }, P27)).toBe(false);
    expect(waitingForNextCollection(late, P27)).toBe(true);
    expect(WAITING_SQL).toContain('s.submitted_at > c.collection_deadline');
  });

  it('notices a passed deadline only when there is a collection', () => {
    expect(collectionDeadlinePassed(P27, AFTER)).toBe(true);
    expect(collectionDeadlinePassed(P27, BEFORE)).toBe(false);
    expect(collectionDeadlinePassed({ collection_name: null, collection_deadline: DEADLINE }, AFTER)).toBe(false);
  });

  it('keeps every line free of em and en dashes', () => {
    const lines = [
      collectionLine(P27, BEFORE),
      collectionLine(P27, AFTER),
      collectionSummary(P27, BEFORE)?.detail,
      collectionSummary(P27, AFTER)?.detail,
      submitByLine(P27, BEFORE),
      submitByLine(P27, AFTER),
      considerationNote({ considered_for: null, submitted_at: AFTER }, P27),
      entryLimitMessage({ maxEntries: 1, competition: 'Tales', bucket: 'Perspectives 2027', collection: P27 }),
      entryLimitMessage({ maxEntries: 2, competition: 'Tales', bucket: null, collection: P27 }),
    ];
    for (const line of lines) expect(line).not.toMatch(/[–—]/);
  });

  it('keeps the filter key apart from any real collection name', () => {
    expect(NEXT_COLLECTION_FILTER).not.toMatch(/\s/);
    expect(NEXT_COLLECTION_FILTER.startsWith('__')).toBe(true);
  });
});

describe('entries per writer', () => {
  it('counts per collection once there is one', () => {
    expect(entriesAllowedLabel(1, P27)).toBe('1 per collection');
    expect(entriesAllowedLabel(1, NONE)).toBe('1');
  });

  it('explains the limit for the bucket the entry would land in', () => {
    expect(entryLimitMessage({ maxEntries: 1, competition: 'Tales from the Baobab', bucket: null, collection: NONE })).toBe(
      'You have already used your 1 entry for Tales from the Baobab.',
    );
    expect(
      entryLimitMessage({ maxEntries: 1, competition: 'Tales from the Baobab', bucket: 'Perspectives 2027', collection: P27 }),
    ).toBe(
      'You have already used your 1 entry for Perspectives 2027. Entries received after 31 March 2027 are considered for the next collection, so you can enter again then.',
    );
    expect(
      entryLimitMessage({ maxEntries: 2, competition: 'Tales from the Baobab', bucket: null, collection: P27 }),
    ).toBe("You have already used your 2 entries for the next collection. You can enter again after that collection's deadline.");
    // A bucket other than the current collection (an older stamp) has no date to offer.
    expect(
      entryLimitMessage({ maxEntries: 1, competition: 'Tales', bucket: 'Perspectives 2026', collection: P27 }),
    ).toBe('You have already used your 1 entry for Perspectives 2026.');
  });
});

describe('ageRange', () => {
  it('says who may enter, and never guesses an age limit that is not set', () => {
    expect(ageRange(null, null)).toBe('All ages');
    expect(ageRange(undefined, undefined)).toBe('All ages');
    expect(ageRange(null, 17)).toBe('Up to 17');
    expect(ageRange(13, 17)).toBe('13 to 17');
    expect(ageRange(18, null)).toBe('18 and over');
  });
});
