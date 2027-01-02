# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [0.6.9] - 2027-01-02

### Fixed

- Restored mounting on DSH 0.4.1-alpha.2. Cordis now validates a plugin apply
  result as an effect; returning the plain runtime diagnostics object caused
  `Invalid effect` and unloaded the plugin. The entrypoint returns `undefined`
  and leaves cleanup/ownership to the registered context effects.

## [0.6.8] - 2026-12-29

### Changed

- The **技能演化** review dialog is compact now: 410px wide by 320px tall at
  most, with tighter padding, one-line empty state and shorter hint copy.
- Skill descriptions, patch previews, new bodies and support files start
  collapsed behind a per-skill disclosure; expanding one preview keeps its
  text height bounded and the dialog itself scrolls.
- The inline proposal editor uses a shorter textarea, reducing its footprint
  without changing edit/validate behavior.

## [0.6.7] - 2026-12-29

### Added

- **In-GUI human review panel**: a plain-JS `./client` entry registers a
  “技能演化” launcher with a pending badge in the conversation composer dock.
  It renders each pending proposal's create body or patch before/after preview,
  metadata and safety reminders, and lets a person approve, reject or edit the
  proposal JSON before approval. Approve reuses the existing validation,
  backup, post-write watch and audit path; reject leaves the library untouched.
- **`skill_evolve_apply_pending mode=edit`**: replace a pending proposal's
  `skills` array and re-run the same `validateProposal` used at apply time
  without writing any skill file. `edit` records `review.edited` and an
  `editedAt` timestamp, then `plan`/`apply`/`reject` continue as before.
- **Partial-apply safety**: when one skill in a proposal lands and another
  fails, only the failed entries stay pending (with their error removed from
  the stored entry) so retrying does not duplicate a successful write.
- **Review route** (`GET/POST /skill-evolve/review`, `auth: 'required'`): an
  exact, same-origin JSON endpoint backing the panel. Its handler rejects
  foreign `Origin`, cross-site mutation requests, non-JSON mutations, unknown
  actions and bodies over 512 KiB. Registration waits for the optional
  `webServer` service through a scoped effect, so plugins that mount before
  the web server still get the route, while headless hosts keep mounting
  tools normally.
- Tests for edit validation, patch `baseHash` round-trip, reject, partial
  failure/retry, HTTP origin/content-type guards and client slot registration
  (`test/review.test.js`, `test/review-panel.test.js`).

### Fixed

- Wait for the host `webServer` service before registering the review route.
  Reading `ctx.get('webServer')` during `apply()` returned `undefined` when
  the plugin loaded first, leaving the running GUI panel stuck on HTTP 404.

## [0.6.6] - 2026-12-28

### Fixed

- **Curator section ceiling**: LLM umbrella consolidation now applies the
  `MAX_SKILL_SECTIONS` (24) ceiling at plan time, before authoring or applying.
  Managed skill inventories in both the all-in-one and staged prompts show
  `已有二级小节 n/24（剩余 m）`, and the planner is told not to target a full
  umbrella. The staged path reserves one slot per section-authoring call, so
  two merges into a 23-section umbrella can no longer both call the model and
  then fail at apply time. Over-ceiling merges are skipped with an explicit
  reason, and a new umbrella body over 24 sections is rejected during
  validation. This fixes the 2026-12-27 curator pass that failed both merges
  (`call-repeat-guard` and `bulk-fetch-fallback-reporting` →
  `tool-call-reliability`) after the umbrella had reached 24 sections.
- **No archive without merge**: a source named by a consolidation stays
  claimed even if that merge is rejected. A duplicate pruning entry for the
  same source is now ignored, so a rejected merge can no longer be followed by
  archiving the source without its content being merged.

## [0.6.5] - 2026-12-26

### Fixed

- **Signal noise**: `unknown` (unattributable) agents no longer pollute the
  signal buffer by default; `tool-chain` now requires a full six-call window
  with at least three distinct tools (a single `pwsh>pwsh>…` or `read>read>…`
  run is bookkeeping, not a reusable workflow); bookkeeping tools
  (`plugin_manager`, `memory_update`, `handoff_*`, `todo_write`,
  `ask_user_question`, `decompress`, `skill_evolve_*`) no longer emit
  `tool-repeat`. New `signalIgnoreAgents` config (comma-separated regex list,
  default `^unknown$`) drops matching agent ids before recording; add
  `^session-` to silence review/check-only sessions (real task sessions share
  that prefix and would also be silenced).
- **Section ceiling preflight**: `validateProposal` now rejects a `patch`
  section append that would pass `MAX_SKILL_SECTIONS` (24) at validation time,
  pointing the model at `edits`, instead of accepting the proposal and failing
  at apply time. Prompt inventory shows `（已有二级小节 n/24）` and the authoring
  standards spell out the ceiling.
- **Curator cascade**: new umbrella names are now validated with
  `validateDescription` (respecting `maxDescriptionChars`, default 60) and the
  non-staged planner applies the same name/description/body-length/exists
  checks as the staged one. A merge/prune whose target umbrella was rejected
  is skipped at plan time with an explicit reason; it no longer reaches
  `applyCuratorPlan` and fails with `目标技能 … 不存在`.
- **Curator no-model retry**: when `resolveModel` reports the provider is not
  registered, the next consolidation attempt now waits one curator tick
  instead of the full 24-hour interval. A real planned/applied pass keeps the
  normal cooldown.
- **Honest autoApply audit**: `auto-evolve.applied` is written only when at
  least one skill actually landed, and names only the successful skills.
  Failures (partial or total) get `auto-evolve.failed` with the failing
  skill(s) and error detail instead of a misleading `applied` entry.
- `topSectionCount` is exported from the store for reuse by proposal validation,
  prompts and tool inventories.

## [0.6.4] - 2026-12-23

### Fixed

- Section appends now reject **paraphrased near-duplicates** and growth past a
  section ceiling. `#patchSkillLocked` compares the incoming `##` section with
  every existing section using a word-trigram containment score plus heading
  similarity; a block that mostly restates an existing section under a
  reworded or re-punctuated heading (e.g. `Repeated-Call Stop Rule` vs
  `Repeated Call Stop Rule`) fails with `SECTION_NEAR_DUPLICATE` before any
  backup or version is written. A managed skill may hold at most
  `MAX_SKILL_SECTIONS = 24` named sections; adding past it fails with
  `SKILL_SECTION_LIMIT`. Very short additions (fewer than 24 word trigrams)
  are not compared, so ordinary small additions are unaffected. Context: the
  `tool-call-reliability` umbrella had grown to 37 sections (~33 KB) through
  repeated rewrites of the same rules (shipped library was condensed to
  13 sections / ~15.7 KB separately).
- `#mergeDiskState` no longer lets a stale in-memory `active` copy resurrect an
  archived skill on the next `saveState()`. Two records are compared by the
  newer of their last activity and `archivedAt` (ties prefer `archived`);
  counters such as `useCount` still merge as a union. `#archiveLocked` also
  refreshes `lastActivityAt`, so the archive transaction post-dates older
  activity stamps.
- Curator consolidation: a source already archived by a merge is no longer
  pruned a second time — that second prune produced the recurring
  `archive <name>: 技能 <name> 不存在` failure on merge runs. Re-applying the
  same plan is a no-op for such a source. After the pass, `autoCurator`
  recounts merges and prunes from the actual skill directories, so the report
  no longer counts a merged-and-archived source as a failed prune.

### Added

- Regression tests covering paraphrased near-duplicate rejection, the
  24-section ceiling, stale-active-copy merge protection, and idempotent
  merge + prune application.

## [0.6.3] - 2026-12-20

### Changed

- The `tool-repeat` signal no longer counts repeated **read-only / status /
  inspection** tool calls (`read`, `grep`, `glob`, `cordis_inspect`, `get_goal`,
  `skill_evolve_status`, `memory_*`, `job_*`, `list_*`, `present`, `wait_agent`,
  …). Repeating those is agent bookkeeping, not a retry worth proposing a skill
  over — live measurement showed read-only repeats made up ~69% of `tool-repeat`,
  flooding the model's proposal window with session noise. Write-capable repeats
  (e.g. `apply_patch`) and all failures still produce their usual signals.

## [0.6.2] - 2026-12-20

### Fixed

- Re-applying a `section` addition to an already-managed skill no longer creates
  a verbatim duplicate block. `#patchSkillLocked` now dedupes before appending:
  if the exact proposed section already exists anywhere in the body, the
  duplicate patch is a no-op instead of appending the same block again. This
  fixes the repeated section-patch symptom where skills accumulated identical
  `## ...` blocks after multiple auto-evolve proposals.

## [0.6.1] - 2026-12-19

### Fixed

- Curator consolidation no longer loses the whole plan when a single combined
  model response hits the output limit and its retry is still truncated. It
  first asks for a small decisions-only outline (up to 2 umbrellas and 3 merge
  groups), then asks for each umbrella body and each new section in a separate
  JSON response. The normal all-in-one plan remains the first attempt.
- A failed or truncated item is skipped with a diagnostic instead of aborting
  independent merges, and merges/prunings into an umbrella whose body was not
  generated are skipped. Existing sources are not archived by the skipped plan.
  Telemetry counts the staged calls as one logical curation call and aggregates
  their attempts and token usage, while keeping the recovered truncation visible.
- Model calls can receive stage-specific guidance for the retry after a
  truncated response, so each staged call asks only for its own compact JSON
  body or section. The consolidation prompts also encourage compact output.

## [0.6.0] - 2026-12-18

First public release, published as `dsh-skill-evolve-plugin`. The in-DSH plugin
id and the `managed_by` marker remain `dsh-skill-evolve`.

### Added

- Signal observation for tool failures, repeated calls, failing tool chains,
  user corrections and skill use.
- Review pipeline that asks the configured DSH model for a bounded JSON
  proposal, validates it, retries truncated or malformed output within limits,
  and applies validated `SKILL.md` changes only through the host-owned store.
- Versioned skill store with backups, rollback, reversible archival, stale-skill
  classification, audit log and protection for non-managed skills.
- Opt-in automatic reviews with signal, failure-streak and cooldown triggers,
  configurable daily call/token budgets, and watch-mode regression detection.
- Background curation with idle detection, plan-only default, optional managed
  umbrella consolidation, and guards for user skills, packages and telemetry.
- Persistent token telemetry with real usage when the model adapter reports it
  and a clearly marked character-based estimate otherwise.
- Eight agent tools: `skill_evolve_status`, `skill_evolve_scan`,
  `skill_evolve_learn`, `skill_evolve_apply_pending`, `skill_evolve_review`,
  `skill_evolve_report`, `skill_evolve_curate` and `skill_evolve_rollback`.
- Offline audit replay (`node eval.js --logs <dir>`) and a self-contained,
  script-free HTML review report.
- Optional bridge to a DSH memory tool, with no hard dependency on one.
- Publication metadata: `engines.dsh`, bilingual display metadata, original
  icon and feature illustration, MIT license and English/Chinese READMEs.

### Security

- Secret-pattern redaction before prompt construction, untrusted-data framing
  for observed content, prompt-injection/dangerous-action scanning and
  pre-write validation.
- `autoApply` and `autoCurateApply` default to `false`. High-severity proposals
  and warning-level unsafe evaluation proposals are parked for explicit review
  even when automatic apply is enabled.
- No network telemetry of its own: model requests go through the profile's
  configured model service, and operational state stays in the local DSH home.
