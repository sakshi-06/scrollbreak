// Offline tests for the validator. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSuggestion, parseAndValidate, partialMessage } from '../ai.js';

const candidates = [
  { title: 'A', url: 'https://a.example/', source: 'x' },
  { title: 'B', url: 'https://b.example/', source: 'x' },
  { title: 'C', url: 'https://c.example/', source: 'x' },
  { title: 'D', url: 'https://d.example/', source: 'x' }
];
const good = () => ({
  message: 'You have scrolled X for 15 minutes. Here is something better.',
  picks: [
    { url: 'https://a.example/', title: 'A', why: 'Because.' },
    { url: 'https://b.example/', title: 'B', why: 'Because.' },
    { url: 'https://c.example/', title: 'C', why: 'Because.' }
  ],
  offline_idea: 'Walk around the block.'
});

test('accepts a valid reply', () => {
  assert.deepEqual(validateSuggestion(good(), candidates), []);
});

test('rejects invented URLs (a schema alone cannot catch this)', () => {
  const r = good();
  r.picks[1].url = 'https://made-up.example/';
  const errs = validateSuggestion(r, candidates);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /picks\[1\]\.url .* not one of the candidate URLs/);
});

test('rejects duplicates and wrong pick count', () => {
  const r = good();
  r.picks = [r.picks[0], r.picks[0]];
  const errs = validateSuggestion(r, candidates).join('\n');
  assert.match(errs, /exactly 3 items/);
  assert.match(errs, /duplicate/);
});

test('rejects missing fields, wrong types, extra fields and long text', () => {
  const r = good();
  delete r.offline_idea;
  r.message = 'x'.repeat(400);
  r.picks[0].why = 42;
  r.extra = true;
  const errs = validateSuggestion(r, candidates).join('\n');
  assert.match(errs, /"offline_idea" must be a non-empty string/);
  assert.match(errs, /"message" is 400 chars/);
  assert.match(errs, /picks\[0\]\.why must be a non-empty string/);
  assert.match(errs, /Unexpected field "extra"/);
});

test('reports invalid JSON instead of throwing', () => {
  const r = parseAndValidate('{"message": "cut off', candidates);
  assert.equal(r.jsonOk, false);
  assert.match(r.errors[0], /not valid JSON/);
});

test('accepts JSON wrapped in ```json fences', () => {
  const r = parseAndValidate('```json\n' + JSON.stringify(good()) + '\n```', candidates);
  assert.deepEqual(r.errors, []);
});

test('partialMessage extracts the message while it is still streaming', () => {
  assert.equal(partialMessage('{"message": "You have scro'), 'You have scro');
  assert.equal(partialMessage('{"message": "Line \\"quoted\\" and \\'), 'Line "quoted" and ');
  assert.equal(partialMessage('{"pic'), '');
});
