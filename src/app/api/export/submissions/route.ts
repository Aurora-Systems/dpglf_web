import { audit } from '@/lib/audit';
import { requireApiRole } from '@/lib/permissions';
import { consideredForLabel } from '@/lib/competition';
import { adminSubmissions } from '@/features/admin/queries';

/**
 * CSV export of the submissions register (Phase 4's "shortlist export").
 *
 * Staff-only; the download includes writer contact details, which is exactly
 * what an admin needs to run a results mail-merge — and exactly why the export
 * itself is audited.
 */
export async function GET(req: Request) {
  // A router prefetch is not an export: run nothing and record nothing.
  if (req.headers.has('next-router-prefetch')) return new Response(null, { status: 204 });
  let user;
  try {
    user = await requireApiRole(['admin', 'super_admin']);
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }

  const url = new URL(req.url);
  const competitionId = url.searchParams.get('competition') ?? undefined;
  const status = url.searchParams.get('status') ?? undefined;
  const collection = url.searchParams.get('collection') ?? undefined;
  const q = url.searchParams.get('q') ?? undefined;
  const waiting = url.searchParams.has('waiting');

  const rows = await adminSubmissions({ competitionId, status, collection, q, waiting, limit: 5000 });

  const header = [
    'reference',
    'title',
    'status',
    'writer',
    'writer_email',
    'age_band',
    'competition',
    'considered_for',
    'words',
    'submitted_at',
    'consent',
    'reviews_completed',
    'reviews_assigned',
    'average_score',
  ];
  const csv = [
    header.join(','),
    ...rows.map((r) =>
      [
        r.reference ?? '',
        r.title,
        r.status,
        r.writer_name,
        r.writer_email,
        r.age_band ?? '',
        r.competition_name,
        consideredForLabel(r, r) ?? '',
        r.word_count ?? '',
        r.submitted_at ?? '',
        r.consent_status ?? '',
        r.completed,
        r.assigned,
        r.average_score ?? '',
      ]
        .map(escapeCsv)
        .join(','),
    ),
  ].join('\r\n');

  await audit({
    actorId: user.userId,
    action: 'export.submissions',
    entityType: 'system',
    metadata: { rows: rows.length, competitionId, status, collection },
  });

  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(`﻿${csv}`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="dpglf-submissions-${stamp}.csv"`,
      'Cache-Control': 'private, no-store',
    },
  });
}

function escapeCsv(value: unknown): string {
  let s = String(value ?? '');
  // Titles and names are writer-supplied. A cell starting with = + - @ (or a
  // tab or CR) runs as a formula when the file is opened in Excel or Sheets, so
  // prefix it with an apostrophe to force it to be read as text.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
