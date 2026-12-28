// The buttons that play a recording, and the line that says what is playing.

import { html, nothing, svg, type TemplateResult } from 'lit';
import type { Stretch } from './player';
import type { Screen } from './screen';
import { clockText, recordingText, spanText } from './texts';

const TRIANGLE = html`<svg viewBox="0 0 12 12" aria-hidden="true">${svg`<path d="M2 0.5 11.5 6 2 11.5z" />`}</svg>`;

/** A small button. `what` tells screen readers which recording it plays. */
export function playIcon(s: Screen, key: string, durationSec: number, what: string): TemplateResult {
  const from = s.player.nextSec(key, durationSec);
  const label = `Play ${what}${from ? ` from ${clockText(from)}` : ''}`;
  return html`<button class="play" aria-label=${label} title=${label} @click=${() => s.play(key)}>${TRIANGLE}</button>`;
}

/** Plays a stretch of a recording. */
export const playStretch = (s: Screen, key: string, stretch: Stretch, what: string): TemplateResult =>
  html`<button class="play" aria-label=${`Play ${what}`} title=${`Play ${what}`} @click=${() => s.play(key, stretch)}>${TRIANGLE}</button>`;

/** The button for the one selected recording. */
export function playButton(s: Screen, key: string, durationSec: number): TemplateResult {
  const from = s.player.nextSec(key, durationSec);
  return html`<button @click=${() => s.play(key)}>${from ? `Play from ${clockText(from)}` : `Play ${spanText(Math.min(10, durationSec))}`}</button>`;
}

/** What is playing, with a button that stops it, or why a recording cannot be played. */
export function playing(s: Screen): TemplateResult | typeof nothing {
  const { playing: now, error } = s.player;
  if (error) return html`<div class="actions"><p class="error" role="alert">${error.text}</p><button class="quiet" @click=${() => s.player.stop()}>Close</button></div>`;
  const session = now && s.recording(now.key)?.session;
  if (!session) return nothing;
  return html`<div class="actions hint"><span>Playing ${recordingText(session.startedAtMs)}, ${clockText(now.fromSec)} to ${clockText(now.toSec)}</span><button class="quiet" @click=${() => s.player.stop()}>Stop</button></div>`;
}
