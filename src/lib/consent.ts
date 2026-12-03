import { ACTIVE_STATUSES, type SubmissionStatus } from './workflow';

/**
 * When a guardian has to say yes, and what waits until they do. Writers are asked
 * for a "reference": a parent or guardian we can email or call for that approval.
 *
 * A writer under eighteen can send an entry in while their guardian's answer is
 * still pending: making them wait, and then remember to come back, loses
 * entries. What the rules promise is that nothing is judged without consent, so
 * the entry is held at the eligibility check until consent is granted.
 *
 * Pure: safe for server and client components.
 */

/** Age bands that trigger the guardian-consent requirement. */
export const MINOR_BANDS = new Set(['under_13', '13_15', '16_17']);

export interface ConsentInput {
  requires_guardian_consent: boolean;
  age_band: string | null;
  consent_status: string | null;
}

export function needsGuardianConsent(s: Omit<ConsentInput, 'consent_status'>): boolean {
  return s.requires_guardian_consent && MINOR_BANDS.has(s.age_band ?? '');
}

/** Consent is needed and has not been granted (never asked, waiting, or refused). */
export function consentOutstanding(s: ConsentInput): boolean {
  return needsGuardianConsent(s) && s.consent_status !== 'granted';
}

/** The stages an entry may not enter while consent is outstanding. */
export const CONSENT_GATED_STATUSES: SubmissionStatus[] = [
  'ELIGIBLE',
  'ASSIGNED_FOR_JUDGING',
  'JUDGED',
  'SHORTLISTED',
  'MENTORSHIP',
  'EDITORIAL',
  'APPROVED_FOR_PUBLICATION',
  'PUBLISHED',
];

/**
 * Sent in and still in the running, so a guardian's answer matters. Normally an
 * entry waits before the gate; one found later to need consent (a corrected age
 * group, a programme that starts requiring it) may be past it.
 */
export const CONSENT_WAITING_STATUSES: SubmissionStatus[] = ACTIVE_STATUSES;

/** Known to be eighteen or over: no guardian has a say in their entries. */
export function isAdultBand(band: string | null): boolean {
  return band !== null && band !== '' && !MINOR_BANDS.has(band);
}

export const CONSENT_GATE_MESSAGE =
  'This entry is waiting for the writer’s reference to approve it. It cannot go any further until they do.';

/** What a parent or guardian agrees to: shown on their page, and read to them on a call. */
export const CONSENT_POINTS = [
  'That this young person may enter their own original story into the programme.',
  'That the Foundation may store the story privately and share it with the programme’s judges, mentors and editors, and nobody else.',
  'That the Foundation may contact you and the writer by email or phone about the entry.',
  'That if the story is selected, the Foundation will seek separate, specific consent before publishing it or making it public.',
  'That the writer keeps copyright in their story. Entering does not transfer ownership.',
  'That you can withdraw this consent at any time, which removes the entry from consideration.',
];

/** Who a young writer named, as the writer and the Foundation see them. */
export interface Reference {
  name: string | null;
  email: string | null;
  phone: string | null;
  relationship: string | null;
}

/** How we get in touch with a reference, in a sentence that is true before and after the email goes out. */
export function referenceContact(r: { email: string | null; phone: string | null }): string {
  if (r.email && r.phone) return `We are emailing ${r.email} and may also call ${r.phone}.`;
  return r.email ? `We are emailing ${r.email}.` : `We will call ${r.phone}.`;
}

/**
 * `consentOutstanding` in SQL, for the entry whose id is `submissionId` (a
 * column or a parameter). Kept beside the predicate so the two cannot drift.
 */
export function consentOutstandingSql(submissionId: string): string {
  const bands = [...MINOR_BANDS].map((b) => `'${b}'`).join(', ');
  return `EXISTS (
    SELECT 1
      FROM submissions co_s
      JOIN competitions co_c ON co_c.id = co_s.competition_id
      JOIN profiles co_p ON co_p.user_id = co_s.writer_id
      LEFT JOIN guardian_consents co_gc ON co_gc.id = co_s.consent_id
     WHERE co_s.id = ${submissionId}
       AND co_c.requires_guardian_consent
       AND co_p.age_band IN (${bands})
       AND co_gc.status IS DISTINCT FROM 'granted')`;
}

/** For `submissions s`: in the running and waiting for a reference's approval. */
export const AWAITING_APPROVAL_SQL = `(s.status IN (${CONSENT_WAITING_STATUSES.map((s) => `'${s}'`).join(', ')})
  AND ${consentOutstandingSql('s.id')})`;
