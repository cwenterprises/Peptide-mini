// Drives the real Add Vial / Edit Vial / Add Cycle forms through their buttons
// (other suites seed via API.post and never touch the form handlers).
import { chromium } from 'playwright';

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 430, height: 930 } });
const pageErrors = [];
page.on('pageerror', e => { pageErrors.push(e.message); console.log('PAGEERROR:', e.message); });
page.on('dialog', d => d.dismiss()); // decline inventory-deduct prompts

await page.goto('http://localhost:8791', { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);
await page.waitForSelector('#authEmail', { timeout: 15000 });
await page.fill('#authEmail', 'sitetest@test.com');
await page.fill('#authPass', 'testpass123');
await page.evaluate(() => doLogin());
await page.waitForTimeout(2500);

const NAME = 'FormVialTest';
const cleanup = () => page.evaluate(async (name) => {
  await App.loadAll();
  for (const v of App.getData().vials.filter(x => x.peptide === name || x.peptide === name + ' Edited')) await API.delete('/vials/' + v.id).catch(() => {});
  for (const c of App.getData().cycles.filter(x => x.peptide === name)) await API.delete('/cycles/' + c.id).catch(() => {});
  await App.loadAll();
  renderAllTabs();
}, NAME);
await cleanup();

// 1. Add Vial via the form (custom peptide name)
await page.evaluate(() => Tabs.switchTo('vials'));
await page.waitForTimeout(300);
await page.selectOption('#vPeptide', '__custom__');
await page.fill('#vPeptideCustom', NAME);
await page.fill('#vMg', '10');
await page.fill('#vMl', '2');
await page.click('#vials button:has-text("Add Vial")');
await page.waitForTimeout(1500);
const added = await page.evaluate((name) => App.getData().vials.find(v => v.peptide === name) || null, NAME);
check('Add Vial form creates the vial', !!added, JSON.stringify(added && { peptide: added.peptide, mg: added.mg, ml: added.ml }));
check('Added vial shows under Active Vials', await page.locator('#vials', { hasText: NAME }).count() > 0);

// 2. Edit Vial via the form
if (added) {
  await page.evaluate((id) => { _editingVialId = id; renderVials(); }, added.id);
  await page.waitForTimeout(300);
  await page.selectOption('#evPeptide', '__custom__');
  await page.fill('#evPeptideCustom', NAME + ' Edited');
  await page.evaluate((id) => saveVialEdit(id), added.id);
  await page.waitForTimeout(1500);
  const edited = await page.evaluate((id) => App.getData().vials.find(v => v.id === id)?.peptide, added.id);
  check('Edit Vial form saves the new name', edited === NAME + ' Edited', edited);
}

// 3. Add Cycle via the form
await page.evaluate(() => Tabs.switchTo('settings'));
await page.waitForTimeout(300);
await page.selectOption('#cyPeptide', '__custom__');
await page.fill('#cyPeptideCustom', NAME);
await page.fill('#cyStart', '2026-01-01');
await page.fill('#cyEnd', '2026-02-01');
await page.click('button:has-text("Add Cycle")');
await page.waitForTimeout(1500);
const cyc = await page.evaluate((name) => App.getData().cycles.find(c => c.peptide === name) || null, NAME);
check('Add Cycle form creates the cycle', !!cyc);

check('No page errors while using the forms', pageErrors.length === 0, pageErrors.join(' | '));

await cleanup();
const fails = results.filter(r => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
process.exit(fails ? 1 : 0);
