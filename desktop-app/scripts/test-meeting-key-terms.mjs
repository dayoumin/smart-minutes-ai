import assert from 'node:assert/strict';
import test from 'node:test';
import { meetingKeyTermsError, normalizeMeetingKeyTerms } from '../src/meetingKnowledge.ts';

// Keep these cases in step with backend/test_stt_hotwords.py: both sides must agree on each term.
const normalizationCases = [
  ['pasted zero-width space', 'LMO​회의록', 'LMO회의록'],
  ['soft hyphen and joiner', 'diari­zation‍', 'diarization'],
  ['byte order mark at start', '﻿바로록', '바로록'],
  ['invisible character between spaces', 'a ​ b', 'a b'],
  ['tabs, newlines and no-break spaces', ' 회의\t\n요약 문서 ', '회의 요약 문서'],
  ['control characters', 'a\u0007b\u001cc', 'abc'],
];

for (const [name, input, expected] of normalizationCases) {
  test(`normalize: ${name}`, () => {
    assert.deepEqual(normalizeMeetingKeyTerms([input]), [expected]);
  });
}

test('normalize: a term made only of invisible characters is dropped', () => {
  assert.deepEqual(normalizeMeetingKeyTerms(['​‌', '회의']), ['회의']);
});

test('normalize: terms that differ only by invisible characters are merged', () => {
  assert.deepEqual(normalizeMeetingKeyTerms(['회의록', '회의​록']), ['회의록']);
});

test('error: private-use characters are reported as unsupported, not as a length problem', () => {
  const message = meetingKeyTermsError(normalizeMeetingKeyTerms(['회의록']));
  assert.match(message ?? '', /입력할 수 없는 문자/);
});

test('error: 40 characters pass and 41 characters fail', () => {
  assert.equal(meetingKeyTermsError(['가'.repeat(40)]), null);
  assert.match(meetingKeyTermsError(['가'.repeat(41)]) ?? '', /40자/);
});
