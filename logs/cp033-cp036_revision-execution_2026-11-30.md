# CP033–CP036 Revision Execution Log

**Date:** 2026-11-30  
**Plan:** `../plans/cp033-cp036_revision-plan_open-cp-verification.md`  
**Tested commit:** `02ad1f8` (`CP030-CP032: hybrid import accuracy, mode templates, and review hardening`)  
**Runtime confirmation:** Node `v24.22.3` used to repeat the two failing Playwright checks. Initial broad run used npm's Node `v22.18.0`; relevant failing results reproduced under Node 24.  
**Scope:** Execute planned browser/test checks on isolated app data and deterministic doubles. No production/owner data, paid providers, commit, push, or deploy.

## Summary

- Passing Playwright: `verify:web-preview`, `verify:web-ai-ui`, `verify:web-stable-inputs`, `verify:web-publication`, `verify:web-places`, `verify:web-import`, `verify:web-import-review-races`.
- CP035's stable-input Playwright check passed all five modes: activity, half-day, full-day, multi-day, destination guide. Each covered six practical lists, focus, autosave and reload.
- Initial failures in `verify:web-editor` and `verify:web-create` were fixed on 2026-12-01. The editor failure was a verifier selector/setter bug that included checkbox values; the create-flow assertion confused the localized input label with the canonical value. Both browser verifiers now pass, and the create verifier separately checks the saved canonical category through the API.
- The unknown-label card workflow was subsequently verified with the Playwright browser tool on an isolated temporary app with AI disabled: source label/value appeared, `Pickup area` mapped to `meeting.place` using the source value, `Email` could only be ignored, another candidate remained pending after reload, and the mapped meeting point persisted. Screenshots were captured at 390px and 1280px; page width had no horizontal overflow. No external requests.
- CP035 visual coverage is partial: fresh screenshots exist for all five modes at 390px, but 1280px screenshots exist only for category input. Five-mode home-view and all-five-mode desktop wizard/validation screenshots remain outstanding.
- No source changes were made to address failures; this run's purpose was to collect evidence for review. Roadmap statuses remain unchanged.

## Playwright Results

| Command | Result | Evidence |
|---|---|---|
| `npm.cmd run verify:web-preview` | PASS | Saved-revision preview, diagnostics and focus; 0 external requests, 0 console errors. |
| `npm.cmd run verify:web-ai-ui` | PASS | Deterministic AI double; status/error/limits, save/discard, language proposals and edits; 390/1440 widths, 0 external requests, 0 console errors. No provider charge. |
| `npm.cmd run verify:web-stable-inputs` | PASS | Six practical lists, focus, autosave and reload in all five modes. |
| `npm.cmd run verify:web-publication` | PASS | Republish/revoke/share behavior, private brief absent; mobile/desktop, 0 external requests, 0 console errors. |
| `npm.cmd run verify:web-places` | PASS | Places provider double, 4 calls within daily limit, keyboard pick; saved screenshot sets for Google and OSM at 390/1280; 0 external requests, 0 console errors. |
| `npm.cmd run verify:web-import` | PASS | Five modes, conflict review, text PDF, scanned-PDF rejection, overwrite undo and source removal; 0 external requests, 0 console errors. |
| `npm.cmd run verify:web-import-review-races` | PASS | F05, F06, F07 and expired-source UI; 0 external requests. |
| `npm.cmd run verify:web-editor` | FAIL — review item E1 | `scripts/web/verify-editor.ts:257`; details below. Reproduced on Node 24.22.3. |
| `npm.cmd run verify:web-create` | FAIL — review item E2 | `scripts/web/verify-create.ts:238`; details below. Reproduced on Node 24.22.3. |
| `npm.cmd run verify:web-ai` | NOT RUN — guarded | Command refuses without `--live`: “Live provider calls require --live; no request was sent.” Deliberately did not enable a paid/live provider check. |

### E1 — Editor verification helper included checkbox values (RESOLVED)

- **Observed:** `verify:web-editor` exits 1 at `scripts/web/verify-editor.ts:257`.
- **Assertion:** expected the included-list values `['Local guide', 'Entrance fee']`.
- **Actual:** expected values followed by fourteen `'on'` entries and two empty strings.
- **Reproduction:** same failure on Node `v24.22.3`; therefore not attributable only to the initial Node 22 run.
- **Finding:** the shared `values()` and `set()` helpers selected every element with a field path. Preset checkboxes share `data-field-path="included[]"` with custom textareas; reading checkbox `.value` yielded `"on"`, and setting index 0 modified a checkbox rather than the custom row.
- **Fix:** `scripts/web/verify-editor.ts` now uses a value-control selector that excludes checkbox/radio inputs for both set and read operations. It does not weaken expected list assertions.
- **Retest:** `verify:web-editor` passes under Node 24.22.3; all five modes covered, 390/1280 document widths match viewport, 0 external requests and 0 console errors.

### E2 — Create-flow verifier expected canonical value from localized input (RESOLVED)

- **Observed:** `verify:web-create` exits 1 at `scripts/web/verify-create.ts:238`.
- **Assertion:** expected `{duration:'180', category:'water', sessions:['08:00','13:00'], highlights:[...], dayFields:0}`.
- **Actual:** all other fields match, but category is `'Air'` instead of `'water'`.
- **Reproduction:** same failure on Node `v24.22.3`.
- **Finding:** `ActivityDetails` intentionally renders an editable text field whose user-facing value for canonical category `water` is localized as `Air`. The canonical category was correct; the verifier compared the display value to the storage key.
- **Fix:** `scripts/web/verify-create.ts` now expects `Air` in the UI and additionally reads the saved draft through the API to assert canonical `activity.category === 'water'`.
- **Retest:** `verify:web-create` passes under Node 24.22.3 with zero external requests and zero console errors. This was a verifier expectation issue, not a product data defect.

## CP033–CP036 Coverage Notes

- **CP033:** preview and deterministic AI UI/browser flows passed. The AI live credential/provider path was not exercised; no paid call was made. The language dropdown edge case is not independently reported as passing by the current preview verification output.
- **CP034:** browser checks used setup/profile helpers and exercised the shared editor/settings/photo flows as reached by the existing verifiers. `verify:web-editor` failure prevents claiming that complete verifier passed. Existing CP034 stage-log screenshots predate this execution; no claim of newly inspected setup/settings screenshots.
- **CP035:** `verify:web-stable-inputs` passed all five modes. Fresh screenshots are in `output/stable-inputs/`: each mode has a 390px screenshot; `category-1280.png` is the only fresh 1280px stable-input screenshot. Existing `output/web-editor/r5-*` images cover only half-day/full-day/multi-day, and are not the complete five-mode home-view audit requested by the plan. Required visual audit therefore remains partial.
- **CP036:** browser verifier passed against deterministic provider doubles, including saved Google/OSM screenshot sets in `output/web-places/`. This does not test live external provider availability. Places unit tests also passed (16/16).
- **Unknown-label card:** Browser click-through PASS (details and screenshot paths below).

## Test and Build Gates

Initial run (npm-resolved Node `v22.18.0`):

- `test:web-import`: 213/213
- `test:web-places`: 16/16
- `test:web-api`: 13/13
- `test:web-preview`: 12/12
- `test:web-editor`: 34/34
- `test:web-publication`: 12/12
- `typecheck:web-app`: PASS
- `typecheck:web-server`: 0 errors
- `check:web-types`: PASS
- `build:web-app`: PASS (bundler emitted a chunk-size advisory)

The two failing Playwright verifiers were repeated with Node `v24.22.3` and failed at the same assertions.

## Screenshot / Artifact Pointers

- `output/stable-inputs/`: all five mode screenshots at 390px; category at 1280px.
- `output/web-editor/r5-*.png`: half-day/full-day/multi-day only (390/1280).
- `output/web-import/`: existing import report/review screenshots. These do not show an unknown-label mapping card.
- `output/web-places/google/` and `output/web-places/osm/`: 390/1280 dropdown screenshots.
- `output/cp-open-review/unknown-label-resolved-{390,1280}.png` and `unknown-label-reloaded-{390,1280}.png`: unknown-label card with a resolved value, ignored email, and one candidate still pending after reload.
- Existing/generated `output/` files are local test evidence; not staged or committed by this execution.

## Review Queue for the Large AI Reviewer

1. Complete the requested CP035 home-view visual check and inspect/record the five-mode 1280px screenshots.
2. CP033 live credential path and remaining CP034 Setup/Settings/photo assertions need dedicated acceptance or owner review; this run does not establish every item in the original CP gates.
3. Do not close CP033/CP034/CP035/CP036 or the CP030–CP032 follow-up based solely on this partial run. No `TODOS.md` status was changed.

## Playwright Browser Tool: Unknown-Label Card (2026-12-01)

- Isolated API/Vite test app used a temporary SQLite data directory and an extractor double marked missing; no AI/provider request was made. Source text: `Tur Lombok`, unknown labels `Pickup area: Hotel Senggigi`, `Spot kumpul: Pasar Bringharjo`, `Email: info@tur.id`.
- PASS: card appears in the saved import report and shows source label/value verbatim.
- PASS: selecting `Titik kumpul` for `Pickup area` and pressing `Masukkan` saves `Hotel Senggigi` to `meeting.place`; report records the source-based decision.
- PASS: email has no target field and offers ignore only. Ignoring it changes review status, not draft content.
- PASS: `Spot kumpul` left pending remains actionable after page reload and draft reopen; mapped meeting point remains `Hotel Senggigi`.
- PASS: at 390 CSS px, document `scrollWidth === clientWidth === 375`; no horizontal page overflow. 1280px was also captured and visually inspected.
- Screenshots: `output/cp-open-review/unknown-label-resolved-390.png`, `unknown-label-resolved-1280.png`, `unknown-label-reloaded-390.png`, `unknown-label-reloaded-1280.png`.
- Temporary servers and isolated data directories were stopped/removed; the temporary harness source was removed. An earlier attempt had an incomplete allowed-origin setup; corrected before the passing run, so that error is test-harness setup, not a product finding.

## Fix Verification (2026-12-01)

- `npm.cmd run verify:web-editor`: PASS after fixing the shared field-value helper; all five modes and desktop/mobile overflow checks completed, 0 external requests, 0 console errors.
- `npm.cmd run verify:web-create`: PASS after asserting the localized category label in the UI and asserting canonical `water` in the saved API draft; 0 external requests, 0 console errors.
- `test:web-editor`, `test:web-api`, `test:web-contracts`: PASS.
- `typecheck:web-app`, `typecheck:web-server`, `check:web-types`, `build:web-app`: PASS.
- No product code or canonical schema changed for E1/E2; the fixes correct browser verification helpers/assertions while adding an API-level canonical-value check.
