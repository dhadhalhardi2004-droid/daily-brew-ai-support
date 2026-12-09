# AI Notes — Daily Brew Assignment

## Evidence boundary

No exported Antigravity transcript or earlier AI conversation was supplied with the repository. The items below document mistakes made by the assistant during this final audit, which are visible in this chat. They do not claim to reconstruct the original Antigravity development history.

## Three AI mistakes caught and corrected in this audit

1. **The assistant changed the baseline prompt while adding an anti-hallucination instruction.** During the final comparison with `assignment.md`, this was found to make the supposed baseline no longer a faithful port of the supplied Python prompt. The added lines were removed; the optimized prompt retains its own retrieval-specific grounding instructions.
2. **The assistant documented the partial evaluation cost formula with a denominator of 15.** The table values had been extrapolated from successful calls only, so `/15` understated the relationship between the formula and the reported partial sample. The README now divides by the count of successful calls and explicitly labels the result as a partial-sample extrapolation.
3. **The assistant expected loopback binding to resolve the sandbox socket failure.** The rerun still failed with `EPERM`, showing that the sandbox prohibited local binding entirely. The test code now uses the appropriate loopback host, and the complete suite was run with permission for local ephemeral sockets; no external network permission was needed for those tests.

## Decision against an AI suggestion

I cannot truthfully document a decision made against a prior AI suggestion: the repository contains no transcript or other evidence of such a suggestion, and this audit conversation contains no user decision rejecting one. Add the original conversation and record the decision from that evidence if available. I will not invent it to fill this assignment field.
