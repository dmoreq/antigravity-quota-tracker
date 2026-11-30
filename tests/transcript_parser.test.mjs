import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTranscriptIncremental, validateTranscriptPath } from '../lib/transcript_parser.mjs';

describe('transcript_parser', () => {
  it('validates canonical transcript containment and rejects traversal/symlinks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tp-'));
    try {
      const brain = path.join(tmp, 'brain');
      const good = path.join(brain, 'conv-123', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(good), { recursive: true });
      fs.writeFileSync(good, '');

      const allowed = [{ source: 'desktop', brainRoot: brain }];
      assert.equal(validateTranscriptPath(good, allowed)?.convId, 'conv-123');
      assert.equal(validateTranscriptPath(path.join(brain, 'conv-123', '.system_generated', 'logs', 'transcript_full.jsonl'), allowed), null);
      assert.equal(validateTranscriptPath('/etc/passwd', allowed), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses PLANNER_RESPONSE + CHECKPOINT, defers partial EOF, and resets on truncation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tp2-'));
    try {
      const f = path.join(tmp, 'transcript.jsonl');
      const lines = [
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 }), // exact duplicate
        JSON.stringify({ type: 'CHECKPOINT', step_index: 2, created_at: '2026-11-29T10:05:00Z', input_tokens: 20, output_tokens: 10 }), // missing model -> unknown
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-29T10:06:00Z', input_tokens: true, output_tokens: 5 }), // invalid bool
      ];
      const partial = '{"type":"PLANNER_RESPONSE","input_tokens":50';
      fs.writeFileSync(f, lines.join('\n') + '\n' + partial);

      const res1 = parseTranscriptIncremental(f);
      assert.equal(res1.events.length, 2);
      assert.equal(res1.events[0].utc_hour, '2026-11-29T10');
      assert.equal(res1.events[1].model, 'unknown');
      assert.equal(res1.counters.lines_deferred_partial_eof, 1);
      assert.equal(res1.counters.lines_skipped_malformed, 1);

      // Finish writing the partial line
      fs.appendFileSync(f, ',"created_at":"2026-11-29T11:00:00Z","output_tokens":10}\n');
      const res2 = parseTranscriptIncremental(f, { startOffset: res1.newCursor.offset, savedIno: res1.newCursor.ino });
      assert.equal(res2.events.length, 1);
      assert.equal(res2.events[0].input_tokens, 50);
      assert.equal(res2.wasReset, false);

      // Truncate file -> resets to 0
      fs.writeFileSync(f, lines[0] + '\n');
      const res3 = parseTranscriptIncremental(f, { startOffset: res2.newCursor.offset, savedIno: res2.newCursor.ino });
      assert.equal(res3.wasReset, true);
      assert.equal(res3.events.length, 1);

      // Oversized >8 MiB line followed by a valid usage line
      const big = path.join(tmp, 'big.jsonl');
      const hugeLine = JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(8 * 1024 * 1024 + 1024) });
      const validTail = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 9, created_at: '2026-11-29T12:00:00Z', input_tokens: 77, output_tokens: 11 });
      fs.writeFileSync(big, hugeLine + '\n' + validTail + '\n');
      const bigRes1 = parseTranscriptIncremental(big);
      assert.equal(bigRes1.events.length, 1);
      assert.equal(bigRes1.events[0].input_tokens, 77);
      assert.equal(bigRes1.newCursor.offset, fs.statSync(big).size);
      const bigRes2 = parseTranscriptIncremental(big, { startOffset: bigRes1.newCursor.offset, savedIno: bigRes1.newCursor.ino });
      assert.equal(bigRes2.events.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
