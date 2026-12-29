---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude, an AI coding agent, in unattended sessions from briefs. The design came from the owner's design notes, solution plan and spike results, and the owner approved the contract, `spec/api.d.ts`; the code, tests and documentation are Claude's. No human has reviewed the code.
- What checks exist: tests through real HTTP/1.1, HTTP/2 and raw sockets, listed under the update to 0.3.0 below. The tests of earlier versions went with the code they tested.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no TLS, HTTP/2 only through Node's own client, no test against a real Postgres, no run on Linux, and no limit here on how deeply JSON is nested. Any caller with a valid token may send any document, so what one can cost is bounded by the runner's limits.

**Update to 0.2.0 (unreviewed, same terms).** Moved to the rewritten `graphql-command-runner` and `jwt-tenant-auth` 0.2.0 contracts in one unattended session. Most of what it added (the surface's own token check and registered documents) is gone again in 0.3.0.

**Update to 0.3.0 (unreviewed, same terms).** Rewritten in an unattended session to the contract the owner approved: the host hands over its token decision with each request, any document runs, and the package calls the runner's `execute` itself. GraphQL Yoga, its persisted-operations plugin, registered documents, the mode and all logging are gone. New tests replace the old ones: things that only look like a decision, every refusal with its body unread, no `100 Continue` and its connection or stream ended, the very caller object reaching `execute` with 100 requests at once, the order of the request checks, bodies that are malformed, deeply nested or one byte over the limit, the size of refusals, malformed runner results, failures before and during an answer, pipelined requests behind a refusal, 300 clients that go away, and the built types against the contract. One file runs the real command runner (over a stand-in for postgres.js) behind jwt-tenant-auth's real token check and local issuer. The code was broken on purpose in 22 places, one at a time, and each time a test failed. Nobody has reviewed this update.
