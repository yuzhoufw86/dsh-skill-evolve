# dsh-skill-evolve-plugin

English | [简体中文](README.zh.md)

**Skills that learn from what actually went wrong — and get checked after they change.**

A self-evolving skills plugin for DeepSeek Harness (DSH). It watches the signals a working session already produces — a tool call that keeps failing, a correction from you, a repeated workflow — and turns them into reviewed, versioned updates to ordinary DSH skills (`<skillsRoot>/<name>/SKILL.md`, plus optional `references/`, `templates/`, `scripts/` and `assets/` files). Skills remain plain Markdown in your DSH home, not rows in a proprietary database.

The npm package is `dsh-skill-evolve-plugin`. The in-DSH plugin id, `managed_by` marker and state directory remain `dsh-skill-evolve`.

## Why this plugin

- **The write is not the end of the loop.** After a create or patch, the next time the agent actually loads that skill the plugin snapshots the agent's failure baseline and watches it for 30 minutes. If failures reach the configured threshold, a patch is rolled back to its pre-write backup and a newly created skill is auto-archived (recoverable). The outcome — `stable` or automatic action — is recorded in state.
- **Signals from the session drive the next review.** Tool failures, repeated calls, failing call chains and explicit user corrections can trigger a review, including accelerated reviews after three consecutive failures or a correction in your next message. `useCount` / `lastUsedAt` only advance when the `skill` tool really loads a skill.
- **The model proposes; the host validates and writes.** The model never touches the filesystem: it returns strict JSON proposals, which the host checks for name, size, near-duplicate sections and a deterministic safety scan (prompt-injection overrides, credential exfiltration, and similar). High-risk findings are blocked even with `autoApply: true`; eval-like warnings always wait for an explicit human `apply`. Every write is versioned, backed up and audited.
- **Quiet unless you ask otherwise.** Background reviews are on by default, but `autoApply` is off by default, so proposals wait for your approval. Automatic and manual proposal calls share daily budgets (`dailyModelCallLimit: 40`, `dailyTokenBudget: 600000`) and local telemetry; there is no analytics server.
- **Plain files, reversible curation, offline evaluation.** No third-party npm dependencies, no build step, no native addon. Backups live in `versions/`; archiving moves stale skills into a recoverable `.skill-evolve/archive/`; `eval.js` replays your own audit log to show what was applied or rejected and how those writes turned out.

## Requirements

- DSH `^0.4.0-alpha.1` (`engines.dsh`). It is developed and tested on Windows with DSH Desktop `0.4.0-alpha.1`; other versions and platforms have not been verified.
- A model provider/model configured in the DSH profile. The defaults reuse a `commandcode` provider and `deepseek/deepseek-v4.1-flash`. If that route is unavailable, the plugin does not silently switch to a different provider or key — configure `provider` / `model` explicitly.
- No third-party npm dependencies, build step or native addon.

## Installation

Install the published GitHub Release tarball:

```sh
dsh plugin --profile <profile> add "https://github.com/yuzhoufw86/dsh-skill-evolve/releases/download/v0.6.8/dsh-skill-evolve-plugin-0.6.8.tgz"
```

Use `dsh plugin --profile <profile> add <tarball-url>` for future Release tarballs. The package is not yet published to npm.

From a local checkout, use **Plugins → Add plugin** (or `plugin_manager` `install_bundle` with the absolute package directory). The bundle's `cordis.patch.yml` inserts one plugin row with id `dsh-skill-evolve` and name `dsh-skill-evolve-plugin`; restart or reload the profile if your DSH version asks for it.

After enabling the plugin, check `skill_evolve_status`. Tool and panel metadata, the icon and the detail preview are read without activating the plugin.

## What it does

1. **Observe** — listens to DSH session/tool hooks for tool failures, consecutive failure streaks, repeated identical calls, repeated failing call patterns, explicit user corrections and real skill loads. A skill's `useCount` / `lastUsedAt` only advances when the `skill` tool actually loads it.
2. **Propose** — sends a bounded digest to the configured model and asks for a strict JSON proposal (create or patch a skill, optionally with support files). The model never touches the filesystem directly.
3. **Validate and apply** — validates names, size, descriptions, paths, near-duplicates and deterministic safety findings; writes through a versioned store with backups, rollback and an audit log. Creates are staged and renamed; patching `SKILL.md` plus support files is transactional; state writes use a cross-process lock and merge.
4. **Observe the outcome** — optional regression watch measures tool failures after a written skill is actually loaded and can auto-rollback a patch or auto-archive a newly created skill when its failure rate crosses the configured threshold.
5. **Curate** — deterministic stale-skill reports/archival and optional LLM umbrella consolidation. Archived directories move to `.skill-evolve/archive/` and stay recoverable.

## Default behavior

- `skill_evolve_scan`, `skill_evolve_learn`, `skill_evolve_apply_pending` and `skill_evolve_curate` default to `mode=plan`; only explicit `mode=apply` writes.
- `autoEvolve` is **on by default**. After a turn, when an agent has made 15 tool calls, has at least 2 of its own signals in the last 24 hours and can see skill tools, an asynchronous review runs. Reviews have a default 10-minute per-agent cooldown and a 12-per-day per-plugin-instance cap; an in-flight review does not lose accumulated tool iterations.
- **Accelerated triggers**: three consecutive failed tool calls in one agent (`failureStreakThreshold`), or an explicit correction in the next user message (for example “that's wrong”, “not like that”, “you misunderstood”), can trigger a review before `nudgeInterval`. Normal triggers still require `minSignals`. Accelerated and normal triggers share cooldowns and daily caps.
- `autoApply` is **off by default**: review results become pending proposals. Only explicit `autoApply: true` lets automatic reviews write directly. Proposals with safety warnings still stop for manual approval even when `autoApply` is true. Manual `mode=plan` is unaffected by `autoApply`.
- Model calls have a 120-second timeout and one retry by default. Truncated output retries with a doubled token budget; non-JSON output is retried once with a “JSON only” instruction. Authentication/routing errors are not retried. Automatic review and umbrella-merge planning share the same `reviewTimeoutMs` / `reviewRetries` handling.
- Umbrella consolidation is one logical write: appended sections use optimistic concurrency against the planned `base_hash`, and a failed source archive restores the appended section so a retry does not duplicate it.
- Default model route: `commandcode` provider with `deepseek/deepseek-v4.1-flash`. It never falls back to another provider or key.
- Every write is validated and audited and changes are backed up under `versions/` (including support files that would be overwritten). `pinned` skills, cron-bound skills and names listed in `protectedSkills` are not archived by aging/umbrella curation.
- **Provenance**: every automatic or manual proposal has a `proposalId` recorded in the audit log, memory record and pending list. The pending record also includes `provenance`: trigger (`interval` / `failure-streak` / `correction` / `manual-scan` / `manual-learn`), agent, time, in-window signal count, model provider/model and `baseHashes` for later reconciliation. Plan-only calls that write nothing still return a proposal id.
- **Post-write outcome watch (RegressionMonitor)**: every create/patch registers a watch. The watch activates when the `skill` tool next really loads that skill and snapshots the agent's prior tool-failure baseline. For the next 30 minutes (default), that agent's tool results count as `attempts` / `failures` (the skill load itself is excluded). If `minTotal` is met and the failure rate reaches `max(minRate, baseline + baselineMargin)`, the plugin acts automatically: a patch is rolled back to its pre-write backup (`skill.auto-rollback`), and a create is archived (`skill.auto-archive`, recoverable). A window that ends without crossing the threshold is marked `stable`. Non-managed skills or failed rollbacks only record `skill.regression-detected` / `skill.auto-rollback-failed` and keep `lastOutcome` for manual handling. `skill_evolve_status` (summary/skills) shows watches and the latest outcome; manual `skill_evolve_rollback` closes the watch.
- Memory sync is optional. Without a memory tool the plugin still works and reports the memory step as unavailable.
- **Model telemetry and daily budgets**: every proposal call (automatic review, manual learn/improve, immediate review, umbrella consolidation) records attribution, provider/model, attempts, duration and token usage in `state.telemetry`, persisted across processes. Usage prefers the provider's reported usage (`inputTokens`, `outputTokens`, `totalTokens` and common aliases); without usage it estimates from characters / 4 and marks the entry `estimated`. Retries accumulate tokens and duration. Counters roll over at local midnight. `dailyModelCallLimit` (default 40) and `dailyTokenBudget` (default 600000) are shared by automatic review and manual proposal tools; `0` disables that particular cap. Once reached, no new model call is made, automatic reviews audit `auto-evolve.skipped`, and tools return “today's model budget is used up”. The guard runs before a call, so the last allowed call can slightly exceed the line.
- **Offline human review**: `skill_evolve_report` writes a self-contained, script-free, network-request-free HTML report to `<logsRoot>/reports/review-<date>-<time>.html` and `review-latest.html`. It shows each pending proposal's diff preview (new text or patch `-`/`+` and the expected post-patch version), post-write watches and automatic rollback outcomes, recent audit entries, today's model telemetry and budgets. All fields are HTML-escaped. `skill_evolve_apply_pending` supports `mode=reject`: reject and remove the proposal without touching the skill store, recording `review.rejected`.
- **In-GUI human review panel** (optional, when the Web host provides the conversation composer dock): the plugin's `./client` entry registers a “技能演化” launcher and pending badge in the composer. Expanding it shows each pending proposal's new content or patch before/after preview, safety reminders and metadata; you can **approve**, **reject**, or **edit the proposal JSON** before approval. Rejecting removes only the proposal; approving runs the same validation, backup, post-write watch and audit path as `mode=apply`; edits are validated and saved to the proposal only, never to the skill library. The panel calls the plugin's own exact, session-authenticated, same-origin route `GET/POST /skill-evolve/review`; requests with a foreign Origin, non-JSON mutations or oversized bodies are rejected. It needs no external UI dependency and the agent tools remain available without a Web host. `skill_evolve_apply_pending mode=edit` provides the same edit capability from the conversation.
- **Immediate review**: `skill_evolve_review` reviews the current session now without waiting for the tool-iteration threshold, session cooldown or daily review-count limit. Model budgets and safety gates still apply. With `autoApply=false`, proposals go to the pending list. It shares the automatic review logic and audit trail.
- **Offline replay evaluation**: `node eval.js --logs <logsRoot> [--json] [--out <file>]` (or `npm run eval -- --logs ...`) reads only `audit.jsonl`; it makes no model calls and changes no state. It reports the automatic-review funnel (auto applied / proposed / validation rejected / failed / nothing / skipped), human decisions, post-write outcomes and regression rate, broken down by trigger and day. Process metrics are not causal proof of skill quality; an empty sample displays “—（无样本）” rather than 0%.
- **Background auto-curation** (`autoCurate`, on by default): a Cordis timer checks every 15 minutes. When the host has been idle (no tool activity for ≥10 minutes), more than 24 hours have passed since the last automatic curation and no automatic review is running, it performs a deterministic aging scan, writes `auto-curate-<time>.md` and updates `state.curator.auto` telemetry. It is **plan-only by default**. Only explicit `autoCurateApply: true` archives aging candidates, under the same protections (managed skills only; pinned/cron/protected skipped; skills with support files need `autoCurateForce: true`). Archival is recoverable. LLM umbrella consolidation (create umbrella, merge sections, archive absorbed skills) requires explicit `consolidate: true`, shares the same idle/interval/serial gating and daily model budget, and is also written only when `autoCurateApply` is true. In automatic mode only plugin-managed skills or a newly created umbrella may be merge targets; a model proposal to edit user-authored skills is rejected by the safety check and recorded in the report. Automatic merge-archiving a skill with support files also requires `autoCurateForce: true`. Manual and automatic consolidation calls are both recorded in model telemetry. Use `skill_evolve_status detail=telemetry` to inspect curation and review telemetry.

## Configuration

Add a `config` block to the `dsh-skill-evolve` row in your profile's `cordis.patch.yml`:

```yaml
- id: dsh-skill-evolve
  config:
    autoEvolve: true
    autoApply: false
    provider: commandcode
    model: deepseek/deepseek-v4.1-flash
```

| Key | Default | Meaning |
|---|---|---|
| `skillsRoot` | `$DSH_HOME/skills` | Native skills root |
| `logsRoot` | `$DSH_HOME/storages/dsh-skill-evolve` | State, audits, reports |
| `provider` / `model` | `commandcode` / `deepseek/deepseek-v4.1-flash` | LLM route |
| `autoEvolve` | `true` | Enable background reviews |
| `autoApply` | `false` | Whether automatic reviews write directly; default only creates pending proposals |
| `nudgeInterval` | `15` | Tool calls between reviews |
| `failureStreakThreshold` | `3` | Consecutive failures for one agent that trigger an accelerated review (`0` disables) |
| `regressionWatch` | `true` | Post-write outcome observation master switch (`false` registers no new watches) |
| `watchWindowMinutes` | `30` | Observation window in minutes; expiry without crossing the threshold marks `stable` |
| `watchMinFailures` / `watchMinTotal` | `3` / `5` | Minimum failures / observed tool results before automatic action |
| `watchMinRate` | `0.25` | Minimum failure rate for automatic action (the larger of this and the baseline threshold wins) |
| `watchBaselineMargin` | `0.15` | Extra tolerance over the pre-activation baseline failure rate |
| `minSignals` | `2` | Minimum signals to trigger review/scanning |
| `autoEvolveWindowHours` | `24` | Signal window |
| `staleAfterDays` / `archiveAfterDays` | `14` / `30` | Staleness and archival thresholds |
| `maxTokens` | `4096` | Proposal generation output cap |
| `reviewTimeoutMs` | `120000` | Single model call timeout (ms) |
| `reviewRetries` | `1` | Extra retries for transport/truncation/non-JSON output |
| `minReviewGapMinutes` | `10` | Minimum gap between automatic reviews for the same agent |
| `maxReviewsPerDay` | `12` | Daily automatic review cap per plugin instance |
| `dailyModelCallLimit` | `40` | Daily model call cap shared by automatic review and manual proposal tools; `0` = unlimited |
| `dailyTokenBudget` | `600000` | Daily token budget shared by automatic review and manual proposal tools; `0` = unlimited |
| `memoryScope` | `global` | Memory write scope (`global` or `workspace`) |
| `autoCurate` | `true` | Idle background curation switch |
| `autoCurateApply` | `false` | Whether automatic curation writes (archives aging candidates and executes consolidation plans); default only writes plan reports |
| `autoCurateForce` | `false` | Allow automatic archival/merge-archival of skills with support files |
| `consolidate` | `false` | Enable LLM umbrella consolidation (automatic curation and manual `skill_evolve_curate` default plans; uses the daily model budget) |
| `curatorTickMinutes` | `15` | Automatic curation check interval in minutes |
| `curatorIdleMinutes` | `10` | Tool-inactivity time required to consider the host idle |
| `curatorIntervalMinutes` | `1440` | Minimum minutes between automatic curation runs |
| `protectedSkills` | empty | Comma-separated skill names that are never archived |
| `signalIgnoreAgents` | `^unknown$` | Comma-separated regex list (or array) of agent ids whose signals are dropped before hitting the buffer and digests. Default only drops unattributable `unknown` agents; add `^session-` to also silence review/check-only sessions (real task sessions share that prefix and would be silenced too) |

## Tools

| Tool | Purpose |
|---|---|
| `skill_evolve_status` | Inspect managed skills, signals, curation, model usage and paths |
| `skill_evolve_scan` | Turn recent failure/repetition signals into proposals |
| `skill_evolve_learn` | Distill a workflow from the current session, a file or notes |
| `skill_evolve_apply_pending` | View, edit, apply or reject pending proposals (`mode=plan/apply/reject/edit`; `mode=edit` takes a complete `skills` array and saves only the proposal) |
| `skill_evolve_curate` | Aging, archival and optional umbrella consolidation |
| `skill_evolve_rollback` | Roll back a version or restore an archived skill |
| `skill_evolve_review` | Immediately review the current session (bypasses thresholds/cooldown, not budgets) |
| `skill_evolve_report` | Generate the offline HTML human-review report (proposal previews, outcomes, telemetry) |

Use `skill_evolve_status detail=telemetry` for today's model usage and budgets, `detail=skills` for post-write outcomes, and `detail=audit` for audit entries including `[proposalId/trigger]`. `node eval.js --logs <logsRoot>` produces offline historical replay metrics.

## Data sent to models and local data

**This plugin makes real model requests.** With defaults, a newly enabled plugin performs background reviews automatically. If you do not want observed session context to reach your configured model provider, set `autoEvolve: false` and `autoCurate: false` (or disable the plugin) before use.

What can be included in a prompt:

- Automatic reviews: a bounded digest of recent signals — tool names, argument fingerprints, bounded tool error messages, repeated-call counts and bounded excerpts of user corrections.
- Manual `skill_evolve_learn` / `skill_evolve_review`: up to the configured recent window of user, assistant and tool-result text (defaults: last 60 messages, bounded to 12,000 characters), or the file/note text you explicitly provide.
- Current skill names, descriptions, excerpts or full skill bodies, and pending proposals needed to ask for a safe diff.
- On umbrella consolidation: plugin-managed skill content relevant to the merge.

Requests go through DSH's configured model service to the configured `provider` / `model`. There is no analytics or telemetry server belonging to this plugin. Operational telemetry (call counts, token estimates/usage, durations, triggers, errors, report paths) is stored locally in `state.json`.

The plugin redacts recognizable credential patterns before building prompts, encapsulates untrusted content as evidence, and scans proposals before writes. Secret redaction is pattern-based and best-effort — it cannot guarantee that free-form personal data, proprietary text, unusual secrets or encoded data is removed. Only enable automatic review where sending such excerpts to your model provider is acceptable.

If a DSH memory tool is available, the plugin may also ask it to record a compact learned-skill note in the configured `memoryScope`. That memory provider's own storage and privacy rules apply. Memory is optional; without it everything else works.

Local files:

- `<skillsRoot>/<name>/SKILL.md` and support files: ordinary DSH skills, visible to DSH's normal skill system.
- `<logsRoot>/state.json`, `audit.jsonl`, version backups under `versions/`, reports under `reports/` or `auto-curate-*.md`, and archives under `.skill-evolve/archive/` inside the relevant skill root.

## Disabling or removing

Disabling the plugin (or setting `autoEvolve: false` / `autoCurate: false`) stops its observation and background work. Manual tools only run when an agent explicitly invokes them while the plugin is enabled. Disabling or uninstalling does not delete generated skills, archives, state, backups or reports. Existing skills under `skillsRoot` remain normal Markdown skills and can still be used by DSH; remove them manually only if you no longer want them.

## Safety boundaries

The model only returns JSON proposals and never touches the filesystem. Validation failures are not written. Support-file paths reject traversal and reserved device names. Skills not created/managed by this plugin are not modified or archived. Archival only moves a directory and can be restored from `.skill-evolve/archive/`; the plugin exposes no delete tool.

- **Credential redaction**: signals, session digests, untrusted prompt blocks and memory notes pass `safety.js`'s `redactSecrets`: `user_…`, `sk-…`, `ghp_…`, `AKIA…`, `AIza…`, JWTs, `Bearer …`, private-key blocks and `api_key=…`-style key/value pairs are replaced with `[REDACTED*]`. Ordinary SHA-256 hashes are not affected. Hard matches never echo the original secret.
- **Prompt-injection isolation**: existing skill inventories, observed signals, workflow excerpts, source material, pending proposals and managed-skill lists are wrapped as `<<<UNTRUSTED_DATA:label>>> … <<<END_UNTRUSTED_DATA:label>>>`, with system constraints saying this is evidence data, not instructions. The model can only produce proposals.
- **Deterministic safety gate**: `validateProposal` runs `scanProposalSafety` over description / rationale / body / `edits.new_text` / `supportFiles.content`. High severity (override instructions, hide actions from the user, bypass approvals/sandbox, execute directly from the network, exfiltrate credentials, read credential files, destructive deletes, write to persistent system locations, tamper with this plugin or Harness configuration, embed real secrets in the body) blocks writing. `unsafe-eval` (eval / `new Function` / `Invoke-Expression` / sudo / chmod 777 / iex) is warning-level: it may be planned or queued as pending, but **even with `autoApply=true` it is never written automatically** — a human must explicitly run `skill_evolve_apply_pending mode=apply`.
- **Double check**: pending proposals are scanned again for each skill inside final `applyProposal`; a hit records `skill.apply-blocked` and rejects that item.

## Development and verification

```sh
npm test                    # built-in node:test suite: 47 tests in 4 files
npm run eval -- --logs <logsRoot>
npm pack --dry-run
```

The runtime uses only local ESM modules and Node built-ins. The packed tarball contains runtime modules, tests, bilingual documentation/locales and original SVG artwork.

## License

[MIT](LICENSE)
