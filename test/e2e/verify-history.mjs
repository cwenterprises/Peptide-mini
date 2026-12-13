// History tab search/filter (v47 fix). Covers the three bugs that hid Super Human Blend,
// Super Shred, Testosterone and NPP from History:
//   1. typing in the search box re-rendered the tab and dropped focus after one letter
//   2. the Peptide dropdown listed only the library, not vial-only or logged names
//   3. GET /logs returned only the newest 200 doses, so older ones were unsearchable
import { chromium } from 'playwright';

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 430, height: 930 } });
const pageErrors = [];
page.on('pageerror', e => { pageErrors.push(e.message); console.log('PAGEERROR:', e.message); });
page.on('dialog', d => d.dismiss());

await page.goto('http://localhost:8791', { waitUntil: 'networkidle' });
await page.waitForSelector('#authEmail', { timeout: 15000 });
await page.evaluate(async () => { try { await API.post('/auth/register', { email: 'sitetest@test.com', password: 'testpass123' }); } catch {} });
await page.fill('#authEmail', 'sitetest@test.com');
await page.fill('#authPass', 'testpass123');
await page.evaluate(() => doLogin());
await page.waitForTimeout(4000);

const NAMES = ['Super Shred 553', 'Super Shred', 'Super Human Blend', 'Testosterone', 'NPP', 'HistoryFlood'];
const LIB_NEWER = ['Super Shred', 'Super Human Blend']; // library entries added 2026-09-28
const cleanup = () => page.evaluate(async ({ names, lib }) => {
  await App.loadAll();
  const d = App.getData();
  for (const l of d.logs.filter(x => names.includes(x.peptide))) await API.delete('/logs/' + l.id).catch(() => {});
  for (const v of d.vials.filter(x => names.includes(x.peptide))) await API.delete('/vials/' + v.id).catch(() => {});
  return d.peptides.filter(p => lib.includes(p.name)).map(p => p.name); // library names present before the test
}, { names: NAMES, lib: LIB_NEWER });
const libBefore = await cleanup();

const seed = await page.evaluate(async ({ lib }) => {
  // An account seeded before 2026-09-28 has no Super Shred / Super Human Blend library rows
  for (const p of App.getData().peptides.filter(p => lib.includes(p.name))) await API.delete('/peptides/' + p.id);
  await API.post('/vials', { peptide: 'Super Shred 553', mg: 10, ml: 10, premixed: 1 });
  await API.post('/vials', { peptide: 'NPP', mg: 1000, ml: 10, premixed: 1 });
  const ago = d => new Date(Date.now() - d * 86400000).toISOString();
  const im = (peptide, days, notes) => API.post('/logs', { peptide, route: 'Intramuscular', dose_value: 1, dose_unit: 'mL', taken_at: ago(days), notes });
  await im('Super Shred 553', 300);
  await im('Super Shred', 299, 'first week');
  await im('Super Human Blend', 298);
  await im('Testosterone', 297);
  await im('NPP', 296);
  // Bury the old doses under more than 200 newer ones
  for (let i = 0; i < 205; i++)
    await API.post('/logs', { peptide: 'HistoryFlood', route: 'Subcutaneous', dose_value: 1, dose_unit: 'mcg', taken_at: new Date(Date.now() - i * 3600000).toISOString() });
  await App.loadAll();
  const logs = App.getData().logs;
  return { loaded: logs.length, old: ['Super Shred 553', 'Super Shred', 'Super Human Blend', 'Testosterone', 'NPP'].filter(n => logs.some(l => l.peptide === n)) };
}, { lib: LIB_NEWER });
check('doses older than the newest 200 still load', seed.old.length === 5, `${seed.loaded} loaded; old found: ${seed.old.join(', ')}`);

await page.evaluate(() => { document.getElementById('history').style.display = 'block'; renderHistory(); });
const opts = await page.$$eval('#histPep option', os => os.map(o => o.value));
for (const n of ['Super Shred 553', 'Super Shred', 'Super Human Blend', 'Testosterone', 'NPP'])
  check(`dropdown lists "${n}"`, opts.includes(n));

for (const [q, want] of [['Super Shred', 2], ['shred', 2], ['LC553', 2], ['SHB', 1], ['Super Human', 1], ['Testosterone', 1], ['NPP', 1], ['first week', 1]]) {
  await page.fill('#histSearch', '');
  await page.click('#histSearch');
  await page.keyboard.type(q);
  const r = await page.evaluate(() => ({ v: document.getElementById('histSearch').value, f: document.activeElement?.id,
    rows: document.querySelectorAll('#history tbody tr').length, n: filterHistoryLogs().length }));
  check(`search "${q}" keeps focus and finds ${want}`, r.v === q && r.f === 'histSearch' && r.n === want && r.rows === want,
    `box=${JSON.stringify(r.v)} focused=${r.f} matches=${r.n} rows=${r.rows}`);
}

await page.fill('#histSearch', '');
await page.selectOption('#histPep', 'Super Shred 553');
check('dropdown filter narrows to that name', await page.evaluate(() => filterHistoryLogs().length) === 1);
await page.selectOption('#histPep', 'HistoryFlood');
const capped = await page.evaluate(() => ({ rows: document.querySelectorAll('#history tbody tr').length, n: filterHistoryLogs().length }));
check('table draws every match under the 500-row cap', capped.rows === 205 && capped.n === 205, `rows=${capped.rows} matches=${capped.n}`);

await cleanup();
await page.evaluate(async (names) => { for (const name of names) await API.post('/peptides', { name }).catch(() => {}); await App.loadAll(); }, libBefore);
check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));

const passed = results.filter(r => r.ok).length;
console.log(`${passed}/${results.length} passed`);
await browser.close();
process.exit(passed === results.length ? 0 : 1);
