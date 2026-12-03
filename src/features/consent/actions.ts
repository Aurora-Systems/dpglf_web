'use server';

import { revalidatePath } from 'next/cache';
import { isStaff } from '@/lib/access';
import { audit } from '@/lib/audit';
import { clientIp, getSessionUser } from '@/lib/auth';
import { sha256Hex } from '@/lib/crypto';
import { queryOne } from '@/lib/db';
import { fail, ok, str, type ActionState } from '@/lib/actions';
import { OUT_OF_THE_RUNNING, STAFF_METHODS, recordDecision, tellWriter, type StaffMethod } from './decide';

/**
 * A young writer's reference, and their answer.
 *
 * A writer under eighteen names a reference, a parent or guardian, with an email
 * address or a phone number. With an email they receive a link to this flow;
 * otherwise (or as well) the Foundation contacts them and staff record what they
 * said. Either way the record captures who agreed, to what wording
 * (`consent_version`), when, how, and from where or through whom: the evidence a
 * safeguarding audit needs. It can be revoked at any time, which withdraws the
 * entry from consideration.
 */

export interface ConsentRequest {
  id: string;
  guardian_name: string;
  relationship: string;
  consent_version: string;
  status: string;
  requested_at: string;
  granted_at: string | null;
  /** They told staff no, so this link cannot turn it into a yes. */
  staff_no: boolean;
  writer_name: string;
  writer_age_band: string | null;
  submission_id: string | null;
  submission_title: string | null;
  submission_status: string | null;
  competition_name: string | null;
}

const REPLACED = 'This request has been replaced. If you are still the writer’s reference, we will email or call you.';
const STAFF_NO =
  'The Foundation has recorded that you did not approve this entry. If that has changed, please contact us.';

export async function consentByToken(token: string): Promise<ConsentRequest | null> {
  if (!token) return null;
  try {
    return await queryOne<ConsentRequest>(
      `SELECT gc.id, gc.guardian_name, gc.relationship, gc.consent_version,
              gc.status, gc.requested_at, gc.granted_at,
              (gc.status = 'revoked' AND gc.method <> 'guardian_email') AS staff_no,
              u.name AS writer_name, p.age_band AS writer_age_band,
              s.id AS submission_id, s.title AS submission_title, s.status AS submission_status,
              c.name AS competition_name
         FROM guardian_consents gc
         JOIN users u ON u.id = gc.user_id
         LEFT JOIN profiles p ON p.user_id = gc.user_id
         LEFT JOIN submissions s ON s.consent_id = gc.id
         LEFT JOIN competitions c ON c.id = s.competition_id
        WHERE gc.token_hash = $1`,
      [await sha256Hex(token)],
    );
  } catch (e) {
    console.error(`[consent:lookup] ${(e as Error).message}`);
    return null;
  }
}

/** The reference answers for themselves, from the link in their email. */
export async function decideConsentAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const token = str(form, 'token');
  const decision = str(form, 'decision');
  if (decision !== 'grant' && decision !== 'decline') return fail('Choose whether to give consent.');

  const record = await consentByToken(token);
  if (!record) return fail('This consent link is not valid. Please ask the writer to resend it.');

  // A request the entry no longer uses, because the writer has since named
  // someone else. Answering it must not look as if it did anything.
  const submissionId = record.submission_id;
  if (!submissionId) return fail(REPLACED);

  const outcome = await recordDecision({
    consentId: record.id,
    submissionId,
    decision,
    source: { by: 'link', ip: await clientIp() },
  });
  if ('refused' in outcome) {
    if (outcome.refused === 'not_needed') {
      return fail('Consent is no longer needed for this entry, so there is nothing to do here.');
    }
    if (outcome.refused === 'already') {
      return ok(
        decision === 'grant'
          ? 'Consent has already been recorded. Thank you.'
          : 'This has already been recorded.',
      );
    }
    return fail(outcome.refused === 'staff_no' ? STAFF_NO : REPLACED);
  }
  const { before } = outcome;

  await audit({
    actorId: null,
    action: decision === 'grant' ? 'consent.granted' : 'consent.revoked',
    entityType: 'guardian_consent',
    entityId: record.id,
    metadata: { version: record.consent_version, submissionId },
  });
  // The decision is recorded whatever happens to the email about it.
  await tellWriter(submissionId, decision, before).catch((e: Error) =>
    console.error(`[consent:notify] ${e.message}`),
  );

  revalidatePath('/consent');
  revalidatePath(`/dashboard/submissions/${submissionId}`);
  if (decision === 'decline') {
    return ok(
      before === 'PUBLISHED'
        ? 'This has been recorded. The story is already published, so please contact the Foundation as well.'
        : 'Consent has been declined. The entry has been withdrawn and will not be judged.',
    );
  }
  if (before === 'WITHDRAWN') {
    return ok(
      'Thank you. Consent has been recorded. The entry was withdrawn earlier, so the writer will need to contact the Foundation to have it restored.',
    );
  }
  if (before === 'PUBLISHED') return ok('Thank you. Consent has been recorded.');
  if (before === 'DRAFT') {
    return ok('Thank you. Consent has been recorded. The entry will be considered once the writer sends it in.');
  }
  return ok(
    OUT_OF_THE_RUNNING.includes(before)
      ? 'Thank you. Consent has been recorded. This entry is not being considered any more, so there is nothing else to do.'
      : 'Thank you. Consent has been recorded and the entry can now be considered.',
  );
}

/** Staff called or wrote to the reference, and record what they said. */
export async function recordDecisionAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user || !isStaff(user)) return fail('Only a programme administrator can record this.');

  const submissionId = str(form, 'submissionId');
  const consentId = str(form, 'consentId');
  const decision = str(form, 'decision');
  const method = str(form, 'method') as StaffMethod;
  const note = str(form, 'note').slice(0, 1000);
  // React empties the form after every attempt; a refused one keeps the note.
  const typed = { method, note };
  if (decision !== 'grant' && decision !== 'decline') return fail('Choose what they said.', undefined, { typed });
  if (!STAFF_METHODS.includes(method)) return fail('Choose how you reached them.', undefined, { typed });
  if (note.length < 5) {
    return fail('Write down who you spoke to and what they said.', { note: 'Required' }, { typed });
  }

  const entry = await queryOne<{ writer_id: string }>(`SELECT writer_id FROM submissions WHERE id = $1`, [submissionId]);
  if (!entry) return fail('That submission could not be found.');
  // Nobody vouches for their own entry.
  if (entry.writer_id === user.userId) return fail('You cannot record approval for your own entry.');

  const outcome = await recordDecision({
    consentId,
    submissionId,
    decision,
    source: {
      by: 'staff',
      staffId: user.userId,
      method,
      note,
      contact: {
        name: str(form, 'contactName'),
        email: str(form, 'contactEmail'),
        phone: str(form, 'contactPhone'),
      },
      shownStatus: str(form, 'shownStatus'),
    },
  });
  if ('refused' in outcome) {
    return fail(
      {
        replaced: 'The writer has since given a different reference. Reload the page and contact the new one.',
        changed: 'The writer has changed their reference’s details. Reload the page and check them first.',
        already: 'That answer is already recorded. Reload the page to see it.',
        answered: 'They have answered since you opened this page. Reload it and check before recording anything.',
        staff_no: 'Staff have already recorded that they said no. Reload the page.',
        not_needed: 'The writer is eighteen or over, so no approval is needed.',
      }[outcome.refused],
      undefined,
      { typed },
    );
  }

  await audit({
    actorId: user.userId,
    action: decision === 'grant' ? 'consent.recorded_granted' : 'consent.recorded_revoked',
    entityType: 'guardian_consent',
    entityId: consentId,
    metadata: { submissionId, method, note },
  });
  await tellWriter(submissionId, decision, outcome.before).catch((e: Error) =>
    console.error(`[consent:notify] ${e.message}`),
  );

  revalidatePath(`/dashboard/admin/submissions/${submissionId}`);
  revalidatePath('/dashboard/admin/submissions');
  revalidatePath(`/dashboard/submissions/${submissionId}`);
  if (decision === 'decline') {
    return ok(
      outcome.before === 'PUBLISHED'
        ? 'Recorded. The story is published, so decide whether its archive page should come down.'
        : outcome.before === 'WITHDRAWN'
          ? 'Recorded. The entry was already withdrawn, so the writer was not emailed.'
          : 'Recorded. The entry has been withdrawn and the writer has been told.',
    );
  }
  if (outcome.before === 'WITHDRAWN') {
    return ok('Approval recorded. The entry is still withdrawn, so restore it if the writer wants it considered.');
  }
  return ok(
    OUT_OF_THE_RUNNING.includes(outcome.before)
      ? 'Approval recorded. This entry is not being considered, so the writer was not emailed.'
      : 'Approval recorded and the writer has been told.',
  );
}
