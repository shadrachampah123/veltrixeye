/**
 * Batch A — legal consent capture and the data-rights card, web side.
 *
 * Rendered-markup checks for the consent control (associations, required
 * state, links, version identifiers, draft status) and for the version label
 * on the legal pages; source-contract checks for the registration gate and the
 * Settings card (two-step confirmation, nothing claimed as done, no
 * caller-supplied identifiers).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';

import { LegalConsentField, LEGAL_CONSENT_INPUT_ID, legalDocumentHref } from '../components/legal-consent';
import { LegalPageView, legalVersionLabelFor } from '../components/legal';
import { DataRequestsPanel } from '../components/data-requests-panel';
import { LEGAL_COPY_STATUS, LEGAL_NAV, PRIVACY_COPY, RISK_COPY, TERMS_COPY } from '../lib/legal-copy';

const webRoot = new URL('..', import.meta.url).pathname;
const src = (rel: string) => readFileSync(`${webRoot}${rel}`, 'utf8');
const render = (component: React.ComponentType<never>, props?: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(component as React.ComponentType<Record<string, unknown>>, props ?? {}));
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"');

/* -------------------------------------------------------------------------- */
/* The consent control                                                        */
/* -------------------------------------------------------------------------- */

test('the consent checkbox is a required, labelled input associated with its hint', () => {
  const html = render(LegalConsentField, { checked: false, onChange: () => undefined });
  assert.match(html, /<input[^>]*type="checkbox"/);
  assert.match(html, /<input[^>]*aria-required="true"/, 'announced as required');
  assert.match(html, /<input[^>]*aria-describedby="legal-consent-hint"/, 'the hint is what describes it');
  assert.match(html, /<label[^>]*for="legal-consent"/, 'a real <label for>, not a wrapping div');
  assert.ok(html.includes(`id="${LEGAL_CONSENT_INPUT_ID}"`));
  assert.doesNotMatch(html, /aria-invalid/, 'no error state when there is no error');
  assert.doesNotMatch(html, /role="alert"/, 'no live-region noise while untouched');
});

test('an error is associated with the input, marked invalid and announced', () => {
  const html = render(LegalConsentField, { checked: false, onChange: () => undefined, error: 'Please accept the Terms of Use and Privacy Notice to create an account.' });
  assert.match(html, /<input[^>]*aria-invalid="true"/);
  assert.match(html, /<input[^>]*aria-describedby="legal-consent-error"/, 'the error replaces the hint as the description');
  assert.match(html, /<p[^>]*id="legal-consent-error"[^>]*role="alert"/);
  assert.ok(decode(html).includes('Please accept the Terms of Use and Privacy Notice to create an account.'));
});

test('the label names both documents and links to the pages the legal site renders, in a new tab without opener', () => {
  const html = decode(render(LegalConsentField, { checked: true, onChange: () => undefined }));
  assert.ok(html.includes('Terms of Use') && html.includes('Privacy Notice'), 'both documents are named');
  assert.match(html, /I have read and agree to the/);
  const hrefs = [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>/g)].map((m) => m[1]!);
  assert.deepEqual(hrefs, ['/legal/terms', '/legal/privacy']);
  for (const doc of ['terms', 'privacy'] as const) {
    assert.equal(legalDocumentHref(doc), LEGAL_NAV.find((n) => n.href === `/legal/${doc}`)?.href, 'the href is the copy module’s');
  }
  for (const anchor of html.matchAll(/<a[^>]*>/g)) {
    assert.ok(anchor[0].includes('target="_blank"'), anchor[0]);
    assert.ok(anchor[0].includes('rel="noopener noreferrer"'), 'no window.opener to the legal pages');
  }
  assert.match(html, /<input[^>]*checked=""/, 'the controlled checked state renders');
});

test('the hint shows the EXACT version identifiers that will be recorded, and says they are pending review while the documents are drafts', () => {
  const html = decode(render(LegalConsentField, { checked: false, onChange: () => undefined }));
  assert.ok(html.includes(LEGAL_DOCUMENT_VERSIONS.terms), 'terms version shown');
  assert.ok(html.includes(LEGAL_DOCUMENT_VERSIONS.privacy), 'privacy version shown');
  assert.match(html, /Required to create an account\./);
  if (!LEGAL_COPY_STATUS.approved) {
    assert.match(html, /pending legal review/);
    assert.doesNotMatch(html, /\bapproved\b/i, 'a draft is never presented as approved');
  }
  if (LEGAL_DOCUMENT_VERSIONS.terms.startsWith('DRAFT-')) {
    assert.doesNotMatch(html, /final|effective date/i, 'no finality language next to a placeholder identifier');
  }
});

/* -------------------------------------------------------------------------- */
/* The legal pages carry the version the person is accepting                  */
/* -------------------------------------------------------------------------- */

test('Terms and Privacy pages render the recorded version identifier; risk and cookies pages do not', () => {
  assert.equal(legalVersionLabelFor('/legal/terms'), LEGAL_DOCUMENT_VERSIONS.terms);
  assert.equal(legalVersionLabelFor('/legal/privacy'), LEGAL_DOCUMENT_VERSIONS.privacy);
  assert.equal(legalVersionLabelFor('/legal/risk'), null);
  assert.equal(legalVersionLabelFor('/legal/cookies'), null);

  for (const page of [TERMS_COPY, PRIVACY_COPY]) {
    const html = render(LegalPageView, { page });
    assert.ok(html.includes(`data-legal-version="${LEGAL_DOCUMENT_VERSIONS[page.href === '/legal/terms' ? 'terms' : 'privacy']}"`), `${page.href} carries its version`);
    assert.match(html, /Version <span/, 'a human-readable "Version …" line');
  }
  const risk = render(LegalPageView, { page: RISK_COPY });
  assert.doesNotMatch(risk, /data-legal-version=/, 'the risk disclosure is not a consent document');
});

test('the version line on a draft never reads as approval, and the draft banner stays', () => {
  const html = decode(render(LegalPageView, { page: TERMS_COPY }));
  assert.match(html, /data-legal-status="draft"/, 'the draft banner is untouched');
  if (LEGAL_DOCUMENT_VERSIONS.terms.startsWith('DRAFT-')) {
    assert.match(html, /placeholder identifier for the draft text/);
  }
  assert.equal(LEGAL_COPY_STATUS.approved, false, 'this batch does not mark the documents approved');
});

/* -------------------------------------------------------------------------- */
/* Registration gate (source contract: the page is a client component)        */
/* -------------------------------------------------------------------------- */

test('the register page gates submit on the checkbox, before any network call, and focuses the box', () => {
  const page = src('app/register/page.tsx');
  assert.ok(page.includes('LegalConsentField'), 'the page renders the shared consent control');
  const gate = page.indexOf('if (!acceptedLegal)');
  const call = page.indexOf('api.register(');
  assert.ok(gate > 0 && call > gate, 'the consent check precedes the registration call');
  const gateBlock = page.slice(gate, page.indexOf('setBusy(true)', gate));
  assert.match(gateBlock, /return;/, 'the submit stops there');
  assert.match(gateBlock, /consentRef\.current\?\.focus\(\)/, 'focus moves to the checkbox');
  assert.match(gateBlock, /setFieldErrors\(\{ legal:/, 'the message is attached to the consent control');
  assert.match(page, /<LegalConsentField[\s\S]*?error=\{fieldErrors\.legal\}/, 'the checkbox shows that message');
  assert.match(page, /<LegalConsentField[\s\S]*?inputRef=\{consentRef\}/);
});

test('the register page never hand-writes a version identifier; the client attaches the current ones', () => {
  const page = src('app/register/page.tsx');
  assert.doesNotMatch(page, /acceptedLegalVersions\s*:/, 'no caller-supplied versions on the page');
  const api = src('lib/api.ts');
  assert.match(api, /acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS/, 'lib/api.ts attaches the current versions');
  assert.match(api, /Omit<RegisterInput, 'acceptedLegalVersions'>/, 'and callers cannot override them');
});

test('a server-side consent error is reported on the checkbox, not as an orphan field error', () => {
  const page = src('app/register/page.tsx');
  assert.match(page, /k\.startsWith\('acceptedLegalVersions'\)/);
  const branch = page.slice(page.indexOf("k.startsWith('acceptedLegalVersions')"));
  assert.match(branch.slice(0, 400), /setFieldErrors\(\{ legal: message \}\)/);
  assert.match(branch.slice(0, 400), /consentRef\.current\?\.focus\(\)/);
  // The specific message must survive: no unconditional overwrite after the branch.
  const elseBlock = branch.indexOf("setError('Please fix the highlighted fields.')");
  const afterElse = branch.slice(elseBlock + 10, elseBlock + 160);
  assert.doesNotMatch(afterElse, /setError\('Please fix the highlighted fields\.'\)/, 'not set twice');
});

/* -------------------------------------------------------------------------- */
/* Settings → "Your data & privacy"                                           */
/* -------------------------------------------------------------------------- */

test('Settings mounts the data-rights card as an anchored section', () => {
  const page = src('app/settings/page.tsx');
  assert.ok(page.includes("from '@/components/data-requests-panel'"));
  assert.ok(page.includes("{ id: 'privacy', label: 'Your data & privacy' }"), 'in-page navigation entry');
  assert.match(page, /<Section id="privacy"[\s\S]*?<DataRequestsPanel \/>/, 'the card sits in the section');
});

test('the card renders both request kinds with a two-step confirmation and promises nothing', () => {
  const html = decode(render(DataRequestsPanel));
  assert.match(html, /Request a copy of my data/);
  assert.match(html, /Request account deletion/);
  assert.doesNotMatch(html, /Confirm request/, 'the confirmation is NOT shown before the person asks');
  assert.match(html, /Nothing happens automatically/);
  assert.match(html, /Loading/, 'lists load after mount');
  for (const banned of ['will be deleted within', 'retention period', 'GDPR', 'CCPA', 'right to erasure', 'compliant']) {
    assert.ok(!html.includes(banned), `the card makes no legal claim ("${banned}")`);
  }
});

test('the card source: confirmation is required, deletion is never automatic, a 409 refreshes the list', () => {
  const source = src('components/data-requests-panel.tsx');
  assert.match(source, /confirming === kind && !open/, 'the confirm block is gated on an explicit first click');
  assert.match(source, /onClick=\{\(\) => void submit\(kind\)\}/, 'only the confirm button submits');
  assert.match(source, /err\.status === 409\) void load\(\)/, 'an existing open request refreshes the card');
  assert.match(source, /request\.status === 'pending' && \(/, 'only pending requests offer a withdrawal');
  assert.doesNotMatch(source, /api\.(delete|remove)[A-Za-z]*\(/, 'the card calls no deletion endpoint (there is none)');
  assert.doesNotMatch(source, /localStorage|sessionStorage/, 'no request state in browser storage');
  assert.match(source, /legalDocumentHref\(/, 'document links come from the shared helper');
  assert.doesNotMatch(source, /href="\/legal\//, 'no literal legal hrefs on the card');
});
