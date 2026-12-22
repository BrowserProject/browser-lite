// How tools/check-upstream.mjs finds the newest release among the tags of a repository.
import assert from 'node:assert/strict';
import { newestRelease } from '../../tools/releases.mjs';

const cases = [
  ['newer release', ['v1.3', 'v1.3.1', 'v1.10.0'], '1.3.1', 'any', '1.10.0'],
  ['up to date', ['v1.3.1', 'v1.3'], '1.3.1', 'any', '1.3.1'],
  ['no candidates', ['v1.6.0', 'v1.7.0-rc1', 'v1.7.0beta89'], '1.6.0', 'any', '1.6.0'],
  ['underscores', ['curl-8_23_0', 'curl-8_24_0', 'rc-8_25_0'], '8.23.0', 'any', '8.24.0'],
  ['pin with its tag name', ['v1.4.2', 'v1.4.3'], 'v1.4.2', 'any', '1.4.3'],
  [
    'other products in the repository',
    ['Sans-v2.015', 'Sans-v3.0', 'Serif-v2.015', 'Serif-v2.016'],
    'Serif-v2.015',
    'any',
    '2.016',
  ],
  ['stable versions', ['w-2.54.1', 'w-2.54.5', 'w-2.55.2'], 'w-2.54.1', 'even', '2.54.5'],
  ['one branch', ['openssl-3.5.9', 'openssl-3.5.10', 'openssl-4.0.1'], '3.5.9', 'minor', '3.5.10'],
  ['one major version', ['v22.23.3', 'v22.24.0', 'v24.1.0'], '22.23.3', 'major', '22.24.0'],
  ['unknown pin', ['v2.0', 'v3.0'], '1.0', 'any', null],
];
for (const [name, tags, pin, track, expected] of cases)
  assert.equal(newestRelease(tags, pin, track), expected, name);
console.log(`ok   newest release of ${cases.length} repositories`);
