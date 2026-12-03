'use client';

import Link from 'next/link';
import { useActionState, useState } from 'react';
import { FormMessage, SubmitButton } from '@/components/client';
import { Checkbox, Field, Input, Select } from '@/components/form';
import { Alert } from '@/components/ui';
import { IDLE } from '@/lib/actions';
import { MINOR_BANDS } from '@/lib/consent';
import { signupAction } from './actions';

const AGE_BANDS = [
  ['under_13', 'Under 13'],
  ['13_15', '13 to 15'],
  ['16_17', '16 to 17'],
  ['18_24', '18 to 24'],
  ['25_plus', '25 or older'],
] as const;

export function SignupForm() {
  const [state, action] = useActionState(signupAction, IDLE);
  const typed = (state.data?.typed ?? {}) as { name?: string; email?: string; ageBand?: string; country?: string };
  // For the guardian notice only. The field itself keeps its own value.
  const [ageBand, setAgeBand] = useState('');
  const isMinor = MINOR_BANDS.has(ageBand);

  return (
    <form action={action} className="space-y-5">
      <FormMessage state={state} />

      <Field label="Your name" htmlFor="name" required error={state.errors?.name}>
        <Input id="name" name="name" required autoComplete="name" maxLength={120} autoFocus defaultValue={typed.name} />
      </Field>

      <Field
        label="Email"
        htmlFor="email"
        required
        error={state.errors?.email}
        hint="We send your submission receipt and status updates here."
      >
        <Input id="email" name="email" type="email" required autoComplete="email" defaultValue={typed.email} />
      </Field>

      <Field
        label="Password"
        htmlFor="password"
        required
        error={state.errors?.password}
        hint="At least 10 characters."
      >
        <Input id="password" name="password" type="password" required autoComplete="new-password" minLength={10} />
      </Field>

      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          label="Age group"
          htmlFor="ageBand"
          required
          error={state.errors?.ageBand}
          hint="Programmes have age rules."
        >
          {/* No age group is pre-chosen: that turned adults who skipped it into
              minors. React resets the form after a refused sign-up, so the field
              is given its choice back as the default, or the reset would move it
              to the first age group in the list. */}
          <Select
            key={typed.ageBand ?? ''}
            id="ageBand"
            name="ageBand"
            required
            defaultValue={typed.ageBand ?? ''}
            onChange={(e) => setAgeBand(e.target.value)}
          >
            <option value="" disabled>
              Choose your age group
            </option>
            {AGE_BANDS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Country" htmlFor="country" hint="Some programmes are country-specific.">
          <Input id="country" name="country" maxLength={80} autoComplete="country-name" defaultValue={typed.country} />
        </Field>
      </div>

      {isMinor && (
        <Alert tone="info" title="You can enter. You will need a reference">
          Because you are under eighteen, we ask for a parent or guardian we can call or email to
          approve your story. You give their details when you submit, not now.
        </Alert>
      )}

      <Checkbox
        name="acceptTerms"
        required
        label={
          <>
            I accept the{' '}
            <Link href="/policies/terms" className="text-gold-700 underline" target="_blank">
              terms of use
            </Link>{' '}
            and the{' '}
            <Link href="/policies/privacy" className="text-gold-700 underline" target="_blank">
              privacy notice
            </Link>
            .
          </>
        }
      />
      {state.errors?.acceptTerms && (
        <p className="text-[13px] font-medium text-red-700">{state.errors.acceptTerms}</p>
      )}

      <SubmitButton className="w-full" size="lg" pendingLabel="Creating your account…">
        Create account
      </SubmitButton>
    </form>
  );
}
