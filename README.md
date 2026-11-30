# Antigravity Quota Tracker & Multi-Account Cache

[![CI](https://github.com/dmoreq/antigravity-quota-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/dmoreq/antigravity-quota-tracker/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Antigravity](https://img.shields.io/badge/Antigravity-2.0+-purple.svg)](https://antigravity.google)

> **English** | [Tiếng Việt](README.vi.md)

A native plugin built for the **Google Antigravity Customization System** (Antigravity 2.0 Desktop & CLI). It automatically tracks, caches, and compares AI model rate limits across multiple Antigravity Pro accounts, complete with real-time offline replenishment countdowns, model multi-filtering, and intelligent account switch recommendations.

---

## Architecture Overview

```mermaid
flowchart TD
    subgraph Host["Antigravity Host Environment"]
        App["Antigravity Desktop 2.0"]
        LS["language_server (127.0.0.1 RPC)"]
        App --> LS
    end

    subgraph Plugin["antigravity-quota-tracker"]
        Hook["Lifecycle Hook (SessionStart / Stop)"]
        Cache[("~/.antigravity_quota_snapshots.json\n(Local Cache, Mode 0600)")]
        Sidecar["Auxiliary Side Pane (Sidecar Webview)"]
        CLI["Terminal CLI (quota_tracker.py)"]
        Skill["Agent Skill (quota-tracker)"]
    end

    LS -->|Local RPC Query| Hook
    Hook -->|Persist Snapshot| Cache
    Cache -->|Read & Project ETA| Sidecar
    Cache -->|Read & Watch| CLI
    Cache -->|Inspect & Recommend| Skill
```

---

## Key Features

1. **Native Auxiliary Side Pane Webview**:
   - Integrates directly into Antigravity Desktop's side panel via `sidecar://quota-cache/quota-ui/`.
   - **Antigravity 2.0 Native Theme**: Dynamically inherits `--vscode-*` CSS tokens, automatically adapting to light, dark, and custom editor themes.
   - **Model Multi-Select Filters**: Filter by **Gemini** or **Claude** (defaults to both Gemini and Claude).
   - **Live Countdown Ticker**: Second-by-second countdown until quota replenishes, formatted cleanly in local time.
   - **Account Detail Drawer**: Slide-over panel with model breakdowns and switch diagnostics.

2. **Automatic Lifecycle Hooks (`hooks.json`)**:
   - Runs silently on `SessionStart` and `Stop` events.
   - Queries the local `language_server` on `127.0.0.1` (`GetUserStatus` and `RetrieveUserQuotaSummary`).
   - Automatically records current account quota into `~/.antigravity_quota_snapshots.json`.

3. **Offline Replenishment Projection**:
   - When switching accounts, previously cached accounts remain tracked.
   - The plugin mathematically calculates recovery ETAs offline and updates the status to `🟢 100% (Replenished)` as soon as the reset timestamp passes—no re-login required.

4. **100% Safe & Localhost-Only**:
   - Zero external HTTP requests or telemetry.
   - Never reads or stores auth tokens, cookies, passwords, or Keychain entries.
   - Snapshots are written atomically with strict `0600` POSIX file permissions (accessible solely by your local user account).

5. **Agent Skill (`quota-tracker`)**:
   - Ask your agent directly in chat: *"Check quota"*, *"Which account is ready?"*, or type `/quota`.

6. **Terminal CLI Dashboard**:
   - Full-featured command-line utility with `--watch`, `--full`, and `--json` flags.

---

## Directory Structure

```text
antigravity-quota-tracker/
├── .github/
│   └── workflows/
│       └── ci.yml               # Node.js 20/22 syntax, zip parity & test CI
├── bin/
│   └── quota_tracker.mjs        # Standalone Terminal CLI (Quota & --usage)
├── hooks/
│   └── record_snapshot.mjs      # Hook script for RPC capture & delta indexing
├── lib/                         # Shared Node.js stdlib modules (indexer, pricing, storage)
├── scripts/
│   └── build_sidecar_zip.mjs    # Deterministic sidecar zip builder & checker
├── sidecars/
│   ├── quota-ui.zip             # Packaged auxiliary webview
│   └── quota-ui/                # Webview source (HTML/CSS/JS/Node)
│       ├── sidecar.json         # Antigravity sidecar registration
│       ├── server.cjs           # Hardened localhost server (/api/quota & /api/usage)
│       ├── index.html           # Dashboard layout (Quota | Usage tabs)
│       ├── theme-init.js        # External theme init (strict CSP)
│       ├── usage-view.js        # Pure-DOM QuotaUsageView controller
│       ├── app.js               # Reactive render & countdown engine
│       └── styles.css           # Native Antigravity CSS tokens
├── skills/
│   └── quota-tracker/
│       └── SKILL.md             # Antigravity agent skill definition
├── tests/                       # Node.js built-in test suite (node --test)
├── hooks.json                   # Lifecycle hook configuration
├── package.json                 # Node.js >=20 ESM manifest
├── plugin.json                  # Plugin manifest
└── LICENSE                      # MIT License
```

---

## Installation

### Prerequisites
- Google Antigravity 2.0 (or Antigravity CLI `agy`)
- Node.js `>= 20` (stdlib only, zero npm dependencies required)

### Step-by-Step Setup

1. **Clone the repository**:
   ```bash
   git clone https://github.com/dmoreq/antigravity-quota-tracker.git ~/Workspace/personal/antigravity-quota-tracker
   ```

2. **Symlink into Antigravity Plugins directory**:
   ```bash
   mkdir -p ~/.gemini/config/plugins
   ln -sfn "$HOME/Workspace/personal/antigravity-quota-tracker" ~/.gemini/config/plugins/quota-cache
   ```

3. **Restart or reload Antigravity**:
   The plugin, lifecycle hooks, and agent skill will activate automatically.

---

## Usage

### 1. Auxiliary Side Pane
Open the quota panel in your Antigravity side pane by clicking the link in any conversation:
> [Open Quota Dashboard](sidecar://quota-cache/quota-ui/)

Keyboard shortcuts inside the webview:
- `[` / `]`: Switch between **Quota** and **Usage** tabs.
- `1`, `2`: Toggle Gemini and Claude filters (Quota tab).
- `⌘K` / `Ctrl+K`: Focus search bar (Quota tab).
- `R`: Refresh active tab.
- `Esc`: Close detail drawer or clear search.

### 2. Terminal CLI
```bash
# Standard compact quota dashboard
node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs

# Full view (all 5h and weekly pools for Gemini and Claude)
node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --full

# Local token usage & cache hit stats (7d default)
node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --usage --window 7d

# Include optional offline Est. API-Equivalent USD
node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --usage --window 30d --usd

# Export raw JSON snapshot
node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --json
```

### 3. Agent Prompts
Type in any Antigravity chat:
- `"Check quota"`
- `"Which account has replenished?"`
- `"Token usage 7d"` / `"Thống kê token"`
- `"/quota"`

---

## Running Tests

Run the unit test suite locally:

```bash
node --test tests/*.test.mjs
```

---

## Security & Privacy

- **Localhost Bound**: All communication strictly stays on `127.0.0.1` between Antigravity and the plugin scripts.
- **Zero Credentials**: No passwords, OAuth refresh tokens, or API secrets are accessed or persisted.
- **POSIX Protection**: Cache files are created with mode `0600` (`-rw-------`).

---

## License

This project is licensed under the [MIT License](LICENSE) - see the LICENSE file for details.
