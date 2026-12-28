// The bar at the bottom of the screen: what can be done with the selected recordings, or the topic that is open.

import { css, html, nothing, type TemplateResult } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { live } from 'lit/directives/live.js';
import { lengthText } from '../core/markdown';
import { overlappingFiles, spanOf } from '../core/sessionGrouper';
import type { Topic } from './overview';
import { playButton, playing } from './playback';
import { secondsOf, type Screen } from './screen';
import { keptText, plural, STATUS } from './texts';
import { badge, gapsView, jobView, overlapView, topicCard, whenText } from './topic-list';

/** More targets than this go into a list to choose from. */
const TARGETS_SHOWN = 3;

function leftOut(s: Screen): TemplateResult | typeof nothing {
  const { short, inTopic } = s.leftOut;
  if (!short.length && !inTopic.length) return nothing;
  const line = (keys: string[], why: string) =>
    keys.length ? html`<span>${keys.length} ${why} left out <button class="quiet" aria-label=${`Include the ${keys.length} ${why}`} @click=${() => s.include(keys)}>Include</button></span>` : nothing;
  return html`<div class="actions hint">${line(short, 'under 10 s')} ${line(inTopic, 'already in a topic')}</div>`;
}

const targetName = (t: Topic) => `${t.letter} ${t.label}${t.transcript ? ', at the end of its file' : ''}`;

function addTo(s: Screen): TemplateResult | typeof nothing {
  const targets = s.targets;
  const refusing = s.refusing.map((t) => t.letter);
  const why = refusing.length
    ? html`<p class="hint">Topic ${refusing.join(', ')} cannot take ${s.selection.keys.size === 1 ? 'this recording' : 'these recordings'}, because the file already lists another recording with the same file name.</p>`
    : nothing;
  if (targets.length === 0) return why;
  const near = targets.slice(0, TARGETS_SHOWN);
  const rest = targets.slice(TARGETS_SHOWN);
  const addToChosen = (e: Event) => {
    const select = (e.target as HTMLElement).previousElementSibling as HTMLSelectElement;
    const topic = rest.find((t) => String(t.n) === select.value);
    if (topic) s.addTo(topic);
  };
  return html`<div class="actions" role="group" aria-label="Add to a topic">
    <span class="hint">Add to</span>
    ${near.map((t) => html`<button class="target" aria-label=${`Add to ${targetName(t)}`} @click=${() => s.addTo(t)}>${badge(t)} <span>${t.label}</span>${t.transcript ? html`<small>end of file</small>` : nothing}</button>`)}
    ${rest.length
      ? html`<select aria-label="Another topic">
            ${rest.map((t) => html`<option value=${t.n}>${targetName(t)}</option>`)}
          </select>
          <button @click=${addToChosen}>Add</button>`
      : nothing}
  </div>
  ${why}`;
}

function selection(s: Screen): TemplateResult {
  const { model } = s;
  const selected = s.selected;
  const one = selected.length === 1 ? selected[0] : undefined;
  const again = one && one.status !== 'pending';
  const spans = selected.map((r) => spanOf(r.session));
  const transcribed = selected.filter((r) => r.status !== 'pending');
  const topic = one && s.topicOf.get(one.key);
  const job = s.selectionJob;
  const extending = again ? undefined : s.extending;
  const kept = one && model.keptParts(one.key);
  return html`
    <div class="head">
      <div class="what">
        <h3>${plural(selected.length, 'recording')}, ${lengthText(spans.reduce((n, r) => n + r.durationSec, 0))}</h3>
        <p class="hint">${whenText(spans)}${topic ? `, in topic ${topic.letter} ${topic.label}` : ''}</p>
        ${again ? html`<p class="hint">${STATUS[one.status]}${one.outputFile ? html`: <span class="file">${one.outputFile}</span>` : nothing}</p>` : nothing}
      </div>
      ${one ? playButton(s, one.key, secondsOf(one)) : nothing}
      <button class="quiet" @click=${() => s.clear()}>Clear</button>
    </div>
    ${leftOut(s)}
    ${overlapView(selected.flatMap((r) => overlappingFiles(r.session)))}
    ${one
      ? html`<details>
          <summary>${plural(one.session.files.length, 'file')}</summary>
          <ul>
            ${one.session.files.map((f) => html`<li>${f.name} (${lengthText(f.durationSec)}, ${(f.sizeBytes / 1e6).toFixed(1)} MB)</li>`)}
          </ul>
        </details>`
      : nothing}
    ${gapsView(s, topic?.transcript?.gaps.filter((g) => g.recording === one!.key) ?? [], true)}
    ${transcribed.length && !one
      ? html`<p class="warning">${transcribed.length === 1 ? 'One of them is transcribed already. Another topic sends it' : `${transcribed.length} of them are transcribed already. Another topic sends them`} to Google again, and the earlier transcript stays as it is.</p>`
      : nothing}
    ${job ? jobView(s, ...job) : nothing}
    ${kept?.finished ? html`<p class="hint">${keptText(kept)}</p>` : nothing}
    ${job?.[1].state === 'exists'
      ? nothing
      : html`<div class="actions main">
          ${again || extending
            ? nothing
            : html`<label>Name <input id="name" class="name" maxlength="80" autocomplete="off" enterkeyhint="done" placeholder="Optional" .value=${live(s.name)} @input=${(e: Event) => (s.name = (e.target as HTMLInputElement).value)} /></label>`}
          <button class="primary" ?disabled=${!s.canTranscribeSelection} @click=${() => s.transcribeSelection()}>${again ? 'Transcribe again' : extending ? `Transcribe into topic ${extending.letter}` : 'Transcribe'}</button>
          ${again ? nothing : html`<button @click=${() => s.make(selected.map((r) => r.key), s.name)}>Keep as a topic</button>`}
          ${s.inDrafts.length ? html`<button @click=${() => s.takeOut(s.inDrafts)}>Take out of the topic</button>` : nothing}
        </div>`}
    ${addTo(s)}
  `;
}

export function selectionBar(s: Screen): TemplateResult {
  const topic = s.openTopic;
  const content = s.selection.keys.size ? selection(s) : topic ? keyed(topic.n, topicCard(s, topic, true)) : nothing;
  const sound = playing(s);
  const label = s.selection.keys.size ? 'Selection' : topic ? `Topic ${topic.letter}` : 'Playback';
  const isEmpty = content === nothing && sound === nothing;
  return html`<section id="bar" class="bar-bottom" aria-label=${label} tabindex="-1" ?hidden=${isEmpty}>${isEmpty ? nothing : html`<div class="inner">${sound} ${content}</div>`}</section>`;
}

export const barStyles = css`
  .bar-bottom { position: fixed; inset: auto 0 0; z-index: 10; max-height: 62vh; overflow-y: auto; background: var(--card); border-top: 1px solid var(--line); box-shadow: var(--shadow); }
  .bar-bottom[hidden] { display: none; }
  .bar-bottom:focus-visible { outline-offset: -2px; }
  .bar-bottom .inner { max-width: 1480px; margin: 0 auto; padding: 12px 20px; display: grid; gap: 8px; }
  .bar-bottom label { display: flex; align-items: center; gap: 8px; font-size: 0.875rem; }
  .bar-bottom .main .name { width: 260px; }
  .bar-bottom progress { max-width: 420px; }
  .target { display: inline-flex; align-items: center; gap: 7px; max-width: 100%; padding: 5px 11px 5px 7px; font-size: 0.875rem; }
  .target span:nth-child(2) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
  .target small { color: var(--muted); white-space: nowrap; }
  select { font: inherit; font-size: 0.875rem; color: inherit; max-width: 260px; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); }
  @media (pointer: coarse) { select { min-height: 44px; } }
  @media (max-width: 699.98px) {
    .bar-bottom .inner { padding: 10px 16px 14px; }
    .bar-bottom .main label { width: 100%; }
    .bar-bottom .main .name { flex: 1; width: 0; max-width: none; }
    .bar-bottom .main > button { flex: 1 1 auto; }
  }
`;
