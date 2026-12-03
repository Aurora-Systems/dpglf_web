import { derivedToken } from '@/lib/auth';
import { sha256Hex } from '@/lib/crypto';
import { query, type TxQuery } from '@/lib/db';
import { abs, templates } from '@/lib/email';
import { notify } from '@/lib/notify';

/**
 * Email a guardian the link to one consent request: the first time, when the
 * writer asks again, and when the scheduler reminds them.
 *
 * The link is the same each time, so whichever of those emails the guardian
 * opens, it works. Kept out of `actions.ts` because a 'use server' module may
 * only export actions, and this must never be callable from a browser.
 */
export async function emailConsentRequest(o: {
  consentId: string;
  guardianName: string;
  guardianEmail: string;
  writer: string;
  competition: string;
  /** Distinguishes one send from the next; the same key never sends twice. */
  dedupeKey: string;
  reminder?: boolean;
}): Promise<boolean> {
  const token = await derivedToken('guardian-consent', o.consentId);
  // Unchanged after the first send, except on a request made before links were
  // repeatable, where the newer email replaces the older link.
  await query(`UPDATE guardian_consents SET token_hash = $2 WHERE id = $1 AND status = 'pending'`, [
    o.consentId,
    await sha256Hex(token),
  ]);

  const t = templates.guardianConsent({
    guardian: o.guardianName,
    writer: o.writer || 'A young writer',
    competition: o.competition,
    link: abs(`/consent/${token}`),
    reminder: o.reminder,
  });
  const result = await notify({
    toEmail: o.guardianEmail,
    type: o.reminder ? 'guardian_consent_reminder' : 'guardian_consent_request',
    subject: t.subject,
    html: t.html,
    dedupeKey: o.dedupeKey,
  });
  return result.sent;
}

/**
 * Forget what is queued to ask for an entry's reference and never went out (its
 * email failed, and would be retried): they have answered, been replaced, are
 * about to be asked again, or are not needed any more. Call it before the entry
 * is pointed at a new request.
 */
export async function dropUnsentRequests(q: TxQuery, submissionId: string): Promise<void> {
  await q(
    `DELETE FROM notifications n
      USING submissions s
      WHERE s.id = $1 AND n.sent_at IS NULL
        AND (n.dedupe_key LIKE 'consent:' || s.consent_id::text || '%'
             OR n.dedupe_key LIKE 'consent_reminder:' || s.consent_id::text || ':%'
             OR n.dedupe_key = 'consent_waiting:' || s.consent_id::text
             OR n.dedupe_key LIKE 'consent_needed:' || s.id::text || ':%')`,
    [submissionId],
  );
}
