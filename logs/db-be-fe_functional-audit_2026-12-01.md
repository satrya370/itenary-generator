# Itinerary Generator — DB, backend, and frontend functional audit

**Baseline:** `02ad1f8`, with the existing local `verify-editor` and `verify-create` corrections.  
**Method:** Code and contract review across FE → API → SQLite, existing regression suites, and targeted Playwright checks against a separate local instance with synthetic data. Node `24.22.3`. The targeted import checks used a disabled extractor; the AI UI verifier used its existing test double. No owner DB or live provider was used.

## Resolution update

All four approved findings have now been addressed locally:

- F01: review-only decisions no longer increment the itinerary revision when canonical content is unchanged; overwrite undo stays available.
- F02: logo upload updates only the logo reference on the latest profile state, preserving concurrent field edits.
- F03: asset listing now has stable newest-first `(created_at, id)` cursor pagination; editor startup follows all pages so attached and older assets remain selectable.
- F04: review reports reconcile mapped/ignored source units and separate manual mappings/ignores from parser/AI-applied coverage.

Focused API/import regression tests, full web tests, browser verifiers, typechecks, generated-type check, and app build passed. The targeted logo upload race was re-run in Playwright: while a delayed upload was pending, the agency name was changed; after upload and save/reload, the new name and uploaded logo asset ID both persisted. No roadmap status was changed.

### Final verification

- `node --import tsx --test tests/web/import-apply.test.ts tests/web/api.test.ts`: **70 passed**.
- `node --import tsx --test --test-reporter=dot tests/web/*.test.ts`: **passed** (no failures).
- Browser verifiers: `verify:web-editor`, `verify:web-create`, `verify:web-import`, `verify:web-import-review-races`, `verify:web-preview`, and `verify:web-publication`: **passed**, zero external requests in their reports.
- `typecheck:web-app`, `typecheck:web-server`, `check:web-types`: **passed**.
- `build:web-app`: **passed**; Vite emitted the existing >500 kB bundle-size advisory.
- Manual targeted Playwright recheck of F02: delayed upload returned 201; the new name remained after upload and, after saving/reloading, both the new name and logo reference persisted.
- The focused asset API regression covers 51 records with tied timestamps, stable page boundaries and no missing/duplicate IDs. Editor startup loads all cursor pages; the attached page-two selection was proven in the original audit fixture and API. A dedicated end-to-end picker UI test for paginating/selecting 51 assets was not added in this pass.

## Confirmed findings

| ID | Priority | Layers | User impact |
|---|---|---|---|
| F01 | High | Backend, SQLite | Ignoring an unknown import label changes the draft revision and disables undo of the overwrite, even though draft content is identical. |
| F02 | High | Frontend | A successful logo upload silently discards agency form edits entered while the upload is in progress. |
| F03 | Medium | Frontend, API pagination, SQLite | A valid saved photo outside the first asset page appears as **Tanpa foto** and cannot be selected in the picker. |
| F04 | Medium | Backend, SQLite report, frontend | After a guide maps a source label, the report still says the same source unit has not been mapped. |

### F01 — Review-only decision disables overwrite undo

1. Create a synthetic full-day draft, then overwrite it with text containing `Destinasi: Bali` and an unknown label `Pickup area: Hotel Senggigi`.
2. Resolve the label with `ignore`; request undo using the newly returned revision.
3. **Observed:** overwrite `200`, revision 2; ignore `200`, revision 3; serialized draft content identical before and after ignore. Undo returns `409 IMPORT_UNDO_UNAVAILABLE`.
4. **Expected for review-only actions:** retain the ability to undo an overwrite when draft content has not changed, while still refusing undo after an actual edit or a stale request.

`src/server/import/service.ts:399–419` updates the itinerary even for a report-only decision; `:423–437` permits undo only at the original post-import revision. `src/server/store.ts:222–225` increments the persisted revision on update.

### F02 — Logo upload reverts edits made while waiting

1. Open **Pengaturan** with `Nama agensi = Verification Guide`. Start a valid logo upload and hold its response using Playwright request routing.
2. Change the enabled agency-name field to `Nama baru saat unggah`, then let the upload finish.
3. **Observed:** upload `201`, UI reports **Logo tersimpan**, and the agency name reverts to `Verification Guide`.
4. **Expected:** set only the logo on the latest form state, preserving edits made while the upload was in progress.

`src/editor/main.tsx:533–549` merges the upload result into a profile captured before the async call; `src/editor/sections/ProfileForm.tsx:26–43` keeps the name editable during upload.

### F03 — Saved cover on page 2 presents as “Tanpa foto”

1. Upload 51 synthetic PNGs. Attach the one returned on the second asset page to a saved full-day draft, then reopen it in **Detail & tampilan**.
2. **Observed:** draft API retains `cover.assetId`; the referenced image returns `200`; the asset-list API returns a `nextCursor`; the cover select shows `value=""` and **Tanpa foto**.
3. **Expected:** a valid attached asset remains visible after reopen, and additional assets are reachable from the picker. This run did not observe deletion of the image or its draft reference.

`src/api/client.ts:47` requests only the first page; `src/editor/main.tsx:156–161` replaces the asset list with that page. `src/editor/fields.tsx:127–137` renders only those choices. `src/server/app.ts:261–264` defaults to 50 assets and `src/server/store.ts:243–252` paginates by UUID, not creation time.

### F04 — Mapped label still counts as pending

1. Import a draft with a single unresolved source unit, `Pickup area: Hotel Senggigi`.
2. In **Label belum dikenal**, select **Titik kumpul** and click **Masukkan**.
3. **Observed:** the draft stores `meeting.place = Hotel Senggigi` and the label is `resolved`. The persisted report still has `sourceUnits: 1, applied: 0, pending: 1`, one pending unit and `unsupported: 1`. The UI still states “1 unit sumber belum terpetakan ke draf dan perlu diperiksa.”
4. **Expected:** the current review status reflects the manual mapping without implying AI made it or clearing unrelated pending units.

`src/server/import/service.ts:287–325` computes the initial coverage; `:379–419` updates candidate state and missing-required fields without reconciling the associated source unit or generated notes.

## Regression evidence and limits

- `node --import tsx --test --test-reporter=dot 'tests/web/*.test.ts'` completed successfully after `pretest:web-import`, including the SQLite migration fixtures.
- Browser regression commands exited 0: `verify:web-editor`, `verify:web-create`, `verify:web-ai-ui`, `verify:web-places`, `verify:web-preview`, `verify:web-publication`, `verify:web-import`, and `verify:web-import-review-races`. These repo commands use Puppeteer; the targeted findings above were checked separately with Playwright.
- No database corruption was observed in the fixture run. F01 and F04 are persisted state/logic discrepancies, not claims of SQLite corruption. The broad suite exercised core flows; it does not establish all combinations or live provider quality.
- Findings are reproduced on fixtures. No app source, schema, roadmap status, commit, or deployment was changed by the audit.
