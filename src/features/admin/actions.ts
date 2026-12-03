'use server';

import { revalidatePath } from 'next/cache';
import { RedirectType, redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { clientIp, getSessionUser, revokeAllRefreshTokens } from '@/lib/auth';
import { DEFAULT_WORD_MAX, DEFAULT_WORD_MIN, WAITING_SQL } from '@/lib/competition';
import { CONSENT_GATE_MESSAGE, CONSENT_WAITING_STATUSES, consentOutstandingSql, isAdultBand } from '@/lib/consent';
import { dropUnsentRequests } from '@/features/consent/request';
import { query, queryOne, tx } from '@/lib/db';
import { abs, templates } from '@/lib/email';
import { slugify } from '@/lib/format';
import { isStaff, isSuperAdmin } from '@/lib/access';
import { articleToHtml, sanitizeRichText, textToHtml } from '@/lib/richtext';
import { pruneRateLimits } from '@/lib/ratelimit';
import { notify, recentlyTriedCount, retryUnsentNotifications } from '@/lib/notify';
import { IMAGE_MAX_BYTES, IMAGE_TYPES, UploadError, discardFile, storeFile } from '@/lib/files';
import {
  ageBandSchema,
  archiveMetaSchema,
  competitionSchema,
  rightsSchema,
  roleUpdateSchema,
  toList,
} from '@/lib/validation';
import { bool, fail, invalid, nullable, ok, str, type ActionState } from '@/lib/actions';
import {
  drainEmoworldQueue,
  enqueueStoryForEmoworld,
  withdrawStoryFromEmoworld,
} from '@/features/emoworld/sync';
import { holdForConsent } from '@/features/workflow/transition';
import { isRole, type Role } from '@/lib/roles';

/** Staff-only mutations. Every one of them audits. */

async function staff(): Promise<{ error: ActionState } | { user: NonNullable<Awaited<ReturnType<typeof getSessionUser>>> }> {
  const user = await getSessionUser();
  if (!user) return { error: fail('Please sign in again.') };
  if (!isStaff(user)) return { error: fail('You do not have permission to do that.') };
  return { user };
}

// ---- competitions ------------------------------------------------------------------

export async function saveCompetitionAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const id = str(form, 'id');
  const parsed = competitionSchema.safeParse({
    name: str(form, 'name'),
    slug: str(form, 'slug') || slugify(str(form, 'name'), 'competition'),
    tagline: str(form, 'tagline'),
    description: str(form, 'description'),
    rulesHtml: str(form, 'rulesHtml'),
    eligibilityHtml: str(form, 'eligibilityHtml'),
    themes: str(form, 'themes'),
    countries: str(form, 'countries'),
    minAge: str(form, 'minAge') || undefined,
    maxAge: str(form, 'maxAge') || undefined,
    wordMin: str(form, 'wordMin') || DEFAULT_WORD_MIN,
    wordMax: str(form, 'wordMax') || DEFAULT_WORD_MAX,
    maxEntries: str(form, 'maxEntries') || 1,
    opensAt: str(form, 'opensAt'),
    closesAt: str(form, 'closesAt'),
    resultsAt: str(form, 'resultsAt'),
    collectionName: str(form, 'collectionName'),
    collectionDeadline: str(form, 'collectionDeadline'),
    blindJudging: bool(form, 'blindJudging'),
    allowScoreRevision: bool(form, 'allowScoreRevision'),
    requiresGuardianConsent: bool(form, 'requiresGuardianConsent'),
    status: str(form, 'status') || 'draft',
    rubricId: str(form, 'rubricId'),
  });
  if (!parsed.success) return invalid(parsed.error);
  const d = parsed.data;
  if (d.wordMax < d.wordMin) return fail('The maximum word count must be above the minimum.');
  const collectionName = nullable(d.collectionName ?? '');
  if (!collectionName && d.collectionDeadline) {
    return fail('Give the collection a name, or clear its deadline.', { collectionName: 'Name the collection' });
  }

  // Changing the rules after entries have opened must not silently rewrite what
  // earlier entrants agreed to — bump the version instead.
  const previous = id
    ? await queryOne<{ rules_html: string; rules_version: string }>(
        `SELECT rules_html, rules_version FROM competitions WHERE id = $1`,
        [id],
      )
    : null;
  // Compare sanitised-to-sanitised. Rules seeded or imported as raw HTML are
  // not in canonical form, and comparing raw-to-sanitised would bump the version
  // on the first save that changed nothing meaningful.
  const rulesChanged = Boolean(
    previous && sanitizeRichText(previous.rules_html) !== sanitizeRichText(d.rulesHtml ?? ''),
  );
  const rulesVersion = rulesChanged
    ? `v${Number((previous!.rules_version.match(/\d+/) ?? ['1'])[0]) + 1}`
    : (previous?.rules_version ?? 'v1');

  const values = [
    d.name,
    d.slug,
    d.tagline ?? '',
    d.description ?? '',
    sanitizeRichText(d.rulesHtml ?? ''),
    sanitizeRichText(d.eligibilityHtml ?? ''),
    toList(d.themes ?? ''),
    toList(d.countries ?? '', 60),
    d.minAge ?? null,
    d.maxAge ?? null,
    d.wordMin,
    d.wordMax,
    d.maxEntries,
    nullable(d.opensAt ?? ''),
    nullable(d.closesAt ?? ''),
    nullable(d.resultsAt ?? ''),
    d.blindJudging,
    d.allowScoreRevision,
    d.requiresGuardianConsent,
    d.status,
    nullable(d.rubricId ?? ''),
    rulesVersion,
    collectionName,
    nullable(d.collectionDeadline ?? ''),
  ];

  let competitionId = id;
  // Entries that were waiting for the next collection and now belong to the one this save names.
  let rolledOver = 0;
  let renamed = false;
  try {
    if (id) {
      rolledOver = await tx(async (q) => {
        const [before] = await q<{ collection_name: string | null }>(
          `SELECT collection_name FROM competitions WHERE id = $1 FOR UPDATE`,
          [id],
        );
        renamed = Boolean(collectionName) && collectionName !== (before?.collection_name?.trim() || null);

        // Entries waiting for the next collection (sent after the current
        // collection deadline) join the collection this save names, if they
        // arrived by its deadline (or it has none): when the name changes (the
        // rollover), or, for the same collection, when its deadline is moved
        // later or cleared. One that arrived after the new deadline too keeps
        // waiting, as it would had it been submitted now; so does every waiting
        // entry when a collection is only renamed and keeps its deadline.
        // Judged against the competition as it stands, so this runs before the
        // update. Drafts sit in no bucket until they are submitted, and entries
        // sent before the competition had a collection belong to none, so
        // neither moves.
        const moved = collectionName
          ? await q<{ id: string }>(
              `UPDATE submissions s SET considered_for = $2
                 FROM competitions c
                WHERE c.id = $1 AND s.competition_id = c.id
                  AND s.status NOT IN ('DRAFT', 'WITHDRAWN')
                  AND ${WAITING_SQL}
                  AND ($3::timestamp IS NULL
                       OR s.submitted_at <= $3::timestamp AT TIME ZONE 'Africa/Harare')
                RETURNING s.id`,
              [id, collectionName, nullable(d.collectionDeadline ?? '')],
            )
          : [];

        await q(
          `UPDATE competitions SET
              name = $2, slug = $3, tagline = $4, description = $5, rules_html = $6,
              eligibility_html = $7, themes = $8, countries = $9, min_age = $10, max_age = $11,
              word_min = $12, word_max = $13, max_entries = $14,
              -- The form sends Harare wall-clock time with no offset (see FOUNDATION_TZ).
              -- A blank closing time means the competition is open all year.
              opens_at = $15::timestamp AT TIME ZONE 'Africa/Harare',
              closes_at = $16::timestamp AT TIME ZONE 'Africa/Harare',
              results_at = $17::timestamp AT TIME ZONE 'Africa/Harare',
              blind_judging = $18, allow_score_revision = $19, requires_guardian_consent = $20,
              status = $21, rubric_id = $22::uuid, rules_version = $23,
              collection_name = $24,
              collection_deadline = $25::timestamp AT TIME ZONE 'Africa/Harare',
              updated_at = now()
            WHERE id = $1`,
          [id, ...values],
        );

        if (moved.length > 0) {
          await q(
            `INSERT INTO audit_events (actor_id, action, entity_type, entity_id, metadata, ip)
             VALUES ($1, 'competition.collection_rolled_over', 'competition', $2, $3, $4)`,
            [
              guard.user.userId,
              id,
              JSON.stringify({
                from: before?.collection_name ?? null,
                to: collectionName,
                reason: renamed ? 'new_collection' : 'deadline_moved',
                entries: moved.length,
                submissionIds: moved.map((m) => m.id),
              }),
              await clientIp(),
            ],
          );
        }
        return moved.length;
      });
    } else {
      const row = await queryOne<{ id: string }>(
        `INSERT INTO competitions
           (name, slug, tagline, description, rules_html, eligibility_html, themes, countries,
            min_age, max_age, word_min, word_max, max_entries, opens_at, closes_at, results_at,
            blind_judging, allow_score_revision, requires_guardian_consent, status, rubric_id, rules_version,
            collection_name, collection_deadline)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                 $14::timestamp AT TIME ZONE 'Africa/Harare',
                 $15::timestamp AT TIME ZONE 'Africa/Harare',
                 $16::timestamp AT TIME ZONE 'Africa/Harare',
                 $17,$18,$19,$20,$21::uuid,$22,$23,
                 $24::timestamp AT TIME ZONE 'Africa/Harare')
         RETURNING id`,
        values,
      );
      competitionId = row?.id ?? '';
    }
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes('competitions_slug_key')) return fail('That slug is already in use.');
    console.error(`[admin:competition] ${message}`);
    return fail('The competition could not be saved.');
  }

  await audit({
    actorId: guard.user.userId,
    action: id ? 'competition.updated' : 'competition.created',
    entityType: 'competition',
    entityId: competitionId,
    metadata: { slug: d.slug, status: d.status, rulesVersion, collection: collectionName },
  });

  revalidatePath('/dashboard/admin/competitions');
  revalidatePath(`/programmes/${d.slug}`);
  if (!id) redirect(`/dashboard/admin/competitions/${competitionId}?created=1`);
  const notes = [
    rulesChanged ? `Rules updated to ${rulesVersion}.` : null,
    rolledOver > 0
      ? `${rolledOver} ${rolledOver === 1 ? 'entry that was' : 'entries that were'} waiting for the next collection ${rolledOver === 1 ? 'is' : 'are'} now considered for ${collectionName}${renamed ? '' : ', as the deadline now covers them'}.`
      : null,
  ].filter(Boolean);
  return ok(notes.length > 0 ? `Saved. ${notes.join(' ')}` : 'Competition saved.');
}

export async function saveRubricAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const name = str(form, 'name');
  if (!name) return fail('Give the rubric a name.');

  const labels = form.getAll('criterionLabel').filter((v): v is string => typeof v === 'string');
  const descriptions = form.getAll('criterionDescription').filter((v): v is string => typeof v === 'string');
  const maxScores = form.getAll('criterionMax').filter((v): v is string => typeof v === 'string');
  const weights = form.getAll('criterionWeight').filter((v): v is string => typeof v === 'string');

  const criteria = labels
    .map((label, i) => ({
      label: label.trim(),
      description: (descriptions[i] ?? '').trim(),
      max: Math.min(100, Math.max(1, Number(maxScores[i] ?? 10) || 10)),
      weight: Math.min(10, Math.max(0.1, Number(weights[i] ?? 1) || 1)),
    }))
    .filter((c) => c.label);
  if (criteria.length === 0) return fail('Add at least one criterion.');

  const rubricId = await tx(async (q) => {
    const [r] = await q<{ id: string }>(
      `INSERT INTO rubrics (name, description, created_by) VALUES ($1, $2, $3) RETURNING id`,
      [name, str(form, 'description'), guard.user.userId],
    );
    for (const [i, c] of criteria.entries()) {
      await q(
        `INSERT INTO rubric_criteria (rubric_id, label, description, max_score, weight, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [r.id, c.label, c.description, c.max, c.weight, i],
      );
    }
    return r.id;
  });

  const competitionId = str(form, 'competitionId');
  if (competitionId) {
    await query(`UPDATE competitions SET rubric_id = $2 WHERE id = $1`, [competitionId, rubricId]);
  }

  await audit({
    actorId: guard.user.userId,
    action: 'rubric.created',
    entityType: 'rubric',
    entityId: rubricId,
    metadata: { criteria: criteria.length, competitionId },
  });

  revalidatePath('/dashboard/admin/competitions');
  // From the rubrics tab, land back on the list with the new rubric marked.
  if (!competitionId) redirect(`/dashboard/admin/competitions/rubrics?created=${rubricId}`);
  return ok(`Rubric saved with ${criteria.length} criteria.`);
}

// ---- eligibility --------------------------------------------------------------------

export async function setEligibilityNoteAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const submissionId = str(form, 'submissionId');
  const note = str(form, 'note').slice(0, 1000);
  await query(`UPDATE submissions SET eligibility_note = $2, updated_at = now() WHERE id = $1`, [
    submissionId,
    note,
  ]);
  await audit({
    actorId: guard.user.userId,
    action: 'submission.note_updated',
    entityType: 'submission',
    entityId: submissionId,
  });
  revalidatePath(`/dashboard/admin/submissions/${submissionId}`);
  return ok('Note saved.');
}

// ---- stories & archive -----------------------------------------------------------------

/**
 * Promote a submission to a canonical story record.
 *
 * This is the point where an entry stops being "a thing someone submitted" and
 * becomes an asset the Foundation curates: it gets a slug, archive metadata and
 * a rights record. The manuscript text seeds the story body so an editor has
 * something to work from rather than a blank page.
 */
export async function createStoryAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const submissionId = str(form, 'submissionId');
  const submission = await queryOne<{
    id: string;
    title: string;
    synopsis: string;
    language: string;
    genre: string | null;
    themes: string[];
    word_count: number | null;
    writer_id: string;
    cultural_context: string;
    country: string | null;
    age_band: string | null;
    consent_outstanding: boolean;
  }>(
    `SELECT s.id, s.title, s.synopsis, s.language, s.genre, s.themes, s.word_count, s.writer_id,
            s.cultural_context, p.country, p.age_band,
            ${consentOutstandingSql('s.id')} AS consent_outstanding
       FROM submissions s
       LEFT JOIN profiles p ON p.user_id = s.writer_id
      WHERE s.id = $1`,
    [submissionId],
  );
  if (!submission) return fail('That submission could not be found.');

  const existing = await queryOne<{ id: string }>(`SELECT id FROM stories WHERE submission_id = $1`, [
    submissionId,
  ]);
  if (existing) redirect(`/dashboard/admin/stories/${existing.id}`);
  // A story record is how an entry reaches the archive and Emoworld.
  if (submission.consent_outstanding) return fail(CONSENT_GATE_MESSAGE);

  // Latest revision wins — an editor should start from the newest draft.
  const latest = await queryOne<{ extracted_text: string | null }>(
    `SELECT extracted_text FROM story_versions
      WHERE submission_id = $1 ORDER BY version_number DESC LIMIT 1`,
    [submissionId],
  );

  const baseSlug = slugify(submission.title, 'story');
  const storyId = await tx(async (q) => {
    // Slug collisions are resolved by suffixing, not by failing the editor's save.
    let slug = baseSlug;
    for (let i = 2; i < 50; i++) {
      const clash = await q<{ id: string }>(`SELECT id FROM stories WHERE slug = $1`, [slug]);
      if (clash.length === 0) break;
      slug = `${baseSlug}-${i}`;
    }

    const [story] = await q<{ id: string }>(
      `INSERT INTO stories (slug, submission_id, author_id, title, synopsis, body_html, language,
                            genre, themes, word_count, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'editorial')
       RETURNING id`,
      [
        slug,
        submissionId,
        submission.writer_id,
        submission.title,
        submission.synopsis,
        latest?.extracted_text ? sanitizeRichText(textToHtml(latest.extracted_text)) : null,
        submission.language,
        submission.genre,
        submission.themes,
        submission.word_count,
      ],
    );

    await q(
      `INSERT INTO archive_metadata (story_id, country, language, genre, themes, age_band,
                                     cultural_context, visibility, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'private',$8)
       ON CONFLICT (story_id) DO NOTHING`,
      [
        story.id,
        submission.country,
        submission.language,
        submission.genre,
        submission.themes,
        submission.age_band,
        submission.cultural_context,
        guard.user.userId,
      ],
    );

    // The default rights position: the author owns their story, full stop.
    await q(
      `INSERT INTO rights_records (story_id, owner_name, ownership_note, licence_type, status)
       SELECT $1, u.name, 'Author retains copyright', 'none', 'draft' FROM users u WHERE u.id = $2`,
      [story.id, submission.writer_id],
    );

    return story.id;
  });

  await audit({
    actorId: guard.user.userId,
    action: 'story.created',
    entityType: 'story',
    entityId: storyId,
    metadata: { submissionId },
  });
  redirect(`/dashboard/admin/stories/${storyId}`);
}

export async function saveStoryAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const storyId = str(form, 'storyId');
  const title = str(form, 'title');
  if (!title) return fail('A story needs a title.');

  // Setting a story live does not move its entry, so the consent check every
  // move makes is repeated here. An entry already PUBLISHED keeps its page.
  if (['approved', 'published', 'archived'].includes(str(form, 'status'))) {
    const held = await queryOne(
      `SELECT 1 FROM stories st JOIN submissions s ON s.id = st.submission_id
        WHERE st.id = $1 AND s.status <> 'PUBLISHED' AND ${consentOutstandingSql('s.id')}`,
      [storyId],
    );
    if (held) return fail(CONSENT_GATE_MESSAGE);
  }

  await query(
    `UPDATE stories
        SET title = $2, synopsis = $3, excerpt = $4, body_html = $5, language = $6, genre = $7,
            status = $8,
            published_at = CASE WHEN $8::text = 'published' AND published_at IS NULL THEN now()
                                WHEN $8::text <> 'published' THEN NULL ELSE published_at END,
            updated_at = now()
      WHERE id = $1`,
    [
      storyId,
      title,
      str(form, 'synopsis'),
      str(form, 'excerpt') || null,
      sanitizeRichText(str(form, 'bodyHtml')),
      str(form, 'language') || 'English',
      str(form, 'genre') || null,
      str(form, 'status') || 'editorial',
    ],
  );

  // A withdrawn story record is taken back from Emoworld too. Queued, never
  // called inline, and it never throws: the save stands whatever the queue does.
  const emoworld = str(form, 'status') === 'withdrawn' ? await withdrawStoryFromEmoworld(storyId) : null;

  await audit({
    actorId: guard.user.userId,
    action: 'story.updated',
    entityType: 'story',
    entityId: storyId,
    metadata: { status: str(form, 'status'), ...(emoworld ? { emoworld } : {}) },
  });
  revalidatePath(`/dashboard/admin/stories/${storyId}`);
  return ok('Story saved.');
}

/** Attach or replace a story's cover image. Covers are public marketing assets. */
export async function uploadCoverAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const storyId = str(form, 'storyId');
  const file = form.get('cover');
  if (!(file instanceof File) || file.size === 0) return fail('Choose an image to upload.');
  if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) {
    return fail('Covers must be a JPEG, PNG or WebP image.');
  }
  if (file.size > IMAGE_MAX_BYTES) return fail('Covers must be 4 MB or smaller.');

  const story = await queryOne<{ id: string; slug: string; cover_file_id: string | null }>(
    `SELECT id, slug, cover_file_id FROM stories WHERE id = $1`,
    [storyId],
  );
  if (!story) return fail('That story could not be found.');

  let stored;
  try {
    stored = await storeFile({
      buffer: Buffer.from(await file.arrayBuffer()),
      originalName: file.name,
      mimeType: file.type,
      ownerId: guard.user.userId,
      purpose: 'cover',
      visibility: 'public',
    });
  } catch (e) {
    return fail(e instanceof UploadError ? e.message : 'The upload failed. Please try again.');
  }

  await query(`UPDATE stories SET cover_file_id = $2, updated_at = now() WHERE id = $1`, [
    storyId,
    stored.id,
  ]);
  // The replaced cover is referenced by nothing else — clear it from R2.
  if (story.cover_file_id) await discardFile(story.cover_file_id).catch(() => {});

  await audit({
    actorId: guard.user.userId,
    action: 'story.cover_updated',
    entityType: 'story',
    entityId: storyId,
    metadata: { file: stored.original_name },
  });
  revalidatePath(`/dashboard/admin/stories/${storyId}`);
  revalidatePath(`/archive/${story.slug}`);
  revalidatePath('/archive');
  return ok('Cover updated.');
}

export async function saveArchiveMetaAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const parsed = archiveMetaSchema.safeParse({
    storyId: str(form, 'storyId'),
    country: str(form, 'country'),
    region: str(form, 'region'),
    language: str(form, 'language'),
    genre: str(form, 'genre'),
    themes: str(form, 'themes'),
    keywords: str(form, 'keywords'),
    ageBand: str(form, 'ageBand'),
    culturalContext: str(form, 'culturalContext'),
    edition: str(form, 'edition'),
    year: str(form, 'year') || undefined,
    visibility: str(form, 'visibility') || 'private',
    featured: bool(form, 'featured'),
    adaptationReady: bool(form, 'adaptationReady'),
    adaptationNotes: str(form, 'adaptationNotes'),
  });
  if (!parsed.success) return invalid(parsed.error);
  const d = parsed.data;

  await query(
    `INSERT INTO archive_metadata
       (story_id, country, region, language, genre, themes, keywords, age_band, cultural_context,
        edition, year, visibility, featured, adaptation_ready, adaptation_notes, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now())
     ON CONFLICT (story_id) DO UPDATE SET
       country = EXCLUDED.country, region = EXCLUDED.region, language = EXCLUDED.language,
       genre = EXCLUDED.genre, themes = EXCLUDED.themes, keywords = EXCLUDED.keywords,
       age_band = EXCLUDED.age_band, cultural_context = EXCLUDED.cultural_context,
       edition = EXCLUDED.edition, year = EXCLUDED.year, visibility = EXCLUDED.visibility,
       featured = EXCLUDED.featured, adaptation_ready = EXCLUDED.adaptation_ready,
       adaptation_notes = EXCLUDED.adaptation_notes, updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [
      d.storyId,
      d.country || null,
      d.region || null,
      d.language || null,
      d.genre || null,
      toList(d.themes ?? ''),
      toList(d.keywords ?? '', 40),
      d.ageBand || null,
      d.culturalContext ?? '',
      d.edition || null,
      d.year ?? null,
      d.visibility,
      d.featured,
      d.adaptationReady,
      d.adaptationNotes ?? '',
      guard.user.userId,
    ],
  );

  await audit({
    actorId: guard.user.userId,
    action: 'archive.metadata_updated',
    entityType: 'story',
    entityId: d.storyId,
    metadata: { visibility: d.visibility, adaptationReady: d.adaptationReady },
  });
  revalidatePath(`/dashboard/admin/stories/${d.storyId}`);
  revalidatePath('/archive');
  return ok('Archive record saved.');
}

export async function saveRightsAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const parsed = rightsSchema.safeParse({
    storyId: str(form, 'storyId'),
    ownerName: str(form, 'ownerName'),
    ownershipNote: str(form, 'ownershipNote'),
    licenceType: str(form, 'licenceType') || 'none',
    territory: str(form, 'territory'),
    termStart: str(form, 'termStart'),
    termEnd: str(form, 'termEnd'),
    restrictions: str(form, 'restrictions'),
    status: str(form, 'status') || 'draft',
    notes: str(form, 'notes'),
  });
  if (!parsed.success) return invalid(parsed.error);
  const d = parsed.data;
  const id = str(form, 'rightsId');

  if (id) {
    await query(
      `UPDATE rights_records SET owner_name = $2, ownership_note = $3, licence_type = $4,
              territory = $5, term_start = NULLIF($6,'')::date, term_end = NULLIF($7,'')::date,
              restrictions = $8, status = $9, notes = $10, updated_at = now()
        WHERE id = $1`,
      [
        id,
        d.ownerName ?? '',
        d.ownershipNote ?? '',
        d.licenceType,
        d.territory ?? '',
        d.termStart ?? '',
        d.termEnd ?? '',
        d.restrictions ?? '',
        d.status,
        d.notes ?? '',
      ],
    );
  } else {
    await query(
      `INSERT INTO rights_records (story_id, owner_name, ownership_note, licence_type, territory,
                                   term_start, term_end, restrictions, status, notes)
       VALUES ($1,$2,$3,$4,$5,NULLIF($6,'')::date,NULLIF($7,'')::date,$8,$9,$10)`,
      [
        d.storyId,
        d.ownerName ?? '',
        d.ownershipNote ?? '',
        d.licenceType,
        d.territory ?? '',
        d.termStart ?? '',
        d.termEnd ?? '',
        d.restrictions ?? '',
        d.status,
        d.notes ?? '',
      ],
    );
  }

  await audit({
    actorId: guard.user.userId,
    action: 'rights.updated',
    entityType: 'story',
    entityId: d.storyId,
    metadata: { licenceType: d.licenceType, status: d.status },
  });
  revalidatePath(`/dashboard/admin/stories/${d.storyId}`);
  return ok('Rights record saved.');
}

export async function addPublicationAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const storyId = str(form, 'storyId');
  const type = str(form, 'publicationType') || 'anthology';
  await query(
    `INSERT INTO publications (story_id, publication_type, title, edition, publisher, isbn,
                               publication_date, url, royalty_notes)
     VALUES ($1,$2,$3,$4,$5,$6,NULLIF($7,'')::date,$8,$9)`,
    [
      storyId,
      type,
      str(form, 'title'),
      str(form, 'edition') || null,
      str(form, 'publisher') || null,
      str(form, 'isbn') || null,
      str(form, 'publicationDate'),
      str(form, 'url') || null,
      str(form, 'royaltyNotes'),
    ],
  );
  await audit({
    actorId: guard.user.userId,
    action: 'publication.added',
    entityType: 'story',
    entityId: storyId,
    metadata: { type },
  });
  revalidatePath(`/dashboard/admin/stories/${storyId}`);
  return ok('Publication recorded.');
}

// ---- people & roles ----------------------------------------------------------------------

export async function updateRolesAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const roles = form.getAll('roles').filter((v): v is string => typeof v === 'string').filter(isRole);
  const parsed = roleUpdateSchema.safeParse({ userId: str(form, 'userId'), roles });
  if (!parsed.success) return invalid(parsed.error);

  // Only a super admin grants or removes administrator roles (admin or super
  // admin). setUserStatusAction relies on this: otherwise a plain admin could
  // strip another admin's role, then suspend them.
  const target = await queryOne<{ roles: Role[] | null }>(
    `SELECT array_remove(array_agg(role), NULL) AS roles FROM user_roles WHERE user_id = $1`,
    [parsed.data.userId],
  );
  const had = new Set(target?.roles ?? []);
  const wants = new Set(parsed.data.roles);
  const privileged: Role[] = ['admin', 'super_admin'];
  if (privileged.some((r) => had.has(r) !== wants.has(r)) && !isSuperAdmin(guard.user)) {
    return fail('Only a super admin can grant or remove administrator roles.');
  }
  // Never let the last super admin remove their own access.
  if (had.has('super_admin') && !wants.has('super_admin')) {
    const remaining = await queryOne<{ n: string }>(
      `SELECT count(*)::text AS n FROM user_roles WHERE role = 'super_admin' AND user_id <> $1`,
      [parsed.data.userId],
    );
    if (Number(remaining?.n ?? 0) === 0) return fail('At least one super admin must remain.');
  }

  await tx(async (q) => {
    await q(`DELETE FROM user_roles WHERE user_id = $1`, [parsed.data.userId]);
    for (const role of parsed.data.roles) {
      await q(
        `INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [parsed.data.userId, role, guard.user.userId],
      );
    }
  });

  await audit({
    actorId: guard.user.userId,
    action: 'user.roles_updated',
    entityType: 'user',
    entityId: parsed.data.userId,
    metadata: { roles: parsed.data.roles },
  });
  revalidatePath('/dashboard/admin/users');
  revalidatePath(`/dashboard/admin/users/${parsed.data.userId}`);
  return ok('Roles updated. The change takes effect when they next sign in or refresh.');
}

export async function setUserStatusAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const userId = str(form, 'userId');
  const status = str(form, 'status');
  if (!['active', 'suspended'].includes(status)) return fail('Unknown status.');
  if (userId === guard.user.userId) return fail('You cannot suspend your own account.');

  // Suspension is as strong as removing roles, so it carries the same guards as
  // updateRolesAction: only a super admin acts on an admin or super admin, and
  // the last active super admin cannot be locked out.
  const target = await queryOne<{ roles: string[] }>(
    `SELECT COALESCE(array_agg(role), '{}') AS roles FROM user_roles WHERE user_id = $1`,
    [userId],
  );
  const targetRoles = target?.roles ?? [];
  const targetIsAdmin = targetRoles.includes('admin') || targetRoles.includes('super_admin');
  if (targetIsAdmin && !isSuperAdmin(guard.user)) {
    return fail('Only a super admin can suspend or reactivate an administrator.');
  }
  if (status === 'suspended' && targetRoles.includes('super_admin')) {
    const others = await queryOne<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM user_roles ur JOIN users u ON u.id = ur.user_id
        WHERE ur.role = 'super_admin' AND u.status = 'active' AND u.id <> $1`,
      [userId],
    );
    if (Number(others?.n ?? 0) === 0) return fail('At least one active super admin must remain.');
  }

  await query(`UPDATE users SET status = $2, updated_at = now() WHERE id = $1`, [userId, status]);
  if (status === 'suspended') await revokeAllRefreshTokens(userId);
  await audit({
    actorId: guard.user.userId,
    action: `user.${status}`,
    entityType: 'user',
    entityId: userId,
  });
  revalidatePath('/dashboard/admin/users');
  revalidatePath(`/dashboard/admin/users/${userId}`);
  return ok(status === 'suspended' ? 'Account suspended and signed out.' : 'Account reactivated.');
}

/**
 * Correct the age group on someone's account. Writers ask the Foundation for
 * this rather than change it themselves, because the age group decides whether
 * a parent or guardian has to consent. An entry that turns out to need consent it does not
 * have goes back behind the gate in the same transaction.
 */
export async function setAgeBandAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const parsed = ageBandSchema.safeParse({ userId: str(form, 'userId'), ageBand: str(form, 'ageBand') });
  if (!parsed.success) return invalid(parsed.error);
  const { userId, ageBand } = parsed.data;

  const before = await queryOne<{ age_band: string | null }>(`SELECT age_band FROM profiles WHERE user_id = $1`, [
    userId,
  ]);
  if (!before) return fail('That person has no profile yet.');
  if (before.age_band === ageBand) return ok('That is already their age group.');

  const held: string[] = [];
  const published: string[] = [];
  await tx(async (q) => {
    await q(`UPDATE profiles SET age_band = $2, updated_at = now() WHERE user_id = $1`, [userId, ageBand]);
    const entries = await q<{ id: string }>(`SELECT id FROM submissions WHERE writer_id = $1 ORDER BY id`, [userId]);
    for (const { id } of entries) {
      const result = await holdForConsent(q, id, guard.user.userId);
      if (result === 'held') held.push(id);
      if (result === 'published') published.push(id);
      // No reference has a say in an adult's entry, so none is asked.
      if (isAdultBand(ageBand)) await dropUnsentRequests(q, id);
    }
  });
  await audit({
    actorId: guard.user.userId,
    action: 'user.age_band_updated',
    entityType: 'user',
    entityId: userId,
    metadata: { from: before.age_band, to: ageBand, ...(held.length ? { held } : {}) },
  });

  // Entries sent in with nobody asked yet: the writer has to name a guardian.
  const toAsk = await query<{ id: string; title: string; name: string; email: string }>(
    `SELECT s.id, s.title, u.name, u.email
       FROM submissions s
       JOIN users u ON u.id = s.writer_id
       LEFT JOIN guardian_consents gc ON gc.id = s.consent_id
      WHERE s.writer_id = $1 AND s.status = ANY($2::text[])
        AND gc.status IS DISTINCT FROM 'pending'
        AND ${consentOutstandingSql('s.id')}`,
    [userId, CONSENT_WAITING_STATUSES],
  );
  for (const entry of toAsk) {
    const t = templates.consentNeeded({
      name: entry.name,
      title: entry.title,
      link: abs(`/dashboard/submissions/${entry.id}`),
    });
    await notify({
      userId,
      toEmail: entry.email,
      type: 'guardian_consent_needed',
      subject: t.subject,
      html: t.html,
      dedupeKey: `consent_needed:${entry.id}:${Date.now()}`,
    });
  }

  revalidatePath(`/dashboard/admin/users/${userId}`);
  revalidatePath('/dashboard/admin/submissions');
  revalidatePath('/archive');
  return ok(
    [
      'Age group updated.',
      held.length
        ? `${held.length} ${held.length === 1 ? 'entry was' : 'entries were'} moved back to the eligibility check until a reference approves.`
        : null,
      toAsk.length ? 'We emailed the writer to add a reference.' : null,
      published.length
        ? `${published.length} published ${published.length === 1 ? 'story has' : 'stories have'} no parent or guardian’s approval. Any copy on Emoworld is being taken back, but the archive page is still up: please decide whether to take it down.`
        : null,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

// ---- inquiries & messages -------------------------------------------------------------------

export async function updateInquiryAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const id = str(form, 'inquiryId');
  const status = str(form, 'status');
  if (!['new', 'in_review', 'approved', 'declined', 'closed'].includes(status)) {
    return fail('Unknown status.');
  }
  await query(
    `UPDATE adaptation_inquiries
        SET status = $2, response_note = $3, handled_by = $4, handled_at = now()
      WHERE id = $1`,
    [id, status, str(form, 'responseNote').slice(0, 2000), guard.user.userId],
  );
  await audit({
    actorId: guard.user.userId,
    action: 'inquiry.updated',
    entityType: 'adaptation_inquiry',
    entityId: id,
    metadata: { status },
  });
  revalidatePath('/dashboard/admin/inquiries');
  return ok('Enquiry updated.');
}

export async function updateMessageAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const id = str(form, 'messageId');
  const status = str(form, 'status');
  if (!['new', 'handled', 'spam'].includes(status)) return fail('Unknown status.');
  await query(
    `UPDATE contact_messages SET status = $2, handled_by = $3, handled_at = now() WHERE id = $1`,
    [id, status, guard.user.userId],
  );
  revalidatePath('/dashboard/admin/messages');
  return ok('Message updated.');
}

// ---- content -----------------------------------------------------------------------------------

export async function saveNewsAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const id = str(form, 'id');
  const title = str(form, 'title');
  // Sent back with any failure: React resets the form after the action, and the
  // form uses these as its defaults so an article is never lost to a typo'd slug.
  const echo = {
    title,
    slug: str(form, 'slug'),
    excerpt: str(form, 'excerpt'),
    body: str(form, 'body'),
    tags: str(form, 'tags'),
    coverAlt: str(form, 'coverAlt'),
    status: str(form, 'status'),
  };
  if (!title) return fail('Give the post a title.', undefined, echo);
  const slug = str(form, 'slug') || slugify(title, 'post');
  const status = str(form, 'status') === 'published' ? 'published' : 'draft';

  // The picture: optional on every save. A new file replaces the old one;
  // "remove" clears it; otherwise the current picture stays.
  const file = form.get('cover');
  const hasFile = file instanceof File && file.size > 0;
  if (hasFile) {
    if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) {
      return fail('The picture must be a JPEG, PNG or WebP image.', undefined, echo);
    }
    if (file.size > IMAGE_MAX_BYTES) return fail('The picture must be 4 MB or smaller.', undefined, echo);
  }

  const previous = id
    ? await queryOne<{ cover_file_id: string | null }>(`SELECT cover_file_id FROM news_posts WHERE id = $1`, [id])
    : null;
  if (id && !previous) return fail('That post could not be found.', undefined, echo);

  let stored: { id: string } | null = null;
  if (hasFile) {
    try {
      stored = await storeFile({
        buffer: Buffer.from(await file.arrayBuffer()),
        originalName: file.name,
        mimeType: file.type,
        ownerId: guard.user.userId,
        // Same public prefix as story covers, which /media is allowed to serve.
        purpose: 'cover',
        visibility: 'public',
      });
    } catch (e) {
      return fail(e instanceof UploadError ? e.message : 'The picture could not be uploaded. Please try again.', undefined, echo);
    }
  }
  const coverFileId = stored?.id ?? (bool(form, 'removeCover') ? null : (previous?.cover_file_id ?? null));

  const values = [
    slug,
    title,
    str(form, 'excerpt').slice(0, 500),
    articleToHtml(str(form, 'body')),
    toList(str(form, 'tags'), 10),
    status,
    guard.user.userId,
    coverFileId,
    str(form, 'coverAlt').slice(0, 200),
  ];

  let postId = id;
  try {
    if (id) {
      await query(
        `UPDATE news_posts SET slug = $2, title = $3, excerpt = $4, body_html = $5, tags = $6,
                status = $7, author_id = $8, cover_file_id = $9::uuid, cover_alt = $10,
                published_at = CASE WHEN $7::text = 'published' AND published_at IS NULL THEN now()
                                    WHEN $7::text = 'draft' THEN NULL ELSE published_at END,
                updated_at = now()
          WHERE id = $1`,
        [id, ...values],
      );
    } else {
      const row = await queryOne<{ id: string }>(
        `INSERT INTO news_posts (slug, title, excerpt, body_html, tags, status, author_id,
                                 cover_file_id, cover_alt, published_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid,$9, CASE WHEN $6::text = 'published' THEN now() ELSE NULL END)
         RETURNING id`,
        values,
      );
      postId = row?.id ?? '';
    }
  } catch (e) {
    // Nothing points at a just-uploaded picture if the post did not save.
    if (stored) await discardFile(stored.id).catch(() => {});
    if ((e as Error).message.includes('news_posts_slug_key')) return fail('That slug is already in use.', undefined, echo);
    console.error(`[admin:news] ${(e as Error).message}`);
    return fail('The post could not be saved.', undefined, echo);
  }

  // A replaced or removed picture is referenced by nothing else.
  if (previous?.cover_file_id && previous.cover_file_id !== coverFileId) {
    await discardFile(previous.cover_file_id).catch(() => {});
  }

  await audit({
    actorId: guard.user.userId,
    action: id ? 'news.updated' : 'news.created',
    entityType: 'news_post',
    entityId: postId || slug,
    metadata: { status, picture: stored ? 'replaced' : coverFileId ? 'kept' : 'none' },
  });
  revalidatePath('/dashboard/admin/content/news');
  revalidatePath('/news');
  revalidatePath(`/news/${slug}`);
  revalidatePath('/');
  // Both land on the editor with the outcome in the URL: a new post so the
  // picture and article can be checked, an edited one because the editor
  // remounts with the saved values (and would drop an in-form message).
  if (!id) redirect(`/dashboard/admin/content/news/${postId}?created=1`);
  revalidatePath(`/dashboard/admin/content/news/${postId}`);
  redirect(`/dashboard/admin/content/news/${postId}?saved=1`, RedirectType.replace);
}

export async function savePageAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const slug = str(form, 'slug');
  const title = str(form, 'title');
  if (!slug || !title) return fail('A page needs a slug and a title.');

  // Version increments on every save so a submission can point at the exact
  // policy text its writer accepted.
  await query(
    `INSERT INTO pages (slug, title, summary, body_html, kind, status, version, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,1,$7, now())
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title, summary = EXCLUDED.summary, body_html = EXCLUDED.body_html,
       kind = EXCLUDED.kind, status = EXCLUDED.status, version = pages.version + 1,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [
      slug,
      title,
      str(form, 'summary').slice(0, 400),
      sanitizeRichText(str(form, 'bodyHtml')),
      str(form, 'kind') === 'page' ? 'page' : 'policy',
      str(form, 'status') === 'draft' ? 'draft' : 'published',
      guard.user.userId,
    ],
  );

  await audit({
    actorId: guard.user.userId,
    action: 'page.saved',
    entityType: 'page',
    entityId: slug,
  });
  revalidatePath('/dashboard/admin/content/pages');
  revalidatePath(`/policies/${slug}`);
  return ok('Page saved.');
}

// ---- operations -----------------------------------------------------------------------------------

export async function drainEmoworldAction(): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;

  const result = await drainEmoworldQueue(20, { deadline: Date.now() + 7_000 });
  await audit({
    actorId: guard.user.userId,
    action: 'emoworld.drain',
    entityType: 'system',
    metadata: { ...result },
  });
  revalidatePath('/dashboard/admin/stories');
  if (result.skipped) return fail(`Handoff is switched off (${result.skipped}).`);
  const withdrawn = result.withdrawn > 0 ? `, ${result.withdrawn} withdrawn` : '';
  return ok(`${result.sent} sent${withdrawn}, ${result.failed} failed of ${result.attempted} attempted.`);
}

export async function enqueueStoryAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;
  const storyId = str(form, 'storyId');
  const queued = await enqueueStoryForEmoworld(storyId);
  if (queued === 'not_sendable') {
    return fail(
      'Nothing was queued. The story or its entry has been withdrawn, or a guardian has not given consent.',
    );
  }
  if (queued === 'unchanged') return fail('Nothing was queued. The story is already waiting or sent.');
  if (queued === 'error') return fail('The story could not be queued. Please try again.');
  await audit({
    actorId: guard.user.userId,
    action: 'emoworld.enqueued',
    entityType: 'story',
    entityId: storyId,
  });
  revalidatePath(`/dashboard/admin/stories/${storyId}`);
  return ok('Queued for the Emoworld review handoff.');
}

/**
 * Site settings (super-admin only). One setting is live today —
 * `site.announcement`, the banner on the marketing homepage — and the generic
 * editor covers operational keys that arrive later. Every change is audited.
 */
export async function saveSettingAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user || !isSuperAdmin(user)) return fail('Only a super admin can change settings.');

  const key = str(form, 'key').slice(0, 120);
  if (!key || !/^[a-z0-9._-]+$/i.test(key)) {
    return fail('Setting keys use letters, numbers, dots, dashes and underscores.');
  }

  const raw = str(form, 'value');
  if (!raw) {
    await query(`DELETE FROM settings WHERE key = $1`, [key]);
    await audit({ actorId: user.userId, action: 'setting.deleted', entityType: 'setting', entityId: key });
    revalidatePath('/dashboard/admin/settings');
    revalidatePath('/');
    return ok(`Setting “${key}” removed.`);
  }

  // Accept either bare text (stored as {"text": ...}) or a JSON document.
  let value: unknown;
  try {
    value = raw.trim().startsWith('{') || raw.trim().startsWith('[') ? JSON.parse(raw) : { text: raw };
  } catch {
    return fail('That is not valid JSON. Enter plain text, or a well-formed JSON document.');
  }

  await query(
    `INSERT INTO settings (key, value, updated_by, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), user.userId],
  );
  await audit({ actorId: user.userId, action: 'setting.saved', entityType: 'setting', entityId: key });
  revalidatePath('/dashboard/admin/settings');
  revalidatePath('/');
  return ok(`Setting “${key}” saved.`);
}

export async function retryEmailsAction(): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;
  // An operator pressing the button overrides the scheduled pass's attempt
  // ceiling. The deadline keeps a large backlog inside the function timeout;
  // pressing again (or the next cron run) carries on from where it stopped.
  const result = await retryUnsentNotifications(50, { force: true, deadline: Date.now() + 7_000 });
  await audit({
    actorId: guard.user.userId,
    action: 'notifications.retried',
    entityType: 'system',
    metadata: { ...result },
  });
  revalidatePath('/dashboard/admin/audit');
  if (result.attempted === 0) {
    return (await recentlyTriedCount()) > 0
      ? ok('Those emails were tried less than a minute ago. Try again shortly.')
      : ok('Nothing waiting to be retried.');
  }
  return ok(`${result.sent} sent, ${result.failed} still failing of ${result.attempted} attempted.`);
}

export async function pruneAction(): Promise<ActionState> {
  const guard = await staff();
  if ('error' in guard) return guard.error;
  await pruneRateLimits();
  return ok('Old rate-limit counters removed.');
}
