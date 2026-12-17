# Scope, attack surface, testing and rollout

Use this addendum to the [security master plan](./security-master-plan.md) to plan reviews of
the reusable template. Each operator assesses its own extensions, infrastructure and actual
deployment separately. Record versions, site details, exceptions, incidents, owners, commercial
terms and adoption evidence privately. Verify the installed revision before assuming any control
is in place.

## Proposed release sequence

Group related changes when they share fixtures and verification. Keep each change independently
reviewable. Ship urgent fixes as soon as they are ready. Follow the
[private reporting process](../../SECURITY.md) for suspected vulnerabilities.

| Release | Scope                                                       | Acceptance check                                                                           |
| ------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| R1      | Authorization tests S05–S09 and the applicable checks below | Verify permitted and refused actions. Test compatibility before enforcing stricter limits. |
| R2      | Audit reliability S10–S13                                   | Check failure handling, reconciliation and latency under load.                             |
| R3      | Identity policy S14–S16                                     | Confirm enrollment, recovery, client compatibility and rollback before enforcement.        |
| R4      | Maintenance S21–S22                                         | Publish the verified baseline. Measure new checks before making warnings blocking.         |

## Review checklist

The following tasks define questions for a review. Record evidence for each answer, including
the tested revision and the environment. A route or feature absent from the template can still
require review in an application.

| ID  | Area                                | Evidence to collect                                                                                                                                              |
| --- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S26 | Headers and content security policy | Check actual API and web responses for production CSP, HSTS, framing and referrer policy. Review development-only exceptions.                                    |
| S27 | CORS and CSRF                       | Exercise allowed and refused origins on cookie-authenticated writes, including REST and GraphQL. Verify cookie attributes and requests without an Origin header. |
| S28 | Rate limiting                       | Test login, signup, reset, verification, invitations, MCP and webhooks. Check for account enumeration and legitimate retry behavior.                             |
| S29 | GraphQL                             | Verify query cost, depth and batching limits, error disclosure and production introspection policy.                                                              |
| S30 | Uploads                             | Check size, actual type, download headers and access control for public and private objects.                                                                     |
| S31 | Webhooks and payments               | Verify signatures, replay handling, idempotency and server-side calculation of amounts.                                                                          |
| S32 | MCP                                 | Verify token audience, expiry, tool permissions, tenant isolation, throttling and audit events in the installed package.                                         |
| S33 | Outbound requests                   | Check user-influenced destinations, redirects and address resolution against allowed destinations and network policy.                                            |
| S34 | HTML rendering                      | Review untrusted input in browser views, rich text and email. Test encoding and sanitization in each rendering context.                                          |
| S35 | Injection                           | Inventory raw queries and dynamic commands. Check parameter binding and test rejection of unsafe input.                                                          |
| S36 | Error handling                      | Verify that production responses omit internal details and logs redact sensitive data.                                                                           |
| S37 | Secrets                             | Test startup validation with synthetic values, secret scanning and rotation procedures.                                                                          |
| S38 | AI integrations                     | Where present, check tool permissions, data boundaries and the treatment of untrusted instructions.                                                              |

## Testing and adoption

Start with Doctor, test suites, dependency audits and CI. Verify which checks actually ran.
Assign owners and deadlines to findings. Run additional scans only against authorized, isolated
targets with synthetic data. Agree the scope, exclusions, stop conditions and evidence handling
before commissioning an independent assessment. Obtain current quotes for the agreed scope.

Use the [delivery playbook](./security-delivery-playbook.md) to select a pilot, verify recovery,
monitor the release and decide whether to expand it. Record feed publication, adoption, deployment
and runtime verification separately. Include any local integrations in the operator review.

Use the [control and evidence map](./control-and-evidence-map.md) with management and an
independent CPA firm to define the system, applicable criteria and review period. This checklist
makes no assurance claim about the template or any deployment.
