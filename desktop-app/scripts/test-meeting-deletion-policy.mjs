import assert from 'node:assert/strict';
import test from 'node:test';
import { decideMeetingDeletionAfterResponse } from '../src/meetingDeletionPolicy.ts';

const attempts = ['first', 'user-retry', 'recovery'];
const cases = [
  ['response lost', undefined, ['delete-record-offline', 'delete-record-offline', 'wait']],
  ['engine deleted the output', 200, ['delete-record', 'delete-record', 'delete-record']],
  ['engine confirmed deletion with no body', 204, ['delete-record', 'delete-record', 'delete-record']],
  ['output already absent', 404, ['delete-record', 'delete-record', 'delete-record']],
  ['session expired', 401, ['wait', 'wait', 'wait']],
  ['authorization needed', 403, ['wait', 'wait', 'wait']],
  ['analysis still active', 409, ['keep-record', 'keep-intent', 'keep-intent']],
  ['engine could not complete deletion', 500, ['keep-intent', 'keep-intent', 'keep-intent']],
  ['engine temporarily unavailable', 503, ['keep-intent', 'keep-intent', 'keep-intent']],
  ['invalid request', 422, ['keep-record', 'keep-intent', 'keep-intent']],
];

for (const [label, status, outcomes] of cases) {
  for (const [index, attempt] of attempts.entries()) {
    test(`${attempt}: ${label}`, () => {
      assert.equal(decideMeetingDeletionAfterResponse(status, attempt), outcomes[index]);
    });
  }
}
