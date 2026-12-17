/**
 * Zero Retention Mode: every ElevenLabs request must carry `enable_logging=false`,
 * otherwise ElevenLabs keeps the recording, the transcript and the spoken audio.
 *
 * Run:  ./node_modules/.bin/tsx --env-file=.env tests/elevenlabsZeroRetention.test.ts
 * Live: add --live to send a made-up sentence to ElevenLabs and check that neither
 *       the audio nor the transcript can be fetched afterwards. No patient data.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { elevenLabsTextToSpeech, elevenLabsTranscribe } from '../src/lib/elevenlabs.js';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`);
}

async function main(): Promise<void> {
  const realFetch = globalThis.fetch;

  console.log('request URLs');
  const urls: URL[] = [];
  let status = 200;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(new URL(String(input)));
    return new Response(JSON.stringify({ text: 'ok' }), { status });
  }) as typeof fetch;
  await elevenLabsTranscribe(Buffer.from('x'), 'a.mp3', 'audio/mpeg', 'da');
  await elevenLabsTextToSpeech('test', 'pl');
  await elevenLabsTextToSpeech('test');
  check('speech to text: path', urls[0].pathname, '/v1/speech-to-text');
  check('read aloud: path', urls[1].pathname.startsWith('/v1/text-to-speech/'), true);
  check('enable_logging=false on every request', urls.map((u) => u.searchParams.get('enable_logging')), ['false', 'false', 'false']);

  console.log('a refused request fails, it is not retried without the setting');
  status = 403;
  urls.length = 0;
  const refused = async (run: () => Promise<unknown>): Promise<boolean> => run().then(() => false, () => true);
  check('speech to text throws', await refused(() => elevenLabsTranscribe(Buffer.from('x'), 'a.mp3', 'audio/mpeg')), true);
  check('read aloud throws', await refused(() => elevenLabsTextToSpeech('test')), true);
  check('one request each', urls.length, 2);
  globalThis.fetch = realFetch;

  console.log('no other code calls ElevenLabs');
  const src = join(process.cwd(), 'src');
  const callers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && /elevenlabs\.baseUrl|api\.elevenlabs\.io|@elevenlabs\//.test(readFileSync(join(src, f), 'utf8')));
  check('only lib/elevenlabs.ts', callers, ['lib/elevenlabs.ts']);
  const lib = readFileSync(join(src, 'lib/elevenlabs.ts'), 'utf8');
  check('base URL used once, in zeroRetentionUrl', lib.split('config.elevenlabs.baseUrl').length - 1, 1);

  if (process.argv.includes('--live')) {
    console.log(`live: ${config.elevenlabs.baseUrl}`);
    check('EU endpoint', new URL(config.elevenlabs.baseUrl).hostname, 'api.eu.residency.elevenlabs.io');
    let historyId: string | null = null;
    let transcriptId: string | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await realFetch(input, init);
      historyId = res.headers.get('history-item-id') ?? historyId;
      if (String(input).includes('/speech-to-text')) {
        transcriptId = ((await res.clone().json()) as { transcription_id?: string }).transcription_id;
      }
      return res;
    }) as typeof fetch;
    const audio = await elevenLabsTextToSpeech('This is a technical test. No patient data.', 'en');
    const text = await elevenLabsTranscribe(audio, 'test.mp3', 'audio/mpeg', 'en');
    globalThis.fetch = realFetch;
    check('read aloud returned audio', audio.length > 1000, true);
    check('transcribed correctly', /technical test/i.test(text), true);
    check('read aloud: history says not stored', historyId, 'not_stored');
    check('speech to text returned an id to look up', Boolean(transcriptId), true);
    await new Promise((r) => setTimeout(r, 10_000));
    const stored = await realFetch(`${config.elevenlabs.baseUrl}/v1/speech-to-text/transcripts/${transcriptId}`, {
      headers: { 'xi-api-key': config.elevenlabs.apiKey },
    });
    check('transcript cannot be fetched afterwards', stored.status, 404);
  }

  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}

void main();
