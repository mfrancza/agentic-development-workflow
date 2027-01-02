## Protected approval gate reconcile migration

Compared with v0.5.0, `ENABLE_PROTECTED_APPROVAL_GATE_RECONCILE_MINUTES` now selects a UTC cadence of 5, 10, 15, 20, 30, or 60 minutes (default 10), instead of a minimum time since the last successful sweep. Scheduled sweeps skip while the gate is disabled. Manual-only reconcile is the recommended default: remove the caller's `schedule` block and retain `workflow_dispatch`. To keep scheduling, update the caller schedule and concurrency blocks along with the reusable pin; unsupported intervals must be changed before upgrading. See the [adoption guide](https://github.com/mfrancza/agentic-development-workflow/blob/main/docs/adopting.md#choosing-whether-to-schedule-reconcile) for migration, rerun limits, and recovery.

## Agent CLI upgrades

Both images now pin Claude Code 2.1.354, Codex 0.178.0, and Grok Build 1.0.122. Claude Code resolves the bare `sonnet` and `opus` names, and this upgrade is expected to move them from 5.5 to 5.6 on most providers before any label changes. Availability and defaults vary by provider and plan. Opus 5.6 requires data retention unless the organization is confirmed for zero data retention with it; `model:opus` runs may fail for organizations using zero data retention. Operators can set `ANTHROPIC_DEFAULT_OPUS_MODEL` to retain Opus 5.5 where supported.
