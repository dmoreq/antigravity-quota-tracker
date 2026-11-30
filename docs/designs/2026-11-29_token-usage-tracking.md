# Antigravity Token Usage Tracking & Statistics (`agy-quotas`)

- Author: Quy Doan (with spec-driven-design workflow)
- Status: Approved (Updated for 100% Node.js Runtime)
- Date: 2026-11-29
- Target Repository: `agy-quotas` (`quota-cache` v1.2.0 -> v1.3.0)
- Runtime Targets: `macOS / Linux (POSIX)` — **100% Node.js `>= 20` stdlib only** (CI matrix: `20`, `22`; zero Python, zero npm dependencies)

---

## Overview

This specification defines a local, read-only token usage tracking and statistics subsystem for `agy-quotas` (`quota-cache`) implemented **100% in Node.js (`>= 20` stdlib)**. It ingests plaintext Antigravity conversation transcripts (`transcript.jsonl`) from Antigravity Desktop and `agy` CLI into a bounded, incremental JSON index (`~/.antigravity_token_index.json`, mode `0600`), retaining 32 days of UTC-hourly per-conversation/model/account data for exact local-calendar windowing and automatically compacting closed records older than 32 days into UTC ISO weekly rollups (`YYYY-Www`) for all-time analytics.

The subsystem exposes unified token analytics across all three existing plugin surfaces—the Sidecar Auxiliary Pane (`Quota | Usage` tab), the Terminal CLI (`bin/quota_tracker.mjs --usage`), and the Agent Skill (`skills/quota-tracker/SKILL.md`)—alongside an optional, off-by-default offline API-equivalent USD estimator (`lib/pricing.json` + `~/.antigravity_pricing_override.json`). All processing strictly adheres to Gemini and Google Antigravity terms of service.

---

## The Problem

### Observed Problem & State of the Art

`agy-quotas` v1.2.0 queried local `127.0.0.1` `language_server` (`LS`) RPCs (`GetUserStatus`, `RetrieveUserQuotaSummary`) across a split Python + Node.js runtime to display real-time remaining quota percentages (`5h` and `weekly`) and offline replenishment ETAs stored in `~/.antigravity_quota_snapshots.json`. Users lacked visibility into:

1. Cumulative token consumption (`input_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`) across local-calendar time windows (`today`, `7d`, `30d`, `all`, `session`).
2. Prompt cache efficiency (`cache_hit_pct`) per model and over time.
3. Per-model and per-account consumption breakdowns across Antigravity Desktop and `agy` CLI sessions.
4. Optional offline API-equivalent USD valuation for workload benchmarking.

Consolidating the entire codebase onto **Node.js `>= 20`** eliminates dual-runtime drift, removes Python subprocess spawning from `sidecars/quota-ui/server.cjs`, and enables in-process serving of `/api/usage`.

Existing community tooling (such as `agy-powertools`) solves telemetry by attaching via Chrome DevTools Protocol (`CDP`, `--remote-debugging-port`), traversing React Fiber internals, reverse-engineering binary Protobuf schemas inside `conversations/*.db`, and accessing OS Keychain OAuth tokens. Those techniques introduce high maintenance fragility across Antigravity updates and cross Google/Gemini client-tampering and credential-access boundaries that `agy-quotas` explicitly prohibits.

### Empirical Host Baseline (Measured 2026-11-29)

- **Transcript corpus**: `1,457` target `transcript.jsonl` files (`314.49 MB`: `1,287` Desktop / `299.36 MB` + `170` CLI / `15.13 MB`; `1,459` total when including `2` excluded `antigravity-ide` files), plus `1,287` duplicate `transcript_full.jsonl` files that must be excluded.
- **Directory traversal**: Recursive traversal takes `8,344 ms` vs `8.4–10.1 ms` for 1-level directory scan + direct `stat` (`~990x` faster).
- **Token semantics**: Across `90,615` token-bearing lines, `input_tokens = 638,378,150`, `cache_read_tokens = 10,714,811,070` (`16.8x` input; `cache_read > input` on `95.8%` of lines), and `output_tokens = 61,587,251`. `input_tokens` is strictly **exclusive** of `cache_read_tokens`.
- **Edge records**: `241` `CHECKPOINT` lines carry `68.10M` tokens (`0.60%`); `138` duplicate `step_index` lines across `22` files represent real retries/forks (`6–9 min` apart, `22.95M` tokens); `768 / 1,459` (`52.6%`) transcripts are subagents (parallel fan-out fires `4–7` concurrent `Stop` hooks).
- **Model & pricing coverage**: `55.26%` of historical lines lack a `model` key (pre-`2026-11-18`), `44.56%` use internal codenames (`gemini-4-hydrogen-medium`, `gemini-3.8-flash-medium`, `claude-sonnet-5-5-medium`), `0.17%` match exact public API IDs, and `0%` emit `cache_creation_tokens`.

---

## Goals

1. **100% Node.js Runtime Consolidation**: Remove all Python code, tests, and CI dependencies; run Hooks, CLI, Sidecar, packaging scripts, and `node --test` suites exclusively on Node.js `>= 20` stdlib.
2. **100% Gemini & Antigravity Compliance**: Read strictly documented plaintext `transcript.jsonl` files and official `SessionStart`/`Stop` lifecycle hooks; zero `CDP`, zero binary DB/Protobuf decoding, zero Keychain/OAuth access, zero external HTTP requests, zero chat content stored.
3. **Accurate, Idempotent Token Accounting**: Report exact `input_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`, `request_count`, and `cache_hit_pct` across `PLANNER_RESPONSE` and `CHECKPOINT` records without double-counting across incremental scans, partial EOF writes, retries, or compaction.
4. **Bounded Storage & Predictable Latency**: Keep UTC-hourly detailed records for 32 days and compact older closed UTC ISO weeks into weekly rollups inside one atomically committed compact JSON file (`< 1.2 MB` at 1x, `< 10 MB` at 10x); keep `Stop` hook overhead `<= 1.5 s` and steady-state Sidecar responses `< 10 ms` from in-memory cache.
5. **Unified Multi-Surface Experience**: Deliver consistent usage analytics across Sidecar Auxiliary Pane (`Quota | Usage`, responsive down to `<= 310 px`), Terminal CLI (`--usage`), and Agent Skill (`SKILL.md`) with zero breaking changes to existing Quota outputs.
6. **Transparent Offline USD Valuation**: Support optional, off-by-default API-equivalent USD estimates via bundled `lib/pricing.json` (with boundary-aware prefix normalization) plus `~/.antigravity_pricing_override.json`, always disclosing `% tokens priced` coverage and unpriced model IDs.
7. **Security & Operational Resilience**: Harden localhost Sidecar boundaries (`CORS`, `Host`/`Origin`/token auth, CSP, pure DOM rendering, log redaction, removing `sidecar.json` from static serving), enforce cross-process exclusive lockfiles (`O_CREAT | O_EXCL | O_RDWR`, `0600`) with stale-lock recovery, `0600` unique atomic writes, corrupt-index quarantine, kill-switch, `--rebuild`, `--reset`, `--doctor`, and CI zip parity.

---

## Non-Goals

- Python runtime or third-party `npm` dependencies.
- Decoding or reading `conversations/*.db`, `.pb`, `state.vscdb`, or any proprietary binary Antigravity database.
- Chrome DevTools Protocol (`CDP`), `--remote-debugging-port`, Electron renderer injection, React Fiber traversal, or patching `app.asar`.
- Reading, storing, or swapping OS Keychain / Credential Manager / OAuth refresh tokens or automated account switching.
- Windows native runtime support (POSIX-only primitives: `O_EXCL`/`O_NOFOLLOW`, mode `0600`, `ps -u`, `lsof`).
- Measuring `thinking_tokens`, `cache_creation_tokens`, `ttftMs`, or `tps` (not present in plaintext `transcript.jsonl`).
- Fetching live pricing tables or currency exchange rates from external endpoints.
- Scanning `~/.gemini/antigravity-ide/brain` (explicitly excluded; scope is Desktop `antigravity` + CLI `antigravity-cli`).
- Backfilling historical pre-hook account emails by guessing from `~/.antigravity_quota_snapshots.json` timestamps.
- Persisting prompt text, assistant replies, thinking blocks, tool payloads, or raw filesystem paths in the index or API responses.

---

## Gemini & Antigravity Compliance Contract

| Control Tier | Rules |
| --- | --- |
| **Always (Mandatory)** | Read-only access to exact canonicalized `<root>/brain/<valid_id>/.system_generated/logs/transcript.jsonl`; strict `0600` permissions on local index/lock/backup/log files; localhost `127.0.0.1` loopback-only RPC for existing `GetUserStatus` with HTTP redirects disabled; hook stdout strictly `{}\n` with exit code `0`; zero prompt/code content persisted. |
| **Ask First (Opt-In Only)** | Displaying offline API-equivalent USD estimates (disabled by default; user explicitly enables via UI toggle or CLI `--usd`); applying custom pricing rates via user-created `~/.antigravity_pricing_override.json`. |
| **Never (Hard Prohibition)** | Never open `.db`/`.sqlite`/`.pb` Antigravity internal files; never attach `CDP` or launch Antigravity with debug flags; never access Keychain/OAuth/cookies; never automate account rotation or quota bypass; never issue external HTTP requests; never modify `~/.antigravity_quota_snapshots.json` schema. |

---

## Critical User Journeys

### CUJ 1: Inspect Multi-Window Token Usage via Terminal CLI (Primary)
- **Given**: User has Antigravity Desktop and/or `agy` CLI transcripts on disk and runs `node bin/quota_tracker.mjs --usage --window 7d`.
- **When**: The CLI refreshes the local index incrementally from any new or modified transcripts and aggregates the last 7 local calendar days (inclusive of today).
- **Then**: CLI prints a compact (`<= 100` col) table showing `Total Tokens`, `Input`, `Cache Read`, `Output`, `Cache Hit %`, `Requests`, and per-model breakdown (without USD unless `--usd` is passed), exiting `0`. Running with `--json` emits strictly machine-readable JSON to `stdout` (any cold-scan notice goes to `stderr` only when TTY).

### CUJ 2: Switch Between Quota and Usage Tabs in Narrow Sidecar Aux Pane (Primary)
- **Given**: User opens the Antigravity Sidecar Auxiliary Pane (`width <= 310 px`) and sees the `Quota | Usage` tab switcher in the top bar.
- **When**: User activates the `Usage` tab.
- **Then**: Quota polling pauses; footer updates to `Local index`; the UI fetches usage metrics from `/api/usage`, which serves cached results immediately in-process (stale-while-revalidate) while triggering at most one background refresh if stale; UI renders a 2x2 KPI summary + 2-column model list where clicking a model opens the slide-over detail drawer with full `input`/`cache_read`/`output`/source breakdown.

### CUJ 3: Automatic Multi-Account Delta Attribution & Legacy Visibility
- **Given**: User runs sessions across Account A and later switches in Antigravity Desktop to Account B mid-conversation.
- **When**: `SessionStart` / `Stop` hooks execute `hooks/record_snapshot.mjs` with `conversationId` and `transcriptPath`.
- **Then**: Quota snapshot capture runs first in an isolated block; then the indexer reads only newly appended bytes (`delta`) of that single transcript within `<= 1.5 s`, attributes those delta tokens to the currently active email from `GetUserStatus`, preserves prior turns under Account A without overwriting them, and emits `{}\n` (exit `0`). Pre-hook transcripts remain cleanly labeled `unassigned` (`Unassigned (pre-hook / legacy transcripts)` in UI/CLI).

### CUJ 4: Toggle Offline API-Equivalent USD Valuation with Partial Coverage
- **Given**: User enables the USD toggle in the Usage tab or passes `--usage --usd` in CLI, and the window includes `gemini-4-hydrogen-medium` (priced via prefix rule), `unknown` (pre-2026-11-18 legacy rows), and a newly released unpriced model.
- **When**: Cost computation runs at read time against `lib/pricing.json` merged with optional `~/.antigravity_pricing_override.json`.
- **Then**: Priced models display `Est. API-Equivalent Value (offline)`, unpriced models display `—`, and the aggregate total displays explicit partial coverage (e.g., `$12.40+ (partial: 46.2% tokens priced)`), listing exact unpriced model IDs and the symbolic path `~/.antigravity_pricing_override.json` in the footnote.

### CUJ 5: Failure & Recovery — Corrupt Index, Malformed Pricing Override, Sidecar Live Upgrade, and Kill-Switch
- **Given**: One of four failure states occurs: (a) `~/.antigravity_token_index.json` contains truncated/corrupt JSON, (b) `~/.antigravity_pricing_override.json` has invalid JSON or negative rates, (c) plugin files updated on disk while an older Sidecar server process is still running, or (d) user activates the kill-switch (`ANTIGRAVITY_USAGE_DISABLED=1` or `~/.antigravity_usage_disabled`).
- **When**: Hook, CLI, or Sidecar executes.
- **Then**:
  - (a) Corrupt index is quarantined to `~/.antigravity_token_index.json.corrupt.<utc_ts>` (mode `0600`, max 2 retained), rebuilt from transcripts, and flagged via recovery health status.
  - (b) Malformed override fails closed: USD totals are suppressed (never silently `$0.00` or 1000x distorted), CLI emits an actionable `stderr` error naming the symbolic file path and offending field, and Sidecar renders an error banner.
  - (c) Sidecar UI handles `404` / non-JSON from `/api/usage` by displaying `"Restart sidecar to enable Usage tab"` while keeping the Quota tab fully operational.
  - (d) Kill-switch bypasses all token indexing in hooks (preserving quota capture + `{}\n`), exits cleanly with a notice in CLI `--usage`, and returns disabled health status on `/api/usage` without running background indexing.

---

## Risks and Limits

| Risk / Limit | Blast Radius | Mitigation |
| --- | --- | --- |
| **Upstream `transcript.jsonl` schema or path drift** | Parser reports zero tokens or skips lines silently. | Isolate parser inside `lib/transcript_parser.mjs`, retain `schema_version`, and expose `lines_missing_usage_fields` / `lines_skipped_malformed` in `--doctor` and API health. |
| **Concurrent subagent `Stop` hooks (4–7 parallel)** | Lock contention breaches `<= 1.5 s` hook budget or clobbers `.tmp` files. | Hooks use `0.25 s` bounded `O_EXCL` lock timeout with stale-lock recovery (`> 10 s` & dead PID) and skip token delta cleanly on busy lock while always isolating quota capture and returning `{}\n`. |
| **Non-reconstructible attribution & `> 32d` rollup loss** | `--rebuild` or unrecoverable index corruption loses mid-conversation account splits or pruned `> 32d` history. | Retain a rotating `.bak` snapshot on valid commits; document explicitly that `--rebuild` resets index from offset 0 while preserving surviving `hot_conversations.last_email` mappings. |
| **Internal codename pricing accuracy** | Antigravity Pro is flat-rate; codename rates are estimates and `> 55%` of legacy rows lack `model`. | USD is OFF by default, labeled `Est. API-Equivalent Value (offline)`, and always paired with `% tokens priced` coverage. |
| **macOS GUI `PATH` excludes Homebrew** | Sidecar fails to start if `sidecar.json` uses bare `node`. | Keep `"/opt/homebrew/bin/node"` in `sidecars/quota-ui/sidecar.json` (matching v1.2.0 macOS GUI behavior). |

---

## Technical Plan

### Architecture & Data Flow

`lib/` (Node.js `>= 20` stdlib ESM) is the **Single Source of Truth** for all transcript parsing, incremental indexing, 32-day/weekly compaction, query filtering, and offline pricing calculations. `sidecars/quota-ui/server.cjs` imports `lib/token_indexer.mjs` and `lib/pricing.mjs` **in-process** (resolving `./lib/` inside unpacked zip or `../../lib/` from repo) and caches query responses in memory keyed by `(index_mtime_ms, override_mtime_ms, query_params)` with stale-while-revalidate.

```mermaid
flowchart TD
    subgraph Sources["Read-Only Local Plaintext Sources"]
        D["Desktop: ~/.gemini/antigravity/brain/*/transcript.jsonl"]
        C["CLI: ~/.gemini/antigravity-cli/brain/*/transcript.jsonl"]
        HIn["Hook stdin JSON (conversationId, transcriptPath)"]
        LS["127.0.0.1 language_server (GetUserStatus, loopback-only)"]
    end

    subgraph Engine["Single Source of Truth — lib/ (Node.js >= 20 stdlib)"]
        Parser["transcript_parser.mjs\n(stream + byte pre-filter + partial EOF guard)"]
        Indexer["token_indexer.mjs\n(scandir + delta attribution + 32d/UTC-week compaction)"]
        Storage["storage.mjs\n(O_EXCL lock + 0600 atomic rename + quarantine + .bak)"]
        Pricing["pricing.mjs + pricing.json\n(+ ~/.antigravity_pricing_override.json)"]
    end

    subgraph State["Local Persistent Files (Mode 0600)"]
        Idx[("~/.antigravity_token_index.json\n(compact JSON, schema_version: 1)")]
        Bak[("~/.antigravity_token_index.json.bak")]
        Lock[("~/.antigravity_token_index.lock")]
        Log[("~/.antigravity_token_indexer.log\n(256 KB x 2, structural only)")]
    end

    subgraph Surfaces["Consumer Surfaces (100% Node.js)"]
        Hook["hooks/record_snapshot.mjs\n(SessionStart / Stop, <= 1.5s)"]
        CLI["bin/quota_tracker.mjs --usage\n(table / --json / --doctor / --rebuild / --reset)"]
        Skill["skills/quota-tracker/SKILL.md"]
        Sidecar["sidecars/quota-ui/server.cjs\n(in-process query cache + single-flight refresh + Host/Token/CSP)"]
        UI["sidecars/quota-ui/usage-view.js\n(Quota | Usage tab, pure DOM APIs)"]
    end

    D & C --> Parser --> Indexer
    HIn & LS --> Hook --> Indexer
    Indexer <--> Storage
    Storage <--> Lock
    Storage <--> Idx
    Storage --> Bak
    Storage --> Log
    Idx --> CLI
    Pricing --> CLI
    CLI --> Skill
    Idx -->|"in-process read"| Sidecar
    Indexer -->|"in-process import"| Sidecar
    Pricing -->|"in-process import"| Sidecar
    Sidecar <-->|"GET /api/usage + X-Sidecar-Token"| UI
```

### Canonical Token Accounting Rules

- **Included records**: Any valid JSONL line inside exact `<root>/brain/<valid_id>/.system_generated/logs/transcript.jsonl` containing a non-boolean, non-negative integer `input_tokens` or `output_tokens` (covers both `PLANNER_RESPONSE` and `CHECKPOINT`; excludes `transcript_full.jsonl` and non-token lines).
- **Record schema (observed on host `transcript.jsonl`)**:
  - Top-level keys on `PLANNER_RESPONSE`: `type` (`"PLANNER_RESPONSE"`), `step_index` (int), `created_at` (ISO-8601 UTC string), `model` (optional string), `input_tokens` (int), `cache_read_tokens` (int, optional -> default `0`), `output_tokens` (int).
  - Top-level keys on `CHECKPOINT`: `type` (`"CHECKPOINT"`), `step_index` (int), `created_at` (ISO-8601 UTC string), `model` (optional string), `input_tokens` (int), `cache_read_tokens` (int, optional -> default `0`), `output_tokens` (int).
  - Invalid records: Boolean, float, or negative token values increment `lines_skipped_malformed`; `PLANNER_RESPONSE`/`CHECKPOINT` lines lacking token fields increment `lines_missing_usage_fields`; lines with missing/unparseable `created_at` are dropped and increment `invalid_timestamp_records`.
- **Deduplication**: Deduplicate intra-pass exact identical tuples `(step_index, created_at, input_tokens, cache_read_tokens, output_tokens)` (using `step_index = null` when absent); distinct timestamps/counts sharing `step_index` (real retries/forks) are counted separately.
- **Canonical formulas**:
  - `total_tokens = input_tokens + cache_read_tokens + output_tokens`
  - `cache_denominator = input_tokens + cache_read_tokens`
  - `cache_hit_pct = round(cache_read_tokens / cache_denominator * 100, 2)` when `cache_denominator > 0`, else `null` (rendered as `—`).
- **Missing fields**: Missing/empty `model` maps to `"unknown"`; unattributed conversations map to `"unassigned"`. Pipe characters (`|`) and control characters in `model` or `email` are sanitized/replaced with `_` before bucket key construction.
- **Partial-write & truncation resilience**: Track `{ ino, mtime_ms, size, offset }` per file (`mtime_ms = Math.trunc(stat.mtimeMs)` — safe integer in JS). Advance `offset` strictly through the byte immediately after the last complete `\n`-terminated valid JSON line. Defer a trailing incomplete/unparseable EOF line without advancing `offset`. Reset `offset = 0` and re-parse conversation buckets whenever `current_size < offset` or `current_ino !== saved_ino`.

### Storage Schema & 32-Day / UTC-Weekly Compaction

- **Bucket granularity**: Hot buckets are keyed by **UTC hour** `"<YYYY-MM-DDTHH>|<model>|<email>"` with named short keys `{"in": int, "cr": int, "out": int, "n": int}`. Storing UTC hours allows exact local-calendar slicing (`today`, `7d`, `30d`) across any timezone.
- **Window definitions** (computed in local timezone):
  - `today`: `[local_midnight_today, now]`
  - `7d`: `[local_midnight(today - 6d), now]` (7 inclusive local calendar days)
  - `30d`: `[local_midnight(today - 29d), now]` (30 inclusive local calendar days)
  - `all`: merges hot buckets + `weekly_rollups` grouped by UTC ISO week (`YYYY-Www`).
  - `session`: targets `session_id` (checking `desktop:<id>` then `cli:<id>` when `source=all`), defaulting to latest hot conversation matching active `account`/`source` filters (`last_ts_utc` descending).
- **Compaction state machine**:
  1. Eligible conversation: `last_ts_utc < now_utc - 32d` AND UTC ISO week of `last_ts_utc` is strictly closed (`iso_week(last_ts_utc) < iso_week(now_utc - 32d)`).
  2. Compact in memory: sum each hot bucket into `weekly_rollups["<YYYY-Www>|<source>|<model>|<account>"]`, move cursor to `cold_cursors[key]`, delete from `hot_conversations`, and update `compacted_before_utc`.
  3. Cold file resumption: if `current_ino === saved_ino && current_size > saved_offset`, parse only new bytes from `saved_offset` into `hot_conversations` and remove from `cold_cursors` (zero double-counting). If `current_ino !== saved_ino || current_size < saved_offset`, reset `offset = 0`, re-ingest without subtracting historical rollups, and increment `files_reset_on_truncation`.
  4. Garbage collection: prune `cold_cursors` entries whose `transcript.jsonl` no longer exists on disk during full scans.
- **Version compatibility**: `schema_version == 1` normal R/W; `schema_version > 1` refuses all writes (read-only degraded mode); missing/invalid schema quarantines file to `.corrupt.<utc_ts>` before rebuilding.

### Sidecar HTTP API & Security Hardening (`sidecars/quota-ui/server.cjs`)

- **Request security**:
  - Remove `Access-Control-Allow-Origin: *` and remove `sidecar.json` from `ALLOWED_STATIC`.
  - Validate `Host` against `127.0.0.1:<port>` and `localhost:<port>` (`403` on mismatch).
  - Reject `Sec-Fetch-Site: cross-site` or non-matching `Origin` on `/api/*` (`403`).
  - Inject 256-bit `SIDECAR_TOKEN` into rendered `index.html` (`<meta name="sidecar-token" content="">` placeholder) and require `X-Sidecar-Token` on all `/api/*` endpoints (`401` on mismatch).
  - Emit `Cache-Control: no-store` on `index.html` and `/api/*`; emit `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'` and `X-Content-Type-Options: nosniff`.
  - Log `parsedUrl.pathname` only; validate `ANTIGRAVITY_LS_ADDRESS` loopback-only and guard `rpcPost` against duplicate settlement (`2 MiB` cap, 3xx redirect rejection).
- **`GET /api/usage` & `--usage --json` unified schema**:
  - Query params validated against strict allowlists (`400` on invalid): `window` (`today|7d|30d|all|all-time|session`), `account`, `source` (`all|desktop|cli`), `session_id` (`^[A-Za-z0-9_-]{1,128}$`), `usd` (`0|1`), `refresh` (`0|1`).
  - In-process stale-while-revalidate: `server.cjs` caches `queryUsage()` output in memory keyed by `(index_mtime_ms, override_mtime_ms, query)` and runs single-flight background `refreshIndex()`.

---

## Alternatives Considered

### Alternative A: CDP Injection + SQLite Protobuf Decoding (as in `agy-powertools`)
- **Reason for Rejection**: Violates the owner's hard Gemini compliance constraint and `agy-quotas`'s zero-tampering architecture.

### Alternative B: Stateless On-Demand Scan (No Persistent Index)
- **Reason for Rejection**: Loses `conversationId -> email` hook attribution and `> 32d` weekly all-time rollups once old transcripts are pruned.

### Alternative C: Keep Dual Python + Node.js Runtime
- **Pros**: Reuses existing Python CLI/Hook scripts.
- **Cons**: Requires maintaining two languages, two test runners (`pytest` + `node --test`), and spawning `python3` subprocesses from Node `server.cjs` (introducing `PATH`/packaging fragility).
- **Reason for Rejection**: Owner chose to consolidate 100% onto Node.js `>= 20` for single-runtime simplicity, in-process Sidecar `/api/usage`, and zero Python dependencies.

---

## Detailed Implementation Plan

### File Ledger (Implemented)

- `package.json` (**Create**): `"type": "module"`, `"engines": { "node": ">=20" }`, zero npm dependencies.
- `lib/constants.mjs` (**Create**): Canonical paths, `INDEX_SCHEMA_VERSION = 1`, `isUsageDisabled()`.
- `lib/storage.mjs` (**Create**): `withFileLock` (`O_CREAT | O_EXCL | O_RDWR`, stale-lock recovery), `atomicWriteJson` (`O_NOFOLLOW`, `0600`), `quarantineCorruptFile`, `logStructuredError` (`256 KB` rotation), `parseIsoOrEpoch`, `stripTerminalControls`.
- `lib/ls_client.mjs` (**Create**): `validateLoopbackAddress`, `queryLsRpc`, `findActiveLs`, `extractSnapshot`, `validateEmail`.
- `lib/pricing.json` & `lib/pricing.mjs` (**Create**): Offline pricing catalog, strict override validator, boundary-aware prefix lookup, `computeUsdSummary`.
- `lib/transcript_parser.mjs` (**Create**): `validateTranscriptPath`, `parseTranscriptIncremental`.
- `lib/token_indexer.mjs` (**Create**): `discoverRoots`, `scanBrainFiles`, `refreshIndex`, `queryUsage`, `resetIndex`, `runDoctor`.
- `hooks/record_snapshot.mjs` (**Create**) & `hooks.json` (**Modify**): Node.js hook (`node ./hooks/record_snapshot.mjs`).
- `bin/quota_tracker.mjs` (**Create**): Unified Quota + Usage Node.js CLI.
- `skills/quota-tracker/SKILL.md` (**Modify**): Updated to `node .../bin/quota_tracker.mjs`.
- `sidecars/quota-ui/theme-init.js`, `usage-view.js` (**Create**) & `server.cjs`, `index.html`, `app.js`, `styles.css` (**Modify**): Hardened Sidecar + pure-DOM `QuotaUsageView`.
- `scripts/build_sidecar_zip.mjs` (**Create**) & `sidecars/quota-ui.zip` (**Modify**): Deterministic zip builder packaging `quota-ui/` + `lib/`.
- `tests/*.test.mjs` (**Create**): 8 Node.js `node --test` suites (`storage`, `ls_client`, `pricing`, `transcript_parser`, `token_indexer`, `record_snapshot`, `quota_tracker`, `sidecar_server`).
- `.github/workflows/ci.yml` (**Modify**): Node `20` & `22` syntax, zip parity, and `node --test` CI.
- `README.md` (**Modify**): Updated for Node.js `>= 20` and `QuotaUsageView`.
- `bin/quota_tracker.py`, `hooks/record_snapshot.py`, `pyproject.toml`, `tests/__init__.py`, `tests/test_*.py` (**Delete**): Removed all Python files.

### Verification Plan

```bash
node scripts/build_sidecar_zip.mjs --check
node -c lib/*.mjs hooks/record_snapshot.mjs bin/quota_tracker.mjs scripts/build_sidecar_zip.mjs sidecars/quota-ui/*.{cjs,js}
node --test tests/*.test.mjs
ANTIGRAVITY_USAGE_DISABLED=1 node hooks/record_snapshot.mjs < /dev/null
node bin/quota_tracker.mjs --usage --doctor
```
