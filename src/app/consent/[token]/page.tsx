import type { Metadata } from 'next';
import Link from 'next/link';
import { Alert, Badge, Card, DescList } from '@/components/ui';
import { Logo } from '@/components/site/Logo';
import { SITE } from '@/lib/brand';
import { CONSENT_POINTS, isAdultBand } from '@/lib/consent';
import { formatDate } from '@/lib/format';
import { ConsentDecision } from '@/features/consent/ConsentDecision';
import { consentByToken } from '@/features/consent/actions';

export const metadata: Metadata = { title: 'Approval for a young writer', robots: { index: false } };

/**
 * Public, token-addressed page. The guardian has no account — the link in their
 * email is the credential, so the page shows only what that one request covers.
 */
export default async function ConsentPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const record = await consentByToken(token);

  return (
    <div className="flex min-h-dvh flex-1 flex-col bg-parchment">
      <header className="border-b border-line bg-forest-950 px-5 py-4 sm:px-8">
        <Logo tone="dark" />
      </header>

      <main id="main" className="mx-auto w-full max-w-2xl flex-1 px-5 py-14 sm:px-8">
        {!record ? (
          <Card className="p-8">
            <h1 className="font-display text-2xl font-semibold text-forest-900">
              This consent link is not valid
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-muted">
              It may have been mistyped, or the entry it belonged to may have been removed. Ask the
              writer to resend the request from their dashboard, or{' '}
              <Link href="/contact" className="text-gold-700 underline">
                contact the Foundation
              </Link>
              .
            </p>
          </Card>
        ) : !record.submission_id ? (
          <Card className="p-8">
            <h1 className="font-display text-2xl font-semibold text-forest-900">
              This request has been replaced
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-muted">
              The writer has changed their reference’s details since this email, so there is nothing to
              do here. If you are still their reference, we will email or call you. If you have a
              question,{' '}
              <Link href="/contact" className="text-gold-700 underline">
                contact us
              </Link>
              .
            </p>
          </Card>
        ) : isAdultBand(record.writer_age_band) ? (
          <Card className="p-8">
            <h1 className="font-display text-2xl font-semibold text-forest-900">
              Consent is no longer needed
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-muted">
              This entry does not need a guardian’s consent any more, so there is nothing to do here.
              If that looks wrong, please{' '}
              <Link href="/contact" className="text-gold-700 underline">
                contact the Foundation
              </Link>
              .
            </p>
          </Card>
        ) : (
          <>
            <p className="eyebrow text-gold-700">Approval for a young writer</p>
            <h1 className="font-display mt-3 text-3xl leading-tight font-semibold text-forest-900">
              {record.writer_name} would like to enter{' '}
              {record.competition_name ?? 'a Foundation programme'}
            </h1>
            <p className="mt-4 leading-relaxed text-muted">
              Hello {record.guardian_name}. {record.writer_name.split(' ')[0]} gave your name as their
              reference. Because they are under eighteen, the {SITE.shortName} needs your consent
              before their story can be considered.
              {!record.staff_no && ' Please read what this covers, then choose below.'}
            </p>

            {record.status === 'granted' && (
              <div className="mt-6">
                <Alert tone="success" title="Consent already recorded">
                  Given on {formatDate(record.granted_at)}. You can withdraw it below at any time.
                </Alert>
              </div>
            )}
            {record.status === 'revoked' && (
              <div className="mt-6">
                <Alert tone="warning" title="Consent was declined or withdrawn">
                  {record.staff_no ? (
                    <>
                      The Foundation has recorded that you do not approve this entry. If that is wrong or
                      has changed, please{' '}
                      <Link href="/contact" className="underline">
                        contact us
                      </Link>
                      .
                    </>
                  ) : record.submission_status === 'WITHDRAWN' ? (
                    'The entry has been withdrawn. If that was a mistake, you can give consent below, then ask the writer to contact the Foundation to have the entry restored.'
                  ) : (
                    'You can give consent below if that was a mistake.'
                  )}
                </Alert>
              </div>
            )}

            <Card className="mt-8 p-6">
              <h2 className="font-display text-lg font-semibold text-forest-900">The entry</h2>
              <DescList
                rows={[
                  ['Writer', record.writer_name],
                  ['Age group', record.writer_age_band?.replace(/_/g, '–') ?? 'Under 18'],
                  ['Story', record.submission_title || 'Not yet titled'],
                  ['Programme', record.competition_name ?? 'Not specified'],
                  ['You are their', record.relationship],
                  ['Requested', formatDate(record.requested_at)],
                  ['Consent wording', <Badge key="v">{record.consent_version}</Badge>],
                ]}
              />
            </Card>

            <Card className="mt-6 p-6">
              <h2 className="font-display text-lg font-semibold text-forest-900">
                What you are consenting to
              </h2>
              <ul className="mt-3 space-y-2.5 text-sm leading-relaxed text-muted">
                {CONSENT_POINTS.map((line) => (
                  <li key={line} className="flex gap-3">
                    <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rotate-45 bg-gold-500" />
                    {line}
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-[13px] text-muted">
                We record your name, contact details, relationship to the writer, the time you
                responded and the address you responded from. See the{' '}
                <Link href="/policies/child-safeguarding" className="text-gold-700 underline">
                  child safeguarding policy
                </Link>{' '}
                and the{' '}
                <Link href="/policies/privacy" className="text-gold-700 underline">
                  privacy notice
                </Link>
                .
              </p>
            </Card>

            {!record.staff_no && (
              <div className="mt-8">
                <ConsentDecision
                  token={token}
                  alreadyGranted={record.status === 'granted'}
                  entryStatus={record.submission_status}
                />
              </div>
            )}
          </>
        )}
      </main>

      <footer className="px-5 py-8 text-center text-xs text-muted">
        © {new Date().getFullYear()} {SITE.name} ·{' '}
        <Link href="/" className="hover:text-forest-800">
          dpglf.org
        </Link>
      </footer>
    </div>
  );
}
