# Control and evidence map

Part of the [security master plan](./security-master-plan.md). Use this during S02, S04 and
S17–S25. Start the private register now, then complete it with management and the examining firm.
This is a set of proposed controls and verification questions. No row is a finding about an
operator, an auditor's opinion or a statement that a criterion has been satisfied.

## Establish the assurance boundary

A SOC 2 examination concerns a described system and the service organization's controls.
Management owns that description and its assertion. An independent CPA firm examines the system
and issues a report with an opinion. Internal self-assessment and software checks support preparation.
They cannot confer a SOC 2 certification. See the [AICPA illustrative report](https://www.aicpa-cima.com/resources/download/illustrative-soc-2-r-report-with-description-and-assertion)
and [CPA explanation of attestation](https://bdemerson.cpa/insights/soc-2-certification-vs-attestation).

- **Type 1** addresses the description and suitability of control design as implemented on a
  specified date. Consider it if customers need earlier evidence and accept this form.
- **Type 2** also examines operating effectiveness over a defined period. Plan for this when the
  objective is to demonstrate sustained operation. Discuss a direct Type 2 route as well as a
  Type 1 first. A readiness assessment can precede either. Agree dates, transitions and costs
  with the firm. See [Schellman's report comparison](https://www.schellman.com/services/soc-compliance-and-attestations/soc-2/soc-2-jumpstart-guide).

Use the [2017 Trust Services Criteria with 2022 updates](https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022)
and [2018 Description Criteria with 2022 updates](https://www.aicpa-cima.com/resources/download/get-description-criteria-for-your-organizations-soc-2-r-report)
as the planning references for this edition. As of 2026-12-15 the AICPA lists proposed 2027
revisions as [exposure drafts](https://www.aicpa-cima.com/resources/landing/system-and-organization-controls-soc-suite-of-services).
Confirm the applicable versions at engagement and again before the period starts. Preserve the old
mapping, record any effective dates, identify new work and reassess before changing the baseline.

### Build the system description

1. **Start with promises.** For each candidate service, identify the operating entity and
   contracting party, customers, service offered, actual commitments, contractual exclusions,
   user responsibilities, locations and applicable requirements. Get contracts and product
   statements reviewed. Do not infer promises from what the stack can technically support.
2. **Draw the boundary.** Identify infrastructure, software, people, procedures and data.
   Mark production, administrative services, support access, build and release systems, vendors,
   logging, backups and disaster recovery. Document entry, processing, export, retention and
   deletion for each significant data class. Identify where a service hands off responsibility.
3. **Trace the controls.** For each common dependency identify who operates it, who can change it,
   the review population and evidence of coverage for each service. Identify service-specific
   configuration, forks, feature differences and manual steps. Document compensating controls.
4. **Describe external reliance.** Inventory subservice organizations, services used, assurance
   reports and dates, relevant exceptions, complementary controls expected of customers or
   suppliers and operator responsibilities. Ask the CPA firm how the inclusive or carve-out
   approach applies. Record evidence for the responsibilities retained in either case.
5. **Draft and reconcile.** Include material changes during the period, relevant incident history,
   applicable controls, criteria considered inapplicable with reasons, and changes to boundaries.
   Reconcile management's description with architecture, asset inventories, support practices and
   the actual deployed population. Have operations, engineering, privacy and management review it.

| Candidate scope                                | Evidence that would support it                                                                | Reason to reconsider                                                           |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Shared system with multiple services           | Common accountability, processes and operation, defined service variations, complete evidence | Separate operators, omitted services, incompatible commitments or control gaps |
| Related systems with shared controls           | Some functions centralized, product controls and evidence distinguishable                     | Unclear who can assert responsibility or whether evidence can be reused        |
| Separate examinations or a limited first scope | Different obligations, operations, contracts, buyers or readiness                             | Duplication and customer confusion if boundaries are poorly described          |

Compare alternatives on customer acceptance, clarity of responsibility, evidence quality, cost,
duration and change risk. The shared codebase is one input. An operator may be able to reuse
engineering work even when separate reports are appropriate. Review [multi-service scoping considerations](https://www.cyberwavegrc.com/blog/soc-2-for-multiple-companies-or-products)
with the CPA firm. Require an explicit list of inclusions, exclusions and effective dates.

### Questions for the CPA firm

- Which entity or entities can make the assertion, and which services, environments and systems
  can the same report clearly describe? Which shared evidence can you evaluate once?
- Which contracts and service promises determine category selection? What differences between
  products need separate controls, populations, testing or reports?
- Which criteria and description versions apply? How will planned revisions or major software,
  staffing and supplier changes during the period be treated?
- Which providers and customer responsibilities must be described? What if a provider report
  ends early, excludes a region, lists exceptions or is unavailable?
- Which report type meets the actual buyers' needs? When could a useful observation period
  start? How are newly introduced services, controls with few occurrences and missed reviews handled?
- Which records establish complete populations? How should automated results, approvals and
  human reviews be retained and transferred securely? How are exceptions and retests reported?
- What are the independence constraints, engagement deliverables, readiness options, fees,
  rework assumptions, internal labor demands, report use restrictions and follow-up schedule?
  Compare proposals with the same scope. Preserve management ownership of control design.

## Turn the map into a working register

The references below index the AICPA criteria linked above. The actions are original suggestions
for Nestled and its operators. Confirm applicability and sufficient coverage against the authoritative
text. Start with Security and the common criteria. Evaluate the other categories in light of service
commitments. Even when a category is outside the examination, underlying operational or legal
obligations may still apply.

For each row, assign one or more internal control IDs. One control may address several criteria.
One criterion may need several controls. Make a separate record for each material difference
between services. Start all operating assessments as **unknown**. A code reference can support a
design assessment before any operating record exists.

### Governance, information and risk

| Reference | Proposed owner and activity                                        | Evidence and check                                                          |
| --------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| CC1.1     | Management defines conduct and confidential reporting expectations | Compare signed acknowledgments to the workforce list and review follow-up   |
| CC1.2     | Oversight body reviews management decisions independently          | Dated minutes, challenges, conflicts and closed actions                     |
| CC1.3     | Sponsor assigns authority and escalation responsibilities          | Check role map against real access and delegation records                   |
| CC1.4     | People lead maintains competence for staff and contractors         | Compare role requirements to onboarding, training and completion            |
| CC1.5     | Control owners account for missed duties                           | Inspect overdue reviews, escalation and remediation                         |
| CC2.1     | Evidence owner validates source quality                            | Reconcile a generated report with source totals and omissions               |
| CC2.2     | Security lead communicates changes and response duties             | Trace a policy change to affected teams and acknowledgments                 |
| CC2.3     | Service owner communicates requirements externally                 | Review customer support routes, supplier notices and escalation records     |
| CC3.1     | Management connects objectives to service commitments              | Map commitments to measurable operating targets                             |
| CC3.2     | Risk owner maintains an inventory of risks by service              | Trace assets and changes to risk entries and treatments                     |
| CC3.3     | Management reviews misuse, conflicts and fraud risks               | Inspect oversight of privileged decisions and financial changes             |
| CC3.4     | Architecture lead revisits risk after material changes             | Compare releases, vendors and reorganizations with dated assessments        |
| CC4.1     | Reviewer evaluates controls on a schedule and after change         | Reperform selected checks and trace failures to reviews                     |
| CC4.2     | Security lead reports and follows deficiencies                     | Trace a gap through triage, owner, deadline, retest and closure             |
| CC5.1     | Risk owner selects controls for each material risk                 | Verify documented treatment, residual risk and approval                     |
| CC5.2     | Engineering owns common technology controls                        | Reconcile services with CI, identity, configuration and monitoring coverage |
| CC5.3     | Operations converts policy into routine procedures                 | Observe execution against an approved, versioned runbook                    |

### Access, operations, change and continuity

| Reference | Proposed owner and activity                                     | Evidence and check                                                                              |
| --------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| CC6.1     | Identity owner protects application and infrastructure accounts | S05–S08, S14–S16, privileged MFA evidence and service configuration                             |
| CC6.2     | People and identity owners approve account creation and removal | Match starters, movers, departures and expired contractors to account records                   |
| CC6.3     | Service owner reviews least privilege and incompatible duties   | Reconcile grants, changes, role ceilings, access reviews and removals                           |
| CC6.4     | Operations reviews physical access and hosting responsibilities | Facilities records, provider scope and outstanding exceptions                                   |
| CC6.5     | Asset owner retires devices and storage safely                  | Match retired inventory to sanitization or disposal evidence                                    |
| CC6.6     | Operations maintains protected network and service boundaries   | Compare approved ingress, environmental separation and exposure to deployed configuration       |
| CC6.7     | Data owner restricts data movement and exports                  | Check storage access, transfer protection, export approvals and destination reviews             |
| CC6.8     | Engineering and IT manage software and endpoint protection      | Coverage inventory, build protections, alert disposition and approved exceptions                |
| CC7.1     | Platform owner detects configuration and dependency drift       | Compare expected baselines to current services and remediation history                          |
| CC7.2     | Operations monitors unusual activity and logging health         | S10–S13, collection coverage, delivery delays and received test alerts                          |
| CC7.3     | Response lead assesses events for impact                        | Sample alert triage, severity decisions, response times and closures                            |
| CC7.4     | Incident lead coordinates containment and communications        | S19, dated incident timeline, decisions and evidence handling                                   |
| CC7.5     | Service owner verifies recovery after incidents                 | Recovery approval, integrity checks, follow-up actions and retest                               |
| CC8.1     | Release lead manages changes from review to deployment          | Match deployed revision to PR, approval, build, upgrade and verification, including emergencies |
| CC9.1     | Management addresses disruption risk                            | Dependency scenarios, recovery objectives, exercises and residual risk review                   |
| CC9.2     | Vendor owner tracks material suppliers and business partners    | Contracts, assurance coverage, exceptions, reassessments and exit plans                         |

### Additional category decisions

For every candidate category, record the promise, affected data, applicable services, owner,
selection or exclusion rationale and CPA feedback. Split grouped references into individually
reviewed rows in the private crosswalk before sign-off.

| Category and references          | Ask the service owner                                                                | Candidate evidence                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Availability A1.1                | How is capacity demand anticipated and measured?                                     | Load forecasts, usage, capacity alarms and scaling decisions                         |
| Availability A1.2–A1.3           | What protections support the agreed recovery objectives and how are they tested?     | Environmental safeguards, backups, failover and measured restore exercises           |
| Confidentiality C1.1–C1.2        | Which information is confidential and how is it protected through disposal?          | Classification, access decisions, retention, holds and verified deletion             |
| Processing integrity PI1.1–PI1.2 | What constitutes correct processing and valid input?                                 | Business rules, input checks and reconciliation to source totals                     |
| Processing integrity PI1.3–PI1.5 | How are processing, delivery and stored results verified?                            | Job outcomes, corrections, duplicate prevention, output and storage reconciliation   |
| Privacy P1.1, P2.1               | What are people told and which choices are offered?                                  | Versioned notices, preference records and change communication                       |
| Privacy P3.1–P3.2                | Is collection limited to the documented purposes and required permissions?           | Data inventory, form reviews and consent evidence where applicable                   |
| Privacy P4.1–P4.3                | How are purpose, retention and disposal enforced?                                    | Use restrictions, scheduled deletion results, exceptions and holds                   |
| Privacy P5.1–P5.2                | How do verified individuals access and correct records?                              | Request workflow, identity checks, outcomes and delivery logs                        |
| Privacy P6.1–P6.7                | Who receives data and how are disclosures, provider obligations and notices handled? | Sharing inventory, approvals, records, vendor commitments and notification decisions |
| Privacy P7.1, P8.1               | How are accuracy, complaints and monitoring handled?                                 | Quality checks, corrections, inquiry resolution and escalations                      |

## Collect evidence that can be checked

Keep the following records in an access-controlled operator location. Store references to evidence.
Keep secrets, raw credentials, tokens, cookies, session IDs, full request and response bodies,
customer records and private URLs out of the template. Establish retention, access and deletion
rules before exporting. Restrict the evidence of incidents and personnel matters independently.
See [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude).

### Control record

| Field      | Required content for the working plan                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| Identity   | Stable control ID, version, criteria, service, environment, responsible owner and reviewer               |
| Objective  | Risk, promise, expected result and applicable population                                                 |
| Operation  | Actor, trigger or cadence, steps, tools, dependencies and failure response                               |
| Design     | Approved policy, code or configuration reference, version and implementation check                       |
| Evidence   | Source of truth, independent population source, capture method, integrity check and restricted reference |
| Assessment | Design status, operating status, test performed, reviewer, dates and limitations                         |
| Lifecycle  | Retention decision, last review, next due date, exception ID, remediation and retest                     |

Keep design and operation distinct. Suggested design states are **unknown**, **proposed**,
**implemented** and **verified for a revision**. Operating states are **unknown**, **observed for
a period**, **exception**, **overdue** and **out of scope with rationale**. An expired exception
reopens the issue. An absence of events needs evidence that the complete population was empty.

### Evidence cycle

1. Record the control version, services, UTC period, source, collection identity, timestamp,
   filtering rules, count, exclusions and custodian. Preserve immutable references or protected
   copies when source retention is short. Restrict and record access to exports.
2. Reconcile against an independent inventory. For changes, start from actual deployments and
   work back to approvals. For departures, start from personnel records and check accounts.
   For incidents, compare alerts and support escalations with case records. For backup jobs,
   compare the schedule to completed runs and restoration results.
3. Have a reviewer reproduce the population and inspect selected records, including exceptions,
   unusual changes and services with different implementations. Document the selection method.
   The examining firm determines its own testing and samples.
4. Record missing intervals, collection failures, count differences, unresolved findings and
   remediation. Preserve original records alongside corrected records. Never infer success from
   an unavailable data source or backdate approval.
5. Verify retrieval, access restrictions, integrity and disposal. Where evidence is shared across
   services, attach the exact coverage list and the local verification for each service.

### Worked example for change approval

**Illustrative only.** A release owner wants evidence that every production API change in a given
month had an authorized review. The source population is the deployment history. The reviewer
groups retries by deployment identifier, follows each build digest to a source revision, then
matches that revision to an approval, CI result, migration decision and post-deploy verification.
A manual emergency change gets its own emergency record and follow-up review. A merge with no
deployment remains outside the deployment count. A deployed revision without a matching approval
is an exception even when all tests passed. Store counts, exceptions, review date, next check and
restricted evidence references. Apply the same method separately to worker and web deployments.

## Decide what can be said publicly

- **Today.** Describe verified features and their release, such as scoped permissions and tenant
  isolation tests. State important operator responsibilities. Avoid broad readiness claims while
  the inventory is incomplete.
- **After mapping and verification.** Describe the specific controls designed to support operator
  readiness and link to evidence and limitations. Keep self-assessment clearly labeled.
- **After examination.** Management reviews the actual opinion, restrictions, services, criteria,
  applicable dates and permission to share. An accurate statement may say a named service was
  covered by a specified SOC 2 report for a stated period, if the issued report supports it.
  Review qualifications and exceptions before wording any claim. Limit report distribution to
  permitted users. No clone, new service or unaudited period inherits coverage automatically.

Have management review marketing language against current evidence and relevant obligations.
The [FTC's guidance on security claims](https://www.ftc.gov/business-guidance/blog/2017/09/stick-security-apply-sound-security-practices-when-developing-new-products)
explains the importance of substantiation. Recheck claims whenever scope, ownership, service
operation or the report changes.
