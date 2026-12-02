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

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes, solution plan and spike results; the code, tests and documentation are Claude's. The token-check and body-limit plugins started as copies of an earlier, also unreviewed, package (`service-surfaces-host`) and were checked and changed here. Nobody has reviewed the code.
- What checks exist: tests through real HTTP, raw sockets included, against the real `graphql-command-runner` (over a stand-in for postgres.js) covering 401 before any body byte is read (stated length and chunked, with the body held back), 400 and 403 refusals from `authenticate`, a masked 500 when it rejects, 401 for every method, content type and Yoga built-in route (health check, GraphiQL, CORS preflight) without a token, a token sent only as a cookie, 413 by stated length and while streaming, exactly 1 MiB accepted, multipart and other body types refused, production mode (registered ID runs; sent document, unknown ID, introspection, ID plus document refused), development mode, the default mode, error masking, and 100 concurrent callers. One file runs jwt-tenant-auth's real token check against its local issuer. After an independent review found four defects (a client disconnecting mid-body crashed the process; a 413 was often lost by a client already sending; Yoga's health check still answered token holders; a wrong operation name came back as an internal error), each got a test that failed first, then a fix; further tests cover clients that disconnect at every stage (and that 300 aborts leave nothing pending and no growth), a logger that throws, and a stand-in runner returning errors, statuses, headers and extensions the surface must not pass on. A spot check that removing the hook reordering lets Yoga's health check answer before the token check made a test fail, as it should. A second round, from a revised plan and two security reviews, added tests over raw sockets for a malformed Host header, writes pipelined behind each kind of refusal, refusals delivered to clients that send their whole body at once, the bounded discard after a refusal (at most 1 MiB, at most 1 s), and `Expect: 100-continue` (no 100 to a refused caller), then the fixes. A later round removed the discard: the connection now closes as soon as a refusal is written, and the tests for the discard and for bodies sent at once (beyond a small one) went with it.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no TLS, HTTP/2 only through Node's own client (one test file, added in a later unattended session by Claude (Fable 5.2)), no test against a real Postgres, and no limit on JSON nesting depth or GraphQL document cost (only development mode accepts arbitrary documents).
