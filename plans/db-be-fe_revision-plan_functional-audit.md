# Revision plan — DB, backend, and frontend functional findings

**Status:** Implemented locally; verification recorded in the execution log. Independent review and roadmap decision remain pending.  
**Evidence:** [`logs/db-be-fe_functional-audit_2026-12-01.md`](../logs/db-be-fe_functional-audit_2026-12-01.md).  
**Baseline:** `02ad1f8` plus the existing local browser-verifier corrections. Check the working tree before execution and preserve unrelated changes.

## Phase 1 — Preserve draft data and recovery

### F01 — Keep overwrite undo available after review-only actions

- In the import review service, validate the current draft revision and update report decisions atomically. When a decision changes no draft content, leave the revision and language/writing contexts unchanged. Verify the conflict and unknown-label review paths, including an ignore and a mapping to an already equal value.
- A mapping that changes draft content or a later manual edit still blocks overwrite undo. Preserve stale-revision and duplicate-decision checks, and return the saved revision the client should use.
- **Gate:** On a synthetic overwrite, ignore an unknown label, reload, and undo successfully with the unchanged revision. Verify the previous content and contexts are restored. In separate cases, a real content change blocks undo and stale/duplicate requests do not mutate the draft or report.

### F02 — Preserve edits while uploading the agency logo

- Keep Setup and Settings editable during upload. Merge only the returned logo reference into the latest form state, and guard against late responses after the form is discarded or replaced. Keep upload errors visible and retain prior form values on failure.
- **Gate:** In Playwright delay a real fixture upload, edit name/contact while waiting, release the upload, save, and reopen. Verify both edits and the logo persist. Exercise Setup and Settings, plus a failed upload.

## Phase 2 — Restore asset discoverability and accurate import reporting

### F03 — Keep attached assets visible and paginate newest first

- Order assets by `created_at DESC, id DESC` with a stable cursor that includes both values. Check compatibility with existing API callers and pre-existing rows before changing the cursor; use an additive DB index only if needed.
- Expose pagination in the existing picker, deduplicate loaded pages, and load metadata for an attached asset independently when it is absent from the loaded page. Preserve valid selection across refresh, save and reopen. Distinguish an unavailable asset from a genuinely empty field. Apply the behavior to cover/day/place photos and agency logos.
- **Gate:** With 51+ assets and tied timestamps, verify order, stable page boundaries, and no missing/duplicate items. In Playwright open a draft with a page-two asset, load more, select and save another asset, and confirm persistence at 390px and 1280px.

### F04 — Separate parser/AI results from manual import decisions

- Preserve the initial import evidence. Derive the current review counts from source-unit/candidate links and persisted decisions, so a mapped label is no longer pending and is reported as manual, never as parser/AI. An ignored label is neither mapped nor pending. Update the UI copy and counts together; do not clear unrelated units or reveal expired private source values.
- Handle older reports with missing linkage conservatively and document that fallback. Keep the import-time result distinct from current review status to avoid rewriting historical AI usage or claims.
- **Gate:** Map one source label, ignore a second, and leave a third pending. Assert category counts and the saved report/API/UI agree before and after reopen, under both AI-disabled and mocked hybrid flows. Check that a legacy report without source links still opens safely and that expired-source redaction holds.

## Final acceptance

1. Use isolated SQLite and synthetic or legacy fixtures, with deterministic doubles for external services. Keep the owner database and live services out of the run.
2. Add focused regressions for all four findings. Run affected DB/store, API, import, editor, preview, and publication suites, plus type checks and the app build. Use Playwright for the user-facing acceptance cases above.
3. Record expected versus actual outcomes, evidence paths, and any remaining gaps in an execution log for independent review. Update roadmap status only after the relevant acceptance evidence is available.

**Current status:** F01–F04 implementation and focused regression tests are complete. See `../logs/db-be-fe_functional-audit_2026-12-01.md` for executed checks and the remaining limitation: there is no dedicated end-to-end picker test that loads/selects an asset on page two with 51 assets. Do not change roadmap status until that evidence and review are complete.
