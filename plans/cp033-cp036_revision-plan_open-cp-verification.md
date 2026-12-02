# Revision Plan: CP033–CP036 and the remaining import-label check

**Status:** Executed partially on 2026-11-30/2026-12-01; outstanding items remain open.  
**Baseline:** `main` at `02ad1f8` when the open roadmap items were checked. Refresh the baseline before execution.
**Execution evidence:** `logs/cp033-cp036_revision-execution_2026-11-30.md`.

## Scope confirmed by the owner

- Re-run the main user flows for CP033, CP034, and CP036. Fix reproducible regressions if found.
- Audit CP035 across all five itinerary modes, including the outstanding home-view and screenshot checks.
- Verify the unknown-label card workflow from the open CP030–CP032 real-world-text-coverage revision. The completed CP030–CP032 checkpoints are separate from this follow-up.
- CP029 and SI1 are outside this revision. Activity is included as one of the five CP035 audit modes; the SI1 roadmap item is separate.

## Execution and acceptance

| Order | Item | Browser scenarios and pass criteria |
|---|---|---|
| 1 | CP033 — Language, preview, AI status | Exercise explicit Indonesian and English, auto-detection, and a legacy unsupported locale. Verify saved language drives preview and failures show an actionable diagnostic. Check the supported language choices and AI credential states with an isolated configuration or mock. Confirm the UI exposes status without exposing the key. |
| 2 | CP034 — Setup, profile defaults, photos | Start with an empty profile. Complete Setup, reopen Settings, and create a draft with the saved country and language. Choose a guide and verify name and phone survive reload; exercise manual entry. Upload a cover from its field, verify selection and persistence, and check an invalid upload shows a field error. Confirm changing defaults does not alter an existing draft. |
| 3 | CP035 — Practical fields, wizard, validation | Start from the home view and check draft creation/opening and wizard navigation in half-day, full-day, multi-day, destination guide, and activity. For fields applicable to each mode, exercise presets, custom text (including an exact preset match), reorder/remove, autosave, reload, and preview. Check required-field errors, focus to the affected step, and publish readiness before and after correction. Inspect home, wizard, and validation screenshots at 390px and 1280px; record any clipping, overflow, or unreachable controls by mode. |
| 4 | CP036 — Places autocomplete | Verify the current default Photon/OSM flow for activity place/area and meeting point, including the Maps link where applicable. Verify manual input survives empty results, network failure, and stale responses; confirm selected values persist after save/reload. Use stubbed responses for repeatable acceptance and check optional Google routing/fallback through the existing tests. |
| 5 | CP030–CP032 follow-up — Unknown import labels | Import text with a known label and an unknown one. Confirm the unknown-label card shows the source label/value for review and does not fill a draft field automatically. Use an eligible mapping, save and reopen the draft, and verify the intended field and report state. Leave another unknown label unresolved and confirm it does not change draft content. Inspect the card at 390px and 1280px. |

## Verification and reporting

1. Use temporary data directories and test fixtures. Keep the running server and owner drafts untouched; use test doubles for AI and Places so the gate incurs no provider charges.
2. Reuse `verify:web-editor`, `verify:web-preview`, `verify:web-ai-ui`, `verify:web-stable-inputs`, `verify:web-publication`, `verify:web-places`, and `verify:web-import` as applicable. Where a script lacks a scenario above, exercise it in Playwright and record the steps and result. If a code fix is needed, add a focused regression check when existing coverage would miss it.
3. Run the affected `test:web-*` suites, `typecheck:web-app`, `typecheck:web-server`, `check:web-types`, and `build:web-app`. Record the commit tested, commands, pass/fail results, and screenshot paths. Distinguish old gate results from this run.
4. Record each item's evidence and any remaining findings in its existing stage or review log. Mark passing items ready for owner review; keep failed or unverified items open. Update `TODOS.md` only after the evidence and required acceptance are recorded.

## References

- `TODOS.md`: current roadmap statuses.
- `plans/cp033-cp036_implementation-plan_editor-usability-setup-and-places.md`: original scope and acceptance criteria.
- `plans/cp035_revision-plan_stable-custom-inputs.md` and `logs/cp035_review-log_stable-custom-inputs.md`: prior five-mode input tests and remaining visual follow-up.
- `logs/cp036_review-log.md`: provider decision and prior review.
- `plans/cp030-cp032_revision-plan_real-world-text-coverage.md`: open browser verification for the unknown-label card.
