import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runHook } from '../hooks/record_snapshot.mjs';

describe('record_snapshot hook', () => {
  it('always outputs {} and exits 0 even with empty or >64 KiB stdin and no language_server', () => {
    const stdout = execFileSync(process.execPath, ['hooks/record_snapshot.mjs'], {
      input: '',
      encoding: 'utf8',
      env: { ...process.env, ANTIGRAVITY_USAGE_DISABLED: '1' },
    });
    assert.deepEqual(JSON.parse(stdout.trim()), {});

    const oversized = JSON.stringify({ conversationId: 'x', padding: 'a'.repeat(70 * 1024) });
    const stdoutBig = execFileSync(process.execPath, ['hooks/record_snapshot.mjs'], {
      input: oversized,
      encoding: 'utf8',
      env: { ...process.env, ANTIGRAVITY_USAGE_DISABLED: '1' },
    });
    assert.deepEqual(JSON.parse(stdoutBig.trim()), {});
  });

  it('indexes active transcript delta on Stop hook and ignores traversal paths', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hk-'));
    try {
      const desktopDir = path.join(tmp, 'desktop');
      const stateDir = path.join(tmp, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const transcript = path.join(desktopDir, 'brain', 'conv-hook-1', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 400, output_tokens: 40 }) + '\n');

      const paths = {
        snapshotFile: path.join(stateDir, 'snap.json'),
        indexFile: path.join(stateDir, 'index.json'),
        backupFile: path.join(stateDir, 'index.json.bak'),
        lockFile: path.join(stateDir, 'index.lock'),
        logFile: path.join(stateDir, 'indexer.log'),
        overrideFile: path.join(stateDir, 'override.json'),
        killSwitchFile: path.join(stateDir, 'disabled'),
      };
      const env = { HOME: tmp, ANTIGRAVITY_APP_DATA_DIR: desktopDir, ANTIGRAVITY_CLI_DATA_DIR: path.join(tmp, 'cli') };

      await runHook({ paths, env, stdinPayload: { conversationId: 'conv-hook-1', transcriptPath: transcript, hookEventName: 'Stop' } });
      const idx = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'));
      assert.ok(idx.hot_conversations['desktop:conv-hook-1']);
      assert.equal(idx.diagnostics.hook.last_event, 'Stop');

      // Traversal path is rejected cleanly without crashing
      await runHook({ paths, env, stdinPayload: { conversation_id: '../evil', transcript_path: '/etc/passwd' } });

      // Child worker inherits parent project via rootConversationId
      const parentLog = path.join(desktopDir, 'brain', 'parent-1', '.system_generated', 'logs', 'transcript.jsonl');
      const childLog = path.join(desktopDir, 'brain', 'child-1', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(parentLog), { recursive: true });
      fs.mkdirSync(path.dirname(childLog), { recursive: true });
      fs.writeFileSync(parentLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 100, output_tokens: 10 }) + '\n');
      fs.writeFileSync(childLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:01:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 50, output_tokens: 5 }) + '\n');
      await runHook({ paths, env, stdinPayload: { conversationId: 'parent-1', transcriptPath: parentLog, cwd: '/tmp/my-proj', hookEventName: 'Stop' } });
      await runHook({ paths, env, stdinPayload: { conversationId: 'child-1', rootConversationId: 'parent-1', transcriptPath: childLog, hookEventName: 'Stop' } });
      const idx2 = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'));
      assert.equal(idx2.hot_conversations['desktop:child-1'].parent_conv_id, 'parent-1');
      assert.equal(idx2.hot_conversations['desktop:child-1'].project, 'my-proj');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes cleanly via bin/run-node.sh under minimal PATH', () => {
    const out = execFileSync('sh', ['bin/run-node.sh', 'hooks/record_snapshot.mjs'], {
      input: '{}',
      encoding: 'utf8',
      env: { HOME: process.env.HOME || os.homedir(), PATH: '/usr/bin:/bin', ANTIGRAVITY_USAGE_DISABLED: '1' },
    });
    assert.deepEqual(JSON.parse(out.trim()), {});
  });
});
