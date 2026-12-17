# Authorization review and guide

## What the review found

The review of `d120772` found **one audit limitation and four gaps in test evidence**. The
reviewed cases did not demonstrate an unauthorized write, disclosure, administrative action, or
identity change. This review covered the template and synthetic test data. It did not examine
deployment logs or determine whether an incident occurred.

**Some organization changes can succeed without an audit entry.** An organization rename
commits before the service attempts to write its
[audit entry](../../libs/api/custom/src/lib/default/organization/organization.service.ts#L301-L342).
The [audit helper](../../libs/api/custom/src/lib/default/organization/organization.service.ts#L66-L93)
logs a warning if that write fails. By comparison, an [ownership transfer](../../libs/api/custom/src/lib/default/organization/organization.service.ts#L1586-L1601)
writes its audit entry within the transaction. A missing audit row cannot rule out a change.
Monitor audit failures and reconcile them with stored state. Where a complete history is required,
commit the event with the change or durably queue it in the same transaction.

### Test gaps in recommended order of follow-up

1. **Impersonation has unit coverage only in the reviewed API suites.** Unit tests cover session
   ownership, expiry, and termination. The API end-to-end suite lacks an assertion that a refusal
   leaves an ordinary user's identity, session, and cookie unchanged. Pair that check with an
   authorized session that ends and restores only the original actor.
2. **Delegated administration needs separate evidence.** The [session visibility case](../../apps/api-e2e/src/auth/auth-crud-invariants.spec.ts#L16-L41)
   compares an ordinary account with root. It does not establish the boundary between delegated
   readers and managers. Verify permitted reads, refused writes, root-only restrictions, and
   the effect of revocation on the next request.
3. **Some organization write tests accept an ambiguous result.** Three [isolation cases](../../apps/api-e2e/src/security/data-isolation.spec.ts#L191-L267)
   accept an HTTP 500 in their error handling. A server error can satisfy those assertions
   without establishing a policy decision. Require the expected validation or permission outcome
   for each case and verify the affected records are unchanged.
4. **Inviter privacy has less response coverage than member privacy.** The [invitation list test](../../apps/api-e2e/src/security/organization-role-binding.spec.ts#L223-L242)
   checks that the invitation secret is absent. The service test checks the inviter selection.
   Extend the response assertions to cover private inviter fields as thoroughly as the direct
   and nested member lists.

### What ran

All 1,525 unit tests in `api-utils` and `api-custom` passed. All 76 tests in six selected API
end-to-end suites passed against a disposable local database with mock email. The counts below
exclude test-runner support checks. A passing test supports only the assertions it makes.

| End-to-end suite                                                                               | Passed | Evidence sampled                                          |
| ---------------------------------------------------------------------------------------------- | -----: | --------------------------------------------------------- |
| [Organization role binding](../../apps/api-e2e/src/security/organization-role-binding.spec.ts) |     28 | Role consistency, ownership transfers, colleague profiles |
| [Permissions](../../apps/api-e2e/src/security/permissions.spec.ts)                             |     15 | Owner, Admin, and Member decisions                        |
| [Data isolation](../../apps/api-e2e/src/security/data-isolation.spec.ts)                       |      9 | Organization boundaries and context changes               |
| [Account confirmation](../../apps/api-e2e/src/auth/account-confirmation.spec.ts)               |     10 | Sensitive account changes and Owner grants                |
| [Administrative auth records](../../apps/api-e2e/src/auth/auth-crud-invariants.spec.ts)        |      9 | Session visibility and protected account fields           |
| [Authentication generation](../../apps/api-e2e/src/auth/auth-generation.spec.ts)               |      5 | Previously issued credentials and revoked sessions        |

## How to repeat the review

For each operation, ask **who was allowed to do what, to which record, at that time?** Compare
the [intended policy](./scoped-rbac.md) with the server decision and the actual result. Use
source, existing test assertions, and authorized, read-only records. Keep case notes private.

1. Record the revision, time in UTC, operation, authenticated actor, effective user, and target
   organization or record. Reconstruct grants **at the time of the decision**. Record unknowns
   explicitly.
2. Compare the resolver with the [guard baseline](../../.nestled-updates/security/guard-baseline.json).
   [GlobalAuthGuard](../../libs/api/utils/src/lib/guards/global-auth.guard.ts) checks the access
   declaration. Authentication and [scoped policy](../../libs/api/utils/src/lib/guards/access-policy.guard.ts)
   establish who may call the operation. Follow the service's Prisma `where`, `select`, and write
   data to verify which records and fields that person may access.
3. Find an allowed case and a refusal for the same policy. Record the exact assertion and layer.
   A direct service test skips Nest guards. A validation error or generic server failure leaves
   authorization unverified. Check GraphQL `data` alongside `errors` and check stored state after a
   refused write. See [OWASP's authorization testing guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#create-unit-and-integration-test-cases-for-authorization-logic).

Classify each claim as **supported**, **unverified** (missing evidence), or **contradicted**
(the observed result conflicts with policy). A test gap alone establishes no incident. Escalate a
confirmed out-of-scope result immediately, even if the test suite passes.

## Organization writes

**Trace the write** from the [organization resolver](../../libs/api/custom/src/lib/default/organization/organization.resolver.ts)
to the [service](../../libs/api/custom/src/lib/default/organization/organization.service.ts).
Creation assigns the authenticated creator as Owner. The update input allows only `name` and the
service checks ownership in the verified organization context. Deletion checks ownership of the
named organization. For membership changes and invitations, match the actor's grant, member, and
role to the same organization. Check [account confirmation for Owner grants](../../apps/api-e2e/src/auth/account-confirmation.spec.ts)
and transfers, and review the [database role constraints](../../libs/api/prisma/src/lib/migrations/20261209120000_organization_role_binding/migration.sql).

**Compare the assertions** for Owner, Admin, and Member in the [permissions suite](../../apps/api-e2e/src/security/permissions.spec.ts).
The [role-binding suite](../../apps/api-e2e/src/security/organization-role-binding.spec.ts) covers
tenant consistency and concurrent transfers. [Context tests](../../libs/api/utils/src/lib/services/organization-context.service.spec.ts)
cover removed membership and stale permissions. Check whether API refusals assert unchanged roles,
invitations, ownership, and active organization. The update input validation case in
[data isolation](../../apps/api-e2e/src/security/data-isolation.spec.ts) establishes only the input contract.

**Investigate unexplained writes.** Compare `ORGANIZATION_UPDATED`, `ORGANIZATION_MEMBER_ROLE_UPDATED`,
and `ORGANIZATION_OWNERSHIP_TRANSFERRED` with membership history and approved changes. For
`ORGANIZATION_DELETED`, identify the organization by `entityId` because the audit row omits the
deleted foreign key.

## Cross-user data visibility

**Separate self, colleague, unrelated user, and authorized staff views.** Trace self-service
queries such as [mySecurityEvents](../../libs/api/custom/src/lib/plugins/security/security-events.resolver.ts)
from `@CtxUser()` to the user filter. Compare `userOrganizationMembers`, `Organization.members`, and
inviter details against [ORGANIZATION_MEMBER_USER_SELECT](../../libs/api/custom/src/lib/shared/organization-role.ts).
Colleagues may see identity, avatar, and primary email. Account security state, sessions, and other
memberships stay private. Include [computed fields](../../libs/api/custom/src/lib/plugins/auth/user-extension.resolver.ts)
such as `hasPassword` in the review.

**Check the returned values.** Data isolation tests cover organization boundaries. The role-binding
suite checks direct and nested colleague results against populated private fields. [User extension tests](../../libs/api/custom/src/lib/plugins/auth/user-extension.resolver.spec.ts)
cover self-only fields. [Organization service tests](../../libs/api/custom/src/lib/default/organization/organization.service.spec.ts)
inspect the Prisma selection for inviters. Check whether GraphQL assertions also cover the resulting
inviter profile, paged lists, counts, and partial responses. Empty fixtures give weak evidence of
filtering.

**Flag private data delivered outside the viewer's scope.** Compare available response evidence
with the allowed records and fields for that viewer. A read log alone cannot establish which
fields reached the viewer. Record the exposure as unknown if that evidence is unavailable.

## Administrative permissions

**Distinguish organization, platform, and root authority.** An organization Admin role applies
only within its organization. Compare the exact platform keys on
[admin operations](../../libs/api/custom/src/lib/plugins/admin/admin.resolver.ts) and
[role management](../../libs/api/custom/src/lib/plugins/access-control/access-control.resolver.ts).
Read, manage, and emulate are separate capabilities. In the [access-control service](../../libs/api/custom/src/lib/plugins/access-control/access-control.service.ts),
check grant limits, immutable roles, and all affected assignees. A delegate must cover every target
capability and hold additional authority. [Generated CRUD](../../libs/api/generated-crud/feature/src/lib/organization.resolver.ts)
requires both `@AdminOnly()` and `GqlAuthAdminGuard` for root access, including operations with
data-browser permissions.

**Check each level of access.** [Policy guard tests](../../libs/api/utils/src/lib/guards/access-policy.guard.spec.ts)
cover grant matching. [Service tests](../../libs/api/custom/src/lib/plugins/access-control/access-control.service.spec.ts)
cover peer restrictions, role assignments, and audit writes. [Auth record tests](../../apps/api-e2e/src/auth/auth-crud-invariants.spec.ts)
check that generated writes exclude `isSuperAdmin` and compare ordinary and root session visibility.
Those cases leave delegated access unverified. Look for read-only and management decisions on each
surface, including after revocation.

**Reconstruct effective permissions** from `PLATFORM_ROLE_ASSIGNED`, `PLATFORM_ROLE_UPDATED`, and
`PLATFORM_ROLE_REVOKED` plus the previous role state. For assignments, `entityId` identifies the
role and `changes.targetUserId` identifies the recipient. Flag administrative actions outside the
actor's grants and investigate unexpected changes to `isSuperAdmin` separately.

## Non-admin identity and impersonation

**Verify the acting identity.** Ordinary sessions must act as their authenticated user. Confirm
that `me` and `updateMyProfile` use the user established by the [JWT strategy](../../libs/api/custom/src/lib/plugins/auth/strategies/jwt.strategy.ts).
Organization ownership alone confers no impersonation right.
[Emulation](../../libs/api/custom/src/lib/plugins/auth/auth.resolver.ts) requires the effective
`platform.users.emulate` permission or root authority. Verify that `assertCanManagePrincipal`
restricts delegates to less privileged targets. Nobody may emulate root. Follow the
[session lifecycle](../../libs/api/custom/src/lib/plugins/auth/auth.service.ts) and
[claim checks](../../libs/api/custom/src/lib/plugins/auth/auth-token-claims.ts) for the original
actor, effective user, both authentication generations, and a valid, unexpired actor-owned session.

**Separate session checks from permission checks.** [Resolver](../../libs/api/custom/src/lib/plugins/auth/auth.resolver.spec.ts),
[service](../../libs/api/custom/src/lib/plugins/auth/auth.service.spec.ts), and
[claim tests](../../libs/api/custom/src/lib/plugins/auth/auth-token-claims.spec.ts) cover identity
markers, restoration, and revocation. The [account confirmation guard tests](../../libs/api/custom/src/lib/plugins/auth/account-confirmation.guard.spec.ts)
cover refusal during emulation. The API end-to-end suite lacks a full emulation lifecycle assertion.
Look for ordinary-user denial with no new session, cookie, or identity change, and an authorized
case that restores only the original actor and retires the emulation session.

**Correlate `EMULATION_STARTED` and `EMULATION_ENDED`** by actor (`userId`), subject
(`entityId`), and time with session and request evidence. Investigate an identity change without
authority or activity after revocation. A start row precedes session issuance. Expiry or revocation
can explain a missing end row.

## Prevention and recovery

- Keep application inputs and Prisma selections narrow. Pair every policy change with allowed and
  denied assertions. Run `pnpm run nestled-doctor` for static checks and
  `pnpm nx run-many -t test -p api-utils api-custom` for unit tests. The database-backed tests use
  `pnpm nx e2e api-e2e` with a disposable local test database. `api-e2e:test` covers support code only.
- Correlate [AuditLog, SecurityEvent, and UserSession](../../libs/api/prisma/src/lib/schemas/schema.prisma)
  with request outcomes where available. Some organization audit writes are best effort. Check
  audit-write warnings before interpreting silence. Keep tokens, cookies, raw session IDs, and
  personal values out of review notes. Follow [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude).

If unauthorized access is confirmed, follow the incident plan and
[NIST incident response guidance](https://doi.org/10.6028/NIST.SP.800-61r3).

1. Preserve timestamped evidence and its source under restricted access. Suspend affected grants,
   revoke implicated sessions (including actor-owned emulation sessions), and rotate any exposed
   credentials.
2. Scope affected users, tenants, records, fields, and time window. Separate confirmed disclosures
   from possible exposure. Involve security and privacy leads for notifications. Report suspected
   template defects [privately](../../SECURITY.md), omitting installation details.
3. Reconcile changes against trusted history. Restore approved roles, ownership, and records,
   invalidate unauthorized invitations, and fix the control. Verify refusals and legitimate access
   with regression tests before restoring service. Monitor for recurrence.
