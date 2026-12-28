---
name: adversarial-self-review
description: Check code against the repository’s contracts and test assumptions in proportion to risk. Use before and after non-trivial implementation work, and when asked for an adversarial review, self-review, or a check for regressions in a change.
---

# Adversarial self-review

Challenge assumptions, not the author. Help the maintainer decide whether the change meets its purpose. A clean review is a successful review.

Match the depth of review to the likelihood and impact of failure. Use the steps below as needed, not as a checklist. For a private rename, checking references and running focused tests may be enough. For a data migration, also check existing records, partial failure, and recovery. Follow required repository checks in either case.

- **Implementation:** Use the repository evidence and design rules below in the existing plan. Review the actual diff before handoff. Fix confirmed problems within the requested scope. Repeat the affected checks after each correction.
- **Review only:** Report findings. Do not edit files, apply fixes, or publish a review unless asked. If the user names a revision or comparison, review that content, not the current checkout.

## Establish the contract before judging the code

1. Identify the requested outcome, exclusions, and comparison base. For local work, check staged, unstaged, and relevant untracked files. Separate your edits from work already present. Do not reset the checkout to obtain a baseline.
2. For each affected repository, read the instructions that apply to the changed paths. Check the relevant specification, build or CI commands, and tests. In a monorepo, check the affected package’s rules too.
3. Find a comparable operation in that component. Trace a real caller through the decision, first external effect, and result or error. Identify who owns the rule. For changes across repositories, check both sides of the interface.
4. State the contract in observable terms: **Given this input and state, what must happen? What must not happen?** Cite the local evidence. Distinguish an explicit requirement from a pattern you inferred. A nearby implementation can also be wrong.

Use local rules for language idioms, layout, and test style. Do not import conventions from another project. If the request intentionally changes a contract, check the transition for existing callers. If sources disagree and the choice changes the outcome, surface the conflict instead of silently choosing a side.

## Compare the plan and implementation with the intended outcome

Read the original plan and agreed revisions when available, including plans from [plan-control-flow](../plan-control-flow/SKILL.md). Use the plan as evidence of intent, not proof of correctness. Do not start a new planning cycle. Without a plan, use the request and repository contract directly. Do not invent a plan or report its absence as a defect.

1. **Evaluate the design.** Check whether the acceptance criteria cover the request and the needs of real callers. A plan can omit a required outcome even when the code follows it exactly.
2. **Trace the implementation.** Compare the planned and actual paths in execution order. Check decisions, effects, and error handling across component boundaries. Investigate differences that could affect the outcome or scope. Accept equivalent approaches without asking the author to defend a preference. Flag an unresolved decision separately from a confirmed defect.
3. **Verify the outcomes.** Check each acceptance criterion against observable evidence. Use the planned failure cases to check critical assumptions and invariants. Explore another case if a significant risk remains untested. Mark any outcome you cannot verify.

## Common expectations for new code

Respect deliberate trade-offs. Recommend a change only when you can explain what it improves and why the benefit justifies the disruption, added complexity, or maintenance cost.

- **Scope:** Make the smallest complete change. Account for each new dependency, option, abstraction, or public entry point with a current need. Remove unrelated cleanup from your own patch.
- **Readability:** Let a reader follow the main path in execution order. Name decisions and effects precisely. Explain a non-obvious constraint or trade-off in a comment. Do not narrate statements.
- **Boundaries:** Give each function one coherent task. Separate mechanics from domain decisions when the caller can then ignore the mechanics. Keep a check beside its consequence when a split would hide the rule. Avoid arbitrary size limits and pass-through helpers.
- **Effects:** Validate before the effect that depends on the check. Preserve error meaning, cleanup, and the promised order of writes. Make partial success explicit. Keep private data out of diagnostics.
- **Verification:** Test what a caller can observe, including effects that must not occur. For a bug fix, show that the regression case distinguishes the old behavior from the fix when practical. Update affected examples, setup instructions, and public contracts.

## Test the assumptions that matter

Start with the most consequential realistic failure. Use a case that can reach the changed code. If existing evidence already covers it, use that evidence instead of inventing another scenario.

1. Trace the same input against the base and proposed behavior. Follow the caller beyond the changed lines. Check what it returns, persists, retries, or exposes.
2. Challenge the assumption that matters here. Examples: an empty result versus an error, a second call after a partial write, cancellation during cleanup, or an older caller using a new default. Skip cases the contract makes impossible.
3. Check whether a test would detect the failure. Which assertion would fail? Check whether a mock removes the very behavior at risk. Run the smallest safe check, then the relevant repository checks. Do not use live data or external services without approval.
4. Try to refute each suspected finding. Look for a caller guard, a stronger invariant, or a deliberate exception. Drop disproved claims. Distinguish regressions from existing defects and untested possibilities.
5. Re-read the final diff. Check for accidental changes and unnecessary complexity. For a readability concern, name the question a maintainer cannot answer locally and show how a smaller change would help.

**Example:** A batch import rejects an invalid second row. The test checks only the error. If the repository promises atomic imports, inspect the store after rejection. A saved first row disproves the contract. If it promises per-row success, that same write is correct. Check the reported row outcomes instead.

## Report the result

Lead with confirmed findings in order of impact. For each, give `path:line`, the triggering input or state, expected and actual behavior, the evidence, and the smallest correction. Keep open questions and optional suggestions separate. Do not present a style preference as a defect.

If you found no defects, say so briefly. Mention a design choice worth preserving when it helps the maintainer. Summarize the checks you ran, relevant gaps, and remaining risks. For implementation work, fold this into the handoff. Do not repeat the plan or print the checklist.

Stop when the evidence supports the acceptance criteria and addresses the material risks. If a necessary check is blocked, state what remains uncertain. Do not keep searching for issues or suggest unrelated improvements to fill the report.
