// Speaks probes/dialogue-de-en.json with Gemini TTS, one request per turn, and joins the turns with a pause:
// the TTS model takes at most two speakers per request, and separate turns also give exact speaker times.
//
//   node probes/tts.mjs <out-dir>
//
// Writes <out-dir>/dialogue-de-en.wav (24 kHz, 16-bit, mono) and <out-dir>/dialogue-de-en.turns.json, the
// reference: each turn's speaker, text, and start and end in seconds. The key is read from the keychain item
// mic-to-markdown-gemini-probe.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODEL = 'gemini-3.8-flash-tts';
const RATE = 24000;
const PAUSE_SEC = 0.7;

const out = process.argv[2];
if (!out) throw new Error('usage: node probes/tts.mjs <out-dir>');
mkdirSync(out, { recursive: true });
const dialogue = JSON.parse(readFileSync(new URL('./dialogue-de-en.json', import.meta.url), 'utf8'));
const key = execFileSync('security', ['find-generic-password', '-s', 'mic-to-markdown-gemini-probe', '-w'], { encoding: 'utf8' }).trim();

async function speak(text, voiceName) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`TTS ${res.status}: ${body.slice(0, 500)}`);
  const part = JSON.parse(body).candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part) throw new Error(`TTS response without audio: ${body.slice(0, 500)}`);
  if (!/rate=24000/.test(part.inlineData.mimeType ?? '')) throw new Error(`unexpected audio format ${part.inlineData.mimeType}`);
  return Buffer.from(part.inlineData.data, 'base64');
}

const pause = Buffer.alloc(Math.round(PAUSE_SEC * RATE) * 2);
const pieces = [];
const turns = [];
let t = 0;
for (const [who, text] of dialogue.turns) {
  const pcm = await speak(text, dialogue.speakers[who]);
  const sec = pcm.length / 2 / RATE;
  turns.push({ speaker: who, startSec: +t.toFixed(3), endSec: +(t + sec).toFixed(3), text });
  pieces.push(pcm, pause);
  t += sec + PAUSE_SEC;
  process.stdout.write(`${turns.length}/${dialogue.turns.length} ${sec.toFixed(1)} s\n`);
}
const data = Buffer.concat(pieces);
const header = Buffer.alloc(44);
header.write('RIFF', 0);
header.writeUInt32LE(36 + data.length, 4);
header.write('WAVEfmt ', 8);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(1, 22);
header.writeUInt32LE(RATE, 24);
header.writeUInt32LE(RATE * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write('data', 36);
header.writeUInt32LE(data.length, 40);
writeFileSync(join(out, 'dialogue-de-en.wav'), Buffer.concat([header, data]));
writeFileSync(join(out, 'dialogue-de-en.turns.json'), JSON.stringify({ model: MODEL, pauseSec: PAUSE_SEC, turns }, null, 2));
process.stdout.write(`${t.toFixed(1)} s of audio\n`);
