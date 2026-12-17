# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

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
