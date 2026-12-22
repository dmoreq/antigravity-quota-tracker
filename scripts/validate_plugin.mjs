#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
]);

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readJson(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) {
    fail(`Missing required file: ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    fail(`Invalid JSON in ${relPath}: ${err.message}`);
    return null;
  }
}

// 1. Validate plugin.json
const plugin = readJson('plugin.json');
if (plugin) {
  for (const key of Object.keys(plugin)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) fail(`Unknown top-level key in plugin.json: ${key}`);
  }
  for (const req of ['name', 'displayName', 'description', 'version', 'logo']) {
    if (typeof plugin[req] !== 'string' || !plugin[req].trim()) {
      fail(`plugin.json missing required string field: ${req}`);
    }
  }
  if (plugin.logo && !fs.existsSync(path.join(REPO_ROOT, plugin.logo))) {
    fail(`plugin.json logo not found: ${plugin.logo}`);
  }
  if (plugin.suggestedPrompts !== undefined) {
    if (!Array.isArray(plugin.suggestedPrompts) || plugin.suggestedPrompts.some((s) => typeof s !== 'string' || !s.trim())) {
      fail('plugin.json suggestedPrompts must be an array of non-empty strings');
    }
  }
}

// 2. Validate skills/*/SKILL.md frontmatter name matches directory
const skillsDir = path.join(REPO_ROOT, 'skills');
if (fs.existsSync(skillsDir)) {
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const skillMd = path.join(skillsDir, ent.name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) {
      fail(`Skill directory missing SKILL.md: skills/${ent.name}`);
      continue;
    }
    const text = fs.readFileSync(skillMd, 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) {
      fail(`SKILL.md missing YAML frontmatter: skills/${ent.name}/SKILL.md`);
      continue;
    }
    const nameMatch = /^name:\s*([^\r\n]+)$/m.exec(fm[1]);
    if (!nameMatch || nameMatch[1].trim() !== ent.name) {
      fail(`SKILL.md frontmatter name must match folder "${ent.name}"`);
    }
  }
}

// 3. Validate hooks.json and referenced scripts
const hooks = readJson('hooks.json');
if (hooks) {
  for (const [hookName, cfg] of Object.entries(hooks)) {
    if (!cfg || typeof cfg !== 'object') {
      fail(`Invalid hook entry: ${hookName}`);
      continue;
    }
    for (const [eventName, list] of Object.entries(cfg)) {
      if (eventName === 'enabled') continue;
      if (!Array.isArray(list)) {
        fail(`Hook event ${hookName}.${eventName} must be an array`);
        continue;
      }
      for (const item of list) {
        const cmd = String(item?.command || '');
        if (!cmd) {
          fail(`Hook ${hookName}.${eventName} missing command`);
          continue;
        }
        if (cmd.includes('${PLUGIN_ROOT}')) {
          fail(`Hook ${hookName}.${eventName} must not use \${PLUGIN_ROOT}`);
        }
        for (const ref of cmd.match(/(?:bin|hooks)\/[A-Za-z0-9._-]+/g) || []) {
          if (!fs.existsSync(path.join(REPO_ROOT, ref))) {
            fail(`Hook ${hookName}.${eventName} references missing file: ${ref}`);
          }
        }
      }
    }
  }
}

// 4. Validate sidecar.json and zip parity
const sidecar = readJson('sidecars/quota-ui/sidecar.json');
if (sidecar) {
  if (!sidecar.command || !Array.isArray(sidecar.args)) {
    fail('sidecar.json must define command and args[]');
  }
}

try {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build_sidecar_zip.mjs'), '--check'], { stdio: 'pipe' });
} catch (err) {
  fail(`Sidecar zip check failed: ${String(err.stderr || err.message).trim()}`);
}

if (errors.length > 0) {
  for (const e of errors) process.stderr.write(`[validate] ERROR: ${e}\n`);
  process.exit(1);
}
process.stdout.write('[validate] OK: plugin.json, skills, hooks.json, sidecar.json, and zip parity passed.\n');
