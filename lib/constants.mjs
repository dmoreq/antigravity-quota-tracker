import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const INDEX_SCHEMA_VERSION = 1;
export const PRODUCER_VERSION = '1.3.3';

export function getHomeDir(env = process.env) {
  return env.HOME || os.homedir();
}

export function defaultPaths(env = process.env) {
  const customDir = typeof env.ANTIGRAVITY_QUOTA_STATE_DIR === 'string' ? env.ANTIGRAVITY_QUOTA_STATE_DIR.trim() : '';
  const baseDir = customDir && path.isAbsolute(customDir) ? customDir : getHomeDir(env);
  return {
    snapshotFile: path.join(baseDir, '.antigravity_quota_snapshots.json'),
    indexFile: path.join(baseDir, '.antigravity_token_index.json'),
    backupFile: path.join(baseDir, '.antigravity_token_index.json.bak'),
    lockFile: path.join(baseDir, '.antigravity_token_index.lock'),
    logFile: path.join(baseDir, '.antigravity_token_indexer.log'),
    overrideFile: path.join(baseDir, '.antigravity_pricing_override.json'),
    killSwitchFile: path.join(baseDir, '.antigravity_usage_disabled'),
  };
}

export const KILL_SWITCH_ENV = 'ANTIGRAVITY_USAGE_DISABLED';

export function isUsageDisabled(env = process.env) {
  const val = String(env[KILL_SWITCH_ENV] || '').trim().toLowerCase();
  if (val === '1' || val === 'true' || val === 'yes') return true;
  try {
    return fs.existsSync(defaultPaths(env).killSwitchFile);
  } catch {
    return false;
  }
}
