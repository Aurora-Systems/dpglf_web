import { CONSENT_GATED_STATUSES, consentOutstandingSql } from '@/lib/consent';
import type { TxQuery } from '@/lib/db';
import type { SubmissionStatus } from '@/lib/workflow';
import { withdrawSubmissionFromEmoworld } from '@/features/emoworld/sync';

/**
 * Write one status change inside the caller's transaction.
 *
 * Callers decide whether the move is *allowed* (`canTransition`); this decides
 * whether it still *applies*. The UPDATE is guarded on the status the caller
 * read, so two people acting on the same entry at once cannot both win and
 * leave a history that contradicts the final state. Returns false when the row
 * had already moved on, and writes nothing in that case.
 *
 * It is also where guardian consent is enforced: every move between stages
 * comes through here, so an under-18's entry cannot reach judging, editorial or
 * publication by any route while consent is outstanding. That too returns false.
 *
 * Kept out of `actions.ts` because a 'use server' module may only export
 * actions, and this must never be callable from a browser.
 */
export async function applyTransition(
  q: TxQuery,
  t: {
    submissionId: string;
    from: SubmissionStatus;
    to: SubmissionStatus;
    actorId: string | null;
    note: string;
  },
): Promise<boolean> {
  const moved = await q(
    `UPDATE submissions
        SET status = $3::text,
            withdrawn_at = CASE WHEN $3::text = 'WITHDRAWN' THEN now() ELSE withdrawn_at END,
            updated_at = now()
      WHERE id = $1 AND status = $2::text
        AND NOT ($3::text = ANY($4::text[]) AND ${consentOutstandingSql('submissions.id')})
      RETURNING id`,
    [t.submissionId, t.from, t.to, CONSENT_GATED_STATUSES],
  );
  if (moved.length === 0) return false;

  await q(
    `INSERT INTO submission_events (submission_id, from_status, to_status, actor_id, note)
     VALUES ($1, $2, $3, $4, $5)`,
    [t.submissionId, t.from, t.to, t.actorId, t.note],
  );

  // A withdrawn entry leaves every queue it was in, and its story record is
  // withdrawn. The Emoworld drain also re-checks before every send.
  if (t.to === 'WITHDRAWN') {
    await leaveQueues(q, t.submissionId);
    // Whatever its status: a story can be marked published through the story
    // form before its entry is, and a withdrawn entry must not stay on the
    // public archive. (A PUBLISHED entry can never be withdrawn.)
    await q(
      `UPDATE stories SET status = 'withdrawn', updated_at = now()
        WHERE submission_id = $1 AND status <> 'withdrawn'`,
      [t.submissionId],
    );
  }

  // Restoring the entry (the only way out of WITHDRAWN) brings its story back to
  // editorial, so re-approval can queue it and publication can list it again.
  if (t.from === 'WITHDRAWN') {
    await q(
      `UPDATE stories SET status = 'editorial', updated_at = now()
        WHERE submission_id = $1 AND status = 'withdrawn'`,
      [t.submissionId],
    );
  }
  return true;
}

/**
 * Take an entry away from everyone it was shared with: judges stop seeing it
 * (and lose the manuscript with it), any mentorship ends, and Emoworld is told
 * to take the story back (or a handoff that never went out is cancelled).
 */
async function leaveQueues(q: TxQuery, submissionId: string): Promise<void> {
  await q(
    `UPDATE review_assignments SET status = 'revoked'
      WHERE submission_id = $1 AND status IN ('assigned', 'in_progress')`,
    [submissionId],
  );
  await q(
    `UPDATE mentorships SET status = 'cancelled', ended_at = now()
      WHERE submission_id = $1 AND status IN ('active', 'paused')`,
    [submissionId],
  );
  // Under a savepoint: a failure here is logged and cannot undo the move.
  await withdrawSubmissionFromEmoworld(q, submissionId);
}

/**
 * Put an entry back behind the consent gate when it turns out to need a
 * guardian's consent it does not have (staff corrected the writer's age group).
 * It returns to the eligibility check, leaves every queue, and its story record
 * comes off the archive. Does nothing to an entry that has its consent.
 *
 * A PUBLISHED entry cannot be moved back; it is taken off Emoworld and reported,
 * so staff can decide about the archive page.
 */
export async function holdForConsent(
  q: TxQuery,
  submissionId: string,
  actorId: string | null,
): Promise<'held' | 'published' | null> {
  const [entry] = await q<{ status: SubmissionStatus }>(
    `SELECT s.status FROM submissions s
      WHERE s.id = $1 AND s.status <> 'WITHDRAWN' AND ${consentOutstandingSql('s.id')}
        FOR UPDATE OF s`,
    [submissionId],
  );
  if (!entry) return null;
  if (entry.status === 'PUBLISHED') {
    await withdrawSubmissionFromEmoworld(q, submissionId);
    return 'published';
  }

  await leaveQueues(q, submissionId);
  await q(
    `UPDATE stories SET status = 'editorial', published_at = NULL, updated_at = now()
      WHERE submission_id = $1 AND status IN ('approved', 'published', 'archived')`,
    [submissionId],
  );
  if (!CONSENT_GATED_STATUSES.includes(entry.status)) return null;
  await applyTransition(q, {
    submissionId,
    from: entry.status,
    to: 'ELIGIBILITY_REVIEW',
    actorId,
    note: 'Held until the writer’s reference approves',
  });
  return 'held';
}
