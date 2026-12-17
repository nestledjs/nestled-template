# Security delivery playbook

Use this with the [master plan](./security-master-plan.md) and [control map](./control-and-evidence-map.md).
The plan defines the work. This playbook describes how to start, verify, release, pause and resume
one change. It does not schedule jobs, publish notes, authorize a deployment or contact anyone.

## Session checkpoint

Keep the active record in the appropriate private workspace. Maintain a single current checkpoint
followed by a dated history. Put framework-wide changes to approved policy into reviewed public
documentation. Do not put operational findings, service lists or incident details here.

```text
Date and recorder
Program revision and task IDs
Current phase, owner, reviewer and approval limits
Source branch, base revision, head revision and outstanding local changes
Last verified template release and affected package versions
Completed work and evidence references, with dates
Tests actually run, counts, skips, warnings and failures
Decisions made, rationale and superseded assumptions
Open decisions, owner, due date and work they block
Active exceptions, expiration and compensating controls
Promotion, adoption and recovery status by service
Processes or temporary resources still active
First next action and expected result
Independent work available while blocked
```

When resuming, check the repository and operator records against this entry. If they differ,
reconstruct the sequence from commits, release notes, run results and deployment history. Record
the discrepancy before carrying any completion claim forward. Keep prior results as history.

## Work brief

For every task, answer the following before implementation. If the design is unclear, the first
deliverable is a decision memo or limited experiment using synthetic data.

1. **Outcome.** Name the master plan ID, risk, affected user, protected resource, expected
   behavior, excluded work and the exact decision an operator will be able to verify.
2. **Current evidence.** Link the code and tests at a revision, state what they prove and identify
   missing observations. Determine whether code, configuration, procedure or evidence must change.
3. **Options.** Compare at least the viable choices on security guarantees, failure behavior,
   usability, data retention, runtime cost, engineering effort, compatibility and recovery.
   Record who decides and what would change the decision.
4. **Boundaries.** List affected applications, services, routes, clients, background jobs, providers,
   database objects, packages, generated artifacts and local differences. Keep the real inventory
   private. Define equivalence for operators with custom implementations.
5. **Sequence.** Split work into reviewable changes. Mark prerequisites, safe intermediate states,
   changes that must ship together, feature activation, data migration and eventual cleanup.
6. **Proof.** Identify positive, refusal, failure, recovery and compatibility tests as applicable.
   Specify what will be inspected in the response, database, session, audit records and telemetry.
   State which evidence is local, which comes from CI and which requires an operator.
7. **Delivery.** Assign the implementer, reviewer, deployment owner, support contact and person
   able to stop rollout. Estimate implementation effort, on-call time and ongoing cost separately.
   Choose delivery mode, upgrade note order, release cohort, monitoring window and recovery route.
8. **Closure.** Attach results and limitations. Record the decision on each exception, unresolved
   risk, next review, exact rollback readiness and remaining adoption work. Link the post-change
   observation to the same task.

### Suggested first work briefs

| Work        | First deliverable                                                    | Keep separate                 | Acceptance                                                                                |
| ----------- | -------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------- |
| S03 and S04 | Reconcile guard descriptions and inventory assertions by operation   | Changing access policy        | Reviewer can identify the current policy, enforcement layer, evidence and open gaps       |
| S05         | Test-only emulation lifecycle coverage with typed synthetic fixtures | Changes to identity behavior  | Both ordinary refusal and permitted restoration are verified through the API              |
| S06         | Parameterized delegated permission matrix                            | Altering default role grants  | Permission-specific positive and negative outcomes, including revocation, have assertions |
| S07 and S08 | Separate PRs for organization state and response privacy             | Broad resolver refactors      | Refusals preserve state and every applicable view limits fields as specified              |
| S10 and S11 | Event inventory, durability ADR and isolated pilot proposal          | Platform-wide audit migration | Accepted loss and outage behavior, transaction design, load budget and recovery proof     |

Test-only PRs can share a release when each is independently understandable. If testing indicates
an unfixed security issue, stop public discussion of that behavior. Use the [private reporting
process](../../SECURITY.md), keep work in the advisory's private fork, and ship the fix before a
generic note or disclosure under the [repository policy](../PUBLIC-REPOSITORY-POLICY.md).

## Translate a decision into a release

### Plan the smallest safe unit

- **Independently releasable.** The prior and next clients work with the deployed API, the
  migration is compatible, authorization holds and operators can verify and recover independently.
- **Coupled.** A schema, guard, generator, client or package change needs its counterpart for a
  safe, working state. Describe the complete set and how to validate it as one release. Separate
  review PRs are appropriate only if intermediate versions remain safe and buildable.
- **Breaking.** Specify the minimum compatible baseline, migration path, operator preflight,
  communication, fallback and explicit removal condition. Prefer adding support, migrating,
  observing and then retiring the old contract. Follow the [API lifecycle](https://github.com/nestledjs/nestled-dev-template/blob/d120772d2d5edc03a4ec7102a07f74f7a3caedce/docs/dev/api-contract-lifecycle.md).
- **Urgent.** Use a private, expedited response. Limit collateral changes, preserve review and
  recovery evidence, record deferred checks with deadlines and review them afterward.

Use the [joint December security notes](../../.nestled-updates/upgrade-notes/2026-12-09-org-role-binding-and-invite-token.yaml)
as a precedent for unavoidable coupling. Their patches shared files and needed verification as
a set. Aim for independently buildable updates when practical. A note's `applyAfter` orders work.
It does not by itself make a partial installation safe.

### Choose the path

| Change                                                        | Delivery                                   | Required review                                                                   |
| ------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------- |
| Application code, Prisma, CI, local scripts or reusable tests | `code-patch`                               | Explain the behavior and how to adapt it to local source                          |
| Published library only                                        | `package-release`                          | Verify the actual registry version, requested range and lockfile                  |
| Library and application integration                           | `hybrid`                                   | Resolve published dependencies first, then adapt the local source and verify both |
| Historical or development-only record with no adoption work   | `priority: ignore` when a note is required | Give the reason, keep it non-actionable                                           |
| Operational procedure or installation-specific change         | Restricted operator record                 | Verify separately even when no framework release is involved                      |

For a package change use the [repository release process](../../AGENTS.md), confirm project-specific
rules, scope the release, version through the prescribed tooling, tag only the landed revision
after successful publication and verify registry and tag agreement. Account for dependency cascades.
Published versions cannot be undone by reverting a source PR. Plan a compatible corrective version.

### Prepare the change and upgrade note

- [ ] Start ordinary work on a task branch from current `origin/develop`. Preserve existing
      user changes. Land by reviewed PR to `develop`. Observe the private security procedure above.
- [ ] Reconcile the intended control with the [threat model](./threat-model.md), operation policy
      and existing tests. Include the minimal compatible change and the verifying assertions.
- [ ] Specify prerequisites, affected paths present in downstream source, intent, rationale,
      package versions, safe skip conditions, equivalents, dependencies, migration order,
      environment changes, expected restarts, worker impact, operator steps and verification.
      Explain how an operator recognizes a failed or partial installation.
- [ ] Follow [note authoring](../../.nestled-updates/upgrade-notes/README.md). Share only generic,
      template-relative instructions. Spell out package and lockfile changes explicitly. If two
      notes edit the same file, declare order. Avoid replaying archived history. Treat a justified
      skip as a recorded decision and verify the equivalent safeguard where applicable.
- [ ] Review Prisma migrations for existing data, lock duration, contention, concurrent writers,
      prior checksums, resource use and old API compatibility. Test upgrades with representative
      synthetic history and a fresh database. Document when a maintenance window is needed.
      The [authentication rollout](../auth-record-rollout.md) illustrates why order matters.
- [ ] State who can authorize activation and rollback. Establish the last compatible version,
      recovery proof, partial failure behavior, signal thresholds and communication route before
      starting. Version configuration and evidence formats alongside behavior.

## Verification menu

Run appropriate checks from the repository root using pinned dependencies. The following are
reference commands for future changes. Record the exact revision, toolchain, time, target, filters,
cache status, output totals and exceptions for each run. A command listed here is not a run result.

**Documentation, guard and upgrade checks**

```bash
git status --short --branch
git rev-parse HEAD
git diff --check
pnpm format:check
pnpm run nestled-doctor
pnpm template:validate-upgrade-notes
```

**Focused verification and the original review selection**

```bash
pnpm nx run-many -t test -p api-utils api-custom --parallel=1 --skip-nx-cache
pnpm nx e2e api-e2e -- src/security/permissions.spec.ts src/security/data-isolation.spec.ts src/security/organization-role-binding.spec.ts src/auth/account-confirmation.spec.ts src/auth/auth-crud-invariants.spec.ts src/auth/auth-generation.spec.ts
```

Add new suites to the selection as coverage expands. Run the full API end-to-end suite for
release verification. Use [the test harness](../../apps/api-e2e/README.md) with local disposable
PostgreSQL, isolated Redis, mock providers and a free test API port. It migrates and seeds data.
Never point it at an existing service database. Check the expected port first. Stop only processes
started by the task. Verify their shutdown. `api-e2e:test` covers test support. `pnpm test` does
not exercise the database-backed API.

**For schema or selection changes**

Use `pnpm db-update` for a Prisma schema change under the [repository workflow](../../AGENTS.md).
Inspect regenerated artifacts. Do not hand-edit generated files. The workflow includes schema
and SDK generation. For changed selections and refreshed schema, run the applicable checks.

```bash
pnpm verify:selects
pnpm verify:select-coverage
pnpm verify:fragments
pnpm verify:session-decisions
```

Schema and selection consistency cannot establish authorization. Review the viewer, organization,
role and permitted fields independently. Check REST, SDK, external clients and generated admin
operations against the same approved contract.

**For release candidates, according to scope**

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm nx e2e api-e2e
pnpm build:api
pnpm build:web
pnpm audit
```

Check relevant [CI jobs](../../.github/workflows/ci.yml), including secret scanning, generated
artifacts and the affected build matrix. Confirm the expected tests actually ran and failed
assertions would fail CI. Record stale outputs, skipped suites, unverified dependencies and
intermittent failures. Escalate suspect dependency findings for private review according to the
[dependency policy](./dependency-review.md).

## Promotion and adoption

1. **Verify source.** Match approved revision, note set and published dependency versions. Test
   the complete set. Check that public diffs, sample data and logs contain no private identifiers.
2. **Verify promotion.** Follow the established promotion process. Use the
   [bootstrap document](https://github.com/nestledjs/nestled-dev-template/blob/d120772d2d5edc03a4ec7102a07f74f7a3caedce/docs/dev/public-template-bootstrap.md) for repository roles only.
   Routine releases do not repeat the one-time reset. Check the clone-facing documentation,
   dependencies, generated artifacts and upgrade order. Verify an independent fresh clone and
   a representative upgrade before treating a release as ready.
3. **Validate privately.** Rehearse each operator's adaptation on a branch and isolated database.
   Compare supported versions, package drift, custom code, data readiness, configuration, worker
   activity and backup restoration proof. Account for locally implemented equivalents.
4. **Pilot deliberately.** Choose a representative, recoverable service. Confirm approved limits
   and on-call availability. Verify migrations, service health, core permitted workflows, documented
   refusal outcomes using authorized checks, background jobs, audit delivery and monitoring.
   Use production observations and approved smoke checks. Keep synthetic security tests isolated.
5. **Observe before expanding.** Compare to the pre-change baseline over the agreed window,
   including a normal use period and relevant scheduled jobs. Require explicit reviewer acceptance.
   Expand in small groups that include meaningful variations. Record evidence per service.
6. **Close the release.** Compare the installed and intended revisions, local changes, remaining
   exceptions and operator steps. Record recovery readiness and next review. Track public feed
   publication separately from verified adoption. Public adopters select their own timing.
   No operator monitoring is assumed.

### Stop and recover

| Signal                                                               | Immediate action                                                                              | Required proof before continuing                                                   |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Unexpected permission, identity or cross-tenant result               | Halt expansion, contain the affected capability and open a restricted incident                | Scope, verified correction, refusal and permitted results, incident owner approval |
| Migration failure or inconsistent records                            | Hold affected writes if needed, record applied migrations and determine a safe forward repair | Data integrity, migration state and compatible API verified                        |
| Lost audit events or growing delivery backlog                        | Pause expansion, preserve logs and reconcile durable state                                    | Reviewed loss window, repaired delivery, bounded backlog, tested reconciliation    |
| Excessive denials, sign-in errors, latency or job failures           | Compare baseline, pause activation and invoke the pre-approved recovery option                | User journeys, jobs, health and performance back within limits                     |
| Missing evidence, incomplete dependency set or unavailable responder | Hold the cohort and assign an owner                                                           | Evidence restored, compatible components verified and responders available         |

Use a previous build only if it remains compatible with data, credentials and the security
requirement. Otherwise use a forward correction or contain the feature. Keep completed migrations
and audit history intact. A database restore needs explicit authorization, a known recovery point,
a reconciliation plan for intervening writes and proof from an isolated restoration. Never
silently resume after a failed control or roll back into a known unsafe state.

## Doctor and CI promotion

Use [Doctor](https://github.com/nestledjs/nestled-dev-template/blob/d120772d2d5edc03a4ec7102a07f74f7a3caedce/docs/dev/doctor.md) and [security evaluations](https://github.com/nestledjs/nestled-dev-template/blob/d120772d2d5edc03a4ec7102a07f74f7a3caedce/docs/dev/security-evals.md) as the starting
point. Check the installed version and existing rule behavior first. Preserve changed-line and
guard regression checks that already block work.

1. Specify the guarantee and what the rule can observe. Include a conforming fixture, a failing
   fixture, a justified alternate implementation and an unavailable-input case.
2. Run a new check in reporting mode on a fresh clone and representative customized code. Record
   false positives, missed cases, runtime impact, owner feedback and a clear repair message.
3. Review results with maintainers. Publish the minimum tool version, applicability, remediation,
   migration window and exception policy. Confirm unsupported inputs are reported as unknown.
   Decide D10 before enabling a required gate. Keep judgment-dependent checks with reviewers.
4. Roll out the gate in stages. Test it on genuinely changed code with fresh outputs. Review
   exception growth, expiry and regressions. If a new rule malfunctions, require an equivalent
   manual review until repaired. Never weaken the protected behavior to silence a rule.

A proposed **local** report includes control ID and version, applicable component, source
revision, run time, command or review method, result, evidence age, limitation and next action.
Use `pass`, `fail`, `warning`, `unknown`, `manual review` and `not applicable with reason`.
A static rule can establish a declaration. A test can establish an observed outcome. The operator
still needs evidence for the deployed period. Never output a global compliance verdict.

## Incident and recovery exercise

Use a synthetic scenario for rehearsal. For a real event, activate the operator's restricted
incident process immediately. See [NIST incident response guidance](https://doi.org/10.6028/NIST.SP.800-61r3).

1. The responder timestamps the report, records source and uncertainty, assigns a lead and limits
   access to evidence. An unexplained signal warrants triage. A missing test alone is a coverage gap.
2. Preserve records and their provenance while containing ongoing harm. Restrict implicated
   privileges, revoke affected sessions including actor-owned emulation sessions and rotate exposed
   credentials with service continuity in mind. Preserve a trusted recovery route.
3. Reconstruct actor, effective identity, affected service, tenant, action, object, outcome and
   time window. Review available audit, security, session and deployment records. Use the
   [review guide](./authorization-review.md) to interpret incomplete evidence. Separate confirmed
   disclosures and changes from possible exposure and unknowns.
4. Engage privacy, legal and contractual owners for required notices and deadlines. Record who
   decides, the basis, communication approvals and times. Use private template reporting for a
   suspected shared defect. Keep installation details in restricted operator records.
5. Restore approved roles, credentials and data. Reconcile ownership, unauthorized invitations
   and other durable changes. Verify the corrective control, permitted access, refusals and
   monitoring. Obtain recovery approval and watch for recurrence.
6. Review the timeline, explain what was missed, update the control map and create corrective
   actions with deadlines. Rehearse again and verify closure. Retain original evidence.

## Review cadence and scorecard

These are proposed operating intervals. Align them with service commitments, risk, capacity and
the examining firm's needs. They are not prescribed SOC 2 frequencies.

| Trigger                           | Proposed review                                                              | Evidence to retain privately                                   |
| --------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Every relevant change             | Scope, approvals, tests, migration, release and rollback                     | Revision, build, review, outcome and deployment reconciliation |
| Ongoing or on alert               | Access events, audit delivery, backup completion and service health          | Signal history, response owner, disposition and gaps           |
| Weekly                            | Rollout status, failed controls, open decisions, evidence failures           | Prioritized actions, owners and expected closure               |
| Monthly                           | Control populations, evidence quality, exception aging and changes to scope  | Review record and sampled re-performance                       |
| Quarterly or on material change   | Privileged access, recovery exercises, supplier changes and unresolved risks | Decisions, removals, measured recovery and retests             |
| Before the agreed reporting cycle | Commitments, scope, control design, criteria revision and report claims      | Approval, action plan, revised description and review date     |

Use denominators and show unknowns. Report verified services over applicable services, covered
authorization decisions over documented decisions, reconciled events over expected durable events,
reviewed changes over deployed changes, current evidence over evidence due, overdue exceptions by
risk and recovery tests meeting both objectives over tests due. A missing expected population is
**unknown**. A missed due date stays visible. Avoid averaging critical failures into a single score.

## Private record templates

Copy the following fields into a restricted tracker. Never fill them with real installation
information in the public repository.

- **Decision** — ID, question, alternatives, recommendation, evidence, approver, decision date,
  consequence, affected work, revisit condition and superseded decision.
- **Risk or exception** — service, control, risk, scope, reason, compensating action, residual
  impact, accepting authority, expiration, remediation owner, retest and closure evidence.
- **Rollout** — baseline, release, package versions, note IDs, prerequisites, adaptations,
  tests, backups, migration, stopped or restarted services, deployment time, observation
  window, stop conditions, approval, recovery procedure and measured result.
- **Exercise** — scenario, participants, objective, assigned decisions, start and finish,
  expected and observed results, integrity check, notification decisions, unresolved actions
  and next exercise.
- **Evidence** — control, service population, period, source, collection time, integrity reference,
  count, exclusions, owner, reviewer, finding, disposition, retention and access rules.

Finish every session by updating the [checkpoint](#session-checkpoint). The next reader should be
able to name a single action, its prerequisites and the evidence that will let them move on.
