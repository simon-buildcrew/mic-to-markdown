// The recordings as a list by day, for a narrow screen: the same groups, topics and actions as the lanes.

import { css, html, nothing, type TemplateResult } from 'lit';
import { live } from 'lit/directives/live.js';
import { hasDate } from '../core/sessionGrouper';
import { blockLabel, dayHead, isFolded, makeButton } from './day-lanes';
import type { Day } from './lanes';
import type { RecordingView } from './model';
import type { Topic } from './overview';
import { playIcon } from './playback';
import { secondsOf, type Screen } from './screen';
import { plural, spanText, timeText } from './texts';
import { badge, shortStatus } from './topic-list';
import { isShort } from './topics';

/** Recordings that follow each other in one topic, in one suggested group, or in neither. */
interface Stretch {
  topic?: Topic;
  group?: RecordingView[];
  recordings: RecordingView[];
}

/** The stretches of a day by time. A press of the button by mistake does not split what is around it. */
export function stretchesOf(s: Pick<Screen, 'topicOf' | 'groups'>, day: Day<RecordingView>): Stretch[] {
  const groupOf = new Map(s.groups.flatMap((g) => g.map((r) => [r.key, g] as const)));
  const ownerOf = (r: RecordingView) => s.topicOf.get(r.key) ?? groupOf.get(r.key);
  const stretches: (Stretch & { owner: unknown })[] = [];
  day.recordings.forEach((r, i) => {
    const last = stretches[stretches.length - 1];
    const owner = ownerOf(r);
    const isBetween = !owner && isShort(r) && day.recordings.slice(i + 1).map(ownerOf).find((o) => o) === last?.owner;
    if (last && last.owner && (owner === last.owner || isBetween)) last.recordings.push(r);
    else stretches.push({ owner, topic: s.topicOf.get(r.key), group: groupOf.get(r.key), recordings: [r] });
  });
  return stretches.map(({ owner: _, ...stretch }) => stretch);
}

function row(s: Screen, r: RecordingView, stretch: Stretch): TemplateResult {
  const { startedAtMs, endedAtMs } = r.session;
  const locked = s.model.isLocked(r.key);
  const dated = hasDate(startedAtMs);
  const own = s.topicOf.get(r.key);
  const note = r.status === 'notes' ? 'Parts missing' : r.status !== 'pending' ? '' : own?.transcript ? 'Not in the file yet' : !own && isShort(r) ? `Under 10 s${stretch.topic ? ', not in this topic' : stretch.group ? ', left out' : ''}` : '';
  return html`<li data-key=${r.key} class="recording ${stretch.recordings.length > 1 && !own && isShort(r) ? 'aside' : ''}">
    <label>
      <input type="checkbox" aria-label=${blockLabel(r, own)} ?disabled=${locked} .checked=${live(s.selection.keys.has(r.key))} @change=${() => s.press(r.key)} />
      <span>
        <span class="when">${dated ? `${timeText(startedAtMs)} to ${timeText(endedAtMs)}` : 'No time'}</span> <span class="long">${spanText(secondsOf(r))}</span>
        ${note ? html`<small>${note}</small>` : nothing}
      </span>
    </label>
    ${playIcon(s, r.key, secondsOf(r), dated ? timeText(startedAtMs) : 'the recording without a date')}
  </li>`;
}

function stretchView(s: Screen, day: Day<RecordingView>, stretch: Stretch): TemplateResult {
  const { topic: t, group, recordings } = stretch;
  const rows = html`<ul>${recordings.map((r) => row(s, r, stretch))}</ul>`;
  if (t) {
    const status = shortStatus(s, t);
    return html`<div class="stretch topic topic-${t.n % 6}">
      <button class="open-topic" aria-expanded=${t.n === s.open} @click=${() => s.openIt(t.n === s.open ? undefined : t)}><b>${badge(t)} ${t.label}</b><small class=${status.tone}>${status.text}</small></button>
      ${rows}
    </div>`;
  }
  if (group) {
    const isStart = day.recordings.includes(group[0]!);
    return html`<div class="stretch group">
      ${isStart ? html`<div class="actions">${makeButton(s, group)}<span class="hint">${plural(group.length, 'recording')}, ${spanText(group.reduce((n, r) => n + secondsOf(r), 0))}</span></div>` : nothing}
      ${rows}
    </div>`;
  }
  return html`<div class="stretch">${rows}</div>`;
}

export function recordingList(s: Screen): TemplateResult {
  return html`<div class="list">
    ${s.days.map((day) => {
      const folded = isFolded(s, day);
      const stretches = folded ? [] : stretchesOf(s, day);
      return html`<section class="day" aria-labelledby=${`day-${day.id}`}>
        ${dayHead(s, day, folded)}
        ${folded ? html`<p class="hint">${plural(day.recordings.length, 'recording')}, each under 2 min</p>` : nothing}
        ${stretches.map((stretch, i) => {
          const before = stretches[i - 1]?.recordings;
          const sec = before ? (stretch.recordings[0]!.session.startedAtMs - Math.max(...before.map((r) => r.session.endedAtMs))) / 1000 : 0;
          return html`${day.dated && sec >= 60 ? html`<p class="pause">${spanText(sec)} break</p>` : nothing}${stretchView(s, day, stretch)}`;
        })}
      </section>`;
    })}
  </div>`;
}

export const listStyles = css`
  .list { display: grid; gap: 18px; }
  .list .day { display: grid; gap: 8px; }
  .list header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; }
  .list header .hint { flex: 1; }
  .stretch { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 4px 6px 4px 12px; min-width: 0; }
  .stretch.group { border: 1.5px dashed var(--free-line); }
  .stretch.topic { border-left: 5px solid var(--c); padding-left: 8px; }
  .stretch.group .actions { padding: 8px 0 4px; }
  .recording { display: flex; align-items: center; min-height: 46px; scroll-margin: 40px 0 calc(var(--bar-height, 0px) + 20px); font-variant-numeric: tabular-nums; }
  .recording + .recording { border-top: 1px solid var(--grid); }
  .recording label { display: flex; flex: 1; align-items: center; gap: 12px; min-width: 0; min-height: 46px; cursor: pointer; }
  .recording input { flex: none; width: 20px; height: 20px; margin: 0; accent-color: var(--accent); }
  .recording.aside .when, .recording.aside .long { color: var(--muted); }
  .when { margin-right: 8px; }
  .long { color: var(--muted); }
  .recording small { display: block; color: var(--muted); font-size: 0.8125rem; line-height: 1.2; }
  .open-topic { display: block; width: 100%; padding: 6px 4px; border: 0; background: none; text-align: left; }
  .open-topic b { font-weight: 600; }
  .open-topic small { display: block; color: var(--muted); font-size: 0.8125rem; overflow-wrap: anywhere; }
  .open-topic small.transcribed { color: var(--good); }
  .open-topic small.new, .open-topic small.notes { color: var(--warn); }
  .open-topic small.bad { color: var(--bad); }
  .pause { padding-left: 13px; margin-left: 9px; border-left: 2px dotted var(--free-line); color: var(--muted); font-size: 0.875rem; }
`;
