/**
 * Fill the Marina seafarer medical report with pdf-lib.
 *
 * The form is *built* with pdf-lib (navy field DA, radio groups, checkboxes), so
 * we fill it the same way rather than via pdftk: pdftk writes a radio's /V but
 * not the widget appearance state, so selections render invisible. pdf-lib's
 * select()/setText() set both value and appearance correctly and in-process.
 */
import { PDFDocument, PDFName, PDFArray, PDFBool, StandardFonts, type PDFForm, type PDFFont, type PDFTextField } from 'pdf-lib';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Partner co-brand logos, shipped alongside the template under public/templates.
 * Each anchors to one top corner of page 1: Gard top-left, Seafarers' Trust
 * top-right. Both render at the same height, top-aligned, so they sit level.
 */
const PARTNER_LOGO_HEIGHT = 34; // pt, shared by all partner logos
const PARTNER_LOGOS: { file: string; align: 'left' | 'right' }[] = [
  // Gard removed for now — restore by uncommenting:
  // { file: 'public/templates/gard-logo.png', align: 'left' },
  { file: 'public/templates/seafarers-trust-logo.png', align: 'right' },
];

/**
 * Stamp the partner co-brand logos into the top corners of the page-1 header,
 * flanking the centred Marina mark. Drawn at fill time (rather than baked into
 * the template) so it appears on every generated report without a Chromium
 * rebuild of the form geometry. Best-effort: a missing/unreadable file is
 * skipped, not fatal.
 */
async function drawPartnerLogos(doc: PDFDocument, logos: typeof PARTNER_LOGOS): Promise<void> {
  try {
    const page = doc.getPage(0);
    const margin = 30; // pt, from the page edges
    const y = page.getHeight() - margin - PARTNER_LOGO_HEIGHT; // top-aligned

    for (const { file, align } of logos) {
      const abs = path.join(process.cwd(), file);
      if (!fs.existsSync(abs)) continue;
      const img = await doc.embedPng(fs.readFileSync(abs));
      const width = (img.width / img.height) * PARTNER_LOGO_HEIGHT;
      const x = align === 'left' ? margin : page.getWidth() - margin - width;
      page.drawImage(img, { x, y, width, height: PARTNER_LOGO_HEIGHT });
    }
  } catch (err) {
    console.warn('[seafarerPdf] skipped partner logos:', (err as Error).message);
  }
}

/**
 * A field value: plain text, a checkbox (`true` ticks it), or a radio selection
 * `{ value, onValue }`.
 */
export type SeafarerFieldValue = string | boolean | { value: boolean; onValue: string };

/**
 * Select a radio option at the low level. pdf-lib builds radio widgets with
 * numeric on-states (/0../n); the semantic names live in /Opt (written at build
 * time). Map name → index, then set the field /V and each widget /AS so the
 * selection both stores and *renders* (pdf-lib's getRadioGroup mis-types the
 * round-tripped field as a checkbox, so we avoid its high-level API).
 */
function selectRadio(form: PDFForm, name: string, exportValue: string): void {
  const field = form.getField(name);
  const acro = field.acroField;
  const opt = acro.dict.lookup(PDFName.of('Opt'));
  const names =
    opt instanceof PDFArray ? opt.asArray().map((v) => (v as { decodeText?: () => string }).decodeText?.() ?? '') : [];
  const idx = names.indexOf(exportValue);
  if (idx < 0) throw new Error(`option "${exportValue}" not in /Opt [${names.join(',')}]`);

  const onState = PDFName.of(String(idx));
  const off = PDFName.of('Off');
  acro.dict.set(PDFName.of('V'), onState);
  acro.getWidgets().forEach((w, i) => w.dict.set(PDFName.of('AS'), i === idx ? onState : off));
}

export function fillSeafarerForm(
  data: Record<string, SeafarerFieldValue>,
  outputPath: string,
): Promise<Buffer> {
  return fillBuiltForm('seafarer-medical-report.pdf', data, outputPath, PARTNER_LOGOS);
}

/**
 * Fill the Norwegian Radio Medical Record (Radio Medico Norway). Built by the
 * same pipeline as the Marina form, so it fills the same way; it carries its
 * own Mariners Medico Guide branding, so no partner logos are stamped on it.
 */
export function fillNorwegianForm(
  data: Record<string, SeafarerFieldValue>,
  outputPath: string,
): Promise<Buffer> {
  return fillBuiltForm('radio-medical-record.pdf', data, outputPath, []);
}

/** The box for the total number of pages, on the forms that have one. */
const PAGE_COUNT_FIELD: Record<string, string> = {
  norwegian: 'pages_total', // "Number of pages sent"
  rmd: 'Text Field 22', //     "Page 1 of:"
};

/**
 * Write the real number of pages into the form, once the map and photo pages
 * are on. The TMAS checks it to know whether everything arrived. A failure is
 * logged and leaves the form's own page count: the report still has to go out.
 */
export async function setPageCount(pdf: Buffer, template: string): Promise<Buffer> {
  const name = PAGE_COUNT_FIELD[template];
  if (!name) return pdf;
  try {
    const doc = await PDFDocument.load(pdf);
    const field = doc.getForm().getTextField(name);
    field.setText(String(doc.getPageCount()));
    // pdftk drew the RMD text into the PDF, so the new number is drawn too, in
    // the form's Courier. The Norwegian form sets NeedAppearances instead; see
    // fillBuiltForm for why nothing is baked there.
    if (template === 'rmd') {
      // Without an explicit width pdf-lib frames the box in black.
      for (const w of field.acroField.getWidgets()) w.getOrCreateBorderStyle().setWidth(0);
      field.updateAppearances(await doc.embedFont(StandardFonts.Courier));
    }
    return Buffer.from(await doc.save({ updateFieldAppearances: false }));
  } catch (err) {
    console.error('[seafarerPdf] page count not updated:', (err as Error).message);
    return pdf;
  }
}

/** Smallest font size a one-line field may shrink to before the text is left to clip. */
const MIN_FONT_SIZE = 5;
/** Inner padding viewers leave on each side of a text field, in points. */
const FIELD_PADDING = 2;

/** The largest size, up to `size`, at which `value` fits a box `boxWidth` wide. */
export function fittedSize(value: string, boxWidth: number, size: number, font: PDFFont): number {
  const room = boxWidth - 2 * FIELD_PADDING;
  const width = font.widthOfTextAtSize(value, size);
  return width <= room ? size : Math.max(MIN_FONT_SIZE, Math.floor((size * room / width) * 10) / 10);
}

/**
 * Shrink a one-line field's font so its value fits the box. The narrow boxes
 * (date, UTC, call sign) were filled at 10 pt and viewers clipped the value:
 * "2026-11-18" printed as "2026-11" (partner test, script 01). Only the size in
 * the field's DA is changed — font and navy colour stay — and only when the
 * text is too wide; multi-line boxes wrap and are left alone.
 */
function fitOneLine(field: PDFTextField, value: string, font: PDFFont): void {
  if (field.isMultiline()) return;
  const da = field.acroField.getDefaultAppearance() ?? '';
  const m = da.match(/(\/\S+)\s+([\d.]+)\s+Tf/);
  if (!m) return;
  const size = parseFloat(m[2]);
  const widget = field.acroField.getWidgets()[0];
  if (!widget || !(size > 0)) return;
  const fitted = fittedSize(value, widget.getRectangle().width, size, font);
  if (fitted >= size) return;
  field.acroField.setDefaultAppearance(da.replace(m[0], `${m[1]} ${fitted} Tf`));
}

/** Fill a form built by scripts/build-seafarer-form.ts (in public/templates). */
async function fillBuiltForm(
  templateFile: string,
  data: Record<string, SeafarerFieldValue>,
  outputPath: string,
  logos: typeof PARTNER_LOGOS,
): Promise<Buffer> {
  const templatePath = path.join(process.cwd(), 'public/templates', templateFile);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template not found at: ${templatePath}`);
  }

  const doc = await PDFDocument.load(fs.readFileSync(templatePath));
  const form = doc.getForm();

  // 1) Text fields. We set the value only and deliberately DO NOT bake the
  //    appearance: pdf-lib's updateFieldAppearances ignores the field DA colour
  //    and bakes black text. Instead we set NeedAppearances below so viewers
  //    regenerate the text from the navy DA (the same path interactive typing
  //    uses) — keeping the filled values in the brand navy.
  const helvetica = await doc.embedFont(StandardFonts.Helvetica);
  for (const [name, value] of Object.entries(data)) {
    if (typeof value !== 'string' || value === '') continue;
    try {
      const field = form.getTextField(name);
      field.setText(value);
      fitOneLine(field, value, helvetica);
    } catch (err) {
      console.warn(`[seafarerPdf] skipped text "${name}":`, (err as Error).message);
    }
  }

  // 2) Checkboxes.
  for (const [name, value] of Object.entries(data)) {
    if (value !== true) continue;
    try {
      form.getCheckBox(name).check();
    } catch (err) {
      console.warn(`[seafarerPdf] skipped checkbox "${name}":`, (err as Error).message);
    }
  }

  // 3) Radio selections (explicit /V + /AS so the chosen dot renders).
  for (const [name, value] of Object.entries(data)) {
    if (typeof value !== 'object' || !value?.value) continue;
    try {
      selectRadio(form, name, value.onValue);
    } catch (err) {
      console.warn(`[seafarerPdf] skipped radio "${name}":`, (err as Error).message);
    }
  }

  // Partner co-brands (top-right of the page-1 header).
  if (logos.length) await drawPartnerLogos(doc, logos);

  // Tell viewers to (re)generate field appearances from each field's DA, so the
  // filled text renders navy rather than pdf-lib's baked black.
  form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);

  const bytes = await doc.save({ updateFieldAppearances: false });
  const buffer = Buffer.from(bytes);
  fs.writeFileSync(outputPath, buffer);
  return buffer;
}
