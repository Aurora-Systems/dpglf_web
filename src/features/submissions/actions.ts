'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { audit } from '@/lib/audit';
import { getSessionUser, type SessionUser } from '@/lib/auth';
import { SITE } from '@/lib/brand';
import { referenceCode } from '@/lib/crypto';
import { CONSENT_WAITING_STATUSES, consentOutstanding, needsGuardianConsent } from '@/lib/consent';
import { query, queryOne, tx } from '@/lib/db';
import {
  CONSIDERED_FOR_SQL,
  WAITING_SQL,
  considerationNote,
  consideredForLabel,
  entryLimitMessage,
  wordRange,
} from '@/lib/competition';
import { abs, templates } from '@/lib/email';
import { countWords, formatDateTime } from '@/lib/format';
import { UploadError, discardFile, extractText, storeFile, validateManuscript } from '@/lib/files';
import { notify } from '@/lib/notify';
import { hasRole, isStaff, submissionAccess } from '@/lib/permissions';
import { rateLimit } from '@/lib/ratelimit';
import { declarationsSchema, guardianConsentSchema, submissionMetaSchema } from '@/lib/validation';
import { bool, fail, invalid, ok, str, strList, type ActionState } from '@/lib/actions';
import { submissionDetail, type SubmissionDetail } from './queries';
import { submissionBlockers, withinAgeLimits } from './rules';
import { dropUnsentRequests, emailConsentRequest } from '@/features/consent/request';
import { applyTransition } from '@/features/workflow/transition';
import { canTransition } from '@/lib/workflow';

/**
 * The submission wizard's server side.
 *
 * Each step is a separate action against a persisted DRAFT, so a writer can
 * leave and come back — losing a nearly-finished entry to a closed laptop is
 * exactly the failure the Foundation is trying to design out. The final
 * `submitAction` is the only one that changes status, and it re-checks every
 * precondition rather than trusting the wizard's own progress.
 */

/** Thrown inside the submit transaction to roll it back when the writer's collection is full. */
class EntryLimitError extends Error {
  constructor(
    readonly bucket: string | null,
    readonly maxEntries: number,
  ) {
    super('entry limit reached');
  }
}

type Loaded =
  | { ok: false; error: ActionState }
  | { ok: true; user: SessionUser; submission: SubmissionDetail };

async function loadEditable(submissionId: string): Promise<Loaded> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: fail('Please sign in again.') };
  const access = await submissionAccess(user, submissionId);
  if (!access.view) return { ok: false, error: fail('That submission could not be found.') };
  if (!access.edit) {
    return {
      ok: false,
      error: fail('This entry can no longer be edited. Contact the Foundation if you need it reopened.'),
    };
  }
  const submission = await submissionDetail(submissionId);
  if (!submission) return { ok: false, error: fail('That submission could not be found.') };
  return { ok: true, user, submission };
}

// ---- step 1: choose a competition ---------------------------------------------

export async function startSubmissionAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return fail('Please sign in again.');

  const competitionId = str(form, 'competitionId');
  if (!competitionId) return fail('Choose a competition to enter.');

  const limit = await rateLimit('submission', user.userId);
  if (!limit.ok) return fail('Too many attempts. Please wait a few minutes.');

  const competition = await queryOne<{
    id: string;
    name: string;
    status: string;
    closes_at: string | null;
    collection_name: string | null;
    collection_deadline: string | null;
    max_entries: number;
    rules_version: string;
    min_age: number | null;
    max_age: number | null;
  }>(
    `SELECT id, name, status, closes_at, collection_name, collection_deadline, max_entries,
            rules_version, min_age, max_age
       FROM competitions WHERE id = $1`,
    [competitionId],
  );
  if (!competition) return fail('That competition could not be found.');
  if (competition.status !== 'open') return fail('That competition is not open for entries.');
  // No closing date means the competition is open all year.
  if (competition.closes_at && new Date(competition.closes_at) < new Date()) {
    return fail('That competition has closed.');
  }

  if (competition.min_age !== null || competition.max_age !== null) {
    // Age on the closing date: the limit applies to the edition, not the day
    // the draft happened to be started. A competition open all year has no
    // closing date, so it is age today.
    const writer = await queryOne<{ age_band: string | null; age: number | null; drift: number }>(
      `SELECT age_band,
              date_part('year', age(COALESCE($2::timestamptz, now()), date_of_birth))::int AS age,
              GREATEST(0, ceil(extract(epoch FROM (COALESCE($2::timestamptz, now()) - created_at)) / 31557600))::int AS drift
         FROM profiles WHERE user_id = $1`,
      [user.userId, competition.closes_at],
    );
    const fits = withinAgeLimits(
      { age: writer?.age ?? null, ageBand: writer?.age_band ?? null, drift: writer?.drift ?? 0 },
      competition.min_age,
      competition.max_age,
    );
    if (!fits) {
      const range =
        competition.min_age !== null && competition.max_age !== null
          ? `aged ${competition.min_age}–${competition.max_age}`
          : competition.max_age !== null
            ? `aged ${competition.max_age} or under`
            : `aged ${competition.min_age} or over`;
      return fail(
        `${competition.name} is for writers ${range}. If the age group on your account is wrong, contact the Foundation and we will correct it.`,
      );
    }
  }

  // Entries per writer. Without a Perspectives collection, every entry that is
  // not withdrawn counts, drafts included. With one, only sent entries in the
  // bucket this entry would land in count: the collection it would be
  // considered for, or, past the deadline, the entries waiting for the next
  // collection. submitAction re-checks this, since the bucket is only fixed at
  // the moment of submission.
  const existing = await queryOne<{ n: string; draft_id: string | null; bucket: string | null }>(
    `SELECT (SELECT count(*) FROM submissions s
              WHERE s.writer_id = $1 AND s.competition_id = c.id
                AND CASE WHEN NULLIF(btrim(c.collection_name), '') IS NULL
                           THEN s.status <> 'WITHDRAWN'
                         WHEN ${CONSIDERED_FOR_SQL} IS NOT NULL
                           THEN s.status NOT IN ('DRAFT', 'WITHDRAWN') AND s.considered_for = ${CONSIDERED_FOR_SQL}
                         ELSE s.status NOT IN ('DRAFT', 'WITHDRAWN') AND ${WAITING_SQL}
                    END)::text AS n,
            ${CONSIDERED_FOR_SQL} AS bucket,
            (SELECT id::text FROM submissions
              WHERE writer_id = $1 AND competition_id = c.id AND status = 'DRAFT'
              ORDER BY created_at DESC LIMIT 1) AS draft_id
       FROM competitions c
      WHERE c.id = $2`,
    [user.userId, competition.id],
  );
  // Send the writer back to the draft they already have rather than making a second one.
  if (existing?.draft_id) redirect(`/dashboard/submissions/${existing.draft_id}/edit`);
  if (Number(existing?.n ?? 0) >= competition.max_entries) {
    return fail(
      entryLimitMessage({
        maxEntries: competition.max_entries,
        competition: competition.name,
        bucket: existing?.bucket ?? null,
        collection: competition,
      }),
    );
  }

  const created = await queryOne<{ id: string }>(
    `INSERT INTO submissions (writer_id, competition_id, rules_version) VALUES ($1, $2, $3) RETURNING id`,
    [user.userId, competition.id, competition.rules_version],
  );
  if (!created) return fail('The entry could not be started. Please try again.');

  await audit({
    actorId: user.userId,
    action: 'submission.draft_created',
    entityType: 'submission',
    entityId: created.id,
    metadata: { competition: competition.name },
  });
  redirect(`/dashboard/submissions/${created.id}/edit`);
}

// ---- step 2: story metadata ------------------------------------------------------

export async function saveMetaAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const loaded = await loadEditable(str(form, 'submissionId'));
  if (!loaded.ok) return loaded.error;

  const parsed = submissionMetaSchema.safeParse({
    title: str(form, 'title'),
    synopsis: str(form, 'synopsis'),
    language: str(form, 'language') || 'English',
    genre: str(form, 'genre'),
    themes: strList(form, 'themes'),
    culturalContext: str(form, 'culturalContext'),
  });
  if (!parsed.success) return invalid(parsed.error);
  const d = parsed.data;

  await query(
    `UPDATE submissions
        SET title = $2, synopsis = $3, language = $4, genre = $5, themes = $6,
            cultural_context = $7, updated_at = now()
      WHERE id = $1`,
    [loaded.submission.id, d.title, d.synopsis, d.language, d.genre || null, d.themes ?? [], d.culturalContext ?? ''],
  );

  revalidatePath(`/dashboard/submissions/${loaded.submission.id}/edit`);
  return ok('Story details saved.');
}

// ---- step 3: manuscript upload -----------------------------------------------------

export async function uploadManuscriptAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const loaded = await loadEditable(str(form, 'submissionId'));
  if (!loaded.ok) return loaded.error;
  const { user, submission } = loaded;

  const limit = await rateLimit('upload', user.userId);
  if (!limit.ok) return fail('Too many uploads. Please wait a few minutes.');

  const file = form.get('manuscript');
  if (!(file instanceof File) || file.size === 0) return fail('Choose a manuscript file to upload.');

  try {
    validateManuscript({ type: file.type, size: file.size, name: file.name });
  } catch (e) {
    return fail((e as UploadError).message);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const text = await extractText(buffer, file.type);
  const words = countWords(text);

  // A word count of zero means we could not read the file — a scanned PDF, for
  // example. Accept it rather than blocking the entry, but say so plainly so an
  // administrator checks it during the eligibility review.
  if (words > 0 && (words < submission.word_min || words > submission.word_max)) {
    return fail(
      `That manuscript is ${words.toLocaleString('en-GB')} words. ${submission.competition_name} accepts ${wordRange(submission.word_min, submission.word_max)}.`,
    );
  }

  let stored;
  try {
    stored = await storeFile({
      buffer,
      originalName: file.name,
      mimeType: file.type,
      ownerId: user.userId,
      purpose: 'manuscript',
    });
  } catch (e) {
    console.error(`[submission:upload] ${(e as Error).message}`);
    return fail(
      e instanceof UploadError ? e.message : 'The upload failed. Please check your connection and try again.',
    );
  }

  try {
    await tx(async (q) => {
      await q(
        `UPDATE submissions
            SET file_id = $2, extracted_text = $3, word_count = $4, updated_at = now()
          WHERE id = $1`,
        [submission.id, stored.id, text.slice(0, 500_000), words || null],
      );
      // Version 1 is the manuscript as submitted. Later revisions add rows; this
      // one is never overwritten.
      await q(
        `INSERT INTO story_versions (submission_id, version_number, file_id, extracted_text, word_count, change_note, created_by)
         VALUES ($1, 1, $2, $3, $4, 'Original submission', $5)
         -- The unique index is partial (WHERE submission_id IS NOT NULL), so the
         -- predicate has to be repeated here for Postgres to infer it.
         ON CONFLICT (submission_id, version_number) WHERE submission_id IS NOT NULL
         DO UPDATE SET file_id = EXCLUDED.file_id,
                       extracted_text = EXCLUDED.extracted_text,
                       word_count = EXCLUDED.word_count,
                       created_at = now()`,
        [submission.id, stored.id, text.slice(0, 500_000), words || null, user.userId],
      );
    });
  } catch (e) {
    // The object is already in R2 and registered in `files`, but nothing now
    // points at it. Clean both up rather than accumulating orphans.
    console.error(`[submission:upload:tx] ${(e as Error).message}`);
    await discardFile(stored.id).catch(() => {});
    return fail('The upload could not be saved. Please try again.');
  }

  revalidatePath(`/dashboard/submissions/${submission.id}/edit`);
  return ok(
    words > 0
      ? `Manuscript uploaded: ${words.toLocaleString()} words.`
      : 'Manuscript uploaded. We could not read the text automatically, so an administrator will check the length.',
  );
}

// ---- step 4: a young writer's reference -------------------------------------------------------

export async function requestConsentAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return fail('Please sign in again.');
  const submissionId = str(form, 'submissionId');
  const access = await submissionAccess(user, submissionId);
  const submission = access.view ? await submissionDetail(submissionId) : null;
  if (!submission || submission.writer_id !== user.userId) return fail('That submission could not be found.');

  // Asked for while drafting, or after sending the entry in: the writer may need
  // to send the link again, or name someone else.
  if (!access.edit && !CONSENT_WAITING_STATUSES.includes(submission.status)) {
    return fail('Your reference can no longer be changed for this entry. Please contact the Foundation.');
  }
  if (!needsGuardianConsent(submission)) return fail('This entry does not need a reference.');

  // Handed back when the form is refused, so it keeps what was typed rather
  // than returning to the person named before.
  const typed = {
    guardianName: str(form, 'guardianName'),
    guardianEmail: str(form, 'guardianEmail'),
    guardianPhone: str(form, 'guardianPhone'),
    relationship: str(form, 'relationship'),
  };
  // Saving emails the address the writer typed in, so it is capped like any
  // other outbound form.
  const limit = await rateLimit('consent', user.userId);
  if (!limit.ok) {
    return fail('You have changed this too many times. Please wait an hour and try again.', undefined, { typed });
  }

  const parsed = guardianConsentSchema.safeParse(typed);
  if (!parsed.success) return { ...invalid(parsed.error), data: { typed } };
  const d = parsed.data;

  const outcome = await tx(async (q) => {
    // The entry is locked first, as the guardian's own answer locks it, and the
    // consent read after that: an answer landing now is either seen here or
    // waits for this. (Read in one statement, it could be the older answer.)
    const [entry] = await q<{ status: string; consent_id: string | null }>(
      `SELECT status, consent_id FROM submissions WHERE id = $1 FOR UPDATE`,
      [submission.id],
    );
    if (!entry || entry.status !== submission.status) return 'moved';
    const [current] = entry.consent_id
      ? await q<{ id: string; status: string; method: string; guardian_email: string | null; guardian_phone: string | null }>(
          `SELECT id, status, method, guardian_email, guardian_phone FROM guardian_consents WHERE id = $1`,
          [entry.consent_id],
        )
      : [];
    if (current?.status === 'granted') return 'granted';
    // They told the Foundation no. Asking the same address for a fresh link would
    // get round that, so only staff can record a change of mind (consent/decide).
    if (
      current?.status === 'revoked' &&
      current.method !== 'guardian_email' &&
      ((d.guardianEmail !== '' && current.guardian_email?.toLowerCase() === d.guardianEmail) ||
        (digits(d.guardianPhone) !== '' && digits(current.guardian_phone) === digits(d.guardianPhone)))
    ) {
      return 'said_no';
    }
    await dropUnsentRequests(q, submission.id);

    // The same person again: the same request, so every link they hold works.
    // Known by their email or, where no email was ever given (so no link is out),
    // by their phone number.
    const samePerson = current?.guardian_email
      ? current.guardian_email.toLowerCase() === d.guardianEmail
      : digits(current?.guardian_phone) !== '' && digits(current?.guardian_phone) === digits(d.guardianPhone);
    if (current?.status === 'pending' && samePerson) {
      await q(
        `UPDATE guardian_consents
            SET guardian_name = $2, guardian_email = $3, guardian_phone = $4,
                relationship = $5, consent_version = $6, requested_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [current.id, d.guardianName, d.guardianEmail || null, d.guardianPhone || null, d.relationship, submission.rules_version],
      );
      return { consentId: current.id, again: current.guardian_email !== null };
    }

    // Someone else, or a first request. The earlier request is no longer
    // attached to the entry, so its link stops counting (see consent/actions).
    const [created] = await q<{ id: string }>(
      `INSERT INTO guardian_consents
         (user_id, guardian_name, guardian_email, guardian_phone, relationship, consent_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        user.userId,
        d.guardianName,
        d.guardianEmail || null,
        d.guardianPhone || null,
        d.relationship,
        submission.rules_version,
      ],
    );
    await q(`UPDATE submissions SET consent_id = $2, updated_at = now() WHERE id = $1`, [submission.id, created.id]);
    return { consentId: created.id, again: false };
  });
  if (outcome === 'granted') return fail('Your reference has already approved this entry.');
  if (outcome === 'said_no') {
    return fail('This person told us they do not approve. Choose someone else, or contact the Foundation.', undefined, {
      typed,
    });
  }
  if (outcome === 'moved') return fail('This entry changed while you were working. Reload the page and try again.');
  const { consentId, again } = outcome;

  const sent = d.guardianEmail
    ? await emailConsentRequest({
        consentId,
        guardianName: d.guardianName,
        guardianEmail: d.guardianEmail,
        writer: user.name,
        competition: submission.competition_name,
        dedupeKey: `consent:${consentId}:${Date.now()}`,
      })
    : false;

  await audit({
    actorId: user.userId,
    action: 'consent.requested',
    entityType: 'guardian_consent',
    entityId: consentId,
    metadata: { submissionId: submission.id },
  });

  revalidatePath(`/dashboard/submissions/${submission.id}/edit`);
  revalidatePath(`/dashboard/submissions/${submission.id}`);
  if (!d.guardianEmail) return ok(`Saved. We will call ${d.guardianPhone}.`);
  if (!sent) return ok(`Saved. The email to ${d.guardianEmail} has not gone out yet, and we will keep trying.`);
  return ok(again ? `Saved, and sent again to ${d.guardianEmail}.` : `Saved. We have emailed ${d.guardianEmail}.`);
}

/** A phone number reduced to its digits, to tell whether two are the same. */
function digits(phone: string | null | undefined): string {
  return (phone ?? '').replace(/\D/g, '');
}

// ---- step 5: declarations and submit ---------------------------------------------------

export async function submitAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const loaded = await loadEditable(str(form, 'submissionId'));
  if (!loaded.ok) return loaded.error;
  const { user, submission } = loaded;

  const parsed = declarationsSchema.safeParse({
    original: bool(form, 'original'),
    ownsCopyright: bool(form, 'ownsCopyright'),
    permissions: bool(form, 'permissions'),
    acceptsRules: bool(form, 'acceptsRules'),
  });
  if (!parsed.success) return invalid(parsed.error);

  // Re-check every precondition here. The wizard's step indicators are a guide
  // for the writer; this is the gate.
  const problems = submissionBlockers(submission);
  if (problems.length > 0) return fail(problems[0]);

  const verified = await queryOne<{ email_verified_at: string | null }>(
    `SELECT email_verified_at FROM users WHERE id = $1`,
    [user.userId],
  );
  if (!verified?.email_verified_at) {
    return fail('Please confirm your email address before submitting. Check your inbox for the link.');
  }

  const year = new Date().getFullYear();
  const prefix = submission.competition_slug
    .split('-')
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 4) || 'DPG';

  const result = await tx(async (q) => {
    // Reference generation retries on the (astronomically unlikely) collision
    // rather than failing the writer's submission.
    let reference = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = referenceCode(prefix, year);
      const clash = await q<{ id: string }>(`SELECT id FROM submissions WHERE reference = $1`, [candidate]);
      if (clash.length === 0) {
        reference = candidate;
        break;
      }
    }
    if (!reference) throw new Error('could not allocate a submission reference');

    // Hold the competition row while the entry is stamped. An admin save that
    // names the next collection locks it FOR UPDATE and moves the waiting
    // entries; without this a submission landing mid-save could be stamped
    // against the collection being replaced and miss the move.
    await q(`SELECT 1 FROM competitions WHERE id = $1 FOR SHARE`, [submission.competition_id]);

    // The Perspectives collection is stamped in the same statement as the
    // status, against the same now() as submitted_at: on or before the
    // collection deadline it is that collection, after it NULL (the next one).
    const [row] = await q<{
      id: string;
      submitted_at: string;
      considered_for: string | null;
      collection_name: string | null;
      collection_deadline: string | null;
      max_entries: number;
      consent_id: string | null;
    }>(
      `UPDATE submissions s
          SET status = 'SUBMITTED',
              reference = $2,
              declarations = $3,
              anon_label = $4,
              considered_for = ${CONSIDERED_FOR_SQL},
              submitted_at = now(),
              updated_at = now()
         FROM competitions c
        WHERE s.id = $1 AND s.status = 'DRAFT' AND c.id = s.competition_id
        RETURNING s.id, s.submitted_at, s.considered_for,
                  NULLIF(btrim(c.collection_name), '') AS collection_name, c.collection_deadline,
                  c.max_entries, s.consent_id`,
      [
        submission.id,
        reference,
        JSON.stringify({
          ...parsed.data,
          rulesVersion: submission.rules_version,
          acceptedAt: new Date().toISOString(),
        }),
        // Judges in a blind round see this instead of the writer's name.
        `Entry ${reference.split('-').pop()}`,
      ],
    );
    if (!row) throw new Error('this entry has already been submitted');

    // Entries per writer are counted per collection once there is one. The
    // bucket is only known now, so this is the gate (startSubmissionAction's
    // check is the early warning). Throwing rolls the submission back.
    if (row.collection_name) {
      const [count] = await q<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM submissions s
           JOIN competitions c ON c.id = s.competition_id
          WHERE s.writer_id = $1 AND s.competition_id = $2
            AND s.status NOT IN ('DRAFT', 'WITHDRAWN')
            AND CASE WHEN $3::text IS NOT NULL THEN s.considered_for = $3::text ELSE ${WAITING_SQL} END`,
        [submission.writer_id, submission.competition_id, row.considered_for],
      );
      if (count.n > row.max_entries) throw new EntryLimitError(row.considered_for, row.max_entries);
    }

    // Read now the entry is locked, so a guardian answering at this moment is
    // either seen here or sees the entry as submitted, and not neither.
    const [consent] = row.consent_id
      ? await q<{
          status: string;
          guardian_name: string;
          relationship: string;
          guardian_email: string | null;
          guardian_phone: string | null;
        }>(
          `SELECT status, guardian_name, relationship, guardian_email, guardian_phone
             FROM guardian_consents WHERE id = $1`,
          [row.consent_id],
        )
      : [];

    await q(
      `INSERT INTO submission_events (submission_id, from_status, to_status, actor_id, note)
       VALUES ($1, 'DRAFT', 'SUBMITTED', $2, 'Submitted by the writer')`,
      [submission.id, user.userId],
    );
    return {
      reference,
      waitingForGuardian: consentOutstanding({ ...submission, consent_status: consent?.status ?? null }),
      guardian: consent
        ? {
            name: consent.guardian_name,
            relationship: consent.relationship,
            email: consent.guardian_email,
            phone: consent.guardian_phone,
          }
        : null,
      submittedAt: row.submitted_at,
      consideredFor: row.considered_for,
      collection: { collection_name: row.collection_name, collection_deadline: row.collection_deadline },
    };
  }).catch((e: Error) => ({ error: e }) as const);

  if ('error' in result) {
    if (result.error instanceof EntryLimitError) {
      return fail(
        entryLimitMessage({
          maxEntries: result.error.maxEntries,
          competition: submission.competition_name,
          bucket: result.error.bucket,
          collection: submission,
        }),
      );
    }
    if (result.error.message === 'this entry has already been submitted') {
      return fail('This entry has already been submitted, or has been withdrawn.');
    }
    console.error(`[submission:submit] ${result.error.message}`);
    return fail('The submission could not be completed. Please try again.');
  }
  // The entry as just stamped: its collection, or (arriving after the deadline) the next one.
  const sent = { considered_for: result.consideredFor, submitted_at: result.submittedAt };
  const consideration = considerationNote(sent, result.collection);

  const receipt = templates.submissionReceipt({
    name: user.name,
    title: submission.title,
    reference: result.reference,
    competition: submission.competition_name,
    submittedAt: formatDateTime(result.submittedAt),
    consideration,
    waitingFor: result.waitingForGuardian ? result.guardian : null,
    link: abs(`/dashboard/submissions/${submission.id}`),
  });
  await notify({
    userId: user.userId,
    toEmail: submission.writer_email,
    type: 'submission_receipt',
    subject: receipt.subject,
    html: receipt.html,
    dedupeKey: `submission_receipt:${submission.id}:${result.reference}`,
  });
  // The reference gets a copy of the receipt for a minor's entry, once they have
  // agreed to it. One who agrees later gets it then (see consent/decide).
  if (result.guardian?.email && !result.waitingForGuardian) {
    await notify({
      toEmail: result.guardian.email,
      type: 'submission_receipt_guardian',
      subject: receipt.subject,
      html: receipt.html,
      dedupeKey: `submission_receipt_guardian:${submission.id}:${result.reference}`,
    });
  }

  const alert = templates.adminAlert({
    title: `New submission: ${submission.title}`,
    body: '',
    lines: [
      ['Reference number', result.reference],
      ['Programme', submission.competition_name],
      ...(consideredForLabel(sent, result.collection)
        ? ([['Considered for', consideredForLabel(sent, result.collection)!]] as [string, string][])
        : []),
      ['Writer', submission.writer_name],
      ['Words', submission.word_count ? String(submission.word_count) : 'not counted'],
      // Their number and address stay on the entry page: this email only says what to do.
      ...(result.waitingForGuardian && result.guardian
        ? ([
            [
              'Reference to contact',
              `${result.guardian.name} (${result.guardian.relationship}), ${
                result.guardian.email ? 'emailed, no answer yet' : 'phone only, please call (check the entry page first)'
              }`,
            ],
          ] as [string, string][])
        : []),
    ],
    link: abs(`/dashboard/admin/submissions/${submission.id}`),
  });
  await notify({
    toEmail: SITE.inbox,
    type: 'submission_admin_alert',
    subject: alert.subject,
    html: alert.html,
    dedupeKey: `submission_admin:${submission.id}:${result.reference}`,
  });

  await audit({
    actorId: user.userId,
    action: 'submission.submitted',
    entityType: 'submission',
    entityId: submission.id,
    metadata: { reference: result.reference, consideredFor: result.consideredFor },
  });

  redirect(`/dashboard/submissions/${submission.id}?submitted=1`);
}

// ---- withdraw --------------------------------------------------------------------------

export async function withdrawAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return fail('Please sign in again.');
  const submissionId = str(form, 'submissionId');

  const access = await submissionAccess(user, submissionId);
  if (!access.view) return fail('That submission could not be found.');

  const submission = await submissionDetail(submissionId);
  if (!submission) return fail('That submission could not be found.');
  if (submission.writer_id !== user.userId) return fail('Only the writer can withdraw their entry.');
  // The transition table decides, as the writer (not as any staff role they may
  // also hold): once judging has begun, withdrawal goes through the Foundation.
  if (!canTransition(submission.status, 'WITHDRAWN', { roles: [], isOwner: true })) {
    return fail('This entry can no longer be withdrawn here. Please contact the Foundation.');
  }

  const moved = await tx((q) =>
    applyTransition(q, {
      submissionId,
      from: submission.status,
      to: 'WITHDRAWN',
      actorId: user.userId,
      note: 'Withdrawn by the writer',
    }),
  );
  if (!moved) return fail('This entry changed while you were working. Reload the page and try again.');

  await audit({
    actorId: user.userId,
    action: 'submission.withdrawn',
    entityType: 'submission',
    entityId: submissionId,
  });
  revalidatePath(`/dashboard/submissions/${submissionId}`);
  return ok('Your entry has been withdrawn.');
}

/** Upload a revised manuscript during mentorship or editorial. */
export async function uploadRevisionAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return fail('Please sign in again.');
  const submissionId = str(form, 'submissionId');

  const access = await submissionAccess(user, submissionId);
  if (!access.view) return fail('That submission could not be found.');

  const submission = await submissionDetail(submissionId);
  if (!submission) return fail('That submission could not be found.');
  // The writer and the Foundation's staff revise; judges and mentors read.
  if (submission.writer_id !== user.userId && !isStaff(user) && !hasRole(user, 'editor')) {
    return fail('Only the writer or the Foundation can upload a revision.');
  }
  // Revisions belong to the development stages, not to an entry still in judging.
  if (!['SHORTLISTED', 'MENTORSHIP', 'EDITORIAL'].includes(submission.status)) {
    return fail('Revisions can only be uploaded once a story has reached mentorship or editorial.');
  }

  const file = form.get('manuscript');
  if (!(file instanceof File) || file.size === 0) return fail('Choose a file to upload.');
  try {
    validateManuscript({ type: file.type, size: file.size, name: file.name });
  } catch (e) {
    return fail((e as UploadError).message);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const text = await extractText(buffer, file.type);
  const stored = await storeFile({
    buffer,
    originalName: file.name,
    mimeType: file.type,
    ownerId: user.userId,
    purpose: 'revision',
  }).catch((e: Error) => {
    console.error(`[revision:upload] ${e.message}`);
    return null;
  });
  if (!stored) return fail('The upload failed. Please try again.');

  let version: number;
  try {
    version = await tx(async (q) => {
      // Lock the submission row so two simultaneous uploads number their
      // versions one after the other instead of both claiming the same number.
      await q(`SELECT id FROM submissions WHERE id = $1 FOR UPDATE`, [submissionId]);
      const [row] = await q<{ n: number }>(
        `INSERT INTO story_versions
           (submission_id, version_number, file_id, extracted_text, word_count, change_note, created_by)
         SELECT $1, COALESCE(max(version_number), 0) + 1, $2, $3, $4, $5, $6
           FROM story_versions WHERE submission_id = $1
         RETURNING version_number AS n`,
        [
          submissionId,
          stored.id,
          text.slice(0, 500_000),
          countWords(text) || null,
          str(form, 'changeNote').slice(0, 500),
          user.userId,
        ],
      );
      return row.n;
    });
  } catch (e) {
    console.error(`[revision:upload:tx] ${(e as Error).message}`);
    await discardFile(stored.id).catch(() => {});
    return fail('The revision could not be saved. Please try again.');
  }

  await audit({
    actorId: user.userId,
    action: 'submission.revision_uploaded',
    entityType: 'submission',
    entityId: submissionId,
    metadata: { version },
  });
  revalidatePath(`/dashboard/submissions/${submissionId}`);
  return ok(`Version ${version} uploaded.`);
}
