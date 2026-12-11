# AI Notes — Daily Brew Assignment

## Evidence boundary

No exported Antigravity transcript or historical AI session log is in the repository. The three items below are mistakes made during this current transformation and are verifiable in the working conversation and test output. They do not claim to describe earlier development sessions.

## Three mistakes caught and fixed

1. **I initially connected the Part C Brew Buddy route by importing Part B modules directly.** A final architecture review caught that this violated the repository's explicit no-cross-import rule. I moved the answer API into `part-b/src/apiServer.js`, made Part C call it over loopback HTTP, and added `start.js` to launch both processes.
2. **I first drafted customer spend aggregation using `SUM(DISTINCT total)`.** Reviewing the query showed that two different orders with the same amount would be collapsed and the total would be understated. I replaced it with a per-customer correlated `SUM` and added customer aggregation tests.
3. **My first AI ticket-suggestion flow sent order IDs through the normal customer assistant endpoint.** The existing safe order-status bypass matched any `DB` order number and returned its generic handoff instead of drafting from the provided ticket context. I added a separate constrained `ticket_reply` mode that disables that bypass only for internal drafts, preserves the default customer bypass, and added a mock test proving the distinction.

## User decision against an AI suggestion

I cannot truthfully identify a user decision against an AI suggestion from the available history. The user explicitly asked to preserve the project and avoid rebuilding, but there is no evidenced AI suggestion that the user rejected. I have not invented one. If the original transcript becomes available, this section can be updated from that evidence.

## Development choices in this transformation

- Kept Express, SQLite, vanilla JavaScript, and the existing assignment architecture. The authentication work added maintained packages for bcrypt password hashing, JWT verification, SMTP email, security headers, CORS, rate limiting, and Google OAuth/OIDC; no frontend framework or infrastructure service was introduced.
- Used a separate local HTTP boundary for Brew Buddy so the Part B and Part C source trees remain decoupled.
- Kept the knowledge base read-only and displayed retrieved source IDs/excerpts to avoid introducing conflicting KB copies.
- Preserved the shipment-delay proxy's limitation: order creation time is used because no shipped timestamp exists.
- Automated tests and API smoke checks were run. An interactive browser walkthrough was not completed because the browser-control runtime failed to initialize in this environment; no screenshot or responsive visual inspection is claimed.
- The first restricted test run could not bind a local test server (`listen EPERM`). The complete test suite was then run with approved loopback access; this did not enable external network calls or call Gemini.
- Authentication verification used mocked SMTP and Google identity clients. Real provider delivery/sign-in was not attempted because no provider credential validation was requested or performed; the integration remains dependent on user-supplied configuration.
