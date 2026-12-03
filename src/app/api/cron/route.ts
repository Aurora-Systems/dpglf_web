import { pruneRefreshTokens } from '@/lib/auth';
import { secretsEqual } from '@/lib/crypto';
import { query } from '@/lib/db';
import { abs, templates } from '@/lib/email';
import { formatDate } from '@/lib/format';
import { notify, retryUnsentNotifications } from '@/lib/notify';
import { pruneRateLimits } from '@/lib/ratelimit';
import { CONSENT_WAITING_STATUSES, consentOutstandingSql } from '@/lib/consent';
import { emailConsentRequest } from '@/features/consent/request';
import { drainEmoworldQueue } from '@/features/emoworld/sync';

/**
 * Scheduled maintenance, called by an external scheduler.
 *
 * Authenticated with a shared secret rather than a session, because the caller
 * is a machine. Everything it does is idempotent: deadline and consent reminders
 * dedupe on the notification key, and the email retry and Emoworld drain claim rows
 * before sending.
 *
 * The work shares one time budget, kept well inside a serverless function's
 * timeout: a function killed mid-loop would skip every task after it. When a
 * task runs out of budget the response says `more: true`, and the scheduler
 * (cron/ on Deno Deploy) calls again straight away to finish the backlog.
 *
 *   curl -H "Authorization: Bearer $CRON_KEY" https://…/api/cron
 */
const BUDGET_MS = 7_000;

export async function GET(req: Request) {
  const key = process.env.CRON_KEY;
  if (!key) return Response.json({ error: 'CRON_KEY is not configured' }, { status: 503 });

  const auth = req.headers.get('authorization') ?? '';
  if (!(await secretsEqual(auth, `Bearer ${key}`))) return new Response('Unauthorized', { status: 401 });

  const deadline = Date.now() + BUDGET_MS;
  const results: Record<string, unknown> = {};
  let more = false;

  // Cheap and bounded, so it always runs, and first.
  try {
    await pruneRateLimits();
    results.pruned = true;
  } catch (e) {
    results.pruneError = (e as Error).message;
  }
  try {
    results.expiredSessions = await pruneRefreshTokens();
  } catch (e) {
    results.expiredSessionsError = (e as Error).message;
  }

  try {
    const r = await sendDeadlineReminders(deadline);
    results.deadlineReminders = { sent: r.sent };
    more ||= r.more;
  } catch (e) {
    results.deadlineRemindersError = (e as Error).message;
  }

  try {
    const r = await sendConsentReminders(deadline);
    results.consentReminders = { sent: r.sent };
    more ||= r.more;
  } catch (e) {
    results.consentRemindersError = (e as Error).message;
  }

  try {
    const r = await retryUnsentNotifications(25, { deadline });
    results.emailRetry = r;
    more ||= r.more;
  } catch (e) {
    results.emailRetryError = (e as Error).message;
  }

  try {
    const r = await drainEmoworldQueue(20, { deadline });
    results.emoworld = r;
    more ||= Boolean(r.more);
  } catch (e) {
    results.emoworldError = (e as Error).message;
  }

  return Response.json({ ok: true, more, ...results });
}

/**
 * Nudge writers whose draft is about to miss a deadline. Runs against the 72-
 * and 24-hour marks; the notification dedupe key means a daily cron cannot
 * email the same person about the same window twice.
 *
 * Two kinds of deadline. A dated competition's closing time, after which a
 * draft cannot be submitted at all. And a year-round competition's (no closing
 * date) Perspectives collection deadline, after which a draft can still be
 * submitted but is considered for the next collection. That deadline comes
 * round every year for the same draft, so the dedupe keys carry the deadline
 * itself: a new year's deadline (or a moved closing time) reminds again.
 */
async function sendDeadlineReminders(deadline: number): Promise<{ sent: number; more: boolean }> {
  type Draft = {
    id: string;
    writer_id: string;
    writer_name: string;
    writer_email: string;
    competition_name: string;
    due_at: string;
    collection_name: string | null;
    window: string;
  };
  const closing = await query<Draft>(
    `SELECT s.id, s.writer_id, u.name AS writer_name, u.email AS writer_email,
            c.name AS competition_name, c.closes_at AS due_at, NULL::text AS collection_name,
            CASE WHEN c.closes_at <= now() + interval '24 hours' THEN '24h' ELSE '72h' END AS window
       FROM submissions s
       JOIN users u ON u.id = s.writer_id
       JOIN competitions c ON c.id = s.competition_id
      WHERE s.status = 'DRAFT'
        AND c.status = 'open'
        AND c.closes_at IS NOT NULL
        AND c.closes_at > now()
        AND c.closes_at <= now() + interval '72 hours'`,
  );
  const collection = await query<Draft>(
    `SELECT s.id, s.writer_id, u.name AS writer_name, u.email AS writer_email,
            c.name AS competition_name, c.collection_deadline AS due_at,
            btrim(c.collection_name) AS collection_name,
            CASE WHEN c.collection_deadline <= now() + interval '24 hours' THEN '24h' ELSE '72h' END AS window
       FROM submissions s
       JOIN users u ON u.id = s.writer_id
       JOIN competitions c ON c.id = s.competition_id
      WHERE s.status = 'DRAFT'
        AND c.status = 'open'
        AND c.closes_at IS NULL
        AND NULLIF(btrim(c.collection_name), '') IS NOT NULL
        AND c.collection_deadline > now()
        AND c.collection_deadline <= now() + interval '72 hours'`,
  );

  let sent = 0;
  for (const draft of [...closing, ...collection]) {
    // Already-reminded drafts dedupe instantly, so the next run resumes here.
    if (Date.now() > deadline) return { sent, more: true };
    const t = templates.deadlineReminder({
      name: draft.writer_name,
      competition: draft.competition_name,
      closesAt: formatDate(draft.due_at),
      collection: draft.collection_name ?? undefined,
      link: abs(`/dashboard/submissions/${draft.id}/edit`),
    });
    const result = await notify({
      userId: draft.writer_id,
      toEmail: draft.writer_email,
      type: 'deadline_reminder',
      subject: t.subject,
      html: t.html,
      dedupeKey: draft.collection_name
        ? `collection_deadline:${draft.id}:${new Date(draft.due_at).toISOString()}:${draft.window}`
        : `deadline:${draft.id}:${new Date(draft.due_at).toISOString()}:${draft.window}`,
    });
    if (result.sent) sent++;
  }
  return { sent, more: false };
}

/** Entries looked at per pass. Each one found still needs an email, so a pass always makes progress. */
const CONSENT_BATCH = 50;

/**
 * Remind a reference whose answer an entry is waiting for, two days and a week
 * after they were last asked or the entry was sent in, whichever is later, and
 * tell the writer at the week. Never more than those two per request: the
 * dedupe key carries the request and the mark. After a month it is left to the
 * Foundation, who see it under "Needs attention".
 */
async function sendConsentReminders(deadline: number): Promise<{ sent: number; more: boolean }> {
  const waiting = await query<{
    id: string;
    title: string;
    writer_id: string;
    writer_name: string;
    writer_email: string;
    competition_name: string;
    consent_id: string;
    guardian_name: string;
    guardian_email: string;
    mark: string;
  }>(
    `SELECT w.*
       FROM (
         SELECT s.id, s.title, s.writer_id, u.name AS writer_name, u.email AS writer_email,
                c.name AS competition_name, gc.id AS consent_id, gc.guardian_name, gc.guardian_email,
                GREATEST(gc.requested_at, s.submitted_at) AS since,
                CASE WHEN GREATEST(gc.requested_at, s.submitted_at) <= now() - interval '7 days'
                     THEN '7d' ELSE '2d' END AS mark
           FROM submissions s
           JOIN users u ON u.id = s.writer_id
           JOIN competitions c ON c.id = s.competition_id
           JOIN guardian_consents gc ON gc.id = s.consent_id
          WHERE s.status = ANY($1::text[])
            AND gc.status = 'pending'
            -- A reference with only a phone number is called by staff.
            AND gc.guardian_email IS NOT NULL
            AND GREATEST(gc.requested_at, s.submitted_at) <= now() - interval '2 days'
            AND GREATEST(gc.requested_at, s.submitted_at) > now() - interval '30 days'
            AND ${consentOutstandingSql('s.id')}
       ) w
      -- Only what has not been sent, or old reminders would use up every run.
      WHERE NOT EXISTS (SELECT 1 FROM notifications n
                         WHERE n.dedupe_key = 'consent_reminder:' || w.consent_id::text || ':' || w.mark)
         OR (w.mark = '7d'
             AND NOT EXISTS (SELECT 1 FROM notifications n
                              WHERE n.dedupe_key = 'consent_waiting:' || w.consent_id::text))
      ORDER BY w.since
      LIMIT ${CONSENT_BATCH}`,
    [CONSENT_WAITING_STATUSES],
  );

  let sent = 0;
  for (const entry of waiting) {
    // The query leaves out what was sent, so the next run resumes here.
    if (Date.now() > deadline) return { sent, more: true };
    const reminded = await emailConsentRequest({
      consentId: entry.consent_id,
      guardianName: entry.guardian_name,
      guardianEmail: entry.guardian_email,
      writer: entry.writer_name,
      competition: entry.competition_name,
      dedupeKey: `consent_reminder:${entry.consent_id}:${entry.mark}`,
      reminder: true,
    });
    if (reminded) sent++;
    if (entry.mark !== '7d') continue;
    const t = templates.consentStillWaiting({
      name: entry.writer_name,
      title: entry.title,
      guardianEmail: entry.guardian_email,
      link: abs(`/dashboard/submissions/${entry.id}`),
    });
    const told = await notify({
      userId: entry.writer_id,
      toEmail: entry.writer_email,
      type: 'guardian_consent_waiting',
      subject: t.subject,
      html: t.html,
      dedupeKey: `consent_waiting:${entry.consent_id}`,
    });
    if (told.sent) sent++;
  }
  return { sent, more: waiting.length === CONSENT_BATCH };
}
