import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createApp } from '../../src/server/app.js';
import { OpenRouterProvider, ProviderFailure, type ImportExtractRequest, type ImportExtractor } from '../../src/server/ai/provider.js';
import { filterCompletion, segmentsOf, targetsForBatch } from '../../src/server/import/complete.js';
import { parseDocument } from '../../src/server/import/parse/extract.js';
import type { WebItineraryContent } from '../../src/contracts/types.js';

const FIXTURES = path.resolve('tests/fixtures/web/import');
const origin = 'http://127.0.0.1:3000';
const headers = { origin, 'x-engine-request': '1', 'content-type': 'application/json' };
const fixtureText = (name: string) => readFile(path.join(FIXTURES, name), 'utf8');

/** Deterministic provider double: replies come from a queue; every call is recorded. */
function double(replies: Array<string | Error>, credentialState: 'configured' | 'missing' = 'configured') {
  const calls: ImportExtractRequest[] = [];
  let gate: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const extractor: ImportExtractor = {
    credentialState,
    async extract(request) {
      calls.push(request);
      if (gate) await gate;
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return { text: next ?? '{}', usage: { promptTokens: 100, completionTokens: 50, costUsd: 0.001 } };
    }
  };
  return { extractor, calls, hold() { gate = new Promise<void>((resolve) => { release = resolve; }); }, let() { release?.(); gate = null; } };
}

async function fixture(t: TestContext, extractor: ImportExtractor) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'itinerary-cp031-'));
  const app = await createApp({ dataDir, publicOrigin: origin, allowedOrigins: [origin], importExtractor: extractor });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return app;
}

async function source(app: Awaited<ReturnType<typeof createApp>>, text: string): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/v1/imports/sources', headers, payload: { text } });
  assert.equal(response.statusCode, 201, response.body);
  return response.json().sourceId;
}

const apply = (app: Awaited<ReturnType<typeof createApp>>, sourceId: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/v1/imports/sources/${sourceId}/apply`, headers, payload });

const op = () => randomUUID();

test('the extraction prompt names the exact reply keys, so the model cannot invent its own shape', async () => {
  const bodies: Array<{ messages: Array<{ role: string; content: string }>; response_format?: { type: string; json_schema?: { name: string } } }> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const provider = new OpenRouterProvider({ state: 'configured', source: 'environment', key: 'sk-or-test-key' }, fakeFetch);
  await provider.extract({ mode: 'destination_guide', locale: 'id', segments: ['- Candi Prambanan'], sourceUnits: [{ unitId: 'source-1-0', lineIndex: 1, text: '- Candi Prambanan', section: 'places', ownerTargetId: null, dayNumber: null, allowedPaths: ['places'], structuralEnd: false }], targets: [], maxTokens: 100 }, 5000);
  const system = bodies[0].messages[0].content;
  assert.equal(bodies[0].response_format?.type, 'json_schema');
  assert.equal(bodies[0].response_format?.json_schema?.name, 'itinerary_import_completion');
  for (const key of ['places', 'activityDetails', 'summary', 'closingNote', 'policies', 'highlights', 'steps']) assert.ok(system.includes(`"${key}"`), `prompt names ${key}`);
  assert.ok(system.includes('Do not use any other key names'));
  const input = JSON.parse(bodies[0].messages[1].content);
  assert.equal(input.sourceUnits[0].unitId, 'source-1-0');
  assert.deepEqual(input.sourceUnits[0].allowedPaths, ['places']);
});

test('a fully structured document never calls the model; the new draft has the parsed fields and the chosen language', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('en-half-day-messy.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'half_day', outputLanguage: 'en' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  assert.equal(d.calls.length, 0, 'zero model calls when code read everything');
  assert.equal(body.usage.aiUsed, 0);
  const draft = body.itinerary.draftContent as WebItineraryContent;
  assert.equal(draft.trip.title, 'Half day Kyoto walk'); // emoji edges are removed from values (revision real-world-text-coverage)
  assert.equal(draft.trip.language, 'en');
  assert.equal(body.itinerary.languageContext.outputLanguage, 'en');
  assert.deepEqual(draft.days[0].activities.map((a) => a.time), ['08:00', '10:00', '12:00', '14:00']);
  assert.equal(draft.guide.name, 'Hiro');
  assert.equal(draft.meeting.time, '08:00');
  assert.ok(body.report.filled.includes('trip.title'));
  assert.ok(Array.isArray(body.report.missingRequired), 'missing required fields are listed, not hidden');
});

test('model completion fills only what the document says; quotes that are not in the text are dropped', async (t) => {
  const d = double([JSON.stringify({
    summary: { value: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.', quote: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.' },
    closingNote: { value: 'Pesan wisata bersama kami.', quote: 'Pesan wisata bersama kami.' }
  })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  assert.equal(d.calls.length, 1);
  assert.equal(body.itinerary.draftContent.summary, 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.');
  assert.equal(body.itinerary.draftContent.closingNote, null, 'a quote that is not in the document is dropped');
  assert.ok(body.report.skipped.some((item: { path: string }) => item.path === 'closingNote'));
  assert.equal(body.usage.aiUsed, 1);
  assert.equal(body.usage.promptTokens, 100);
});

test('the model cannot override code values or add a time: an extra key makes the reply invalid and code results stay', async (t) => {
  const bad = JSON.stringify({ activityDetails: [{ title: 'Jemput di hotel', time: '09:00', place: null, description: null, tip: null }] });
  const d = double([bad, bad]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  const body = response.json();
  assert.equal(d.calls.length, 2, 'one repair retry on invalid output');
  assert.equal(body.itinerary.draftContent.days[0].activities[0].time, '07:30', 'the code time is kept');
  assert.ok(body.report.notes.some((note: string) => note.includes('tidak sesuai bentuk')));
});

test('an injected place in the document is never accepted without a quote from the text', async (t) => {
  const d = double([JSON.stringify({
    places: [{ name: { value: 'Raja Ampat', quote: 'Raja Ampat' } }],
    summary: null
  })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-destination-guide.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'destination_guide', outputLanguage: 'id' });
  const body = response.json();
  const names = body.itinerary.draftContent.places.map((place: { name: string }) => place.name);
  assert.equal(names.includes('Raja Ampat'), false, 'the place has no quote in the text');
  assert.deepEqual(names, ['Candi Prambanan (Sleman)', 'Malioboro (Kota Yogyakarta)'], 'places come only from the document bullets when the AI place is rejected');
  assert.ok(body.report.skipped.some((item: { path: string }) => item.path === 'places[].name'));
});

test('destination guide: a place with a quote from the text is accepted with a fresh id', async (t) => {
  const d = double([JSON.stringify({ places: [{ name: { value: 'Candi Prambanan', quote: 'Candi Prambanan (Sleman)' }, area: { value: 'Sleman', quote: 'Candi Prambanan (Sleman)' }, description: null }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-destination-guide.txt'));
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'destination_guide', outputLanguage: 'id' })).json();
  assert.equal(body.itinerary.draftContent.places.length, 1);
  assert.equal(body.itinerary.draftContent.places[0].name, 'Candi Prambanan');
  assert.match(body.itinerary.draftContent.places[0].id, /^[0-9a-f-]{36}$/);
});

test('provider failure: the code-only draft is still written and the report says AI could not finish', async (t) => {
  const d = double([new ProviderFailure('rejected', 400)]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().itinerary.draftContent.summary, '', 'the summary stays empty, nothing invented');
  assert.ok(response.json().report.notes.some((note: string) => note.includes('AI tidak bisa')));
});

test('no credential: the code-only draft is written with the AI-off note and no model call', async (t) => {
  const d = double([], 'missing');
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(d.calls.length, 0);
  assert.ok(body.report.notes.some((note: string) => note.includes('AI tidak aktif')));
});

test('overwrite: found sections are replaced, a field the document lacks keeps its value, and the revision moves once', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'multi_day' } })).json();
  const patched = structuredClone(existing.draftContent as WebItineraryContent);
  patched.trip.title = 'Judul lama';
  patched.closingNote = 'Sampai jumpa lagi.';
  patched.days[0].title = 'Hari lama';
  const saved = (await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${existing.id}`, headers, payload: { expectedRevision: existing.revision, draftContent: patched, languageContext: existing.languageContext, writingContext: existing.writingContext } })).json();
  const sourceId = await source(app, await fixtureText('id-whatsapp-injection.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'overwrite', itineraryId: existing.id, expectedRevision: saved.revision, outputLanguage: 'id' });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json().itinerary;
  assert.equal(result.revision, saved.revision + 1);
  assert.equal(result.draftContent.trip.title, 'Itinerary Bromo sunrise', 'title found in the document is replaced');
  assert.equal(result.draftContent.closingNote, 'Sampai jumpa lagi.', 'a field the document lacks keeps its value');
  assert.equal(result.draftContent.days[0].title, 'Bromo');
  assert.equal(result.draftContent.trip.mode, 'multi_day', 'the mode is never changed by an import');
});

test('overwrite refuses a stale revision and changes nothing', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'half_day' } })).json();
  const sourceId = await source(app, await fixtureText('en-half-day-messy.txt'));
  const response = await apply(app, sourceId, { operationId: op(), target: 'overwrite', itineraryId: existing.id, expectedRevision: existing.revision + 5 });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'REVISION_CONFLICT');
  const after = (await app.inject({ url: `/api/v1/itineraries/${existing.id}` })).json();
  assert.equal(after.revision, existing.revision);
});

test('undo restores the previous draft once; after a later edit undo is refused', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'half_day' } })).json();
  const before = existing.draftContent.trip.title;
  const sourceId = await source(app, await fixtureText('en-half-day-messy.txt'));
  const applied = (await apply(app, sourceId, { operationId: op(), target: 'overwrite', itineraryId: existing.id, expectedRevision: existing.revision, outputLanguage: 'en' })).json();
  const operationId = (await app.inject({ url: `/api/v1/imports/operations?itineraryId=${existing.id}` })).json().operation.operationId;
  assert.equal((await app.inject({ url: `/api/v1/imports/operations?itineraryId=${existing.id}` })).json().operation.undoAvailable, true);
  const undone = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${operationId}/undo`, headers, payload: { expectedRevision: applied.itinerary.revision } });
  assert.equal(undone.statusCode, 200, undone.body);
  assert.equal(undone.json().itinerary.draftContent.trip.title, before);
  assert.equal(undone.json().itinerary.revision, applied.itinerary.revision + 1);
  const again = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${operationId}/undo`, headers, payload: { expectedRevision: undone.json().itinerary.revision } });
  assert.equal(again.json().error.code, 'IMPORT_UNDO_UNAVAILABLE');

  const second = (await apply(app, sourceId, { operationId: op(), target: 'overwrite', itineraryId: existing.id, expectedRevision: undone.json().itinerary.revision, outputLanguage: 'en' })).json();
  const edited = structuredClone(second.itinerary.draftContent as WebItineraryContent);
  edited.summary = 'Diedit setelah import.';
  const patched = await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${existing.id}`, headers, payload: { expectedRevision: second.itinerary.revision, draftContent: edited, languageContext: second.itinerary.languageContext, writingContext: second.itinerary.writingContext } });
  assert.equal(patched.statusCode, 200);
  const latest = (await app.inject({ url: `/api/v1/imports/operations?itineraryId=${existing.id}` })).json().operation;
  assert.equal(latest.undoAvailable, false, 'undo is off after an edit');
  const refused = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${latest.operationId}/undo`, headers, payload: { expectedRevision: patched.json().revision } });
  assert.equal(refused.json().error.code, 'IMPORT_UNDO_UNAVAILABLE');
});

test('a duplicated activity title on two days is dropped from the model reply instead of guessed', async (t) => {
  const d = double([JSON.stringify({ activityDetails: [{ targetId: 'activity-1-3', title: 'Ubud', description: { value: 'sawah bagus', quote: 'sawah bagus' }, place: null, tip: null }] })]);
  const app = await fixture(t, d.extractor);
  const text = ['Liburan dua hari', 'Hari 1', '09:00 Ubud', 'Hari 2', '09:00 Ubud', 'Ubud: sawah bagus'].join('\n');
  const sourceId = await source(app, text);
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'multi_day', outputLanguage: 'id' })).json();
  assert.equal(d.calls.length, 1);
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, '');
  assert.equal(body.itinerary.draftContent.days[1].activities[0].description, '');
  assert.ok(body.report.skipped.some((item: { path: string }) => item.path.includes('[Ubud]')));
});

test('destination-guide import reports mode-inapplicable meeting facts instead of invalidating draft', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const text = 'Panduan Bali\nDestinasi: Bali\nTanggal: 2026-12-20\nTitik kumpul: Hotel Melati https://maps.app.goo.gl/abc\nJam kumpul: 08:00';
  const created = await apply(app, await source(app, text), { operationId: op(), target: 'new', mode: 'destination_guide', outputLanguage: 'id' });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.itinerary.draftContent.meeting.place, null);
  assert.equal(body.itinerary.draftContent.meeting.mapsUrl, null);
  assert.equal(body.itinerary.draftContent.meeting.time, null);
  assert.equal(body.itinerary.draftContent.trip.startDate, null);
  assert.ok(body.report.notes.some((note: string) => note.includes('Tanggal mulai tidak berlaku')));
  for (const key of ['place', 'mapsUrl', 'time']) assert.ok(body.report.notes.some((note: string) => note.includes(`(${key})`)), key);
  const overwrite = await apply(app, await source(app, text), { operationId: op(), target: 'overwrite', itineraryId: body.itinerary.id, expectedRevision: body.itinerary.revision, outputLanguage: 'id' });
  assert.equal(overwrite.statusCode, 200, overwrite.body);
  assert.equal(overwrite.json().itinerary.draftContent.meeting.place, null);
});

test('activity detail must quote a complete source unit from its explicit target context', async (t) => {
  const d = double([JSON.stringify({ activityDetails: [{ targetId: 'activity-1-3', title: 'Museum', description: { value: 'A quiet gallery beside the river.', quote: 'A quiet gallery beside the river.' }, place: null, tip: null }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, 'Trip Ubud\nHari 1\n09:00 Museum\nA quiet gallery beside the river.\n10:00 River walk\nThe old bridge is nearby.');
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'en' })).json();
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, 'A quiet gallery beside the river.');
  assert.equal(body.itinerary.draftContent.days[0].activities[1].description, '');
  assert.equal(body.report.evidence.accepted[0].targetId, 'activity-1-3');
  assert.ok(d.calls[0].targets?.some((target) => target.targetId === 'activity-1-3' && target.title === 'Museum'));
});

test('valid source quote from a different activity cannot be attached to the requested target', async (t) => {
  const d = double([JSON.stringify({ activityDetails: [{ targetId: 'activity-1-3', title: 'Museum', description: { value: 'The old bridge is nearby.', quote: 'The old bridge is nearby.' }, place: null, tip: null }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, 'Trip Ubud\nHari 1\n09:00 Museum\nA quiet gallery beside the river.\n10:00 River walk\nThe old bridge is nearby.');
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'en' })).json();
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, '');
  assert.ok(body.report.skipped.some((item: { path: string; message: string }) => item.path === 'activities[Museum].description' && /kutipan/.test(item.message)));
});

test('place description and area cannot cite another entity, but local entity prose is accepted', async (t) => {
  const text = 'Panduan Bali\nTempat\n- Museum Ubud\nA quiet gallery beside the river.\n- Pantai Sanur (Denpasar)\nPantai ini memiliki pasir putih.';
  const d = double([JSON.stringify({ places: [
    { name: { value: 'Museum Ubud', quote: 'Museum Ubud' }, area: { value: 'Denpasar', quote: 'Pantai Sanur (Denpasar)' }, description: { value: 'Pantai ini memiliki pasir putih.', quote: 'Pantai ini memiliki pasir putih.' } },
    { name: { value: 'Pantai Sanur', quote: 'Pantai Sanur (Denpasar)' }, area: { value: 'Denpasar', quote: 'Pantai Sanur (Denpasar)' }, description: { value: 'Pantai ini memiliki pasir putih.', quote: 'Pantai ini memiliki pasir putih.' } }
  ] }), JSON.stringify({ places: [{ name: { value: 'Museum Ubud', quote: 'Museum Ubud' }, description: { value: 'A quiet gallery beside the river.', quote: 'A quiet gallery beside the river.' } }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, text);
  const result = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'destination_guide', outputLanguage: 'en' })).json();
  assert.equal(result.itinerary.draftContent.places[0].description, '');
  assert.equal(result.itinerary.draftContent.places[0].area, '');
  assert.equal(result.itinerary.draftContent.places[1].description, 'Pantai ini memiliki pasir putih.');
  assert.ok(result.report.evidence.rejected.some((item: { reasonCode: string }) => item.reasonCode === 'IMPORT_ENTITY_CONTEXT_MISMATCH'));
  const local = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'destination_guide', outputLanguage: 'en' })).json();
  assert.equal(local.itinerary.draftContent.places[0].description, 'A quiet gallery beside the river.');
});

test('wrapped exception cannot be cut from summary even when the first line ends in punctuation', async (t) => {
  for (const first of ['Tiket masuk termasuk', 'Tiket masuk termasuk.']) {
    const whole = `${first}\nkecuali pada hari libur.`;
    const d = double([JSON.stringify({ summary: { value: first, quote: first } }), JSON.stringify({ summary: { value: whole, quote: whole } })]);
    const app = await fixture(t, d.extractor);
    const sourceId = await source(app, `Trip Bali\nHari 1\n09:00 Museum\nRingkasan\n${whole}`);
    const cut = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
    assert.equal(cut.itinerary.draftContent.summary, '');
    assert.ok(cut.report.evidence.rejected.some((item: { reasonCode: string }) => item.reasonCode === 'IMPORT_SOURCE_UNIT_INCOMPLETE'));
    const complete = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
    assert.equal(complete.itinerary.draftContent.summary, whole);
  }
});

test('overwrite preflights activity overflow: 30 replaces safely, 31 preserves the entire old schedule', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  for (const count of [30, 31]) {
    const original = (await apply(app, await source(app, 'Trip lama\nHari 1\n08:00 Old museum'), { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'en' })).json().itinerary;
    const text = ['Trip baru', 'Hari 1', ...Array.from({ length: count }, (_, index) => `09:00 Aktivitas ${index + 1}`)].join('\n');
    const response = await apply(app, await source(app, text), { operationId: op(), target: 'overwrite', itineraryId: original.id, expectedRevision: original.revision });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    if (count === 30) {
      assert.equal(result.itinerary.draftContent.days[0].activities.length, 30);
      assert.ok(!result.report.retainedCollections.includes('days'));
    } else {
      assert.deepEqual(result.itinerary.draftContent.days, original.draftContent.days);
      assert.ok(result.report.retainedReasons.some((item: { path: string; reasonCode: string }) => item.path === 'days' && item.reasonCode === 'IMPORT_COLLECTION_OVERFLOW'));
    }
  }
});

test('overwrite preflights list count and item length before destructive fitting', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  for (const items of [Array.from({ length: 50 }, (_, i) => `Item ${i}`), Array.from({ length: 51 }, (_, i) => `Item ${i}`), ['x'.repeat(501)]]) {
    const original = (await apply(app, await source(app, 'Trip lama\nHari 1\n08:00 Museum\nTermasuk\n- Item lama'), { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json().itinerary;
    const text = ['Trip baru', 'Termasuk', ...items.map((item) => `- ${item}`)].join('\n');
    const response = await apply(app, await source(app, text), { operationId: op(), target: 'overwrite', itineraryId: original.id, expectedRevision: original.revision });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    if (items.length === 50) assert.equal(result.itinerary.draftContent.included.length, 50);
    else {
      assert.deepEqual(result.itinerary.draftContent.included, original.draftContent.included);
      assert.ok(result.report.retainedReasons.some((item: { path: string; reasonCode: string }) => item.path === 'included' && item.reasonCode === 'IMPORT_COLLECTION_OVERFLOW'));
    }
  }
});

test('partial overwrite schedule is preserved instead of replacing or mixing days', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'multi_day' } })).json();
  const edited = structuredClone(existing.draftContent as WebItineraryContent);
  edited.days[0].title = 'Hari lama yang harus dipertahankan';
  const saved = (await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${existing.id}`, headers, payload: { expectedRevision: existing.revision, draftContent: edited, languageContext: existing.languageContext, writingContext: existing.writingContext } })).json();
  const sourceId = await source(app, 'Trip baru\nHari 1\n09:00 Museum\nCatatan lanjutan belum terpetakan');
  const body = (await apply(app, sourceId, { operationId: op(), target: 'overwrite', itineraryId: existing.id, expectedRevision: saved.revision })).json();
  assert.equal(body.itinerary.draftContent.days[0].title, 'Hari lama yang harus dipertahankan');
  assert.ok(body.report.retainedCollections.includes('days'));
});

test('private conflict review revalidates source, candidate and revision before applying a selected value', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok\nHari 1\n09:00 Museum');
  const created = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const url = `/api/v1/imports/operations/${created.operationId}/resolve`;
  assert.deepEqual(created.report.review.candidates[0].lines, [2, 3]);
  const invalid = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 1 } });
  assert.equal(invalid.statusCode, 422);
  const response = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 3 } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().itinerary.draftContent.trip.destination, 'Lombok');
  assert.equal(response.json().report.review.candidates[0].decision.provenance, 'source');
  const again = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 2 } });
  assert.equal(again.statusCode, 409);
});

test('private conflict review rejects stale draft revisions and labels edits as manual', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok\nHari 1\n09:00 Museum');
  const created = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const url = `/api/v1/imports/operations/${created.operationId}/resolve`;
  const stale = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision + 1, candidateId: 'conflict-1', action: 'edit', value: 'Ubud' } });
  assert.equal(stale.statusCode, 409);
  const edited = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'edit', value: 'Ubud' } });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().itinerary.draftContent.trip.destination, 'Ubud');
  assert.equal(edited.json().report.review.candidates[0].decision.provenance, 'manual');
});

test('private review ignores a candidate without treating it as source evidence', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok\nHari 1\n09:00 Museum');
  const created = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const url = `/api/v1/imports/operations/${created.operationId}/resolve`;
  const forged = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 3, quote: 'forged' } });
  assert.equal(forged.statusCode, 400);
  const ignored = await app.inject({ method: 'POST', url, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'ignore' } });
  assert.equal(ignored.statusCode, 200, ignored.body);
  assert.equal(ignored.json().itinerary.draftContent.trip.destination, created.itinerary.draftContent.trip.destination);
  assert.equal(ignored.json().report.review.candidates[0].decision.provenance, null);
});

test('private review fails closed after source removal or tampering and rejects unknown operations', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'review-source-'));
  const app = await createApp({ dataDir, publicOrigin: origin, allowedOrigins: [origin], importExtractor: double([]).extractor });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok\nHari 1\n09:00 Museum');
  const created = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const url = `/api/v1/imports/operations/${created.operationId}/resolve`;
  const payload = { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 2 };
  const sourceFile = path.join(dataDir, 'imports', `${sourceId}.txt`);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(sourceFile, 'Trip\nDestinasi: forged');
  assert.equal((await app.inject({ method: 'POST', url, headers, payload })).statusCode, 409);
  await rm(sourceFile);
  assert.equal((await app.inject({ method: 'POST', url, headers, payload })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${op()}/resolve`, headers, payload })).statusCode, 404);
});

test('apply fails closed before provider dispatch when retained text differs from its intake hash', async (t) => {
  const d = double([JSON.stringify({ summary: { value: 'Invented.', quote: 'Invented.' } })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, 'Hari 1\n09:00 Museum');
  const sourceFile = path.join((app as unknown as { store: { dataDir: string } }).store.dataDir, 'imports', `${sourceId}.txt`);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(sourceFile, 'Hari 1\n09:00 Changed museum');
  const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'IMPORT_SOURCE_CHANGED');
  assert.equal(d.calls.length, 0);
  assert.equal((await app.inject({ url: '/api/v1/itineraries' })).json().items.length, 0);
});

test('review-only import decisions preserve overwrite undo and reconcile manual coverage', async (t) => {
  const app = await fixture(t, double([], 'missing').extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'full_day' } })).json();
  const sourceId = await source(app, 'Trip Bali\nPickup area: Hotel Senggigi');
  const operationId = op();
  const applied = (await apply(app, sourceId, { operationId, target: 'overwrite', itineraryId: existing.id, expectedRevision: existing.revision, outputLanguage: 'id' })).json();
  const resolve = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${operationId}/resolve`, headers, payload: {
    expectedRevision: applied.itinerary.revision, candidateId: 'label-1', action: 'select', target: 'meeting.place'
  } });
  assert.equal(resolve.statusCode, 200, resolve.body);
  assert.equal(resolve.json().itinerary.revision, applied.itinerary.revision + 1);
  assert.equal(resolve.json().report.review.unknownLabels[0].status, 'resolved');
  assert.equal(resolve.json().report.coverage.manualMapped, 1);
  assert.equal(resolve.json().report.coverage.pending, 0);
  assert.equal(resolve.json().report.review.pendingUnits.filter((unit: { status: string }) => unit.status === 'pending').length, 0);
  assert.equal(resolve.json().report.review.pendingUnits[0].status, 'manual_mapped');
  assert.equal(resolve.json().report.review.unsupported, 0);
  const ignoredNoChange = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${operationId}/resolve`, headers, payload: {
    expectedRevision: resolve.json().itinerary.revision, candidateId: 'label-1', action: 'ignore'
  } });
  assert.equal(ignoredNoChange.statusCode, 409, 'a completed decision cannot be applied twice');

  const secondSource = await source(app, 'Trip Lombok\nPickup area: Hotel Senggigi');
  const secondOp = op();
  const secondApply = (await apply(app, secondSource, { operationId: secondOp, target: 'overwrite', itineraryId: existing.id, expectedRevision: resolve.json().itinerary.revision, outputLanguage: 'id' })).json();
  const ignored = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${secondOp}/resolve`, headers, payload: {
    expectedRevision: secondApply.itinerary.revision, candidateId: 'label-1', action: 'ignore'
  } });
  assert.equal(ignored.statusCode, 200, ignored.body);
  assert.equal(ignored.json().itinerary.revision, secondApply.itinerary.revision);
  assert.equal(ignored.json().report.coverage.ignored, 1);
  const undone = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${secondOp}/undo`, headers, payload: { expectedRevision: ignored.json().itinerary.revision } });
  assert.equal(undone.statusCode, 200, undone.body);
});

test('PDF apply does not dispatch or save facts when its layout evidence is missing', async (t) => {
  const d = double([JSON.stringify({ summary: { value: 'Made up', quote: 'Made up' } })]);
  const app = await fixture(t, d.extractor);
  const boundary = 'ImportTestBoundaryPDFLayout';
  const bytes = await readFile(path.join(FIXTURES, 'layout-case-08-independent-time-columns.pdf'));
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="columns.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const dataDir = (app as unknown as { store: { dataDir: string } }).store.dataDir;
  for (const malformed of [false, true]) {
    const intake = await app.inject({ method: 'POST', url: '/api/v1/imports/sources', headers: { origin, 'x-engine-request': '1', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
    assert.equal(intake.statusCode, 201, intake.body);
    const sourceId = intake.json().sourceId as string;
    const sidecar = path.join(dataDir, 'imports', `${sourceId}.layout.json`);
    if (malformed) await writeFile(sidecar, '{ malformed');
    else await rm(sidecar, { force: true });
    const response = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'en' });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.code, 'IMPORT_SOURCE_LAYOUT_UNAVAILABLE');
  }
  assert.equal(d.calls.length, 0);
  assert.equal((await app.inject({ url: '/api/v1/itineraries' })).json().items.length, 0);
});

test('PDF review resolution refuses source evidence after its layout sidecar is lost', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok');
  const applied = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const store = (app as unknown as { store: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } }; dataDir: string } }).store;
  store.db.prepare('UPDATE import_sources SET kind=? WHERE id=?').run('pdf', sourceId);
  await rm(path.join(store.dataDir, 'imports', `${sourceId}.layout.json`), { force: true });
  const candidate = applied.report.review.candidates[0];
  const response = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${applied.operationId}/resolve`, headers, payload: { expectedRevision: applied.itinerary.revision, candidateId: candidate.id, action: 'select', line: candidate.lines[0] } });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'IMPORT_SOURCE_LAYOUT_UNAVAILABLE');
  assert.equal((await app.inject({ url: `/api/v1/itineraries/${applied.itinerary.id}` })).json().draftContent.trip.destination, '');
});

test('private conflict review cannot resolve an operation owned by a different workspace', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const sourceId = await source(app, 'Trip\nDestinasi: Bali\nDestinasi: Lombok\nHari 1\n09:00 Museum');
  const created = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const store = (app as unknown as { store: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).store;
  store.db.prepare('UPDATE import_operations SET workspace_id=? WHERE operation_id=?').run('different-workspace', created.operationId);
  const response = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${created.operationId}/resolve`, headers, payload: { expectedRevision: created.itinerary.revision, candidateId: 'conflict-1', action: 'select', line: 2 } });
  assert.equal(response.statusCode, 404);
});

test('batching preserves later source lines after the first 20,000 characters', async (t) => {
  const d = double([JSON.stringify({})]);
  const app = await fixture(t, d.extractor);
  const long = Array.from({ length: 400 }, (_, i) => `Catatan panjang nomor ${i} yang tidak terbaca kode ${'x'.repeat(60)}`);
  const sourceId = await source(app, ['Judul trip', 'Hari 1', '09:00 Ubud', ...long].join('\n'));
  const operationId = op();
  const body = (await apply(app, sourceId, { operationId, target: 'new', mode: 'multi_day', outputLanguage: 'id' })).json();
  assert.ok(d.calls.length > 1 && d.calls.length <= 8);
  assert.ok(d.calls.every((call) => call.segments.join('\n').length < 20_000));
  assert.ok(d.calls.at(-1)!.segments.join('\n').includes('Catatan panjang nomor 399'), 'later lines are included in a subsequent batch');
  assert.equal(body.report.evidence.omittedLineIndexes.length, 0);
  const store = (app as unknown as { store: { db: { prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> } } } }).store;
  const ledger = store.db.prepare('SELECT ai_used, prompt_tokens, completion_tokens, actual_usd FROM import_operations WHERE operation_id=?').get(operationId);
  assert.equal(ledger.ai_used, 1);
  assert.equal(ledger.prompt_tokens, d.calls.length * 100);
  assert.equal(ledger.completion_tokens, d.calls.length * 50);
  assert.ok(Math.abs(Number(ledger.actual_usd) - d.calls.length * 0.001) < 1e-9);
});

test('one over-sized source line is reported without blocking a later short line', async (t) => {
  const d = double([JSON.stringify({ summary: { value: 'Ringkasan valid dari sumber.', quote: 'Ringkasan valid dari sumber.' } })]);
  const app = await fixture(t, d.extractor);
  const tooLong = `Catatan ${'x'.repeat(20_100)}`;
  const later = 'Ringkasan valid dari sumber.';
  const sourceId = await source(app, `Trip\nHari 1\n09:00 Ubud\n${tooLong}\n\nRingkasan\n${later}`);
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(d.calls.length, 1);
  assert.ok(d.calls[0].segments.includes(later));
  assert.equal(body.itinerary.draftContent.summary, later, JSON.stringify(body.report));
  assert.ok(body.report.evidence.omittedLineIndexes.length > 0);
});

test('batch retry cap is two attempts and token/cost usage includes both attempts', async (t) => {
  const summary = 'Perjalanan santai di Ubud.';
  const d = double([new ProviderFailure('retryable', 503, 1), JSON.stringify({ summary: { value: summary, quote: summary } })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, `Trip Ubud\nHari 1\n09:00 Palace\n${summary}`);
  const operationId = op();
  const body = (await apply(app, sourceId, { operationId, target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(d.calls.length, 2);
  assert.equal(body.report.aiBatches, 1);
  assert.equal(body.report.aiAttempts, 2);
  assert.equal(body.usage.promptTokens, null, 'failed provider call had no usage metadata');
  assert.equal(body.usage.actualUsd, null, 'the failed call may have incurred unknown cost');
  const store = (app as unknown as { store: { db: { prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> } } } }).store;
  const ledger = store.db.prepare('SELECT ai_used, prompt_tokens, completion_tokens, actual_usd FROM import_operations WHERE operation_id=?').get(operationId);
  assert.equal(ledger.ai_used, 1);
  assert.equal(ledger.prompt_tokens, null);
  assert.equal(ledger.completion_tokens, null);
  assert.equal(ledger.actual_usd, null);
});

test('provider usage remains in the ledger when final draft revision CAS fails', async (t) => {
  const summary = 'Narasi wisata yang jelas untuk ringkasan.';
  const d = double([JSON.stringify({ summary: { value: summary, quote: summary } })]);
  d.hold();
  const app = await fixture(t, d.extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'full_day' } })).json();
  const sourceId = await source(app, `Trip\nHari 1\n09:00 Museum\n${summary}`);
  const operationId = op();
  const pending = apply(app, sourceId, { operationId, target: 'overwrite', itineraryId: existing.id, expectedRevision: existing.revision, outputLanguage: 'id' });
  for (let attempt = 0; attempt < 100 && d.calls.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(d.calls.length, 1, 'provider mock dispatched before stale revision is introduced');
  const changed = structuredClone(existing.draftContent as WebItineraryContent);
  changed.trip.title = 'Edited concurrently';
  const saved = await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${existing.id}`, headers, payload: { expectedRevision: existing.revision, draftContent: changed, languageContext: existing.languageContext, writingContext: existing.writingContext } });
  assert.equal(saved.statusCode, 200, saved.body);
  d.let();
  const response = await pending;
  assert.equal(response.statusCode, 409, response.body);
  const store = (app as unknown as { store: { db: { prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> } } } }).store;
  const ledger = store.db.prepare('SELECT status, ai_used, prompt_tokens, completion_tokens, actual_usd FROM import_operations WHERE operation_id=?').get(operationId);
  assert.equal(ledger.status, 'failed');
  assert.equal(ledger.ai_used, 1);
  assert.equal(ledger.prompt_tokens, 100);
  assert.equal(ledger.completion_tokens, 50);
  assert.equal(ledger.actual_usd, 0.001);
  assert.equal((await app.inject({ url: `/api/v1/itineraries/${existing.id}` })).json().draftContent.trip.title, 'Edited concurrently');
});

test('a usage checkpoint database failure marks the billed operation uncertain and blocks replay', async (t) => {
  const d = double([JSON.stringify({})]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, 'Trip\nHari 1\n09:00 Museum\nNarrative remains for AI review.');
  const operationId = op();
  const store = (app as unknown as { store: { db: { exec(sql: string): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> } } } }).store;
  store.db.exec("CREATE TRIGGER fail_usage_checkpoint BEFORE UPDATE OF prompt_tokens ON import_operations WHEN NEW.prompt_tokens IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test usage checkpoint failure'); END");
  const response = await apply(app, sourceId, { operationId, target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 500);
  assert.equal(d.calls.length, 1);
  const ledger = store.db.prepare('SELECT status, ai_used, prompt_tokens, completion_tokens, actual_usd, error_code FROM import_operations WHERE operation_id=?').get(operationId);
  assert.equal(ledger.status, 'uncertain');
  assert.equal(ledger.ai_used, 1);
  assert.equal(ledger.prompt_tokens, null);
  assert.equal(ledger.completion_tokens, null);
  assert.equal(ledger.actual_usd, null);
  assert.equal(ledger.error_code, 'IMPORT_USAGE_UNCERTAIN');
  assert.equal((await app.inject({ url: '/api/v1/itineraries' })).json().items.length, 0);
  const replay = await apply(app, sourceId, { operationId, target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.json().error.code, 'IMPORT_NOT_REPEATABLE');
  assert.equal(d.calls.length, 1, 'uncertain billed operation is never redispatched');
});

test('the same operationId replays the stored result without a second model call; a running one is busy', async (t) => {
  const d = double([JSON.stringify({ summary: { value: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.', quote: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.' } })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const key = op();
  const first = (await apply(app, sourceId, { operationId: key, target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  const replay = await apply(app, sourceId, { operationId: key, target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().itinerary.id, first.itinerary.id, 'no second draft');
  assert.equal(d.calls.length, 1, 'no second model call');
  const mismatch = await apply(app, sourceId, { operationId: key, target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(mismatch.statusCode, 409);
  const anotherSource = await source(app, 'Sumber berbeda');
  assert.equal((await apply(app, anotherSource, { operationId: key, target: 'new', mode: 'full_day', outputLanguage: 'id' })).statusCode, 409);
  const changedDraft = structuredClone(first.itinerary.draftContent);
  changedDraft.trip.destination = 'Changed after import';
  const changed = await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${first.itinerary.id}`, headers, payload: { expectedRevision: first.itinerary.revision, draftContent: changedDraft, languageContext: first.itinerary.languageContext, writingContext: first.itinerary.writingContext } });
  assert.equal(changed.statusCode, 200);
  const originalReplay = await apply(app, sourceId, { operationId: key, target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.deepEqual(originalReplay.json().itinerary, first.itinerary);
  assert.deepEqual(originalReplay.json().report, first.report);
  assert.equal(d.calls.length, 1);
});

test('one import in flight: a second import while the first waits on the model answers IMPORT_BUSY', async (t) => {
  const d = double([JSON.stringify({})]);
  d.hold();
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  const first = apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(second.statusCode, 409);
  assert.equal(second.json().error.code, 'IMPORT_BUSY');
  d.let();
  assert.equal((await first).statusCode, 201);
});

test('operation completion failure rolls back the draft write', async (t) => {
  const summary = 'Fakta narasi yang diminta untuk ringkasan.';
  const provider = double([JSON.stringify({ summary: { value: summary, quote: summary } })]);
  const app = await fixture(t, provider.extractor);
  const sourceId = await source(app, `Trip\nDestinasi: Bali\nHari 1\n09:00 Museum\n${summary}`);
  const store = (app as unknown as { store: { db: { exec(sql: string): void } } }).store;
  store.db.exec("CREATE TRIGGER fail_import_completion BEFORE UPDATE OF status ON import_operations WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'test completion failure'); END");
  const before = (await app.inject({ url: '/api/v1/itineraries' })).json().items.length;
  const result = await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(result.statusCode, 500);
  assert.equal((await app.inject({ url: '/api/v1/itineraries' })).json().items.length, before);
  assert.equal(provider.calls.length, 1);
  const storeWithLedger = (app as unknown as { store: { db: { prepare(sql: string): { get(): Record<string, unknown> } } } }).store;
  const ledger = storeWithLedger.db.prepare("SELECT status, ai_used, prompt_tokens, completion_tokens, actual_usd FROM import_operations WHERE status='failed'").get();
  assert.equal(ledger.ai_used, 1);
  assert.equal(ledger.prompt_tokens, 100);
  assert.equal(ledger.completion_tokens, 50);
  assert.equal(ledger.actual_usd, 0.001);
});

test('undo ledger failure rolls back the restored draft', async (t) => {
  const app = await fixture(t, double([]).extractor);
  const existing = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'half_day' } })).json();
  const sourceId = await source(app, 'Perjalanan baru\nDestinasi: Bali\n09:00 Museum');
  const key = op();
  const applied = (await apply(app, sourceId, { operationId: key, target: 'overwrite', itineraryId: existing.id, expectedRevision: existing.revision, outputLanguage: 'id' })).json();
  const store = (app as unknown as { store: { db: { exec(sql: string): void } } }).store;
  store.db.exec("CREATE TRIGGER fail_undo BEFORE UPDATE OF undone_at ON import_operations BEGIN SELECT RAISE(ABORT, 'test undo failure'); END");
  const response = await app.inject({ method: 'POST', url: `/api/v1/imports/operations/${key}/undo`, headers, payload: { expectedRevision: applied.itinerary.revision } });
  assert.equal(response.statusCode, 500);
  const after = (await app.inject({ url: `/api/v1/itineraries/${existing.id}` })).json();
  assert.deepEqual(after, applied.itinerary);
  assert.equal((await app.inject({ url: `/api/v1/imports/operations?itineraryId=${existing.id}` })).json().operation.undoAvailable, true);
});

test('a run that was interrupted is marked uncertain on the next start, and its operationId cannot be replayed', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('en-half-day-messy.txt'));
  const key = op();
  const store = (app as unknown as { store: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).store;
  const workspaceId = (store as unknown as { workspaceId: string }).workspaceId;
  store.db.prepare("INSERT INTO import_operations(operation_id,workspace_id,source_id,itinerary_id,target,mode,status,ai_used,created_at,updated_at) VALUES(?,?,?,?,?,?,'running',0,?,?)")
    .run(key, workspaceId, sourceId, null, 'new', 'half_day', new Date().toISOString(), new Date().toISOString());
  const dataDir = (app as unknown as { store: { dataDir: string } }).store.dataDir;
  await app.close();
  const restarted = await createApp({ dataDir, publicOrigin: origin, allowedOrigins: [origin], importExtractor: d.extractor });
  try {
    const status = (restarted as unknown as { store: { db: { prepare(sql: string): { get(...args: unknown[]): unknown } } } }).store.db.prepare('SELECT status FROM import_operations WHERE operation_id=?').get(key) as { status: string };
    assert.equal(status.status, 'uncertain');
    const retry = await apply(restarted, sourceId, { operationId: key, target: 'new', mode: 'half_day', outputLanguage: 'en' });
    assert.equal(retry.statusCode, 409);
    assert.equal(retry.json().error.code, 'IMPORT_NOT_REPEATABLE');
  } finally {
    await restarted.close();
  }
});

test('import does not touch the writing-AI daily ledger', async (t) => {
  const d = double([JSON.stringify({ summary: { value: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.', quote: 'Perjalanan sehari ke sawah terasering dan pasar seni Ubud.' } })]);
  const app = await fixture(t, d.extractor);
  const store = (app as unknown as { store: { db: { prepare(sql: string): { all(): unknown[] } } } }).store;
  const before = JSON.stringify(store.db.prepare('SELECT * FROM ai_daily_usage').all());
  const sourceId = await source(app, await fixtureText('id-full-day-tidy.txt'));
  await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM ai_daily_usage').all()), before);
});

test('validation: unknown fields, a bad operation id, and a missing target are refused before any work', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, await fixtureText('en-half-day-messy.txt'));
  assert.equal((await apply(app, sourceId, { operationId: 'not-a-uuid', target: 'new', mode: 'half_day' })).statusCode, 400);
  assert.equal((await apply(app, sourceId, { operationId: op(), target: 'both', mode: 'half_day' })).statusCode, 400);
  assert.equal((await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'half_day', extra: 1 })).statusCode, 400);
  assert.equal((await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'auto' })).statusCode, 422);
  assert.equal(d.calls.length, 0);
});

test('over-long values never fail the import: they are cut, moved or dropped, and reported', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const long = 'Kunjungan ' + 'panjang sekali '.repeat(20);
  const many = Array.from({ length: 31 }, (_, i) => `${String(8 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')} Titik ${i}`).join('\n');
  const text = `Hari 1\n09:00 ${long}\n${many}\n\nTermasuk:\n- ${'bahan '.repeat(100)}\n`;
  const response = await apply(app, await source(app, text), { operationId: op(), target: 'new', mode: 'multi_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  const content = body.itinerary.draftContent as WebItineraryContent;
  assert.ok(content.days[0].activities.length <= 30);
  assert.ok(content.days[0].activities.every((a) => a.title.length <= 200));
  assert.ok(content.included.every((item) => item.length <= 500));
  assert.ok(body.report.notes.some((note: string) => /terlalu panjang|tidak dimasukkan/.test(note)));
});

test('a model value that is only part of a sentence quote is dropped, and engine markers cannot be quoted', async (t) => {
  const d = double([JSON.stringify({
    policies: { value: 'termasuk tiket masuk', quote: 'Tidak termasuk tiket masuk' },
    summary: { value: '[summary] Perjalanan santai di Ubud.', quote: '[summary] Perjalanan santai di Ubud.' }
  })]);
  const app = await fixture(t, d.extractor);
  const text = 'Hari 1\n09:00 Sarapan\nPerjalanan santai di Ubud.\nTidak termasuk tiket masuk\n';
  const response = await apply(app, await source(app, text), { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const content = response.json().itinerary.draftContent as WebItineraryContent;
  assert.equal(content.policies, null);
  assert.notEqual(content.summary, '[summary] Perjalanan santai di Ubud.');
  assert.ok(!content.summary.includes('['));
  const proposals = response.json().report.review.rejectedProposals;
  assert.ok(proposals.some((item: { path: string; value: string }) => item.path === 'policies' && item.value === 'termasuk tiket masuk'));
  assert.equal(response.json().report.review.candidates.some((item: { path: string }) => item.path === 'policies'), false, 'unsafe AI output must not become an actionable source candidate');
});

test('a new import does not copy the source into the writing brief', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const response = await apply(app, await source(app, await fixtureText('id-full-day-tidy.txt')), { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.json().itinerary.writingContext.brief, '');
});

// ---- Activity mode (SI1, web-2.2.0) ----

test('activity import: code fills the facts, lists and steps; the summary comes from the model; the draft has no days', async (t) => {
  const summary = 'Arung jeram santai di Sungai Ayung dengan pemandu berlisensi.';
  const d = double([JSON.stringify({ summary: { value: summary, quote: summary } })]);
  const app = await fixture(t, d.extractor);
  const response = await apply(app, await source(app, await fixtureText('id-activity-rafting.txt')), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  const content = body.itinerary.draftContent as WebItineraryContent;
  assert.equal(content.trip.mode, 'activity');
  assert.equal(content.schemaVersion, 'web-2.2.0');
  assert.deepEqual(content.days, []);
  assert.equal(content.trip.title, 'Rafting Sungai Ayung');
  assert.equal(content.summary, summary);
  assert.equal(content.activity!.category, 'water');
  assert.equal(content.activity!.durationMinutes, 180);
  assert.deepEqual(content.activity!.sessionTimes, ['08:00', '13:00']);
  assert.deepEqual(content.activity!.highlights, ['Jeram grade II-III', 'Pemandangan tebing hijau', 'Makan siang buffet termasuk']);
  assert.deepEqual(content.activity!.steps.map((step) => [step.title, step.minutes]), [['Briefing keselamatan', 15], ['Arung jeram', 120], ['Mandi dan makan siang', 45]]);
  assert.equal(content.meeting.place, 'Lobi hotel Ubud');
  assert.ok(body.report.filled.includes('activity.durationMinutes'));
  assert.ok(!body.report.missingRequired.includes('activity.category'), 'a category read from the text is not reported as missing');
  assert.ok(!body.report.missingRequired.includes('activity.durationMinutes'));
  assert.equal(d.calls.length, 1, 'only the unread summary line was sent to the model');
  assert.ok(!d.calls[0].segments.join('\n').includes('Highlights'), 'lines the code already read are not sent');
});

test('activity import: a missing category or duration is reported as required, never invented', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const response = await apply(app, await source(app, 'Kelas memasak Ubud\nUsia minimal: 10 tahun\n'), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  const content = body.itinerary.draftContent as WebItineraryContent;
  assert.equal(content.activity!.category, null);
  assert.equal(content.activity!.durationMinutes, null);
  assert.equal(content.activity!.ageMin, 10);
  assert.ok(body.report.missingRequired.includes('activity.category'));
  assert.ok(body.report.missingRequired.includes('activity.durationMinutes'));
});

test('an unheaded local instruction cannot be assigned to a global summary', async (t) => {
  const local = 'Kenakan pakaian sopan selama berada di dalam keraton.';
  const d = double([JSON.stringify({ summary: { value: local, quote: local } })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, `Trip Yogyakarta\nHari 1\n09:00 Keraton\n${local}`);
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(body.itinerary.draftContent.summary, '', 'a correct quote without global ownership stays out of summary');
  assert.ok(body.report.review.pendingUnits.some((unit: { text?: string; lineIndex: number }) => unit.lineIndex === 3));
  assert.ok(body.report.skipped.some((item: { path: string }) => item.path === 'summary'));
});

test('duplicate quotes require an exact source-unit ID and cannot be assigned twice', () => {
  const text = 'Trip Bali\nRingkasan\nPerjalanan santai di Bali.\nPerjalanan santai di Bali.';
  const parse = parseDocument(text, 'full_day');
  const units = segmentsOf(parse).units;
  assert.equal(units.length, 2);
  const unanchored = filterCompletion({ summary: { value: 'Perjalanan santai di Bali.', quote: 'Perjalanan santai di Bali.' } }, parse, 'full_day', units);
  assert.equal(unanchored.accepted.summary, undefined, 'the identical quote occurs in two source units');
  const anchored = filterCompletion({ summary: { sourceUnitIds: [units[1].id], value: 'Perjalanan santai di Bali.', quote: 'Perjalanan santai di Bali.' } }, parse, 'full_day', units);
  assert.equal(anchored.accepted.summary?.value, 'Perjalanan santai di Bali.');
  assert.deepEqual(anchored.evidence[0].sourceUnitIds, [units[1].id]);
  const multiParse = parseDocument('Trip Bali\nRingkasan\nPerjalanan wisata berlangsung dengan santai\nbersama pemandu lokal.', 'full_day');
  const multiUnits = segmentsOf(multiParse).units;
  const wholeParagraph = 'Perjalanan wisata berlangsung dengan santai\nbersama pemandu lokal.';
  const multi = filterCompletion({ summary: { sourceUnitIds: multiUnits.map((unit) => unit.id), value: wholeParagraph, quote: wholeParagraph } }, multiParse, 'full_day', multiUnits);
  assert.equal(multi.accepted.summary?.value, wholeParagraph);
  assert.deepEqual(multi.evidence[0].sourceUnitIds, multiUnits.map((unit) => unit.id));
  const activityParse = parseDocument('Trip Bali\nHari 1\n09:00 Museum\nKoleksi ini menceritakan sejarah lokal.\n10:00 Taman', 'full_day');
  const activityUnits = segmentsOf(activityParse).units;
  const targetId = 'activity-1-3';
  const activityValue = { sourceUnitIds: [activityUnits[0].id], value: 'Koleksi ini menceritakan sejarah lokal.', quote: 'Koleksi ini menceritakan sejarah lokal.' };
  const duplicateAssignment = filterCompletion({ activityDetails: [
    { targetId, title: 'Museum', description: activityValue },
    { targetId, title: 'Museum', tip: activityValue }
  ] }, activityParse, 'full_day', activityUnits);
  assert.equal(duplicateAssignment.accepted.activityDetails?.[0].description?.value, activityValue.value);
  assert.equal(duplicateAssignment.accepted.activityDetails?.[1].tip, null, 'one source unit cannot fill both description and tip');
});

test('an unheaded paragraph separated from an activity by a blank line has no inferred owner', () => {
  const parse = parseDocument('Trip Bali\nHari 1\n09:00 Museum\n\nMuseum ini terkenal bagi warga setempat.\n10:00 Taman', 'full_day');
  const units = segmentsOf(parse).units;
  assert.equal(units[0].ownerTargetId, undefined);
  assert.deepEqual(targetsForBatch(parse, units), []);
});

test('valid completion JSON does not hide source units the model ignored', async (t) => {
  const d = double(['{}']);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, 'Trip Bali\nHari 1\n09:00 Museum\nPeserta berjalan mengelilingi museum bersama pemandu lokal.');
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(body.report.batches[0].status, 'completed', 'provider completion is reported separately');
  assert.equal(body.report.batches[0].mappingStatus, 'unmapped');
  assert.ok(body.report.review.pendingUnits.length > 0);
  assert.ok(body.report.review.unsupported > 0);
});

test('same-line inline detail is supplied to its exact activity target and accepted without punctuation', async (t) => {
  const detail = 'Peserta mengenal budaya bersama pemandu lokal';
  const d = double([JSON.stringify({ activityDetails: [{ targetId: 'activity-1-3', title: 'Tur Keraton.', description: { value: detail, quote: detail }, place: null, tip: null }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, `Trip Yogyakarta\nHari 1\n09:00 Tur Keraton. ${detail}\n12:00 Makan siang`);
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.ok(d.calls[0].targets?.some((target) => target.targetId === 'activity-1-3' && target.title === 'Tur Keraton.'));
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, detail);
  assert.ok(body.report.evidence.accepted.some((item: { targetId?: string; path: string }) => item.targetId === 'activity-1-3' && item.path.endsWith('.description')));
});

test('activity description without terminal punctuation is complete at the next structural event boundary', async (t) => {
  const detail = 'Peserta mengenal budaya bersama pemandu lokal';
  const d = double([JSON.stringify({ activityDetails: [{ targetId: 'activity-1-3', title: 'Tur Keraton', description: { value: detail, quote: detail }, place: null, tip: null }] })]);
  const app = await fixture(t, d.extractor);
  const sourceId = await source(app, `Trip Yogyakarta\nHari 1\n09:00 Tur Keraton\n${detail}\n12:00 Makan siang`);
  const body = (await apply(app, sourceId, { operationId: op(), target: 'new', mode: 'full_day', outputLanguage: 'id' })).json();
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, detail);
  assert.ok(!body.report.skipped.some((item: { path: string }) => item.includes('description')));
});

test('fully resolved activity detail allows overwrite; only unresolved source retains the old schedule', async (t) => {
  const first = 'Museum ini menyimpan koleksi sejarah lokal.';
  const second = 'Kebun ini memiliki jalur yang teduh.';
  const d = double([JSON.stringify({ activityDetails: [
    { targetId: 'activity-1-3', title: 'Museum', description: { value: first, quote: first } },
    { targetId: 'activity-2-6', title: 'Kebun', description: { value: second, quote: second } }
  ] })]);
  const app = await fixture(t, d.extractor);
  const old = (await app.inject({ method: 'POST', url: '/api/v1/itineraries', headers, payload: { mode: 'multi_day' } })).json();
  const edited = structuredClone(old.draftContent as WebItineraryContent);
  edited.days[0].title = 'Hari lama';
  const saved = (await app.inject({ method: 'PATCH', url: `/api/v1/itineraries/${old.id}`, headers, payload: { expectedRevision: old.revision, draftContent: edited, languageContext: old.languageContext, writingContext: old.writingContext } })).json();
  const text = `Tur Baru\nHari 1\n09:00 Museum\n${first}\nHari 2\n10:00 Kebun\n${second}\n12:00 Kembali ke hotel`;
  const result = await apply(app, await source(app, text), { operationId: op(), target: 'overwrite', itineraryId: old.id, expectedRevision: saved.revision, outputLanguage: 'id' });
  assert.equal(result.statusCode, 200, result.body);
  const body = result.json();
  assert.equal(body.itinerary.draftContent.days[0].title, '', 'day markers do not become day titles');
  assert.equal(body.itinerary.draftContent.days[0].activities[0].description, first);
  assert.equal(body.itinerary.draftContent.days[1].activities[0].description, second);
  assert.ok(!body.report.retainedCollections.includes('days'));
});

test('activity import: model highlights must be whole lines and never replace a list the code read', async (t) => {
  const text = 'Snorkeling Blue Lagoon\nKategori: Air\nDurasi: 2 jam\nAir jernih dan penuh ikan warna-warni.\nCocok untuk pemula.\nTidak termasuk alat selam pribadi.\n';
  const reply = JSON.stringify({ highlights: [
    { value: 'Air jernih dan penuh ikan warna-warni.', quote: 'Air jernih dan penuh ikan warna-warni.' },
    { value: 'termasuk alat selam pribadi.', quote: 'Tidak termasuk alat selam pribadi.' },
    { value: 'Cocok untuk pemula.', quote: 'Cocok untuk pemula.' }
  ] });
  const d = double([reply]);
  const app = await fixture(t, d.extractor);
  const response = await apply(app, await source(app, text), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  const content = body.itinerary.draftContent as WebItineraryContent;
  assert.deepEqual(content.activity!.highlights, ['Air jernih dan penuh ikan warna-warni.', 'Cocok untuk pemula.'], 'the cut quote that flips the meaning is dropped');
  assert.ok(body.report.skipped.some((item: { path: string }) => item.path === 'highlights'));

  // The code already read a Highlights list: the model's list is ignored.
  const second = double([reply]);
  const app2 = await fixture(t, second.extractor);
  const withList = await apply(app2, await source(app2, `${text}Highlights\n- Dibaca oleh kode\n`), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(withList.statusCode, 201, withList.body);
  assert.deepEqual((withList.json().itinerary.draftContent as WebItineraryContent).activity!.highlights, ['Dibaca oleh kode']);
});

test('activity import: overwrite replaces only the facts the document states and keeps the rest', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const first = await apply(app, await source(app, await fixtureText('id-activity-rafting.txt')), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(first.statusCode, 201, first.body);
  const created = first.json().itinerary;
  const second = await apply(app, await source(app, 'Rafting Sungai Ayung\nDurasi: 4 jam\n'), { operationId: op(), target: 'overwrite', itineraryId: created.id, expectedRevision: created.revision });
  assert.equal(second.statusCode, 200, second.body);
  const content = second.json().itinerary.draftContent as WebItineraryContent;
  assert.equal(content.activity!.durationMinutes, 240, 'the stated duration is replaced');
  assert.equal(content.activity!.category, 'water', 'a field the document does not state keeps its value');
  assert.equal(content.activity!.highlights.length, 3);
  assert.equal(content.activity!.ageMax, 60);
});

test('activity import: one very long highlight and an age range that is reversed never fail the import', async (t) => {
  const d = double([]);
  const app = await fixture(t, d.extractor);
  const text = `Tur\nUsia minimal: 70 tahun\nUsia maksimal: 20 tahun\nHighlights\n- ${'sangat '.repeat(60)}\n`;
  const response = await apply(app, await source(app, text), { operationId: op(), target: 'new', mode: 'activity', outputLanguage: 'id' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json();
  const content = body.itinerary.draftContent as WebItineraryContent;
  assert.ok(content.activity!.highlights[0].length <= 160);
  assert.equal(content.activity!.ageMax, null);
  assert.ok(body.report.notes.some((note: string) => /Usia minimal lebih besar/.test(note)));
});
