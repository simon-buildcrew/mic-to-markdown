// The topics: each with its recordings, name, status, file and actions. The bar at the bottom shows one of them.

import { css, html, nothing, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { lengthText } from '../core/markdown';
import { hasDate, overlappingFiles } from '../core/sessionGrouper';
import type { Gap } from './gaps';
import type { Job, Unsaved } from './model';
import type { Topic, TopicRecordingView } from './overview';
import { playIcon, playStretch } from './playback';
import type { Screen } from './screen';
import { clockText, dayText, keptText, plural, progressText, progressValue, questionText, recordingText, retryText, spanText, STATUS, timeText } from './texts';

/**
 * The handler of a button that appears where another one was. Ignores the second click of a double-click: it was meant
 * for the button that stood here before.
 */
export const once = (run: () => void) => (e: MouseEvent) => {
  if (e.detail < 2) run();
};

export const badge = (t: Topic) => html`<span class="badge topic-${t.n % 6}">${t.letter}</span>`;

const sum = (recordings: { durationSec: number }[]) => recordings.reduce((n, r) => n + r.durationSec, 0);
const dayOf = (r: TopicRecordingView) => (hasDate(r.startedAtMs) ? dayText(r.startedAtMs) : 'No date');

/** When the recordings were made: "Mon 21 Dec, 08:57 to 11:31". */
export function whenText(recordings: { startedAtMs: number; durationSec: number }[]): string {
  const dated = recordings.filter((r) => hasDate(r.startedAtMs));
  if (dated.length === 0) return 'Without a date';
  const start = Math.min(...dated.map((r) => r.startedAtMs));
  const last = dated.reduce((a, b) => (b.startedAtMs > a.startedAtMs ? b : a));
  const end = Math.max(...dated.map((r) => r.startedAtMs + r.durationSec * 1000));
  const lastDay = dayText(last.startedAtMs);
  return `${dayText(start)}, ${timeText(start)} to ${lastDay === dayText(start) ? '' : `${lastDay}, `}${timeText(end)}`;
}

/** Whether the topic's file has all its recordings and all their words. */
export function statusOf(s: Screen, t: Topic): { text: string; tone: string } {
  const added = t.recordings.filter((r) => r.isNew).length;
  if (!t.transcript) return { text: STATUS.pending, tone: 'pending' };
  // A recording can gain a file after it was transcribed.
  if (t.transcript.recordings.some((k) => s.recording(k)?.status === 'pending')) return { text: 'Not transcribed completely', tone: 'notes' };
  if (added) return { text: `${plural(added, 'recording')} not in the file yet`, tone: 'new' };
  // The gaps include those of recordings that have left the folder.
  const tone = t.transcript.gaps.length || t.transcript.recordings.some((k) => s.recording(k)?.status === 'notes') ? 'notes' : 'transcribed';
  return { text: STATUS[tone], tone };
}

/** What stands under a topic in its lane or list, where there is room for one line. */
export function shortStatus(s: Screen, t: Topic): { text: string; tone: string } {
  const jobs = s.jobsOf(t).map(([, job]) => job);
  const active = jobs.find((j) => j.state === 'running') ?? jobs.find((j) => j.state === 'queued');
  if (active) return { text: active.state === 'queued' ? 'Waiting' : progressText(active.progress), tone: 'pending' };
  if (s.unsavedOf(t).some(([, u]) => !u.downloaded)) return { text: 'Finished, but not saved', tone: 'bad' };
  if (jobs.some((j) => j.state === 'exists')) return { text: 'Waits for your answer', tone: 'new' };
  if (jobs.some((j) => j.state === 'failed')) return { text: 'Failed', tone: 'bad' };
  const status = statusOf(s, t);
  if (status.tone === 'transcribed') return { text: t.transcript!.id, tone: status.tone };
  return t.transcript ? status : { text: `${plural(t.recordings.length, 'recording')}, not transcribed`, tone: 'pending' };
}

export function jobView(s: Screen, id: string, job: Job): TemplateResult | typeof nothing {
  switch (job.state) {
    case 'queued':
    case 'running':
      return html`
        <div aria-live="polite">
          <progress max="1" .value=${progressValue(job.progress)} aria-label="Transcription"></progress>
          <p>${job.state === 'queued' ? 'Waiting for the transcription before it' : progressText(job.progress)}</p>
          ${job.retry ? html`<p class="hint">${retryText(job.retry)}</p>` : nothing}
          ${job.state === 'running' ? html`<p class="hint">Keep this tab in front and the computer plugged in until the transcript is written.</p>` : nothing}
        </div>
        <div class="actions"><button ?disabled=${!s.model.canCancel(id)} @click=${once(() => s.model.cancel(id))}>Cancel</button></div>
      `;
    case 'exists': {
      const { text, yes } = questionText(job);
      return html`
        <p>${text}</p>
        <div class="actions">
          <button @click=${once(() => s.confirm(id))}>${yes}</button>
          <button @click=${once(() => s.model.dismiss(id))}>Leave it as it is</button>
        </div>
      `;
    }
    case 'cancelled':
      return html`<p class="hint">Cancelled. Nothing was written.</p>`;
    case 'failed':
      return html`<p class="error" role="alert">${job.error}</p>`;
    case 'done':
      return nothing;
  }
}

/** A finished transcript that is not in the folder. */
export function unsavedView(s: Screen, key: string, u: Unsaved): TemplateResult {
  const { model } = s;
  const { target } = u.transcript;
  const { fileName, text } = model.asFile(key)!;
  const meantFor = target.kind === 'new' ? undefined : target.fileName;
  const canSave = model.canSave(key);
  const download = () => {
    s.files.download(fileName, new Blob([text], { type: 'text/markdown' }));
    model.markDownloaded(key);
  };
  return html`
    ${u.error ? html`<p class="error" role="alert">${u.error}</p>` : nothing}
    <p>
      ${u.downloaded
        ? `${fileName} was downloaded. It is not in the transcripts folder.`
        : meantFor
          ? `The transcript is finished but not in ${meantFor}. It is kept only until you close this tab. A new file leaves ${meantFor} as it is.`
          : `The transcript is finished but not saved. ${fileName} is kept only until you close this tab.`}
    </p>
    <div class="actions">
      <button class="primary" ?disabled=${!canSave} @click=${() => void model.saveAgain(key)}>Save again</button>
      ${meantFor ? html`<button ?disabled=${!canSave} @click=${() => void model.saveAgain(key, { asNew: true })}>Save as a new file</button>` : nothing}
      <button @click=${download}>Download it</button>
    </div>
  `;
}

/** The buttons that pass on a transcript of the folder, and what came of the latest press. */
function waysOutView({ waysOut }: Screen, fileName: string): TemplateResult {
  const outcome = waysOut.outcomeOf(fileName);
  return html`
    <div class="actions" role="group" aria-label=${fileName}>
      <button @click=${once(() => void waysOut.copy(fileName))}>Copy</button>
      ${waysOut.canShare ? html`<button @click=${once(() => void waysOut.share(fileName))}>Share</button>` : nothing}
      <button @click=${once(() => void waysOut.download(fileName))}>Download</button>
      <span class="hint" role="status">${outcome && !outcome.isError ? outcome.text : nothing}</span>
    </div>
    ${outcome?.isError ? html`<p class="error" role="alert">${outcome.text}</p>` : nothing}
  `;
}

export const overlapView = (files: string[]) =>
  files.length ? html`<p class="warning">These files overlap in time, so what they share is transcribed more than once: ${files.join(', ')}</p>` : nothing;

/** Where Gemini gave no words, so that the user can listen whether something is missing. */
export function gapsView(s: Screen, gaps: Gap[], open: boolean): TemplateResult | typeof nothing {
  if (gaps.length === 0) return nothing;
  const row = (g: Gap) => {
    const start = g.recording === undefined ? undefined : s.recording(g.recording)?.session.startedAtMs;
    const place = g.atSec === undefined ? 'Without a time' : `${clockText(g.atSec)} into the recording`;
    const when = start === undefined || g.atSec === undefined ? g.files.join(', ') : hasDate(start) ? recordingText(start + g.atSec * 1000) : 'Without a date';
    return html`<li>
      ${g.recording !== undefined && g.atSec !== undefined ? playStretch(s, g.recording, { atSec: g.atSec, lengthSec: g.lengthSec }, `the gap at ${clockText(g.atSec)}`) : html`<span></span>`}
      <span><b>${when}</b>, ${place}${g.lengthSec === undefined ? '' : `, ${spanText(g.lengthSec)} long`}. ${g.reason}${g.recording === undefined && g.atSec !== undefined ? ' It cannot be played, because no recording on the microphone matches this line.' : ''}</span>
    </li>`;
  };
  return html`<details class="gaps" ?open=${open}>
    <summary>${plural(gaps.length, 'gap')} to check</summary>
    <ul>${gaps.map(row)}</ul>
    <p class="hint">Each press plays ten seconds. Quiet sound is made louder, so silence can hiss. If nothing is missing, delete the line that starts with “> Note” and this time in the transcript, then press “Read the folder again”.</p>
  </details>`;
}

function chip(s: Screen, t: Topic, r: TopicRecordingView, severalDays: boolean, locked: boolean): TemplateResult {
  const what = hasDate(r.startedAtMs) ? `${severalDays ? `${dayOf(r)}, ` : ''}${timeText(r.startedAtMs)}` : 'without a date';
  const tone = r.isMissing ? 'missing' : r.isNew && t.transcript ? 'new' : '';
  return html`<li class="chip ${tone}">
    ${r.isMissing ? nothing : playIcon(s, r.key, r.durationSec, what)}
    <span>${what}, ${spanText(r.durationSec)}${r.isMissing ? ', not on the microphone' : ''}</span>
    ${r.isNew && !locked
      ? html`<button class="out" aria-label=${`Take ${what} out of topic ${t.letter}`} title="Take it out" @click=${() => s.takeOut([r.key])}><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2 10 10M10 2 2 10" /></svg></button>`
      : nothing}
  </li>`;
}

function name(s: Screen, t: Topic, locked: boolean): TemplateResult {
  // The name of a finished topic is in its file, where the user can change it.
  if (t.transcript || !t.draft) return html`<h3>${t.label}</h3>`;
  const { id } = t.draft;
  // Saved when the field loses the focus, so that a name is one step of undo. The property is set only when the saved
  // name changes; setting it at every drawing would erase what is being typed.
  return html`<input
    class="name"
    maxlength="80"
    autocomplete="off"
    enterkeyhint="done"
    aria-label=${`Name of topic ${t.letter}`}
    placeholder=${`${t.label} (name is optional)`}
    ?disabled=${locked}
    .value=${t.draft.draft.name}
    @change=${(e: Event) => {
      const input = e.target as HTMLInputElement;
      input.value = input.value.trim();
      s.model.rename(id, input.value);
    }}
  />`;
}

/** Everything about one topic. `inBar`: at the bottom of the screen, where it can be closed. */
export function topicCard(s: Screen, t: Topic, inBar = false): TemplateResult {
  const { model } = s;
  const locked = s.isLocked(t);
  const jobs = s.jobsOf(t);
  const asked = jobs.some(([, job]) => job.state === 'exists');
  const unsaved = locked ? [] : s.unsavedOf(t);
  const { text, tone } = statusOf(s, t);
  const added = t.recordings.filter((r) => r.isNew);
  const missing = t.recordings.filter((r) => r.isMissing);
  const kept = t.recordings.map((r) => model.keptParts(r.key));
  const finished = kept.reduce((n, k) => n + k.finished, 0);
  const severalDays = new Set(t.recordings.map(dayOf)).size > 1;
  const overlapping = added.flatMap((r) => (s.recording(r.key) ? overlappingFiles(s.recording(r.key)!.session) : []));
  const files = t.transcript?.id ?? t.draft?.draft.extends;
  return html`
    <div class="head">
      ${badge(t)}
      <div class="what">${name(s, t, locked)}</div>
      ${locked ? nothing : html`<span class="status ${tone}">${text}</span>`}
      ${inBar ? html`<button class="quiet" @click=${() => s.clear()}>Close</button>` : nothing}
    </div>
    <p class="hint">${plural(t.recordings.length, 'recording')}, ${lengthText(sum(t.recordings))}. ${whenText(t.recordings)}</p>
    <ul class="chips" aria-label=${`Recordings of topic ${t.letter}`}>${t.recordings.map((r) => chip(s, t, r, severalDays, locked))}</ul>
    ${files ? html`<p class="file">${files}</p>` : nothing}
    ${t.transcript ? waysOutView(s, t.transcript.id) : nothing}
    ${gapsView(s, t.transcript?.gaps ?? [], inBar)}
    ${missing.length
      ? html`<p class="warning">${missing.length === 1 ? 'A recording of this topic is not on the microphone, or its file has changed. Transcribe the topic when it is back, or take it out.' : `${missing.length} recordings of this topic are not on the microphone, or their files have changed. Transcribe the topic when they are back, or take them out.`}</p>`
      : nothing}
    ${overlapView(overlapping)}
    ${t.transcript && added.length && !locked ? html`<p>${added.length === 1 ? 'The new recording goes' : 'The new recordings go'} to the end of the file. What the file has stays as it is.</p>` : nothing}
    ${jobs.map(([id, job]) => jobView(s, id, job))} ${unsaved.map(([key, u]) => unsavedView(s, key, u))}
    ${finished && !unsaved.length && !locked ? html`<p class="hint">${keptText({ finished, untilClosed: kept.some((k) => k.untilClosed) })}</p>` : nothing}
    ${locked || asked ? nothing : actions(s, t, added.length, unsaved.length > 0)}
  `;
}

function actions(s: Screen, t: Topic, added: number, hasUnsaved: boolean): TemplateResult | typeof nothing {
  const { model } = s;
  const start = (id: string) => once(() => void model.transcribe(id));
  if (t.draft) {
    const { id } = t.draft;
    return html`<div class="actions">
      <button class=${hasUnsaved ? '' : 'primary'} ?disabled=${!model.canStart(id)} @click=${start(id)}>${t.transcript ? `Transcribe ${plural(added, 'new recording')}` : 'Transcribe'}</button>
      ${t.transcript ? nothing : html`<button @click=${once(() => s.dissolve(t))}>Dissolve the topic</button>`}
    </div>`;
  }
  const { id, complete } = t.transcript!;
  if (!complete) return html`<p class="hint">Some of its recordings are not on the microphone, or are in a newer transcript, so the topic cannot be transcribed again as a whole.</p>`;
  return html`<div class="actions"><button ?disabled=${!model.canStart(id)} @click=${start(id)}>Transcribe again</button></div>`;
}

/** All topics, newest first. The one that is open in the bar has only its name here. */
export function topicList(s: Screen): TemplateResult | typeof nothing {
  if (s.topics.length === 0) return nothing;
  return html`
    <section aria-labelledby="topics">
      <h2 id="topics" tabindex="-1">Topics</h2>
      <ul class="topics">
        ${repeat(s.topics, (t) => t.n, (t) =>
          t.n === s.open
            ? html`<li class="card is-open topic-${t.n % 6}"><div class="head">${badge(t)}<div class="what"><h3>${t.label}</h3></div><span class="hint">Open below</span></div></li>`
            : html`<li class="card topic-${t.n % 6}">${topicCard(s, t)}</li>`,
        )}
      </ul>
    </section>
  `;
}

/** The transcripts of the folder that no topic shows, because their recordings are not on the microphone. */
export function otherTranscripts(s: Screen): TemplateResult | typeof nothing {
  const { otherTranscripts: files, scanned } = s.model;
  if (files.length === 0) return nothing;
  return html`
    <section aria-labelledby="others">
      <h2 id="others">Transcripts without a recording</h2>
      <p class="hint">${scanned ? 'Their recordings are not on the microphone.' : 'The microphone is not connected, so all files of the transcripts folder are here.'}</p>
      <ul class="topics">
        ${repeat(files, (f) => f.fileName, ({ fileName, title }) => html`<li class="card">
          <h3>${title ?? fileName}</h3>
          ${title === null ? nothing : html`<p class="file">${fileName}</p>`}
          ${waysOutView(s, fileName)}
        </li>`)}
      </ul>
    </section>
  `;
}

export const topicStyles = css`
  .topics { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr)); gap: 12px; margin-top: 12px; align-items: start; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
  .topics > .card { border-left: 5px solid var(--c); display: grid; gap: 8px; min-width: 0; }
  .topics > .is-open { border-style: dashed; border-left-style: solid; }
  .head { display: flex; align-items: center; gap: 6px 10px; }
  .head .what { flex: 1; min-width: 0; }
  .head h3 { overflow-wrap: anywhere; }
  .name { font: inherit; font-weight: 600; color: inherit; width: 100%; max-width: 420px; padding: 6px 10px; border: 1px solid var(--free-line); border-radius: 6px; background: var(--page); }
  .name::placeholder { color: var(--muted); font-weight: 400; opacity: 1; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { display: flex; align-items: center; min-height: 30px; padding: 0 10px 0 0; border: 1px solid var(--line); border-radius: 6px; font-size: 0.8125rem; font-variant-numeric: tabular-nums; }
  .chip.new, .chip.missing { border-style: dashed; border-color: var(--warn); }
  .chip.missing { padding-left: 10px; }
  .chip:has(.out) { padding-right: 0; }
  .gaps ul { list-style: none; padding: 0; margin: 6px 0; display: grid; gap: 4px; }
  .gaps li { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 4px; }
  .gaps li > :last-child { padding-top: 4px; }
  .gaps summary { color: var(--warn); font-weight: 600; }
  .out { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; background: none; color: var(--muted); }
  .out svg { width: 10px; height: 10px; stroke: currentColor; stroke-width: 1.6; }
  progress { width: 100%; accent-color: var(--accent); }
  @media (pointer: coarse) {
    .out { width: 44px; }
    .name { min-height: 44px; }
  }
  @media (max-width: 699.98px) {
    .head { flex-wrap: wrap; }
    .head .what { flex-basis: 50%; }
    .head .status { order: 1; flex-basis: 100%; }
  }
`;
