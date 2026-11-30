import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSnapshot,
  parseLsofForLoopbackPort,
  parsePsOutputForLs,
  validateEmail,
  validateLoopbackAddress,
} from '../lib/ls_client.mjs';

describe('ls_client', () => {
  it('validates loopback addresses strictly', () => {
    assert.deepEqual(validateLoopbackAddress('127.0.0.1:41234'), { host: '127.0.0.1', port: 41234 });
    assert.deepEqual(validateLoopbackAddress('localhost:8080'), { host: 'localhost', port: 8080 });
    assert.deepEqual(validateLoopbackAddress('[::1]:9000'), { host: '::1', port: 9000 });
    assert.equal(validateLoopbackAddress('192.168.1.5:8080'), null);
    assert.equal(validateLoopbackAddress('evil.com:443'), null);
    assert.equal(validateLoopbackAddress('127.0.0.1:99999'), null);
  });

  it('parses ps and loopback-only lsof output', () => {
    const psOut = '12345 /Applications/Antigravity.app/language_server --csrf_token=tok123\n';
    assert.deepEqual(parsePsOutputForLs(psOut), [{ pid: 12345, csrf: 'tok123' }]);
    assert.equal(parseLsofForLoopbackPort('node 123 user 10u IPv4 0t0 TCP 0.0.0.0:9999 (LISTEN)\n'), null);
    assert.equal(parseLsofForLoopbackPort('ls 123 user 10u IPv4 0t0 TCP 127.0.0.1:51234 (LISTEN)\n'), 51234);
  });

  it('validates email and extracts snapshot including remaining.case format', () => {
    assert.equal(validateEmail('user@example.com'), 'user@example.com');
    assert.equal(validateEmail('bad\x1b[31m@x'), null);

    const status = { userStatus: { email: 'dev@antigravity.io', userTier: { name: 'Pro' } } };
    const summary = {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'gemini_5h', window: '5h', remaining: { case: 'remainingFraction', value: 0.75 }, resetTime: '2026-11-30T00:00:00Z' }],
          },
          {
            displayName: 'Claude Models',
            buckets: [{ bucketId: 'claude_3p_5h', window: '5h', remainingFraction: 0.4, resetTime: '2026-11-30T01:00:00Z' }],
          },
        ],
      },
    };
    const snap = extractSnapshot(status, summary);
    assert.equal(snap.email, 'dev@antigravity.io');
    assert.equal(snap.pools.gemini_5h.remaining_fraction, 0.75);
    assert.equal(snap.pools.claude_5h.remaining_fraction, 0.4);
  });
});
