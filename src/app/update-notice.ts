// The line above the app that offers a new version.

import { css, html, LitElement, nothing } from 'lit';
import { updates } from './updates';

export class UpdateNotice extends LitElement {
  private onChange = () => this.requestUpdate();

  override connectedCallback() {
    super.connectedCallback();
    updates.addEventListener('change', this.onChange);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    updates.removeEventListener('change', this.onChange);
  }

  override render() {
    // The empty status element stays in the page, because screen readers announce only changes inside one.
    return html`<div role="status">${updates.ready ? this.notice() : nothing}</div>`;
  }

  private notice() {
    const { jobRunning, unsavedTranscript } = updates;
    return html`
      <div class="notice">
        <p>
          A new version is ready.
          ${jobRunning
            ? 'You can load it when the transcription is finished.'
            : unsavedTranscript
              ? 'Download the finished transcript below first: reloading discards it.'
              : nothing}
        </p>
        <button ?disabled=${jobRunning} @click=${() => updates.apply()}>Reload</button>
      </div>
    `;
  }

  static override styles = css`
    :host { display: block; position: sticky; top: 0; z-index: 1; }
    .notice { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 4px 16px; padding: 8px 16px; background: var(--card); border-bottom: 1px solid var(--line); }
    p { margin: 0; }
    button { font: inherit; padding: 7px 14px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  `;
}

customElements.define('update-notice', UpdateNotice);
