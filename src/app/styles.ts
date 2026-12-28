// The styles that the parts of the screen share. The colours are in index.html, and those of the device test in device-test.html.

import { css } from 'lit';

export const shared = css`
  * { box-sizing: border-box; }
  h1, h2, h3, p, ul { margin: 0; padding: 0; }
  ul { list-style: none; }
  h2 { font-size: 1.05rem; }
  h3 { font-size: 1rem; }
  .hint { color: var(--muted); font-size: 0.875rem; }
  .error { color: var(--bad); overflow-wrap: anywhere; }
  .warning { color: var(--warn); overflow-wrap: anywhere; }
  .file { font-weight: 600; font-size: 0.875rem; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .status { font-size: 0.875rem; white-space: nowrap; color: var(--muted); }
  .status.transcribed { color: var(--good); font-weight: 600; }
  .status.notes, .status.new { color: var(--warn); font-weight: 600; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  button { font: inherit; padding: 7px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: inherit; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  button.outline { border-color: var(--accent); color: var(--accent); }
  button.quiet { background: none; border-color: transparent; color: var(--accent); padding: 3px 8px; font-size: 0.875rem; }
  button:disabled { opacity: 0.5; cursor: default; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  summary { cursor: pointer; color: var(--muted); font-size: 0.875rem; width: fit-content; }
  details ul { list-style: disc; font-size: 0.875rem; padding-left: 20px; overflow-wrap: anywhere; }
  .badge { display: inline-block; flex: none; min-width: 20px; padding: 0 5px; border-radius: 4px; background: var(--c); color: var(--on-topic); font-size: 0.8125rem; font-weight: 700; line-height: 20px; text-align: center; }
  .topic-0 { --c: var(--t0); } .topic-1 { --c: var(--t1); } .topic-2 { --c: var(--t2); }
  .topic-3 { --c: var(--t3); } .topic-4 { --c: var(--t4); } .topic-5 { --c: var(--t5); }
  .play { display: inline-grid; place-items: center; width: 30px; height: 28px; padding: 0; border-color: transparent; background: none; color: var(--accent); }
  .play svg { width: 12px; height: 12px; fill: currentColor; }
  @media (pointer: coarse) {
    button { min-height: 44px; }
    .play { width: 44px; height: 44px; }
  }
`;
