# Nestled security and SOC 2 readiness master plan

**Start here · Planning baseline 2026-12-15 · Source reviewed at `d120772`**

Make security a maintained feature of Nestled. A new application should start with documented,
tested protections. An existing application should be able to identify what changed, verify its
own implementation and show who reviewed the result. A service operator should be able to produce
evidence for a defined period without reconstructing it from memory.

**Current position.** The initial authorization review is complete. The first uncompleted task is
**S01**. No operator assessment, readiness conclusion, downstream adoption, examination or
release is recorded by this plan. Work IDs below are local references, not issue numbers. The
plan proposes work and sequencing. It authorizes no production action.

**Read with the [scope, attack surface and rollout addendum](./scope-attack-surface-and-rollout.md)**
for four proposed releases, review tasks S26–S38, testing and adoption evidence.

## How to use this plan across sessions

1. Read the latest private handoff for operator work and this page for framework work. If there
   is no handoff, create a private copy of the [checkpoint](./security-delivery-playbook.md#session-checkpoint)
   and begin with S01. Keep sensitive records out of this repository.
2. Check the current branch, revision, outstanding changes and repository guidance. Compare with
   the last checkpoint. Preserve work in progress. Verify whether cited tests, decisions and
   upgrade notes still describe the checked-out release before relying on them.
3. Pick the first unfinished task whose inputs are available. If it requires a decision, prepare
   the alternatives, owner and evidence, log the dependency, then take the next independent task.
   Evidence collection and operational discovery start during Phase 1.
4. Turn that task into a bounded plan with [the work brief](./security-delivery-playbook.md#work-brief).
   Implement only within the authorized scope. Keep separate records for implementation, testing,
   publication, installation and operation. A merged change proves only one of those steps.
5. At the end, leave the revision, result, evidence location, open decisions, rollback status and
   **one exact next action**. Cross out a task only after someone can reproduce its acceptance
   check. For framework work, use a reviewed PR and update these docs when expectations change.

| What you need                                              | Where to start                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| What was checked and what remains uncertain                | [Authorization review and test results](./authorization-review.md)                                    |
| First deliverables, dependencies and open decisions        | [Program decisions](#program-decisions) and [the six phases](#phase-1-establish-the-standard)         |
| Proposed control owners, tests, evidence and SOC 2 mapping | [Control and evidence map](./control-and-evidence-map.md)                                             |
| How to turn tasks into plans, release, recover and resume  | [Delivery playbook](./security-delivery-playbook.md)                                                  |
| What can go into a public PR or upgrade note               | [Public repository policy](../PUBLIC-REPOSITORY-POLICY.md) and [private reporting](../../SECURITY.md) |

## Program decisions

### Agreed direction

- Run one coordinated security program with small, verifiable releases. Use the early adoption
  window to make necessary foundational changes. Preserve independent recovery wherever possible.
- Build reusable safeguards and checks upstream. Require each operator to verify its deployment,
  including local customizations. Support new clones and upgrades from older baselines.
- Begin with the evidence gaps already identified. Improve detection and audit durability
  alongside authorization. A confirmed security defect takes the private response path immediately.
- Specify the guarantee, automate what is observable, then promote reliable new checks from
  warning to blocking. Keep existing blocking controls active. Humans own business intent,
  risk acceptance, operating evidence and publication decisions.
- Pursue SOC 2 readiness. Seek early input from an independent CPA firm on scope and evidence.
  Keep framework capabilities, organizational controls and service-specific evidence distinct.
- Preserve operator privacy. Public adopters should be able to assess their own installations
  locally. No central reporting of installation identity or customer data is part of this plan.

### Decisions already made in the repository

The [threat model](./threat-model.md), [auth guarantees](./auth-invariants.md),
[scoped permissions](./scoped-rbac.md) and [trust boundaries](./trust-boundary-map.md) are the
starting contracts. Generated CRUD stays root-only. Handwritten application operations use
purpose-built inputs, explicit authorization and bounded Prisma data access. No local workflow
justifies weakening the generated surface. Management roles, organization roles and root status
remain distinct. An operator needs an independently tested recovery procedure for privileged
access before changing how root is represented.

Template changes flow from `nestled-dev-template` through promotion to `nestled-template`.
New applications clone the promoted source. Existing applications consume upgrade intent through
the update feed and adapt it to their own code and dependencies. The [upgrader contract](../../.nestled-updates/UPGRADER-CONTRACT.md)
and [note authoring rules](../../.nestled-updates/upgrade-notes/README.md) govern this work.
A published note alone cannot establish adoption.

### Decisions still open

Suggested defaults are planning proposals. Replace each with a dated decision, accountable person,
evidence, alternatives considered, affected releases and a condition for reopening it. Use a public
[architecture decision record](../decisions/README.md) for general design and a restricted register
for actual operators, risks, contracts, exceptions and costs.

| ID  | Decision and owner                                                                                           | Evidence required before deciding                                                                        | Needed before                               |
| --- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| D01 | Sponsor names the accountable service organization, product owners, security lead and independent reviewer   | Responsibility and contract inventory, available time, decision authority and budget                     | Approving scope                             |
| D02 | Management and CPA firm determine combined or separate examination boundaries                                | System descriptions, shared controls, exceptions, legal and operational ownership, customer expectations | Setting a report date                       |
| D03 | Sponsor and CPA firm choose criteria, report type, period and users                                          | Commitments, procurement needs, applicable criteria edition, readiness evidence and cost                 | Observation or public claims                |
| D04 | Engineering and security set the supported baseline and compatibility window                                 | Actual version distribution, local differences, clients, package versions and recovery tests             | Publishing a breaking change                |
| D05 | Security and product confirm emulation eligibility, approval, allowed activity and session termination rules | Support needs, current behavior, account confirmation rules and target privilege model                   | Finalizing emulation assertions             |
| D06 | Architecture and operations choose audit durability per event class                                          | Loss tolerance, atomicity, latency, outage behavior, volume and recovery tests                           | Implementing audit changes                  |
| D07 | Privacy and operations decide collection, retention, location, access and disposal                           | Data inventory, contracts, legal review, monitoring use, storage cost and holds                          | Collecting new evidence                     |
| D08 | Identity owner sets privileged MFA, session limits, recovery, credential rotation and enforcement schedule   | Account types, enrollment and recovery readiness, support and client compatibility                       | Enforcing stricter policy                   |
| D09 | Operations and service owners set recovery targets and rollout limits                                        | Service promises, critical journeys, observed error rates, load, restoration times and staffing          | Pilot approval                              |
| D10 | Engineering sets Doctor warning promotion, exception and expiry rules                                        | Representative changed and unchanged projects, false positives, remediation cost, version support        | New blocking checks                         |
| D11 | Release owner defines pilot selection, observation window, emergency channel and stop authority              | Representative environments, rollback rehearsals, on-call capacity and downstream adoption evidence      | First rollout                               |
| D12 | Management sets evidence storage, review cadence, access and assurance communications                        | Completeness tests, auditor requests, approved retention and permitted distribution                      | Collecting formal evidence or making claims |

## Starting evidence and limits

The [review](./authorization-review.md) recorded **1,525 passing unit tests** and **76 passing
end-to-end tests** across six selected suites using synthetic data. The unit tests comprised 179
in `api-utils` and 1,346 in `api-custom`. The end-to-end run included 28 organization role-binding,
15 permission, 9 data isolation, 10 account confirmation, 9 administrative auth record and 5 auth
generation cases. Support tests are excluded. Doctor passed with warnings. These counts describe
one revision. Preserve them as historical observations and record new runs separately.

That review found an audit reliability limitation and four weaknesses in verification. It did
not establish unauthorized access. It did not examine installed systems, logs, vendors, personnel
controls or every route. Treat those areas as **unassessed**. A high follow-up priority is a
planning judgment, never a vulnerability rating or compliance percentage.

| Area                | Evidence available                                                                                    | What still needs proof                                                             | Task    |
| ------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------- |
| Emulation           | Guard metadata, principal checks, actor-owned sessions, expiry, restoration and revocation unit tests | Full permitted and refused identity lifecycle through the running API              | S05     |
| Administration      | Scoped policies, grant limits, service tests and comparisons of ordinary and root users               | Delegated readers, managers and revoked grants at runtime                          | S06     |
| Organization writes | Owner checks, role binding, account confirmation and database constraints                             | Deterministic refusal and unchanged durable state in the three ambiguous cases     | S07     |
| Cross-user reads    | Colleague selection and populated direct and nested member responses                                  | Equivalent inviter privacy and response-level coverage across other views          | S08     |
| Audit reliability   | Ownership transfer writes its audit record transactionally, while some writes log afterward           | Which events must survive failure, and how to detect and reconcile missing records | S10–S12 |

## Who owns what

| Layer        | Responsible role                     | Deliverable                                                                                                 | Independent check                                                  |
| ------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Framework    | Maintainer                           | Safe defaults, tests, generators, Doctor, upgrade notes, documentation and compatible packages              | Reviewer verifies fresh clone and upgrade                          |
| Organization | Management and security lead         | Risk ownership, staffing, policies, vendor oversight, access reviews, incident process and evidence custody | Reviewer checks actual populations, exceptions and follow-through  |
| Service      | Application owner and operations     | Correct deployed versions, configuration, local features, monitoring, recovery and service commitments      | A second reviewer verifies service-specific evidence               |
| Assurance    | Management with independent CPA firm | System description, management assertion, scope, examination and accurate communications                    | CPA firm independently determines procedures and issues its report |

A small team may combine roles. Record who approves high-impact changes when the implementer
also operates the service. Agree on a second review or compensating oversight and retain proof.
A shared control needs evidence of **where it applies** and how local deviations are handled.

## Phase 1. Establish the standard

**Purpose.** Produce the scope, ownership, risk inventory, verification method and first work briefs.
No runtime change is needed. S01–S04 can proceed alongside operations discovery in S17–S20.

- [ ] **S01 · Establish the starting record.** The program lead records the current source revision,
      promoted release, applicable package versions, adoption evidence and outstanding work.
      Open the control, risk, decision and exception registers. Name one person for each decision.
      Preserve unknowns. Produce a one-page charter stating desired outcomes, exclusions,
      capacity and escalation route.
- [ ] **S02 · Map the system.** Operators trace a representative login, tenant action, privileged
      action and release from origin to storage, logging and recovery. List data classes, service
      commitments, external processors, administrative entry points and the teams that control them.
      Use the [scope procedure](./control-and-evidence-map.md#build-the-system-description).
      Draft alternative scopes and an auditor question list. Record D01–D03 as pending where needed.
- [ ] **S03 · Reconcile security expectations.** Compare the source, docs, committed guard baseline,
      allowlists and active tests. Resolve the older [emulation decision](../decisions/0002-emulation-privilege-ceiling.md)
      describing a root guard against current scoped delegation. Reconcile the [scoped RBAC decision](../decisions/0003-scoped-rbac-and-management-surfaces.md)
      with the [global declaration check](../../libs/api/utils/src/lib/guards/global-auth.guard.ts)
      and the [composed authentication guards](../../libs/api/utils/src/lib/guards/access-policy.decorator.ts).
      Record which decisions are superseded. Preserve the privilege ceiling. Do not change runtime
      policy solely to match historical wording.
- [ ] **S04 · Establish the verification baseline.** Reproduce relevant tests in isolation. Inventory
      Doctor versions, warnings, failure rules, SDK exceptions and evidence freshness. Map controls
      to owners and residual risks using the control map. Identify the first three releases and
      estimate engineering, operational and support capacity separately. Decide D04 and draft D10.

**Exit check.** A reviewer can identify every proposed service boundary, distinguish unknowns
from exclusions, find an owner and next action for every material gap, and reproduce a baseline.
CPA scope questions may stay open while reversible engineering tasks proceed. Do not start the
formal observation period on an assumed boundary.

## Phase 2. Verify authorization and identity

**Purpose.** Make confidence depend on observable outcomes. Start after S03 for the affected
policy. Keep test improvements separable from behavior changes. In parallel, scope audit
reliability in S10. Use the [review guide](./authorization-review.md) for code and spec locations.

- [ ] **S05 · Emulation lifecycle.** Agree D05. Add a focused API suite with ordinary, organization
      administrator, delegated support and root fixtures. Verify an ordinary refusal leaves the
      effective user, session and cookie state unchanged and creates no success event. In the
      permitted case verify actor and subject, authorization relative to the target, actor-owned
      expiry, current credentials, account confirmation restrictions, restoration, logout and
      revocation. Assert a root target is always refused and delegates cannot act on peers or
      higher privilege. Correlate the intended events with persisted outcomes. Keep raw credentials
      out of output.
- [ ] **S06 · Delegated administration.** Build a matrix of anonymous, ordinary, tenant administrator,
      platform reader, manager, support delegate and root against user reads, user management,
      audit reads, role assignment, emulation and root-only CRUD. Include overlapping roles, affected
      assignees, immutable roles, grant limits and permissions after revocation. Compare expected
      results with the running API, returned fields, database changes and audit records. Include
      a permitted case for each supported privilege. Validate the client mirrors server decisions.
- [ ] **S07 · Organization writes.** Separate input-contract checks from policy checks in the
      [isolation suite](../../apps/api-e2e/src/security/data-isolation.spec.ts). Three cases allow
      generic server failures. Require the intended response category and matching data outcome.
      Compare relevant organization names, memberships, roles, invitations, owner and active context
      before and after a refusal. Retain positive Owner, Admin and Member fixtures, confirmation,
      concurrent transfer and database consistency coverage. Verify current grants on a later request.
- [ ] **S08 · Field visibility.** Record allowed fields for self, colleague, unrelated user and
      permitted staff. Apply populated synthetic fixtures to direct and nested member lists,
      inviters, profiles, summaries, pagination, counts and computed fields. Check the full GraphQL
      result, including partial data and error text. Confirm intended public fields remain useful.
      Keep field-level assertions alongside the existing Prisma selection tests.
- [ ] **S09 · Extend and maintain coverage.** Compare the current test inventory with older
      [auth checklists](./auth-invariants.md) before adding work. Reconcile expired and revoked
      credentials, identity isolation, single-use reset and verification flows, account linking,
      machine identities and sensitive account changes. Include REST, workers and integrations
      where they implement the same guarantee. Add typed fixtures and remove relevant unsafe
      casts. Track test discovery, skipped cases, intermittent results and open handles separately.

**Exit check.** Each reviewed decision has a positive and negative assertion at the appropriate
layer, a matching test name, and an explanation of any untested surface. No generic server error,
empty fixture or skipped suite counts as proof. Retain a sanitized CI summary. If behavior
contradicts policy, preserve the minimum evidence privately and follow [SECURITY.md](../../SECURITY.md)
before publishing the affected change.

## Phase 3. Make audit evidence reliable

**Purpose.** Know whether a sensitive action completed, who acted, which identity it affected
and whether the history is complete. Start the design now. Move each event family separately
after D06 and D07.

- [ ] **S10 · Inventory events and choose guarantees.** Start with role and owner changes, account
      state, credential and token changes, emulation, high-impact organization writes and access
      to restricted logs. Add exports, storage, billing, webhooks and operational changes according
      to risk. For each, record event meaning, source, audience, transaction boundary, actor,
      effective identity, subject, organization where relevant, success, refusal, recovery action,
      maximum tolerated loss and delay, retention and owner. Distinguish an attempt, a committed
      result and delivery to a monitoring service. Document whether reads need specific evidence.
- [ ] **S11 · Pilot a durable write.** Use an organization rename as a small candidate. Contrast
      its current best-effort write with the transactional ownership transfer. Write an ADR before
      changing failure behavior. Choose a same-transaction audit row for local atomic history or
      a durable outbox in that transaction if external delivery must survive downtime. Reserve
      best-effort writes for classes whose loss was explicitly accepted. Estimate added latency,
      lock contention, storage and availability costs. Define how denied and rolled-back outcomes
      are recorded separately without inventing successful actions.
- [ ] **S12 · Prove delivery and recovery.** Exercise success, refusal, rollback, concurrent writes,
      retries, unavailable storage or delivery, partial outages, delayed processing and recovery
      with synthetic data. Reconcile committed changes with unique logical events. If using an
      outbox, prove idempotent processing, bounded retries, backlog alerts and safe reprocessing.
      Confirm a failure produces the documented user outcome and a signal a responder receives.
      Do not backfill guesses as historical events. Record irrecoverable evidence gaps.
- [ ] **S13 · Apply the pattern and protect the history.** Migrate event families in risk order.
      Use an approved field list, stable event version, correlation reference and UTC timestamps.
      Minimize before and after values. Restrict read, export, alteration and disposal rights.
      Monitor changes to the logging system itself. Verify retention, holds, deletion, access
      review, tamper detection and export redaction. Review whether an independent protected copy
      is required. Prove one incident timeline can be reconstructed from restricted records.

**Exit check.** For every high-impact event, an operator can explain durable success, expected
failure, alert ownership and reconciliation. Record measured overhead, recovery time, known gaps
and expiry of accepted exceptions. If logging is required to commit, exercise service continuity
and communicate that change to operators before broad adoption.

## Phase 4. Harden authentication and access management

**Purpose.** Align product roles and actual account administration. These releases may affect
real users. Require S05–S07, the relevant audit coverage and D08 for enforcement.

- [ ] **S14 · Define policy by identity class.** Inventory ordinary users, workforce, privileged
      operators, support, emergency accounts, automation, integrations, API tokens and service
      accounts. Document enrollment, MFA, session lifetime, renewal, device changes, inactivity,
      reauthentication, recovery, privilege review and revocation. Separate platform access from
      tenant management. Document responsibility for federated identity and support exceptions.
- [ ] **S15 · Prepare migration and recovery.** Measure enrollment and active client compatibility.
      Design additive changes and operator preflight checks. Exercise account recovery, credential
      rotation, disabled users, session replacement, role removal, tenant changes, service
      continuity and emergency access in isolation. Preserve a reviewed way back to an authorized
      administrator. Plan customer communication, support staffing and the handling of existing
      sessions. Decide which changes require deliberate sign-out.
- [ ] **S16 · Enforce one policy at a time.** Start with privileged identities if evidence supports
      it. Use an adoption report before enforcement. Track legitimate sign-in, recovery completion,
      unexpected denials, effective revocation, help requests and audit delivery. Roll out to
      additional cohorts only after the agreed observation. Retire temporary compatibility
      paths with owners and dates. Repeat for tokens, service accounts and external integrations.

**Exit check.** A reviewer can follow an approved grant from request through removal, verify
revocation across applicable interfaces, validate recovery and explain any remaining exceptions.
No emergency procedure should restore a revoked credential or silently broaden permission.

## Phase 5. Verify infrastructure and operating practices

**Purpose.** Establish what must happen outside the codebase. Begin inventory and evidence
capture during S02. Only changes that belong to a reusable product go through the public feed.

- [ ] **S17 · Environment standard.** Build a private inventory of production and non-production
      services, data stores, queues, workers, identity providers, storage, domains and deployment
      principals. Record boundaries, privileged paths, encryption ownership, key rotation,
      configuration sources, logging, backups and regional obligations. Compare each running
      service with its approved configuration. Verify health, migration, secrets preflight,
      environment separation, job continuity and alert routing. Sample provider settings directly.
- [ ] **S18 · Secure delivery and dependencies.** Review branch protections, reviewer authority,
      CI permissions, secret scanning, artifact provenance, package ownership, test isolation,
      release approvals and emergency change records. Use the [dependency policy](./dependency-review.md).
      Plan a software bill of materials per delivered artifact. Tie each to its build digest,
      scan result, disposition, signer and deployment. Reconcile deployments with approvals.
      Use [NIST's secure development guidance](https://csrc.nist.gov/pubs/sp/800/218/final)
      as an engineering reference.
- [ ] **S19 · Recovery and incidents.** For each service agree maximum acceptable downtime and
      data loss. Restore into an isolated environment. Measure both objectives and check integrity,
      authorization, jobs, storage and audit continuity. Exercise a suspected unauthorized change,
      a provider outage and lost privileged access. Rehearse escalation, evidence preservation,
      notifications and continuity. Close corrective actions and retest. Use the
      [response procedure](./security-delivery-playbook.md#incident-and-recovery-exercise).
- [ ] **S20 · People, vendors and oversight.** Assign owners for policy approval, onboarding,
      access changes, offboarding, training, endpoint protection, facilities, subcontractors,
      risk review and incident communications. Review provider assurance scope, period, exceptions,
      responsibilities retained by the operator, contracts and exit plans. Track actual operating
      records for staff, contractors and service accounts. Review privacy, availability and data
      handling commitments against what the system does.

**Exit check.** Each in-scope service has an approved responsibility map, an evidence owner,
a tested recovery route and a private record of unresolved risks. Unsupported assumptions about
a hosted provider or a shared control stay visible.

## Phase 6. Keep controls working and obtain independent assurance

**Purpose.** Make repeat verification affordable for maintainers, operators and adopters. Begin
evidence design in Phase 1. Formal examination depends on management and CPA decisions.

- [ ] **S21 · Version the baseline.** Publish a general description of each guarantee, applicable
      components, verification method, required versions, migration steps, owner role and
      compatibility rules. Give checks stable identifiers. Track last verification separately
      from installed version. Test one fresh clone, one supported upgrade and one representative
      customization. Provide a human-readable local report and, if useful, a structured export.
- [ ] **S22 · Improve Doctor and CI.** Inventory existing enforcement before writing new rules.
      Prioritize reliable detection of unreviewed changes to scope, generated CRUD policy, unsafe
      type escapes, missing test coverage and audit delegation. Prove that an audit call is related
      to the operation before relying on a static signal. Keep human review for ambiguity. Use
      [the promotion criteria](./security-delivery-playbook.md#doctor-and-ci-promotion).
- [ ] **S23 · Rehearse evidence collection.** Pick a real private review window and reconcile all
      relevant changes, access events, exceptions, vendors and scheduled tasks to source records.
      Have a second person reproduce a sample from each control family. Check missing periods,
      missing services, time zones, approvals, integrity, late evidence and retention. Fix and rerun.
      Demonstrate a missed control would be detected and assigned.
- [ ] **S24 · Make the readiness decision.** Revisit D01–D03 and D12. Complete the system
      description, applicable criteria crosswalk, residual risk review and evidence assessment.
      Resolve gaps with owners. Management and the CPA firm agree scope, dates, responsibilities
      and reporting arrangements. If a Type 2 period is planned, preserve evidence throughout it,
      including material changes and exceptions. The firm chooses its own tests.
- [ ] **S25 · Review the report and maintain the program.** Check the opinion, dates, exceptions,
      services covered, complementary responsibilities and distribution limits before any claims.
      Record remediation, schedule the next review, and reopen scope for material changes.
      Independently operated clones make their own assurance decisions. Keep the local framework
      verification route useful even when an operator never seeks a report.

**Exit check.** Every included control has retrievable evidence for its stated period or a visible
gap with disposition. Every claimed service maps to the actual report. The program continues with
named owners, recurring reviews and a recorded handoff. Type 2 evidence accumulates over time.
It cannot be manufactured retrospectively from passing builds.

## Sequence and completion

| Milestone              | Prerequisites | What can move together                                                        | Decision to advance                                                |
| ---------------------- | ------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Baseline               | S01–S04       | Identify owners, scope, standards and release constraints while S17–S20 start | Approve first work briefs and open risk register                   |
| Verified authorization | S05–S09       | Independent test PRs, shared fixtures first, S10 design in parallel           | Reviewer confirms outcomes through the API and persistence         |
| Reliable history       | S10–S13       | One event family and its required migration, telemetry and recovery plan      | Durable result and reconciliation demonstrated                     |
| Enforced policy        | S14–S16       | One identity policy with its client, support and recovery prerequisites       | Pilot succeeds and exceptions are controlled                       |
| Operational readiness  | S17–S20       | Environment, delivery, incident and governance reviews proceed in parallel    | Service owners verify actual operations                            |
| Repeatable assurance   | S21–S25       | Local checks can ship independently of an examination                         | Evidence rehearsal passes, scope agreed, report reviewed if issued |

Do not hold an urgent private security correction for a roadmap milestone. Avoid merging unrelated
changes merely because they share a target date. Keep changes together when an intermediate state
cannot build, preserve data integrity or maintain authorization. The [delivery playbook](./security-delivery-playbook.md)
defines the evidence needed to release and recover such a unit.

After each milestone review the [existing engineering backlog](./future-security-plan.md).
Carry forward open-handle diagnostics, typed test factories, contract and boundary reports, release
inventory, property-based tests and human review where automation is incomplete. Record what was
superseded or deferred, why, by whom and when it returns for review.
