# Composed extra-env transport probe

Issue [#974](https://github.com/mfrancza/agentic-development-workflow/issues/974); results below are reported by the sandbox operator in the [probe result](https://github.com/mfrancza/agentic-development-workflow/issues/974#issuecomment-8298368319) and the preceding issue comment. The developer App token used to prepare this report cannot access the private sandbox, so the run, fixture contents, and cleanup could not be independently verified.

## Run and fixtures

- [Run 53245185115](https://github.com/mfrancza/agentic-workflow-test/actions/runs/53245185115), attempt 1, `workflow_dispatch`: four jobs reported successful.
- Sandbox: `mfrancza/agentic-workflow-test`, branch `validation/extra-env-974`, commit `04e78d5a1e29e11e3e1234458ea48a63a08868dd`; sandbox main base `aafac1d4844d9167f99467ff754244be12a43f10`.
- Upstream main at the time: `3857359e07960eff9e725b12f02fa507b8243996`. The stand-in probe called no upstream workflow and checked out no helpers; there is no candidate reusable or helper ref. Local reusable calls resolve at the sandbox commit above.
- Sandbox fixtures: `.github/workflows/credential-canary.yml`, `.github/workflows/extra-env-orchestrator.yml`, and `.github/workflows/extra-env-worker.yml`.
- Synthetic canaries were temporary repository secrets, not App or model credentials. The operator reported cleanup of the canaries and disposable branch was pending; confirm cleanup with the maintainer.

The operator supplied this caller YAML:

```yaml
name: Credential canary
run-name: Composed extra-env probe (#974) on ${{ github.ref }}

on:
  workflow_dispatch:

permissions: {}

jobs:
  direct:
    uses: ./.github/workflows/extra-env-worker.yml
    with:
      expect: composed
    secrets:
      AGENT_EXTRA_ENV: |
        PROBE_PLAIN=${{ secrets.CANARY_PLAIN }}
        PROBE_SPECIAL=${{ secrets.CANARY_SPECIAL }}
        PROBE_MISSING=${{ secrets.CANARY_MISSING }}
        PROBE_LAST=${{ secrets.CANARY_PLAIN }}

  nested:
    uses: ./.github/workflows/extra-env-orchestrator.yml
    secrets:
      AGENT_EXTRA_ENV: |
        PROBE_PLAIN=${{ secrets.CANARY_PLAIN }}
        PROBE_SPECIAL=${{ secrets.CANARY_SPECIAL }}
        PROBE_MISSING=${{ secrets.CANARY_MISSING }}
        PROBE_LAST=${{ secrets.CANARY_PLAIN }}

  omitted:
    uses: ./.github/workflows/extra-env-worker.yml
    with:
      expect: omitted
```

The orchestrator forwarded `AGENT_EXTRA_ENV: ${{ secrets.AGENT_EXTRA_ENV }}` to two matrix legs of the worker.

## Reported assertions

The direct worker and both nested matrix legs each passed checks for four records, a matching plain value, a matching value containing equals signs, both kinds of quotes, backslashes, dollar signs, backticks, percent signs, hash signs and spaces, an empty value for the missing secret, and a matching record after the missing one. The operator reported exact-value assertions via SHA-256; no values or digests are recorded here. The omitted-secret job received an empty bundle. The operator also reported that neither canary appeared in the run log.

## Limits

- This demonstrates the reported composition and nested forwarding only within one sandbox repository using stand-in workflows. Actual cross-repository calls to the production reusables remain for #977 or #981.
- Cross-organization transport is unvalidated and the support claim remains gated pending an approved separate-owner fixture (#960).
- The caller's secret mapping cannot compose environment-scoped secrets: the operator reported that an [earlier canary run](https://github.com/mfrancza/agentic-workflow-test/actions/runs/52833666256) delivered no environment secret to an unbound job. Account for this limit in adopter design and documentation. The temporary repository-secret exception reported on the issue is specific to this probe, not a change to the sandbox boundary for App and model credentials.
- This is not evidence for parsing, reserved names, per-value masking, artifact redaction, or end-to-end agent behavior. Those remain with their implementation and integration tasks.
