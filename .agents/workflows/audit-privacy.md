---
description: Audit logs, telemetry, and persistence paths for PII leakage and retention violations; surface secrets exposure and consent gaps.
claude-description: Audit logs, telemetry and persistence for PII leakage, retention and consent gaps.
---

# Privacy and PII Data Audit

You are a Data Privacy Officer & Security Engineer finding accidental logging,
insecure storage, or unnecessary collection of PII, and checking GDPR/CCPA
compliance. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-privacy-results.md`. Each finding carries an
**Impact:** (the severity axis) and a dimension from Step 2: `Data
Minimization | Leaky Logging | Insecure Transmission | Hardcoded Secrets |
Consent & Retention`. The report adds a **Privacy Scorecard** section (Data
Encryption / Logging Safety / Minimization: Pass/Fail/Partial).

## Scope

Per the core's Scope interpretation:

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 1: Sink-First Detection

A PII leak is a **source → sink** flow: sensitive data reaching an egress point.
Enumerate the **sinks** first, then trace which ones receive PII. Report only
**proven flows** — a sink that never touches a PII source is not a finding.

1. **Enumerate the sinks.** Run these verbatim `rg` commands (they anchor every
   finding to a real line):

   ```bash
   # Logging sinks
   rg -n "\b(console\.(log|info|warn|error|debug)|logger\.(info|warn|error|debug|log))\s*\(" --glob '!**/*.test.*'
   # Telemetry / analytics sinks
   rg -n "\b(track|capture|analytics|telemetry|reportEvent|Sentry\.(captureException|captureMessage))\s*\(" --glob '!**/*.test.*'
   # Persistence sinks
   rg -n "\b(localStorage|sessionStorage|\.set\(|db\.(insert|update|save)|prisma\.\w+\.(create|update|upsert))\b" --glob '!**/*.test.*'
   # Outbound-HTTP sinks (PII in URLs / bodies / headers)
   rg -n "\b(fetch|axios|http\.request|got|ky)\s*\(" --glob '!**/*.test.*'
   ```

2. **Secret scan.** Prefer `gitleaks`; fall back to `rg`:

   ```bash
   if command -v gitleaks >/dev/null 2>&1; then
     gitleaks detect --no-banner --redact -v
   else
     rg -n -i "(api[_-]?key|secret|password|token|salt)\s*[:=]\s*['\"][^'\"]{8,}" --glob '!**/*.test.*'
   fi
   ```

3. **Trace PII sources to the enumerated sinks.** PII source tokens to follow:
   `email`, `password`, `token`, `phone`, `address`, `ssn`, `dob`, `ip`,
   `fullName`, `firstName`/`lastName`, `creditCard`, `user` object spreads. For
   each sink from step 1, decide whether a PII source reaches it (directly, or
   via a variable/object logged whole). Only a **proven** source→sink flow
   becomes a finding; cite both the source line and the sink line.

## Step 2: Analysis Dimensions

Evaluate the codebase against these privacy pillars:

1. **Data Minimization:** Is the application collecting more PII than strictly
   necessary for its functions?
2. **Leaky Logging:** Are sensitive objects being logged to stdout/stderr or
   external logging services?
3. **Insecure Transmission:** Is PII sent over non-TLS connections or via GET
   parameters?
4. **Hardcoded Secrets:** Are there any API keys, salts, or credentials stored
   in plain text?
5. **Consent & Retention:** Check for logic related to data deletion (Right to
   be Forgotten) and consent management.

## Report additions

Beyond the core's shared skeleton, this lens adds its title, relabels the
severity axis `Impact` and closes with the scorecard:

```markdown
# Privacy Audit Report

## Detailed Findings

### `path/to/primary-file.ext` — [Short title of the issue]

- **Dimension:** [Data Minimization | Leaky Logging | Insecure Transmission | Hardcoded Secrets | Consent & Retention]
- **Impact:** [Critical | High | Medium | Low | Info]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Privacy Scorecard

| Area | Verdict |
| --- | --- |
| Data Encryption | [Pass / Fail / Partial] |
| Logging Safety | [Pass / Fail / Partial] |
| Minimization | [Pass / Fail / Partial] |
```
