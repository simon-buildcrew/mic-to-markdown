// The days as lanes on one clock, newest on top. Recordings are blocks as wide as they were long, breaks are empty
// space, and frames show which recordings probably belong together.

import { css, html, LitElement, nothing, type TemplateResult } from 'lit';
import { hasDate, overlappingFiles } from '../core/sessionGrouper';
import { axis, canFold, clockOf, layoutDay, layoutUndated, stackRows, type Axis, type Block, type Day } from './lanes';
import type { RecordingView } from './model';
import type { Topic } from './overview';
import { secondsOf, type Screen } from './screen';
import { shared } from './styles';
import { dayText, plural, spanText, STATUS, timeText } from './texts';
import { badge, shortStatus, whenText } from './topic-list';
import { isShort } from './topics';

const BLOCK_PX = 32;
const ROW_PX = BLOCK_PX + 7;
const SHORT_BLOCK_PX = 18;
const RAIL_PX = 45;
/** A pointer that moved less is a click. */
const DRAG_PX = 6;
/** A finger may miss a block by this much. */
const TOUCH_REACH_PX = 20;
/** Breaks from half an hour on are written into the empty space. */
const BREAK_SHOWN_SEC = 1800;

const pen = document.createElement('canvas').getContext('2d')!;
function textWidth(text: string, font: string): number {
  pen.font = `${font} system-ui, sans-serif`;
  return pen.measureText(text).width;
}

/** What a screen reader says of a recording, and the tip of the mouse shows. */
export function blockLabel(r: RecordingView, topic: Topic | undefined): string {
  const { startedAtMs, endedAtMs } = r.session;
  const when = hasDate(startedAtMs) ? `${dayText(startedAtMs)}, ${timeText(startedAtMs)} to ${timeText(endedAtMs)}` : 'Without a date';
  const overlap = overlappingFiles(r.session).length ? ', its files overlap in time' : '';
  return `${when}, ${spanText(secondsOf(r))}, ${topic ? `topic ${topic.letter} ${topic.label}, ` : ''}${STATUS[r.status].toLowerCase()}${overlap}`;
}

/** The head of a day, beside its lane or above its list. */
export function dayHead(s: Screen, day: Day<RecordingView>, folded: boolean): TemplateResult {
  const { recordings } = day;
  const name = day.dated ? dayText(recordings[0]!.session.startedAtMs) : 'Without a date';
  return html`<header>
    <h3 id=${`day-${day.id}`}>${name}</h3>
    ${folded ? nothing : html`<p class="hint">${plural(recordings.length, 'recording')}, ${spanText(recordings.reduce((n, r) => n + secondsOf(r), 0))}</p>`}
    <div>
      ${folded
        ? html`<button class="quiet" aria-label=${`Show all ${recordings.length} recordings, ${name}`} @click=${() => s.fold(day, false)}>Show all ${recordings.length}</button>`
        : html`<button class="quiet" aria-label=${`${s.isDaySelected(day) ? 'Clear day' : 'Select day'}, ${name}`} @click=${() => s.toggleDay(day)}>${s.isDaySelected(day) ? 'Clear day' : 'Select day'}</button>`}
      ${!folded && isFoldable(s, day) ? html`<button class="quiet" aria-label=${`Hide the recordings, ${name}`} @click=${() => s.fold(day, true)}>Hide</button>` : nothing}
    </div>
  </header>`;
}

/** A topic must stay in sight, so its day is not folded. */
const isFoldable = (s: Screen, day: Day<RecordingView>) => canFold(day) && !day.recordings.some((r) => s.topicOf.has(r.key));
export const isFolded = (s: Screen, day: Day<RecordingView>) => isFoldable(s, day) && !s.unfolded.has(day.id);

/** The button that accepts a suggested group. */
export function makeButton(s: Screen, group: RecordingView[]): TemplateResult {
  const spans = group.map((r) => ({ startedAtMs: r.session.startedAtMs, durationSec: secondsOf(r) }));
  return html`<button class="outline make" aria-label=${`Make a topic of ${plural(group.length, 'recording')}, ${whenText(spans)}`} @click=${() => s.make(group.map((r) => r.key))}>Make a topic</button>`;
}

interface Drag {
  pointer: number;
  track: HTMLElement;
  day: Day<RecordingView>;
  fromX: number;
  x: number;
  y: number;
  moved: boolean;
  shift: boolean;
  reach: number;
}

export class DayLanes extends LitElement {
  static override properties = { screen: { attribute: false }, version: { attribute: false }, width: { state: true } };
  declare screen: Screen;
  declare version: number;
  /** Of a lane, in pixels; 0 until it was measured. */
  declare width: number;

  /** The blocks as they were drawn last, by the day's id. */
  private blocks = new Map<string, (Block & { y: number; h: number })[]>();
  /** The recording that Tab reaches in each day, by the day's id. */
  private readonly tabStop = new Map<string, string>();
  private drag?: Drag;
  private readonly observer = new ResizeObserver(() => this.measure());

  constructor() {
    super();
    this.width = 0;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.observer.disconnect();
    this.endDrag();
  }

  protected override firstUpdated() {
    this.observer.observe(this.renderRoot.querySelector('.hours')!);
    this.measure();
  }

  private measure() {
    this.width = this.renderRoot.querySelector('.hours')?.clientWidth ?? 0;
  }

  block(key: string | undefined): HTMLElement | undefined {
    return [...this.renderRoot.querySelectorAll<HTMLElement>('.block')].find((b) => b.dataset.key === key);
  }

  override render() {
    const s = this.screen;
    const hours = axis(s.recordings);
    const hourPx = this.width / (hours.to - hours.from);
    const step = hourPx < 34 ? 3 : 1;
    const marks = Array.from({ length: hours.to - hours.from + 1 }, (_, i) => i).filter((i) => i % step === 0);
    return html`
      <p class="sr" id="keys">Space selects. The arrow keys move, with Shift they extend the selection. P plays ten seconds. Enter goes on to the name.</p>
      <div class="row axis" aria-hidden="true">
        <div></div>
        <div class="hours">${marks.map((i) => html`<span style=${`left:${i * hourPx}px`}>${String(hours.from + i).padStart(2, '0')}</span>`)}</div>
      </div>
      ${this.width
        ? s.days.map((day) => {
            const folded = isFolded(s, day);
            const { content, height } = folded ? this.foldedLane(day, hours) : this.lane(day, hours);
            return html`<section class="row day" aria-labelledby=${`day-${day.id}`}>
              ${dayHead(s, day, folded)}
              <div
                class="track ${day.dated ? '' : 'undated'}"
                style=${`min-height:${height}px`}
                role="group"
                aria-labelledby=${`day-${day.id}`}
                @pointerdown=${(e: PointerEvent) => this.onDown(e, day)}
                @click=${this.onClick}
                @keydown=${(e: KeyboardEvent) => this.onKey(e, day)}
              >
                ${day.dated ? marks.slice(1, -1).map((i) => html`<i class="line" style=${`left:${i * hourPx}px`}></i>`) : nothing} ${content}
                <div class="brush" hidden><span></span></div>
              </div>
            </section>`;
          })
        : nothing}
    `;
  }

  private foldedLane(day: Day<RecordingView>, { from, to }: Axis): { content: TemplateResult; height: number } {
    this.blocks.set(day.id, []);
    const hourPx = this.width / (to - from);
    const ticks = day.dated ? day.recordings.map((r) => html`<i class="length" style=${`top:16px;height:16px;left:${(clockOf(r) - from) * hourPx}px;width:${Math.max(1.5, (secondsOf(r) / 3600) * hourPx)}px`}></i>`) : nothing;
    return { content: html`<p class="note" style="left:8px;top:15px">${plural(day.recordings.length, 'recording')}, each under 2 min</p>${ticks}`, height: 48 };
  }

  private lane(day: Day<RecordingView>, hours: Axis): { content: TemplateResult; height: number } {
    const s = this.screen;
    const { width: W } = this;
    const hourPx = W / (hours.to - hours.from);
    const laid = day.dated ? layoutDay(day.recordings, hours, W) : layoutUndated(day.recordings, W - 8).map((b) => ({ ...b, x: b.x + 8 }));
    const recordings = new Map(day.recordings.map((r) => [r.key, r]));
    const of = (b: Block) => recordings.get(b.key)!;

    // The start times stand above the blocks, in two lines where they are close, and are left out where they are closer.
    const ends = [-9, -9];
    const times = laid.flatMap((b) => {
      const r = of(b);
      const text = day.dated ? timeText(r.session.startedAtMs) : spanText(secondsOf(r));
      const w = textWidth(text, '11px') * 1.1 + 2;
      const x = Math.min(b.x, W - w - 2);
      const line = !day.dated && b.row > 0 ? -1 : ends.findIndex((end) => end + 5 <= x);
      if (line < 0) return [];
      ends[line] = x + w;
      return [{ text, x, line }];
    });
    const top = (times.some((t) => t.line === 1) ? 30 : 18) + 5;
    const rows = Math.max(...laid.map((b) => b.row)) + 1;
    const blocks = laid.map((b) => {
      const h = isShort(of(b)) ? SHORT_BLOCK_PX : BLOCK_PX;
      return { ...b, h, y: top + b.row * ROW_PX + BLOCK_PX - h };
    });
    this.blocks.set(day.id, blocks);
    const stripTop = top + rows * ROW_PX - (ROW_PX - BLOCK_PX) + 4;
    const railTop = stripTop + 9;

    const breaks =
      day.dated && rows === 1
        ? blocks.slice(1).flatMap((b, i) => {
            const a = blocks[i]!;
            const sec = (of(b).session.startedAtMs - of(a).session.endedAtMs) / 1000;
            const room = b.x - a.x - a.w;
            const text = spanText(sec);
            return sec >= BREAK_SHOWN_SEC && room > textWidth(text, '12px') + 24 ? [html`<div class="break" style=${`left:${a.x + a.w}px;width:${room}px;top:${top + BLOCK_PX / 2 - 8}px`}><b>${text}</b></div>`] : [];
          })
        : [];

    // Under the blocks: a bracket for each topic of the day, and the button of each suggested group.
    const spanOf = (keys: Set<string>) => {
      const mine = blocks.filter((b) => keys.has(b.key));
      return mine.length ? { x0: Math.min(...mine.map((b) => b.x)), x1: Math.max(...mine.map((b) => b.x + b.w)) } : undefined;
    };
    const topics = s.topics.flatMap((t) => {
      const span = spanOf(new Set(t.recordings.filter((r) => s.topicOf.get(r.key) === t).map((r) => r.key)));
      if (!span) return [];
      const status = shortStatus(s, t);
      const w = Math.min(W, Math.ceil(Math.max(textWidth(t.label, '600 13px') + 30, textWidth(status.text, '12px')) + 16));
      return [{ ...span, w, topic: t, status }];
    });
    const groups = s.groups.flatMap((group) => {
      const span = spanOf(new Set(group.map((r) => r.key)));
      // A group that goes on after midnight has its button on the day it starts.
      const isStart = recordings.has(group[0]!.key);
      const text = `${plural(group.length, 'recording')}, ${spanText(group.reduce((n, r) => n + secondsOf(r), 0))}`;
      return span ? [{ x0: Math.max(1, span.x0 - 5), x1: Math.min(W - 1, span.x1 + 5), w: isStart ? 112 + textWidth(text, '12px') : 0, group, text, isStart }] : [];
    });
    const rails = [...topics, ...groups].sort((a, b) => a.x0 - b.x0).map((r) => ({ ...r, labelX: Math.max(0, Math.min(r.x0, W - r.w)) }));
    const railRows = stackRows(rails.map((r) => ({ x: Math.min(r.x0, r.labelX), w: Math.max(r.x1, r.labelX + r.w) - Math.min(r.x0, r.labelX) })), 8);
    const tab = this.tabStop.get(day.id);
    const tabStop = tab !== undefined && recordings.has(tab) ? tab : blocks[0]!.key;

    const content = html`
      ${groups.map((g) => html`<div class="frame" style=${`left:${g.x0}px;width:${g.x1 - g.x0}px;top:${top - 5}px;height:${railTop - top + 5}px`}></div>`)}
      ${times.map((t) => html`<span class="time" style=${`left:${t.x}px;top:${top - 18 - t.line * 12}px`}>${t.text}</span>`)} ${breaks}
      ${blocks.map((b) => {
        const r = of(b);
        const t = s.topicOf.get(b.key);
        const selected = s.selection.keys.has(b.key);
        const label = blockLabel(r, t);
        const classes = ['block', t ? `topic topic-${t.n % 6}` : '', r.status === 'pending' ? '' : 'full', selected ? 'selected' : '', t && t.n === s.open ? 'open' : '', s.player.playing?.key === b.key ? 'playing' : ''].join(' ');
        return html`<button
          class=${classes}
          data-key=${b.key}
          aria-pressed=${selected}
          aria-describedby="keys"
          aria-label=${label}
          title=${label}
          tabindex=${b.key === tabStop ? 0 : -1}
          style=${`left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`}
          >${overlappingFiles(r.session).length ? '!' : t && !isShort(r) ? t.letter : ''}</button
        >`;
      })}
      ${day.dated
        ? blocks.map((b) => html`<i class="length" style=${`top:${stripTop}px;left:${Math.min((clockOf(of(b)) - hours.from) * hourPx, W - 1.5)}px;width:${Math.max(1.5, Math.min((secondsOf(of(b)) / 3600) * hourPx, W - b.x))}px`}></i>`)
        : rows === 1 && W - (blocks[blocks.length - 1]!.x + 60) > 420
          ? html`<p class="note" style=${`left:${blocks[blocks.length - 1]!.x + 60}px;top:${top + 7}px`}>The microphone’s clock was not set. Shown in the order of recording.</p>`
          : nothing}
      ${rails.map((r, i) => {
        const y = railTop + railRows[i]! * RAIL_PX;
        if ('group' in r) return r.isStart ? html`<div class="accept" style=${`left:${r.labelX}px;top:${y + 5}px`}>${makeButton(s, r.group)}<span>${r.text}</span></div>` : nothing;
        const { topic: t, status } = r;
        return html`<div class="bracket topic-${t.n % 6}" style=${`left:${r.x0}px;width:${r.x1 - r.x0}px;top:${y}px`}></div>
          <button class="label topic-${t.n % 6}" aria-expanded=${t.n === s.open} style=${`left:${r.labelX}px;width:${r.w}px;top:${y + 6}px`} @click=${() => s.openIt(t.n === s.open ? undefined : t)}>
            <b>${badge(t)} ${t.label}</b><small class=${status.tone}>${status.text}</small>
          </button>`;
      })}
    `;
    const height = railRows.length ? railTop + (Math.max(...railRows) + 1) * RAIL_PX : stripTop + 9;
    return { content, height };
  }

  // The pointer: a click takes the nearest block, a drag all blocks it touches. A vertical swipe scrolls the page.

  private onDown(e: PointerEvent, day: Day<RecordingView>) {
    const track = e.currentTarget as HTMLElement;
    if (e.button || !e.isPrimary || (e.target as HTMLElement).closest('button:not(.block)')) return;
    const box = track.getBoundingClientRect();
    const x = e.clientX - box.left;
    this.endDrag();
    this.drag = { pointer: e.pointerId, track, day, fromX: x, x, y: e.clientY - box.top, moved: false, shift: e.shiftKey, reach: e.pointerType === 'mouse' ? DRAG_PX : TOUCH_REACH_PX };
    window.addEventListener('pointermove', this.onMove);
    window.addEventListener('pointerup', this.onUp);
    window.addEventListener('pointercancel', this.endDrag);
  }

  private touched({ day, fromX, x }: Drag): string[] {
    const [a, b] = [Math.min(fromX, x), Math.max(fromX, x)];
    return (this.blocks.get(day.id) ?? []).filter((k) => k.x < b && k.x + k.w > a).map((k) => k.key);
  }

  private onMove = (e: PointerEvent) => {
    const { drag } = this;
    if (!drag || e.pointerId !== drag.pointer) return;
    drag.x = Math.max(0, Math.min(this.width, e.clientX - drag.track.getBoundingClientRect().left));
    if (!drag.moved) {
      if (Math.abs(drag.x - drag.fromX) < DRAG_PX || !this.blocks.get(drag.day.id)?.length) return;
      drag.moved = true;
    }
    const brush = drag.track.querySelector<HTMLElement>('.brush')!;
    const left = Math.min(drag.fromX, drag.x);
    brush.hidden = false;
    brush.style.left = `${left}px`;
    brush.style.width = `${Math.abs(drag.x - drag.fromX)}px`;
    brush.classList.toggle('at-end', left > this.width - 130);
    brush.firstElementChild!.textContent = plural(this.touched(drag).length, 'recording');
  };

  private onUp = (e: PointerEvent) => {
    const { drag } = this;
    if (!drag || e.pointerId !== drag.pointer) return;
    this.endDrag();
    if (drag.moved) return this.screen.collect(this.touched(drag));
    const far = (b: Block & { y: number; h: number }) => Math.hypot(Math.max(b.x - drag.x, 0, drag.x - b.x - b.w), Math.max(b.y - drag.y, 0, drag.y - b.y - b.h));
    const nearest = (this.blocks.get(drag.day.id) ?? []).reduce<(Block & { y: number; h: number }) | undefined>((a, b) => (a && far(a) <= far(b) ? a : b), undefined);
    if (nearest && far(nearest) <= drag.reach) this.press(nearest.key, drag.day, drag.shift);
  };

  private endDrag = () => {
    const brush = this.drag?.track.querySelector<HTMLElement>('.brush');
    if (brush) brush.hidden = true;
    this.drag = undefined;
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
    window.removeEventListener('pointercancel', this.endDrag);
  };

  private press(key: string, day: Day<RecordingView>, shift = false) {
    this.tabStop.set(day.id, key);
    this.screen.press(key, shift);
  }

  /** Screen readers press a block without a pointer or a key. */
  private onClick = (e: MouseEvent) => {
    const key = (e.target as HTMLElement).closest<HTMLElement>('.block')?.dataset.key;
    if (key !== undefined && e.detail === 0) this.screen.press(key);
  };

  private onKey(e: KeyboardEvent, day: Day<RecordingView>) {
    const s = this.screen;
    const key = (e.target as HTMLElement).closest<HTMLElement>('.block')?.dataset.key;
    if (key === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    const row = day.recordings;
    const i = row.findIndex((r) => r.key === key);
    const lanes = s.days.filter((d) => !isFolded(s, d));
    const lane = lanes.indexOf(day);
    let to: { day: Day<RecordingView>; recording: RecordingView } | undefined;
    const inRow = (n: number) => (row[n] ? { day, recording: row[n] } : undefined);
    switch (e.key) {
      case ' ':
        e.preventDefault();
        return this.press(key, day);
      case 'Enter':
        e.preventDefault();
        if (!s.selection.keys.has(key)) this.press(key, day);
        if (s.selection.keys.has(key)) s.focusBar('name');
        return;
      case 'p':
      case 'P':
        return s.play(key);
      case 'ArrowRight':
        to = inRow(i + 1);
        break;
      case 'ArrowLeft':
        to = inRow(i - 1);
        break;
      case 'Home':
        to = inRow(0);
        break;
      case 'End':
        to = inRow(row.length - 1);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        const next = lanes[lane + (e.key === 'ArrowDown' ? 1 : -1)];
        const at = clockOf(row[i]!);
        if (next) to = { day: next, recording: next.recordings.reduce((a, b) => (Math.abs(clockOf(b) - at) < Math.abs(clockOf(a) - at) ? b : a)) };
        break;
      }
      default:
        return;
    }
    e.preventDefault();
    if (!to) return;
    this.tabStop.set(to.day.id, to.recording.key);
    this.block(to.recording.key)?.focus();
    if (e.shiftKey) s.extend(key, to.recording.key);
    this.requestUpdate();
  }

  static override styles = [
    shared,
    css`
      :host { display: block; }
      .row { display: grid; grid-template-columns: 156px minmax(0, 1fr); }
      .axis { position: sticky; top: 0; z-index: 5; background: var(--page); border-bottom: 1px solid var(--line); }
      .hours { position: relative; height: 24px; font-size: 0.75rem; color: var(--muted); font-variant-numeric: tabular-nums; }
      .hours span { position: absolute; top: 4px; line-height: 16px; transform: translateX(-50%); }
      .hours span:first-child { transform: none; }
      .hours span:last-child { transform: translateX(-100%); }
      .day { border-bottom: 1px solid var(--line); }
      header { padding: 7px 8px 5px 0; }
      header h3 { font-size: 0.9375rem; line-height: 20px; }
      header .hint { font-size: 0.75rem; line-height: 16px; }
      header button.quiet { padding: 0 8px 0 0; font-size: 0.75rem; line-height: 20px; min-height: 0; }
      .track { position: relative; background: var(--card); overflow: hidden; cursor: crosshair; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
      .track.undated { background: repeating-linear-gradient(135deg, var(--card) 0 8px, var(--page) 8px 16px); }
      .track > * { position: absolute; }
      .line { top: 0; bottom: 0; width: 1px; background: var(--grid); }
      .time { font-size: 0.6875rem; line-height: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; pointer-events: none; }
      .break { font-size: 0.75rem; line-height: 16px; color: var(--muted); text-align: center; white-space: nowrap; pointer-events: none; }
      .break b { position: relative; font-weight: 400; background: var(--card); padding: 0 5px; }
      .break::before { content: ''; position: absolute; left: 7px; right: 7px; top: 8px; border-top: 1px dashed var(--line); }
      .note { font-size: 0.8125rem; line-height: 18px; color: var(--muted); white-space: nowrap; pointer-events: none; }
      .length { height: 4px; border-radius: 1px; background: var(--ink); opacity: 0.7; pointer-events: none; }
      .block { min-height: 0; padding: 0; border: 1.5px solid var(--free-line); border-radius: 4px; background: var(--free); font-size: 0.6875rem; font-weight: 700; line-height: 1; touch-action: pan-y; scroll-margin: 40px 0 calc(var(--bar-height, 0px) + 60px); }
      .block.full { background: var(--free-line); color: var(--card); }
      .block.topic { border-color: var(--c); background: color-mix(in srgb, var(--c) 18%, var(--card)); }
      .block.topic.full { background: var(--c); color: var(--on-topic); }
      .block.open { box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--c); z-index: 1; }
      .block.selected { border-color: var(--accent); box-shadow: 0 0 0 1.5px var(--accent); z-index: 2; }
      .block.selected:not(.topic) { background: color-mix(in srgb, var(--accent) 26%, var(--card)); color: var(--ink); }
      .block.playing { outline: 2px dotted var(--ink); outline-offset: 2px; }
      .block:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; z-index: 3; }
      .frame { border: 1.5px dashed var(--free-line); border-radius: 7px; pointer-events: none; }
      .accept { display: flex; align-items: center; gap: 8px; font-size: 0.75rem; color: var(--muted); white-space: nowrap; pointer-events: none; }
      .accept button { min-height: 0; padding: 3px 10px; font-size: 0.8125rem; line-height: 20px; pointer-events: auto; }
      .bracket { height: 5px; border: 2px solid var(--c); border-top: 0; border-radius: 0 0 3px 3px; pointer-events: none; }
      .label { min-height: 0; padding: 1px 6px 1px 2px; border: 0; border-radius: 4px; background: none; text-align: left; font-size: 0.8125rem; line-height: 16px; white-space: nowrap; overflow: hidden; }
      .label:hover, .label[aria-expanded='true'] { background: color-mix(in srgb, var(--c) 16%, transparent); }
      .label:focus-visible { outline-offset: -2px; }
      .label b, .label small { display: block; overflow: hidden; text-overflow: ellipsis; }
      .label b { font-weight: 600; }
      .label small { font-size: 0.75rem; color: var(--muted); }
      .label small.transcribed { color: var(--good); }
      .label small.new, .label small.notes { color: var(--warn); }
      .label small.bad { color: var(--bad); }
      .label .badge { min-width: 16px; padding: 0 3px; margin-right: 3px; border-radius: 3px; font-size: 0.6875rem; line-height: 16px; }
      .brush { top: 0; bottom: 0; z-index: 4; border: solid var(--accent); border-width: 0 1.5px; background: color-mix(in srgb, var(--accent) 14%, transparent); pointer-events: none; }
      .brush[hidden] { display: none; }
      .brush span { position: absolute; left: 4px; bottom: 4px; padding: 1px 7px; border-radius: 5px; background: var(--ink); color: var(--page); font-size: 0.75rem; white-space: nowrap; }
      .brush.at-end span { left: auto; right: 4px; }
    `,
  ];
}

customElements.define('day-lanes', DayLanes);
