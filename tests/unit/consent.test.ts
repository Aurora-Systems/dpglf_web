import { describe, expect, it } from 'vitest';
import {
  CONSENT_GATED_STATUSES,
  CONSENT_WAITING_STATUSES,
  MINOR_BANDS,
  consentOutstanding,
  consentOutstandingSql,
  isAdultBand,
  needsGuardianConsent,
  referenceContact,
} from '@/lib/consent';
import { hmacToken } from '@/lib/crypto';
import { SUBMISSION_STATUSES } from '@/lib/workflow';

const minor = { requires_guardian_consent: true, age_band: '13_15' };

describe('guardian consent', () => {
  it('is needed only from minors, and only where the programme asks for it', () => {
    for (const age_band of MINOR_BANDS) expect(needsGuardianConsent({ ...minor, age_band })).toBe(true);
    for (const age_band of ['18_24', '25_plus', null]) expect(needsGuardianConsent({ ...minor, age_band })).toBe(false);
    expect(needsGuardianConsent({ ...minor, requires_guardian_consent: false })).toBe(false);
  });

  it('is outstanding until it is granted', () => {
    for (const consent_status of [null, 'pending', 'revoked']) {
      expect(consentOutstanding({ ...minor, consent_status })).toBe(true);
    }
    expect(consentOutstanding({ ...minor, consent_status: 'granted' })).toBe(false);
    expect(consentOutstanding({ ...minor, age_band: '25_plus', consent_status: null })).toBe(false);
  });

  it('holds an entry at the eligibility check and nowhere earlier', () => {
    const free = SUBMISSION_STATUSES.filter((s) => !CONSENT_GATED_STATUSES.includes(s));
    expect(free).toEqual(['DRAFT', 'SUBMITTED', 'ELIGIBILITY_REVIEW', 'INELIGIBLE', 'NOT_SELECTED', 'WITHDRAWN']);
  });

  it('lets a guardian be asked at every live stage, so a held entry is never stuck', () => {
    for (const s of ['SUBMITTED', 'ELIGIBILITY_REVIEW', 'EDITORIAL']) expect(CONSENT_WAITING_STATUSES).toContain(s);
    for (const s of ['DRAFT', 'INELIGIBLE', 'WITHDRAWN', 'PUBLISHED']) expect(CONSENT_WAITING_STATUSES).not.toContain(s);
  });

  it('gives no guardian a say over a known adult', () => {
    for (const band of ['18_24', '25_plus']) expect(isAdultBand(band)).toBe(true);
    for (const band of [...MINOR_BANDS, null, '']) expect(isAdultBand(band)).toBe(false);
  });

  it('names every minor band in the SQL form', () => {
    const sql = consentOutstandingSql('s.id');
    for (const band of MINOR_BANDS) expect(sql).toContain(`'${band}'`);
    expect(sql).toContain('co_s.id = s.id');
  });
});

describe('how a reference is contacted', () => {
  it('says only what will happen', () => {
    expect(referenceContact({ email: 'a@b.co', phone: null })).toBe('We are emailing a@b.co.');
    expect(referenceContact({ email: null, phone: '+263 77 000 0000' })).toBe('We will call +263 77 000 0000.');
    expect(referenceContact({ email: 'a@b.co', phone: '077' })).toBe('We are emailing a@b.co and may also call 077.');
  });
});

describe('repeatable link tokens', () => {
  const secret = new TextEncoder().encode('a-secret');

  it('are the same for one request and different for another', async () => {
    const a = await hmacToken(secret, 'guardian-consent:1');
    expect(await hmacToken(secret, 'guardian-consent:1')).toBe(a);
    expect(await hmacToken(secret, 'guardian-consent:2')).not.toBe(a);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('cannot be produced without the secret', async () => {
    const a = await hmacToken(secret, 'guardian-consent:1');
    expect(await hmacToken(new TextEncoder().encode('another'), 'guardian-consent:1')).not.toBe(a);
  });
});
