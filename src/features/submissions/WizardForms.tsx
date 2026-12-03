'use client';

import { useActionState } from 'react';
import { CountedTextarea, FileField, FormMessage, SubmitButton } from '@/components/client';
import { Checkbox, Field, Input, Select } from '@/components/form';
import { Alert, Badge } from '@/components/ui';
import { IDLE } from '@/lib/actions';
import { wordRange } from '@/lib/competition';
import { referenceContact, type Reference } from '@/lib/consent';
import { MANUSCRIPT_ACCEPT, MANUSCRIPT_LIMIT } from './rules';
import {
  requestConsentAction,
  saveMetaAction,
  submitAction,
  uploadManuscriptAction,
} from './actions';

const LANGUAGES = [
  'English',
  'Shona',
  'Ndebele',
  'Swahili',
  'Yoruba',
  'Igbo',
  'Zulu',
  'Amharic',
  'French',
  'Portuguese',
  'Arabic',
];

const GENRES = [
  'Historical fiction',
  'Contemporary fiction',
  'Folklore and myth',
  'Speculative / Afrofuturism',
  'Adventure',
  'Mystery',
  'Coming of age',
  'Humour',
  'Drama',
  'Other',
];

// ---- step: story details ------------------------------------------------------

export function MetaForm({
  submissionId,
  defaults,
  competitionThemes,
}: {
  submissionId: string;
  defaults: {
    title: string;
    synopsis: string;
    language: string;
    genre: string | null;
    themes: string[];
    culturalContext: string;
  };
  competitionThemes: string[];
}) {
  const [state, action] = useActionState(saveMetaAction, IDLE);

  return (
    <form action={action} className="space-y-5">
      <FormMessage state={state} />
      <input type="hidden" name="submissionId" value={submissionId} />

      <Field label="Story title" htmlFor="title" required error={state.errors?.title}>
        <Input id="title" name="title" required maxLength={180} defaultValue={defaults.title} />
      </Field>

      <Field
        label="Synopsis"
        htmlFor="synopsis"
        required
        hint="A short summary for the judges: what happens, and why it matters."
        error={state.errors?.synopsis}
      >
        <CountedTextarea
          id="synopsis"
          name="synopsis"
          required
          min={40}
          max={1500}
          rows={5}
          defaultValue={defaults.synopsis}
        />
      </Field>

      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Language" htmlFor="language" required>
          <Select id="language" name="language" defaultValue={defaults.language || 'English'}>
            {LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Genre" htmlFor="genre">
          <Select id="genre" name="genre" defaultValue={defaults.genre ?? ''}>
            <option value="">Choose a genre</option>
            {GENRES.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      {competitionThemes.length > 0 && (
        <fieldset>
          <legend className="text-sm font-medium text-forest-900">Themes</legend>
          <p className="mt-1 text-[13px] text-muted">
            Choose up to six. These help the archive stay findable years from now.
          </p>
          {/* Full-width, taller rows on phones so the right theme gets ticked. */}
          <div className="mt-2 grid sm:mt-3 sm:grid-cols-2 sm:gap-2">
            {competitionThemes.map((theme) => (
              <Checkbox
                className="py-2 sm:py-0"
                key={theme}
                name="themes"
                value={theme}
                label={theme}
                defaultChecked={defaults.themes.includes(theme)}
              />
            ))}
          </div>
        </fieldset>
      )}

      <Field
        label="Cultural context"
        htmlFor="culturalContext"
        hint="Optional. The tradition, place, language or history a reader should know about. This is preserved with the story."
      >
        <CountedTextarea
          id="culturalContext"
          name="culturalContext"
          max={1000}
          rows={4}
          defaultValue={defaults.culturalContext}
        />
      </Field>

      <SubmitButton pendingLabel="Saving…">Save story details</SubmitButton>
    </form>
  );
}

// ---- step: manuscript --------------------------------------------------------------

export function ManuscriptForm({
  submissionId,
  currentName,
  wordMin,
  wordMax,
}: {
  submissionId: string;
  currentName: string | null;
  wordMin: number;
  wordMax: number;
}) {
  const [state, action] = useActionState(uploadManuscriptAction, IDLE);

  return (
    <form action={action} className="space-y-4">
      {state.message && <Alert tone={state.ok ? 'success' : 'error'}>{state.message}</Alert>}
      <input type="hidden" name="submissionId" value={submissionId} />

      <p className="text-sm text-muted">
        Word (.docx), PDF, RTF or plain text, up to 4 MB. This competition accepts{' '}
        <strong className="text-forest-900">{wordRange(wordMin, wordMax)}</strong>
        , which we check from your file.
      </p>

      <FileField
        name="manuscript"
        accept={MANUSCRIPT_ACCEPT}
        maxBytes={MANUSCRIPT_LIMIT}
        currentName={currentName}
        required={!currentName}
        label="Choose manuscript"
      />

      <SubmitButton pendingLabel="Uploading…">
        {currentName ? 'Replace manuscript' : 'Upload manuscript'}
      </SubmitButton>

      {currentName && (
        <p className="text-[13px] text-muted">
          Replacing the file before you submit is fine. After submission, the original is kept
          permanently and any changes become new versions.
        </p>
      )}
    </form>
  );
}

// ---- step: a young writer's reference ----------------------------------------------------------

export function ConsentForm({
  submissionId,
  consentStatus,
  guardian,
  sent = false,
}: {
  submissionId: string;
  consentStatus: string | null;
  guardian: Reference;
  /** The entry has been sent in, so all that is left is the reference's answer. */
  sent?: boolean;
}) {
  const [state, action] = useActionState(requestConsentAction, IDLE);

  if (consentStatus === 'granted') {
    return (
      <Alert tone="success" title="Approved">
        {guardian.name} has approved this entry.
      </Alert>
    );
  }

  const pending = consentStatus === 'pending';
  // A refused request keeps what was typed. Otherwise the fields show who was
  // last asked; the key remounts them when either changes.
  const typed = state.data?.typed as Record<'guardianName' | 'guardianEmail' | 'guardianPhone' | 'relationship', string> | undefined;
  const form = (
    <form key={JSON.stringify(typed ?? [guardian.name, guardian.email, guardian.phone, consentStatus])} action={action} className="space-y-5">
      <input type="hidden" name="submissionId" value={submissionId} />

      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          label="Their full name"
          htmlFor="guardianName"
          required
          error={state.errors?.guardianName}
          hint="Your parent or guardian."
        >
          <Input
            id="guardianName"
            name="guardianName"
            required
            maxLength={120}
            defaultValue={typed?.guardianName ?? guardian.name ?? ''}
          />
        </Field>
        <Field label="They are your" htmlFor="relationship" required error={state.errors?.relationship}>
          <Input
            id="relationship"
            name="relationship"
            required
            placeholder="Mother, father, guardian…"
            maxLength={60}
            defaultValue={typed?.relationship ?? guardian.relationship ?? ''}
          />
        </Field>
      </div>

      <p className="text-sm font-medium text-forest-900">Give a phone number, an email address, or both.</p>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          label="Their phone number"
          htmlFor="guardianPhone"
          error={state.errors?.guardianPhone}
          hint="We call them. Include the country code, such as +263."
        >
          <Input
            id="guardianPhone"
            name="guardianPhone"
            type="tel"
            maxLength={40}
            defaultValue={typed?.guardianPhone ?? guardian.phone ?? ''}
          />
        </Field>
        <Field
          label="Their email address"
          htmlFor="guardianEmail"
          error={state.errors?.guardianEmail}
          hint="We send them a link to approve."
        >
          <Input
            id="guardianEmail"
            name="guardianEmail"
            type="email"
            defaultValue={typed?.guardianEmail ?? guardian.email ?? ''}
          />
        </Field>
      </div>

      <SubmitButton pendingLabel="Saving…" variant={pending ? 'outline' : 'primary'}>
        {pending ? (guardian.email ? 'Save and email them again' : 'Save changes') : 'Save my reference'}
      </SubmitButton>
    </form>
  );

  return (
    <div className="space-y-4">
      {consentStatus === 'revoked' && (
        <Alert tone="error" title="Your reference did not approve this entry">
          Talk to them first. Then save their details again, or choose someone else.
        </Alert>
      )}
      {pending && (
        <Alert tone="info" title={`Your reference: ${guardian.name}`}>
          {referenceContact(guardian)}{' '}
          {sent
            ? `Their answer will show here.${guardian.email ? ' Ask them to check their inbox and spam folder.' : ''}`
            : 'You do not have to wait: carry on and submit your story below.'}
        </Alert>
      )}
      <FormMessage state={state} />

      {pending ? (
        <details className="rounded-lg border border-line px-4 py-3" open={state.ok === false}>
          <summary className="cursor-pointer text-sm font-medium text-forest-900">
            Change my reference{guardian.email ? ', or email them again' : ''}
          </summary>
          <div className="mt-4">{form}</div>
        </details>
      ) : (
        form
      )}
    </div>
  );
}

// ---- step: declarations and submit ---------------------------------------------------------

export function SubmitForm({
  submissionId,
  blockers,
  rulesVersion,
  competitionSlug,
  collectionNote,
  waitingForGuardian = false,
}: {
  submissionId: string;
  blockers: string[];
  rulesVersion: string;
  competitionSlug: string;
  /** Which Perspectives collection submitting now leads to, for a year-round competition. */
  collectionNote?: string | null;
  /** The reference has been given and has not answered; the entry can still be sent in. */
  waitingForGuardian?: boolean;
}) {
  const [state, action] = useActionState(submitAction, IDLE);
  const blocked = blockers.length > 0;

  return (
    <form action={action} className="space-y-5">
      <FormMessage state={state} />
      <input type="hidden" name="submissionId" value={submissionId} />

      {blocked && (
        <Alert tone="warning" title="Not quite ready">
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="space-y-3.5">
        <Checkbox
          name="original"
          required
          label="This story is my own original work."
          hint="Written by me, not copied, and not generated by someone or something else."
        />
        <Checkbox name="ownsCopyright" required label="I own the copyright in this story." />
        <Checkbox
          name="permissions"
          required
          label="I have permission for anything in the story that is not mine."
          hint="Quotations, real people’s words, images or material from other sources."
        />
        <Checkbox
          name="acceptsRules"
          required
          label={
            <>
              I have read and accept the competition rules{' '}
              <Badge tone="gold">{rulesVersion}</Badge> and the{' '}
              <a href="/policies/submissions" target="_blank" className="text-gold-700 underline">
                submission policy
              </a>
              .
            </>
          }
          hint={`The version you accept is recorded with your entry. Full rules are on the ${competitionSlug} programme page.`}
        />
      </div>

      <div className="rounded-lg bg-parchment px-4 py-3 text-[13px] leading-relaxed text-muted">
        Once submitted, your entry is locked and given a permanent reference number. You will get a
        receipt by email. You keep copyright in your story.
        {collectionNote && <span className="mt-1.5 block font-medium text-forest-900">{collectionNote}.</span>}
        {waitingForGuardian && (
          <span className="mt-1.5 block font-medium text-forest-900">
            You can submit now. Judges will only see your story once your reference approves it.
          </span>
        )}
      </div>

      <SubmitButton size="lg" variant="gold" disabled={blocked} pendingLabel="Submitting…">
        Submit my entry
      </SubmitButton>
    </form>
  );
}
