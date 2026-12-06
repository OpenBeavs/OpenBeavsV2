# OpenBeavs V2 — Project Risk Register

**Last Updated:** December 5, 2026<br>
**Project:** OpenBeavs V2 (GENESIS-AI-Hub), OSU Capstone Project 39<br>
**Project partner and sponsor:** John V. Sweet (OSU)<br>
**Review Frequency:** Every sprint planning meeting

## Project Objective

Develop and deploy a reliable, secure multi-agent platform where users can interact with Chris, which coordinates requests and connects users to specialized AI agents through the Agent Registry.

The [system design](design.md) describes the campus audience, the guest and signed-in chat flows, and the Cloud Run and Cloud SQL deployment target covered by this register.

## Risk Assessment and Ownership

Risks are ranked based on their likelihood and impact on the OpenBeavs V2 project. We use three levels: High (H), Medium (M), and Low (L).

- **High:** Likely to occur or significantly affect project delivery, security, or functionality.
- **Medium:** Possible to occur or cause moderate disruption.
- **Low:** Less likely to occur or have limited impact.

Risks are prioritized by their combined likelihood and impact, with High/High risks addressed first, followed by Medium/High and Medium/Medium risks. Risks with the same ratings are ordered based on their potential effect on the project's core functionality.

### Risk Ownership and Priority

| Rank | Risk ID | Risk | Likelihood | Impact | Owner |
| ---- | ------- | ---- | ---------- | ------ | ----- |
| 1 | R-3 | Integration Between System Components | High | High | Jiya |
| 2 | R-1 | Authentication and Unauthorized Access | Medium | High | Dean |
| 3 | R-2 | Agent Registry Security | Medium | High | Faith |
| 4 | R-5 | Database Changes and Data Integrity | Medium | High | Dean |
| 5 | R-4 | Cloud Deployment and Configuration | Medium | High | Dean |
| 6 | R-6 | Insufficient Automated Testing | Medium | High | Jiya |
| 7 | R-8 | Requirements and Scope Changes | Medium | High | Jiya |
| 8 | R-7 | External Services and AI Model Dependencies | Medium | Medium | Jiya |
| 9 | R-10 | User Experience and Agent Selection | Medium | Medium | Pedro |
| 10 | R-9 | Team Availability and Knowledge Sharing | Medium | Medium | Faith |

Each owner is responsible for monitoring their assigned risk, checking its trigger, and coordinating mitigation efforts. Risks involving multiple components will require collaboration between the relevant workstream owners.

## Active Risks

### R-1: Authentication and Unauthorized Access

- **Checkpoint 2 status:** Baseline controls implemented. Application Services has Entra sign-in and step-up routes and tests for protected routes. Monitor changes to permissions and production identity configuration.
- **Category:** Technical
- **Likelihood:** Medium — The platform uses authentication across multiple components, and security controls must remain consistent as development continues.
- **Impact:** High — Unauthorized access could expose user information or allow changes to protected system functionality.
- **Owner:** Dean
- **Response:** Mitigate
- **Mitigation:** Review authentication and authorization across protected APIs, enforce role-based permissions where needed, and add tests for unauthorized requests.
- **Trigger:** A protected endpoint can be accessed without the required permissions, or authentication tests fail.

### R-2: Agent Registry Security

- **Checkpoint 2 status:** Baseline controls implemented. Card validation, URL checks and routing eligibility have automated coverage. Monitor Registry review policy and expert destination validation as the catalog grows.
- **Category:** Technical
- **Likelihood:** Medium — The Registry interacts with agent metadata and potentially external endpoints, creating security concerns if agents are not properly validated.
- **Impact:** High — An untrusted or malicious agent could expose information, disrupt requests, or compromise the platform.
- **Owner:** Faith
- **Response:** Mitigate
- **Mitigation:** Validate agent information and endpoints, restrict access to internal/private network addresses, and require active, public, approved or provisional entries with no required role for routing.
- **Trigger:** An ineligible agent becomes routable, an unsafe endpoint passes validation, or a Registry security test fails.

### R-3: Integration Between System Components

- **Checkpoint 2 status:** Core integration implemented. Cross-service tests cover chat, Registry selection, expert dispatch and fallback. Keep monitoring regressions when a service contract changes.
- **Category:** Technical
- **Likelihood:** High — Chris, the Agent Registry, database, and frontend are being developed and integrated across different workstreams.
- **Impact:** High — Incompatible APIs or unexpected changes could prevent requests from reaching the correct agents or returning responses.
- **Owner:** Jiya
- **Response:** Mitigate
- **Mitigation:** Define API contracts between components, test integrations before merging, and use pull request reviews to identify breaking changes.
- **Trigger:** An integration test fails, an API contract changes without coordination, or an end-to-end request cannot complete.

### R-4: Cloud Deployment and Configuration

- **Checkpoint 2 status:** The team reports that the MVP is deployed. The [deployment section of the design](design.md#8-deployment-topology-and-environments) links to the hosted demo. Record the Cloud Run revision and its source commit as checkpoint evidence. Continue monitoring configuration, permissions and rollout failures.
- **Category:** Technical
- **Likelihood:** Medium — The project depends on cloud infrastructure, environment configuration, and access to external services.
- **Impact:** High — Incorrect configuration or missing permissions could prevent deployment or cause service outages.
- **Owner:** Dean
- **Response:** Mitigate
- **Mitigation:** Document deployment steps, verify required environment variables and service permissions, test changes before production deployment, and maintain a rollback procedure.
- **Trigger:** A deployment fails, required cloud resources become inaccessible, or the deployed application cannot serve requests.

### R-5: Database Changes and Data Integrity

- **Checkpoint 2 status:** Database restructuring implemented. The Chat System and Registry have separate migrations and PostgreSQL owners. Continue reviewing schema changes and verifying migrations and recovery procedures.
- **Category:** Technical
- **Likelihood:** Medium — The database is being cleaned up and integrated with updated application components.
- **Impact:** High — Schema incompatibilities or incorrect migrations could break existing functionality or result in lost or inconsistent data.
- **Owner:** Dean
- **Response:** Mitigate
- **Mitigation:** Review schema changes through pull requests, test migrations against non-production data, and document backup and rollback procedures.
- **Trigger:** A migration fails, existing queries stop working, or database tests identify inconsistent data.

### R-6: Insufficient Automated Testing

- **Checkpoint 2 status:** Automated coverage is in place. CI defines Python, Web UI and cross-service browser checks. Add regression coverage when critical behavior changes and verify that the checks detect a break.
- **Category:** Technical
- **Likelihood:** Medium — The inherited codebase is being migrated and refactored, and test coverage may not be consistent across all components.
- **Impact:** High — Changes could introduce regressions that are not discovered until integration or deployment.
- **Owner:** Jiya
- **Response:** Mitigate
- **Mitigation:** Run automated tests through CI on pull requests, add regression tests for important functionality, and verify that tests fail when covered behavior breaks.
- **Trigger:** A critical change is merged without passing CI, or a regression reaches the deployed application without being detected.

### R-7: External Services and AI Model Dependencies

- **Checkpoint 2 status:** Open. Registry selection and general-answer fallback depend on an external AI model, and expert endpoints are independently hosted. Monitor latency and availability. The team does not plan to train its own model.
- **Category:** Technical
- **Likelihood:** Medium — OpenBeavs depends on external AI services and cloud-hosted components that may experience failures, latency, or configuration changes.
- **Impact:** Medium — Users may experience slow responses or unavailable functionality.
- **Owner:** Jiya
- **Response:** Mitigate
- **Mitigation:** Handle API failures and timeouts, log service errors, and define fallback behavior when an external service is unavailable.
- **Trigger:** External service failures repeatedly prevent requests from completing or cause unacceptable response times.

### R-8: Requirements and Scope Changes

- **Checkpoint 2 status:** Open. The team has identified the core scope, and some requirements remain unsettled. Confirm MVP boundaries and unresolved requirements with the partner before committing to next-term work.
- **Category:** Business
- **Likelihood:** Medium — The project architecture and expected functionality are still being refined with the project partner.
- **Impact:** High — Major changes late in development could delay milestones or require reworking completed features.
- **Owner:** Jiya
- **Response:** Mitigate
- **Mitigation:** Confirm MVP priorities with the project partner, document agreed requirements, and evaluate the impact of proposed changes before implementation.
- **Trigger:** A newly requested feature affects the agreed MVP scope or threatens a sprint or deployment milestone.

### R-9: Team Availability and Knowledge Sharing

- **Checkpoint 2 status:** Open. Next-term meeting times are undecided. Agree on a recurring time and how to coordinate and hand off work between meetings.
- **Category:** Team
- **Likelihood:** Medium — Development responsibilities are distributed across team members who also have academic and other commitments.
- **Impact:** Medium — Limited availability or knowledge concentrated in one workstream could delay integration and issue resolution.
- **Owner:** Faith
- **Response:** Mitigate
- **Mitigation:** Maintain documentation, review each other's pull requests, communicate blockers early, and ensure important setup and deployment procedures can be followed by more than one person.
- **Trigger:** A critical task is blocked because the responsible person is unavailable or another team member cannot reproduce the required process.

### R-10: User Experience and Agent Selection

- **Checkpoint 2 status:** Open. A guest-chat UI exists, and the planned new frontend remains to be built. Validate the new interface and expert attribution with users.
- **Category:** Business
- **Likelihood:** Medium — The updated agent-selection workflow has not yet been fully validated with users.
- **Impact:** Medium — Users may receive irrelevant responses, experience delays, or have difficulty understanding how the platform works.
- **Owner:** Pedro
- **Response:** Mitigate
- **Mitigation:** Test the main user workflow, gather feedback from the project partner, and evaluate whether agent selection produces appropriate results.
- **Trigger:** User testing identifies repeated routing problems, confusing interactions, or unsuccessful requests.

## External Prerequisites and Approvals

| Prerequisite | Owner | Asked / Start-by | Status |
|---|---|---|---|
| Production deployment target approval | Jiya | John V. Sweet agreed October 29, 2026, as recorded in the Checkpoint 1 submission | Agreed target: Cloud Run in us-west1 in osu-genesis-hub, with Cloud SQL PostgreSQL |
| GCP account, IAM permissions, and service access | Dean | Start-by: ~10/20 | The team agreed that all four developers would have administrator access because of the team size. |
| OSU Microsoft sign-in coordination | Dean | Coordinated with OSU IT. Request date to confirm. | Complete. Dean coordinated with OSU IT to obtain OSU Microsoft sign-in. |
| MVP functionality and integration expectations | Faith | Start-by: ~11/02 | Complete. The team reports that the MVP is deployed. |

## Risk Monitoring and Updates

The team will review this register during sprint planning and update it when project conditions change.

During each review, the team should:

1. Check whether any risk triggers have occurred.
2. Reassess likelihood and impact where necessary.
3. Update mitigation actions and owners.
4. Move risks that have become actual problems to the sprint board as issues.
5. Close risks that have been resolved, keeping a short record of their resolution.

Risks should also be updated when a pull request introduces a significant change to authentication, database schemas, agent routing, or deployment.

## Closed Risks

The checkpoint records completed mitigation work against several risks. Their owners continue to monitor the remaining exposure. Record a risk here when it is closed, with the resolution date and a relevant issue or pull request link if available.
