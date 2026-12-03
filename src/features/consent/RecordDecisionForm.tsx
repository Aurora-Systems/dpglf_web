'use client';

import { useActionState } from 'react';
import { FormMessage, SubmitButton } from '@/components/client';
import { Field, Select, Textarea } from '@/components/form';
import { IDLE } from '@/lib/actions';
import { CONSENT_POINTS } from '@/lib/consent';
import { recordDecisionAction } from './actions';

const METHODS = [
  ['phone', 'Phone call'],
  ['staff_email', 'Email'],
  ['in_person', 'In person'],
] as const;

const WITHDRAWS = 'This withdraws the entry from the competition. Are you sure?';
const DECLINE_WARNING: Record<string, string> = {
  PUBLISHED: 'The story is published and stays up until you take it down. Record this answer?',
  WITHDRAWN: 'The entry is already withdrawn. Record this answer?',
};

/** Staff record what a young writer's reference told them. */
export function RecordDecisionForm({
  submissionId,
  consentId,
  status,
  entryStatus,
  contact,
}: {
  submissionId: string;
  consentId: string;
  status: string;
  entryStatus: string;
  contact: { name: string; email: string; phone: string };
}) {
  const [state, action] = useActionState(recordDecisionAction, IDLE);
  const typed = state.data?.typed as { method: string; note: string } | undefined;

  return (
    <form key={JSON.stringify(typed ?? status)} action={action} className="space-y-3">
      <FormMessage state={state} />
      <input type="hidden" name="submissionId" value={submissionId} />
      <input type="hidden" name="consentId" value={consentId} />
      <input type="hidden" name="shownStatus" value={status} />
      <input type="hidden" name="contactName" value={contact.name} />
      <input type="hidden" name="contactEmail" value={contact.email} />
      <input type="hidden" name="contactPhone" value={contact.phone} />
      <Field label="How did you reach them?" htmlFor="consentMethod" required>
        <Select
          id="consentMethod"
          name="method"
          required
          defaultValue={typed?.method || (contact.phone ? 'phone' : 'staff_email')}
        >
          {METHODS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label="What did they say?"
        htmlFor="consentNote"
        required
        hint="Who you spoke to, when, and their answer. Kept as the record."
        error={state.errors?.note}
      >
        <Textarea id="consentNote" name="note" required rows={3} maxLength={1000} defaultValue={typed?.note} />
      </Field>
      {status !== 'granted' && (
        <div className="rounded-lg border border-line bg-parchment px-4 py-3 text-[13px] leading-relaxed">
          <p className="font-semibold text-forest-900">Read these to them before they approve</p>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-muted">
            {CONSENT_POINTS.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {status !== 'granted' && (
          <SubmitButton name="decision" value="grant" pendingLabel="Recording…">
            They approve
          </SubmitButton>
        )}
        {status !== 'revoked' && (
          <SubmitButton
            name="decision"
            value="decline"
            variant="outline"
            pendingLabel="Recording…"
            onClick={(e) => {
              if (!window.confirm(DECLINE_WARNING[entryStatus] ?? WITHDRAWS)) e.preventDefault();
            }}
          >
            {status === 'granted' ? 'They withdraw approval' : 'They do not approve'}
          </SubmitButton>
        )}
      </div>
    </form>
  );
}
