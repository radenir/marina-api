/**
 * Tests for the ship position page of the report PDF; no network or DB:
 * - parsePosition reads the formats that reach the report, and nothing vague
 * - resolvePort returns a port only when exactly one is meant
 * - appendMapPage adds one page to all four templates, and none without a position
 * - the sailing range appears only with a cruise speed, and its distances are right
 * - the page total on the Norwegian and Danish forms counts the map
 * - the Danish form shrinks a value too wide for its box, and only that
 *
 * No test runner is configured; run directly:
 *     ./node_modules/.bin/tsx tests/mapPage.test.ts [folder to write the PDFs to]
 * Exits non-zero on any failure. Needs pdftk on PATH for the RMD and German forms,
 * and pdftotext (poppler) for the sailing range.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { PDFDocument, PDFTextField } from 'pdf-lib';
import { appendMapPage, parsePosition } from '../src/lib/mapPage.js';
import { winAnsi } from '../src/lib/photoPages.js';
import { resolvePort } from '../src/lib/portIndex.js';
import { fillSeafarerForm, fillNorwegianForm, setPageCount } from '../src/lib/seafarerPdf.js';
import { fillRmdFormPdftk, fillGermanFormPdftk } from '../src/lib/pdftk.js';
import { mapSummaryToSeafarerFields } from '../src/lib/seafarerMapper.js';
import { mapSummaryToNorwegianFields } from '../src/lib/norwegianMapper.js';
import { mapSummaryToGermanFields } from '../src/lib/germanMapper.js';
import { mapSummaryToRmdFields } from '../src/lib/rmdMapper.js';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}`, detail ?? '');
  }
}

const pageCount = async (pdf: Buffer) => (await PDFDocument.load(pdf)).getPageCount();
const outDir = process.argv[2];

async function main() {
  console.log('parsePosition');
  const good: Array<[string, number, number]> = [
    ['55.67610, 12.56830', 55.6761, 12.5683],
    ['-33.9, -18.4', -33.9, -18.4],
    ['51.9244 N, 4.4777 E', 51.9244, 4.4777],
    ['N 51.92, W 4.47', 51.92, -4.47],
    ['55°40.6′N 12°34.1′E', 55.67667, 12.56833],
    ["55°40'30\"S, 012°34'12\"W", -55.675, -12.57],
    ['43 12 north, 005 22 east', 43.2, 5.36667],
    ['55 degrees 30 minutes north, 012 degrees 10 minutes east', 55.5, 12.16667],
    ['55-40.6N 012-34.1E', 55.67667, 12.56833],
    ['Lat 55.5 N, Long 12.1 E', 55.5, 12.1],
  ];
  for (const [text, lat, lon] of good) {
    const p = parsePosition(text);
    check(text, !!p && Math.abs(p.lat - lat) < 1e-4 && Math.abs(p.lon - lon) < 1e-4, p);
  }
  for (const text of ['', '55.6, ', '55., 12', 'North Sea', '95.0, 12.0', '55.0, 190.0', '55 75 N, 12 10 E', '0.00000, 0.00000', '55.5', null, true]) {
    check(`no position: ${JSON.stringify(text)}`, parsePosition(text) === null, parsePosition(text));
  }

  console.log('resolvePort');
  check('UN/LOCODE', resolvePort('DKCPH')?.country === 'Denmark', resolvePort('DKCPH'));
  check('exonym', resolvePort('Piraeus')?.unlocode === 'GRPIR', resolvePort('Piraeus'));
  check('full name', resolvePort('rotterdam')?.unlocode === 'NLRTM', resolvePort('rotterdam'));
  check('part of a name is not enough', resolvePort('Rotter') === null, resolvePort('Rotter'));
  check('a name several ports share is not guessed', resolvePort('Georgetown') === null, resolvePort('Georgetown'));

  check('a code on two distant ports is not guessed', resolvePort('RULED') === null, resolvePort('RULED'));

  console.log('winAnsi');
  for (const [from, to] of [
    ['Gdańsk', 'Gdansk'], ['Elbląg, Grudziądz, Łódź', 'Elblag, Grudziadz, Lódz'], ['ŞANLIURFA, Adapazarı', 'SANLIURFA, Adapazari'],
    ['Đồng Hới', 'Dong Hoi'], ['Göteborg, Århus, København', 'Göteborg, Århus, København'], ['Granada\u200e', 'Granada'], ['a → b', 'a ? b'],
  ]) check(`${from} → ${to}`, winAnsi(from) === to, winAnsi(from));
  {
    const map = JSON.parse(readFileSync('public/data/coastline.json', 'utf8')) as Record<'cities' | 'countries', [string][]>;
    const lost = [...map.cities, ...map.countries].map(([n]) => n).filter((n) => winAnsi(n).includes('?') || winAnsi(n.toUpperCase()).includes('?'));
    check('no place name on the map loses a letter', lost.length === 0, lost);
  }

  console.log('appendMapPage');
  const base = {
    patientFirstName: 'Jane', patientLastName: 'Test', shipName: 'MV Test', date: '2026-12-28',
    vitals: 'BP 120/80', location: '55.90000, 12.75000', nearestPort: 'DKCPH', etaNearestPort: '~1 h 5 min',
    destination: 'NLRTM', etaDestination: '~2 days',
  };
  const fill = {
    marina: (s: typeof base) => fillSeafarerForm(mapSummaryToSeafarerFields(s), '/tmp/marina_test_map_marina.pdf'),
    norwegian: (s: typeof base) => fillNorwegianForm(mapSummaryToNorwegianFields(s), '/tmp/marina_test_map_no.pdf'),
    german: (s: typeof base) => fillGermanFormPdftk(mapSummaryToGermanFields(s), '/tmp/marina_test_map_de.pdf'),
    rmd: (s: typeof base) => fillRmdFormPdftk(mapSummaryToRmdFields(s), '/tmp/marina_test_map_rmd.pdf'),
  };
  for (const [name, make] of Object.entries(fill)) {
    const before = await make(base);
    const after = await appendMapPage(before, base);
    check(`${name}: one page added`, (await pageCount(after)) === (await pageCount(before)) + 1);
    check(`${name}: adds under 400 KB`, after.length - before.length < 400_000, after.length - before.length);
    if (outDir) {
      writeFileSync(join(outDir, `${name}-before.pdf`), before);
      writeFileSync(join(outDir, `${name}.pdf`), after);
    }
  }

  console.log('page count');
  for (const [name, box, pages] of [['norwegian', 'pages_total', 4], ['rmd', 'Text Field 22', 6]] as const) {
    const total = async (pdf: Buffer) => (await PDFDocument.load(pdf)).getForm().getTextField(box).getText();
    const plain = await fill[name](base);
    check(`${name}: the mapper's own count is the form's`, (await total(plain)) === String(await pageCount(plain)));
    check(`${name}: form alone`, (await total(await setPageCount(plain, name))) === String(pages));
    check(`${name}: with the map`, (await total(await setPageCount(await appendMapPage(plain, base), name))) === String(pages + 1));
  }
  {
    const plain = await fill.marina(base);
    check('marina has no such box → untouched', (await setPageCount(plain, 'marina')) === plain);
  }

  console.log('Danish form: text fits its box');
  {
    const wide = { ...base, dateOfBirth: '1988-04-12', patientUtc: 'UTC+01:00', patientCompany: 'Søndergård Shipping' };
    const doc = await PDFDocument.load(await fill.rmd(wide));
    const sizes = (name: string) => {
      const field = doc.getForm().getField(name) as PDFTextField;
      return field.acroField.getWidgets().map((w) => ({
        size: parseFloat(w.getDefaultAppearance()!.match(/([\d.]+) Tf/)![1]),
        width: w.getRectangle().width, text: field.getText() ?? '',
      }));
    };
    for (const name of ['Text Field 13', 'Text Field 18', 'Dato_af_date', 'UTC', 'CPR', 'Navn']) {
      const all = sizes(name);
      check(`${name}: fits everywhere it is printed`, all.every((s) => s.text.length * 0.6 * s.size <= s.width - 4 + 0.01), all);
    }
    check('a value that fits keeps its size', sizes('Text Field 14')[0].size === 9, sizes('Text Field 14'));
  }

  const form = await fill.marina(base);
  for (const location of ['', 'North Sea', '55.6, ', '-90, 0']) {
    check(`location ${JSON.stringify(location)} → PDF untouched`, (await appendMapPage(form, { ...base, location })) === form);
  }
  check('unreadable PDF → returned as it was, no throw', (await appendMapPage(Buffer.from('x'), base)).toString() === 'x');

  const places: Record<string, Partial<typeof base>> = {
    'date-line': { location: '52.10000, 179.60000', nearestPort: 'USDUT', destination: 'USLAX' },
    'mid-ocean': { location: '-38.00000, -110.00000', nearestPort: 'CLVAP', destination: 'NZAKL' },
    'at-quay': { location: '1.26500, 103.82000', nearestPort: 'SGKEP', destination: 'Nowhere → Port' },
    'gdansk': { location: '53.95000, 18.55000', nearestPort: 'PLGDN', destination: 'ESBCN' },
    'arctic': { location: '78.20000, 15.60000', nearestPort: '', destination: '', shipName: '' },
    'empty-sea': { location: '-38.00000, -110.00000', nearestPort: '', destination: '' },
  };
  for (const [name, change] of Object.entries(places)) {
    const out = await appendMapPage(form, { ...base, ...change });
    check(`${name}: one page added`, (await pageCount(out)) === (await pageCount(form)) + 1);
    if (outDir) writeFileSync(join(outDir, `${name}.pdf`), out);
  }

  console.log('sailing range');
  {
    const text = async (pdf: Buffer) => {
      const file = join(mkdtempSync(join(tmpdir(), 'marina-map-')), 'map.pdf');
      writeFileSync(file, pdf);
      try { return execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }); } finally { rmSync(dirname(file), { recursive: true }); }
    };
    const blank = await PDFDocument.create();
    blank.addPage();
    const empty = Buffer.from(await blank.save());
    const sea = { ...base, location: '56.9, 7.2', nearestPort: 'DKEBJ' };
    const without = await text(await appendMapPage(empty, sea));
    check('no cruise speed → no range', !/Sailing range|\b(6|12|24) ?h\b|straight line: land/.test(without), without);
    check('null cruise speed → no range', !(await text(await appendMapPage(empty, sea, null))).includes('Sailing range'));
    const at12 = await text(await appendMapPage(empty, sea, 12));
    check('distances are speed x hours', at12.includes('6 h: 72 nm, 12 h: 144 nm, 24 h: 288 nm, 48 h: 576 nm (cruise speed 12 knots)'), at12);
    check('the caveat is printed', at12.includes('land, route and weather not considered'));
    for (const h of [6, 12, 24]) check(`${h} h ring is labelled`, new RegExp(`(^|\\s)${h} ?h(\\s|$)`, 'm').test(at12), at12);
    check('no 48 h ring', !/(^|\s)48 ?h(\s|$)/m.test(at12));

    for (const [name, change] of Object.entries(places)) {
      for (const speed of [1, 12, 60]) {
        const out = await appendMapPage(form, { ...base, ...change }, speed);
        check(`${name} at ${speed} knots: one page added`, (await pageCount(out)) === (await pageCount(form)) + 1);
        if (outDir) writeFileSync(join(outDir, `${name}-${speed}kn.pdf`), out);
      }
    }
  }

  if (failures) {
    console.log(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log('\nAll passed');
}

main();
