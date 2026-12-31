import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config';
import { sendEmail, buildPdfReportEmail, buildTmasReportEmail } from './email';
import { findTmas } from './tmas';
import { fillRmdFormPdftk, fillGermanFormPdftk } from './pdftk';
import { mapSummaryToRmdFields } from './rmdMapper';
import { mapSummaryToSeafarerFields } from './seafarerMapper';
import { mapSummaryToGermanFields } from './germanMapper';
import { mapSummaryToNorwegianFields } from './norwegianMapper';
import { fillSeafarerForm, fillNorwegianForm, setPageCount } from './seafarerPdf';
import { appendMapPage } from './mapPage';
import { appendPhotoPages } from './photoPages';
import { getPhotosForPdf } from './reportPhotoStore';
import * as fs from 'fs';
import { reportFilename } from './reportFilename';

export type PdfTemplate = 'rmd' | 'marina' | 'german' | 'norwegian';

/** Templates filled in-process with pdf-lib; the rest need pdftk. */
export const PDF_LIB_TEMPLATES: readonly PdfTemplate[] = ['marina', 'norwegian'];

// ---------------------------------------------------------------------------
// Job types
// ---------------------------------------------------------------------------

export type SimpleEmailJob = {
  type: 'simple';
  to: string;
  subject: string;
  html: string;
  text?: string;
};

export type PdfEmailJob = {
  type: 'pdf';
  to: string;
  // Store the summary instead of the Buffer so retries can regenerate the PDF
  // without needing to re-upload a large binary to Redis.
  summary: Record<string, string | boolean | null>;
  // Which template to fill. Optional for backward compatibility with jobs that
  // were enqueued before this field existed (defaults to 'rmd').
  template?: PdfTemplate;
  /**
   * Set when the report is addressed to a TMAS (lib/tmas.ts) rather than the
   * officer: the covering email is written for the medical service instead.
   * Optional, so jobs enqueued before it existed behave exactly as before.
   */
  tmasId?: string;
  /** Optional Reply-To for that covering email (the officer's address). */
  replyTo?: string;
  /**
   * Photos to append after the form (report_photos ids) and whose they are.
   * Ids, not images, for the same reason as `summary`: the worker loads them
   * when it builds the PDF, so no image ever sits in Redis. Optional, so jobs
   * enqueued before photos existed behave exactly as before.
   */
  photoIds?: string[];
  photoUserId?: string;
  /** Cruise speed in knots, for the sailing range on the map. Optional, like the photos. */
  cruiseSpeed?: number;
};

export type EmailJobData = SimpleEmailJob | PdfEmailJob;

// ---------------------------------------------------------------------------
// Connection factory
// BullMQ requires maxRetriesPerRequest: null and takes ownership of the
// connection it receives, so we create a dedicated instance per Queue/Worker.
// ---------------------------------------------------------------------------

function makeConnection(): IORedis {
  return new IORedis(config.redis.url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export const emailQueue = new Queue<EmailJobData>('marina-email', {
  connection: makeConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 30_000, // 30 s → 60 s → (job moves to failed)
    },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  },
});

// ---------------------------------------------------------------------------
// Worker factory — call once in index.ts
// ---------------------------------------------------------------------------

export function createEmailWorker(): Worker<EmailJobData> {
  const worker = new Worker<EmailJobData>(
    'marina-email',
    async (job: Job<EmailJobData>) => {
      const { data } = job;

      if (data.type === 'simple') {
        await sendEmail({ to: data.to, subject: data.subject, html: data.html, text: data.text });
        return;
      }

      // pdf — regenerate from summary so no Buffer is stored in Redis
      const template: PdfTemplate = data.template ?? 'rmd';
      const outputPath = `/tmp/marina_${template}_q_${job.id}_${Date.now()}.pdf`;
      let pdfBuffer: Buffer;
      try {
        if (template === 'marina') {
          pdfBuffer = await fillSeafarerForm(mapSummaryToSeafarerFields(data.summary), outputPath);
        } else if (template === 'german') {
          pdfBuffer = await fillGermanFormPdftk(mapSummaryToGermanFields(data.summary), outputPath);
        } else if (template === 'norwegian') {
          pdfBuffer = await fillNorwegianForm(mapSummaryToNorwegianFields(data.summary), outputPath);
        } else {
          const rmdFields = mapSummaryToRmdFields(data.summary);
          pdfBuffer = await fillRmdFormPdftk(rmdFields, outputPath);
        }
      } finally {
        try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch { /* ignore */ }
      }

      pdfBuffer = await appendMapPage(pdfBuffer, data.summary, data.cruiseSpeed);

      // Throws rather than sending without them: the job retries, and the
      // officer is never told a report with photos went out when it did not.
      if (data.photoIds?.length && data.photoUserId) {
        pdfBuffer = await appendPhotoPages(pdfBuffer, await getPhotosForPdf(data.photoIds, data.photoUserId));
      }

      pdfBuffer = await setPageCount(pdfBuffer, template);

      const filename = reportFilename(template, data.summary);
      const dateStr = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      const tmas = data.tmasId ? findTmas(data.tmasId) : undefined;
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const emailContent = tmas
        ? buildTmasReportEmail({
            tmasName: tmas.name,
            vesselName: str(data.summary.shipName),
            callSign: str(data.summary.shipCallSign),
            dateStr,
            filename,
          })
        : buildPdfReportEmail(dateStr);
      await sendEmail({
        to: data.to,
        ...emailContent,
        ...(tmas && data.replyTo ? { replyTo: data.replyTo } : {}),
        attachments: [{ filename, content: pdfBuffer, contentType: 'application/pdf' }],
      });
    },
    {
      connection: makeConnection(),
      concurrency: 2,
    }
  );

  worker.on('completed', (job) => {
    console.log(`[email-queue] job ${job.id} completed (${job.data.type} → ${job.data.to})`);
  });

  worker.on('failed', (job, err) => {
    console.error(
      `[email-queue] job ${job?.id} failed (attempt ${job?.attemptsMade}/${job?.opts.attempts}):`,
      err.message
    );
  });

  return worker;
}

// ---------------------------------------------------------------------------
// Public helpers used by routes
// ---------------------------------------------------------------------------

export async function enqueueEmail(data: SimpleEmailJob): Promise<void> {
  await emailQueue.add('send', data);
}

export async function enqueuePdfEmail(
  to: string,
  summary: Record<string, string | boolean | null>,
  template: PdfTemplate = 'rmd',
  options?: { tmasId?: string; replyTo?: string; cruiseSpeed?: number; photos?: { ids: string[]; userId: string } },
): Promise<void> {
  const { photos, ...rest } = options ?? {};
  await emailQueue.add('send', {
    type: 'pdf', to, summary, template, ...rest,
    ...(photos ? { photoIds: photos.ids, photoUserId: photos.userId } : {}),
  });
}
