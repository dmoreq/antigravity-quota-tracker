---
name: quota-tracker
description: View, monitor, and compare AI model quotas and local token usage statistics across multiple Antigravity Pro accounts. Triggered by requests like "kiểm tra quota", "xem quota", "check quota", "quota tracker", "token usage", "thống kê token", "cache hit", "usage 7d", "ước tính chi phí", or asking which account to switch to.
---

# Antigravity Quota & Token Usage Tracker

This skill enables the agent to inspect the local multi-account quota cache, display current remaining limits for both active and offline accounts, provide switch recommendations, and summarize local token usage & cache efficiency.

## When to Use

Activate this skill when the user:
- Asks about their current quota, usage limits, or which account has replenished.
- Types `/quota` or asks to run the quota dashboard.
- Asks about token consumption, prompt cache hit rate, per-model usage, or offline API-equivalent cost (`token usage`, `thống kê token`, `cache hit`, `usage 7d`, `ước tính chi phí`).

## Procedure

Choose the branch matching the user's request:

1. **Quota Only** (user asks about remaining limits or account switching):
   ```bash
   node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs
   ```
   Or raw JSON:
   ```bash
   node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --json
   ```
   Present a clean Markdown table with Account Email, Status (`🔵 ACTIVE`, `🟢 SẴN SÀNG`, `🟡 CÒN ÍT`, `⏳ ĐANG HỒI`), Gemini 5h % + ETA, Claude 5h % + ETA, and switch recommendations. Remind the user that switching accounts is done directly in the Antigravity Desktop UI.

2. **Token Usage Only** (user asks about tokens, cache hit rate, or usage stats):
   ```bash
   node ~/.gemini/config/plugins/quota-cache/bin/quota_tracker.mjs --usage --window <today|7d|30d|all|session> [--account <email|unassigned|all>] [--usd] --json
   ```
   - Keep `--usd` **OFF** unless the user explicitly asks for cost estimates.
   - When `--usd` is used, clearly label figures as **Est. API-Equivalent Value (offline)** and report `usd_coverage_pct` + `unpriced_models` if partial.
   - If `unassigned` accounts appear, note that legacy pre-hook transcripts are grouped under `unassigned`.

3. **Both Quota and Token Usage**:
   Run both commands above and present Quota summary followed by Token Usage breakdown.
