/**
 * pdftk wrapper for filling the RMD maritime medical PDF form.
 * Uses pdftk system binary — no npm dependency.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument, PDFName, PDFString, PDFTextField, StandardFonts } from 'pdf-lib';
import { fittedSize } from './seafarerPdf.js';

const execFileAsync = promisify(execFile);

function generateFDF(data: Record<string, unknown>, pdfPath: string): string {
  const fields: string[] = [];

  function escapePdfString(str: string): string {
    let result = '';
    for (let i = 0; i < str.length; i++) {
      const char = str[i];
      const code = str.charCodeAt(i);
      if (code > 127) {
        result += '\\' + code.toString(8).padStart(3, '0');
      } else if (char === '\\' || char === '(' || char === ')') {
        result += '\\' + char;
      } else {
        result += char;
      }
    }
    return result;
  }

  for (const [fieldName, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;

    const escapedFieldName = escapePdfString(fieldName);

    if (typeof value === 'boolean') {
      const checkValue = value ? 'Yes' : 'Off';
      fields.push(`<<\n/T (${escapedFieldName})\n/V /${checkValue}\n>>`);
    } else if (typeof value === 'object' && value !== null && 'onValue' in value) {
      const obj = value as { value: boolean; onValue: string };
      const checkValue = obj.value ? obj.onValue : 'Off';
      fields.push(`<<\n/T (${escapedFieldName})\n/V /${checkValue}\n>>`);
    } else {
      const escapedValue = String(value)
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
      fields.push(`<<\n/T (${escapedFieldName})\n/V (${escapedValue})\n>>`);
    }
  }

  return `%FDF-1.2
1 0 obj
<<
/FDF
<<
/Fields [
${fields.join('\n')}
]
/F (${pdfPath})
>>
>>
endobj
trailer
<<
/Root 1 0 R
>>
%%EOF`;
}

/**
 * Fill any AcroForm PDF template with the given field values.
 * @param templatePath absolute path to a fillable PDF template
 */
export async function fillFormPdftk(
  templatePath: string,
  data: Record<string, unknown>,
  outputPath: string
): Promise<Buffer> {
  const tempFdfPath = `/tmp/marina_fdf_${Date.now()}.fdf`;
  const tempPdfPath = `/tmp/marina_filled_${Date.now()}.pdf`;

  try {
    if (!fs.existsSync(templatePath)) {
      throw new Error(`PDF template not found at: ${templatePath}`);
    }

    const fdfContent = generateFDF(data, templatePath);
    fs.writeFileSync(tempFdfPath, fdfContent, 'latin1');

    await execFileAsync('pdftk', [
      templatePath,
      'fill_form',
      tempFdfPath,
      'output',
      tempPdfPath,
      'drop_xfa',
    ]);

    await execFileAsync('pdftk', [
      tempPdfPath,
      'output',
      outputPath,
      'uncompress',
    ]);

    const pdfBuffer = fs.readFileSync(outputPath);

    fs.unlinkSync(tempFdfPath);
    fs.unlinkSync(tempPdfPath);

    return pdfBuffer;
  } catch (error: unknown) {
    if (fs.existsSync(tempFdfPath)) fs.unlinkSync(tempFdfPath);
    if (fs.existsSync(tempPdfPath)) fs.unlinkSync(tempPdfPath);

    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to generate PDF: ${msg}`);
  }
}

/**
 * A copy of the template in which every one-line box too narrow for its value
 * has a smaller font, or null when everything fits. Done before pdftk fills the
 * form, because pdftk draws the text into the PDF at the size it finds there.
 */
async function fitTemplate(templatePath: string, data: Record<string, unknown>): Promise<Uint8Array | null> {
  const doc = await PDFDocument.load(fs.readFileSync(templatePath));
  // The RMD boxes are set in Courier.
  const courier = await doc.embedFont(StandardFonts.Courier);
  let changed = false;
  for (const field of doc.getForm().getFields()) {
    const value = data[field.getName()];
    // Outside Latin-1 pdf-lib cannot measure; Courier is fixed-width, so any letter will do.
    const measured = typeof value === 'string' ? value.replace(/[^\x20-\x7E]/g, 'x') : '';
    if (!measured || !(field instanceof PDFTextField) || field.isMultiline()) continue;
    // Name, date and UTC repeat on later pages in boxes of other widths.
    for (const widget of field.acroField.getWidgets()) {
      const da = widget.getDefaultAppearance() ?? field.acroField.getDefaultAppearance() ?? '';
      const m = da.match(/(\/Cour)\s+([\d.]+)\s+Tf/);
      if (!m) continue;
      const size = parseFloat(m[2]);
      const fitted = fittedSize(measured, widget.getRectangle().width, size, courier);
      if (fitted >= size) continue;
      widget.dict.set(PDFName.of('DA'), PDFString.of(da.replace(m[0], `${m[1]} ${fitted} Tf`)));
      changed = true;
    }
  }
  return changed ? doc.save({ updateFieldAppearances: false }) : null;
}

/** Fill the RMD maritime medical form, shrinking text that is too wide for its box. */
export async function fillRmdFormPdftk(
  data: Record<string, unknown>,
  outputPath: string
): Promise<Buffer> {
  const templatePath = path.join(process.cwd(), 'public/templates/rmd_form.pdf');
  const fitted = await fitTemplate(templatePath, data);
  if (!fitted) return fillFormPdftk(templatePath, data, outputPath);

  const fittedPath = `${outputPath}.template.pdf`;
  try {
    fs.writeFileSync(fittedPath, fitted);
    return await fillFormPdftk(fittedPath, data, outputPath);
  } finally {
    fs.rmSync(fittedPath, { force: true });
  }
}

/** Fill the TMAS Germany "Radio Medical Advice Form - Primary". */
export function fillGermanFormPdftk(
  data: Record<string, unknown>,
  outputPath: string
): Promise<Buffer> {
  const templatePath = path.join(process.cwd(), 'public/templates/german_rm_form.pdf');
  return fillFormPdftk(templatePath, data, outputPath);
}

export async function checkPdftkAvailable(): Promise<boolean> {
  try {
    await execFileAsync('pdftk', ['--version']);
    return true;
  } catch {
    return false;
  }
}
