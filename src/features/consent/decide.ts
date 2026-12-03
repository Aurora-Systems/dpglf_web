import { considerationNote } from '@/lib/competition';
import { isAdultBand } from '@/lib/consent';
import { queryOne, tx } from '@/lib/db';
import { abs, templates } from '@/lib/email';
import { formatDateTime } from '@/lib/format';
import { notify } from '@/lib/notify';
import type { SubmissionStatus } from '@/lib/workflow';
import { withdrawSubmissionFromEmoworld } from '@/features/emoworld/sync';
import { applyTransition } from '@/features/workflow/transition';
import { dropUnsentRequests } from './request';

/**
 * Recording a reference's answer, however it reached us: they pressed the link
 * we emailed, or the Foundation called or wrote to them and staff entered it.
 *
 * Kept out of `actions.ts` because a 'use server' module may only export
 * actions, and this must never be callable from a browser.
 */

export type Decision = 'grant' | 'decline';

/** How an answer staff took themselves was given. */
export const STAFF_METHODS = ['phone', 'staff_email', 'in_person'] as const;
export type StaffMethod = (typeof STAFF_METHODS)[number];

export type DecisionSource =
  | { by: 'link'; ip: string | null }
  | {
      by: 'staff';
      staffId: string;
      method: StaffMethod;
      note: string;
      /** The details staff had in front of them: an answer from someone else is not recorded. */
      contact: { name: string; email: string; phone: string };
      /** The answer their page was showing: one given since then is not overwritten unseen. */
      shownStatus: string;
    };

/** Turned down: the answer is still recorded, but it changes nothing. */
export const OUT_OF_THE_RUNNING: SubmissionStatus[] = ['INELIGIBLE', 'NOT_SELECTED'];

/**
 * `before` is where the entry was when the answer came in. The others say why
 * nothing was recorded: `replaced` (the writer has since named someone else),
 * `changed` (their details changed while staff had the page open), `already`
 * (that answer is the one on record), `answered` (they have answered since staff
 * opened the page), `staff_no` (they told staff no, so the link cannot turn it
 * into a yes), `not_needed` (the writer is an adult).
 */
export type DecisionOutcome =
  | { before: SubmissionStatus }
  | { refused: 'replaced' | 'changed' | 'already' | 'answered' | 'staff_no' | 'not_needed' };

export async function recordDecision(o: {
  consentId: string;
  submissionId: string;
  decision: Decision;
  source: DecisionSource;
}): Promise<DecisionOutcome> {
  const { consentId, submissionId, decision, source } = o;

  return tx<DecisionOutcome>(async (q) => {
    // The entry first, then the consent, in the order every writer of both takes them.
    const [entry] = await q<{ status: SubmissionStatus }>(
      `SELECT status FROM submissions WHERE id = $1 AND consent_id = $2 FOR UPDATE`,
      [submissionId, consentId],
    );
    if (!entry) return { refused: 'replaced' };

    // Staff have since corrected the writer's age group to an adult one, so the
    // person they named has no say in the entry.
    const [writer] = await q<{ age_band: string | null }>(
      `SELECT p.age_band FROM submissions s JOIN profiles p ON p.user_id = s.writer_id WHERE s.id = $1`,
      [submissionId],
    );
    if (isAdultBand(writer?.age_band ?? null)) return { refused: 'not_needed' };

    const [current] = await q<{ status: string; name: string; email: string; phone: string; method: string }>(
      `SELECT status, method, guardian_name AS name, COALESCE(guardian_email, '') AS email,
              COALESCE(guardian_phone, '') AS phone
         FROM guardian_consents WHERE id = $1 FOR UPDATE`,
      [consentId],
    );
    if (!current) return { refused: 'replaced' };
    if (
      source.by === 'staff' &&
      (current.name !== source.contact.name ||
        current.email !== source.contact.email ||
        current.phone !== source.contact.phone)
    ) {
      return { refused: 'changed' };
    }
    // Repeating an answer would overwrite when, how and by whom it was given.
    if (current.status === (decision === 'grant' ? 'granted' : 'revoked')) return { refused: 'already' };
    if (source.by === 'staff' && current.status !== source.shownStatus) return { refused: 'answered' };
    // The writer typed the address the link went to, so what the reference told
    // the Foundation themselves counts for more. They can still say no by link.
    if (source.by === 'link' && decision === 'grant' && current.status === 'revoked' && current.method !== 'guardian_email') {
      return { refused: 'staff_no' };
    }

    const evidence =
      source.by === 'link'
        ? [source.ip, 'guardian_email', null, '']
        : [null, source.method, source.staffId, source.note];
    await q(
      `UPDATE guardian_consents
          SET status = $2::text,
              granted_at = CASE WHEN $2::text = 'granted' THEN now() ELSE granted_at END,
              revoked_at = CASE WHEN $2::text = 'granted' THEN NULL ELSE now() END,
              ip = $3, method = $4, recorded_by = $5::uuid, decision_note = $6
        WHERE id = $1`,
      [consentId, decision === 'grant' ? 'granted' : 'revoked', ...evidence],
    );
    await dropUnsentRequests(q, submissionId);
    if (decision === 'grant') return { before: entry.status };

    // Consent is the basis on which a minor's entry is considered. Without it
    // the entry leaves the pipeline rather than sitting in it unusable. This
    // applies at any stage short of publication, so it is a system move and
    // deliberately not limited to the stages a writer may withdraw from.
    if (entry.status === 'PUBLISHED' || entry.status === 'WITHDRAWN') {
      // The entry stays as it is (a published story stays on the archive), but
      // without consent it is not offered to Emoworld: take back anything sent.
      await withdrawSubmissionFromEmoworld(q, submissionId);
      return { before: entry.status };
    }
    // Withdrawing the entry also takes its story back from Emoworld.
    await applyTransition(q, {
      submissionId,
      from: entry.status,
      to: 'WITHDRAWN',
      actorId: source.by === 'staff' ? source.staffId : null,
      note: 'The writer’s reference declined or withdrew approval',
    });
    return { before: entry.status };
  });
}

/**
 * Tell the writer what their reference decided. `before` is where the entry was
 * at the time: a draft still has to be sent in, and the reference for an entry
 * already sent in gets the receipt they were waiting to agree to.
 */
export async function tellWriter(submissionId: string, decision: Decision, before: SubmissionStatus) {
  const s = await queryOne<{
    title: string;
    reference: string | null;
    submitted_at: string | null;
    considered_for: string | null;
    collection_name: string | null;
    collection_deadline: string | null;
    consent_id: string;
    granted_at: string | null;
    guardian_email: string | null;
    writer_id: string;
    writer_name: string;
    writer_email: string;
    competition_name: string;
  }>(
    `SELECT s.title, s.reference, s.submitted_at, s.considered_for, c.collection_name, c.collection_deadline,
            gc.id AS consent_id, gc.granted_at, gc.guardian_email,
            s.writer_id, u.name AS writer_name, u.email AS writer_email, c.name AS competition_name
       FROM submissions s
       JOIN users u ON u.id = s.writer_id
       JOIN competitions c ON c.id = s.competition_id
       JOIN guardian_consents gc ON gc.id = s.consent_id
      WHERE s.id = $1`,
    [submissionId],
  );
  if (!s || before === 'WITHDRAWN') return;
  // "Your entry is complete" would be wrong about an entry already turned down.
  if (decision === 'grant' && OUT_OF_THE_RUNNING.includes(before)) return;

  const entry = abs(`/dashboard/submissions/${submissionId}${before === 'DRAFT' ? '/edit' : ''}`);
  if (decision === 'decline') {
    const t = templates.consentDeclined({ name: s.writer_name, title: s.title, published: before === 'PUBLISHED' });
    await notify({
      userId: s.writer_id,
      toEmail: s.writer_email,
      type: 'guardian_consent_declined',
      subject: t.subject,
      html: t.html,
      dedupeKey: `consent_declined:${s.consent_id}:${Date.now()}`,
    });
    return;
  }

  const t = templates.consentGranted({
    name: s.writer_name,
    title: s.title,
    draft: before === 'DRAFT',
    link: entry,
  });
  await notify({
    userId: s.writer_id,
    toEmail: s.writer_email,
    type: 'guardian_consent_granted',
    subject: t.subject,
    html: t.html,
    // Someone who changes their mind and agrees again is news again.
    dedupeKey: `consent_granted:${s.consent_id}:${s.granted_at}`,
  });
  if (s.guardian_email && before !== 'DRAFT' && before !== 'PUBLISHED' && s.reference && s.submitted_at) {
    const receipt = templates.submissionReceipt({
      name: s.writer_name,
      title: s.title,
      reference: s.reference,
      competition: s.competition_name,
      submittedAt: formatDateTime(s.submitted_at),
      consideration: considerationNote(s, s),
      link: entry,
    });
    await notify({
      toEmail: s.guardian_email,
      type: 'submission_receipt_guardian',
      subject: receipt.subject,
      html: receipt.html,
      dedupeKey: `submission_receipt_guardian:${submissionId}:${s.reference}`,
    });
  }
}
