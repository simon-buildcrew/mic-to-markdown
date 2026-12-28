import { describe, expect, it } from 'vitest';
import { DeviceLog, describeError } from '../../src/app/deviceLog';

function storage(): Pick<Storage, 'getItem' | 'setItem'> {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
}
const now = () => new Date(2026, 11, 28, 17, 5, 9);

describe('DeviceLog', () => {
  it('goes on after the page was ended, below the line of the action that was running', () => {
    const kept = storage();
    const first = new DeviceLog(kept, now);
    void first.step('compress part 1', () => new Promise(() => {}));
    const second = new DeviceLog(kept, now);
    second.add('page opened');
    expect(second.text.split('\n')).toEqual(['17:05:09 compress part 1 ...', '17:05:09 page opened']);
  });

  it('logs the result of an action and how long it took', async () => {
    const log = new DeviceLog(storage(), now);
    expect(await log.step('read', async () => 5, (n) => `${n} bytes`)).toBe(5);
    expect(log.text).toBe('17:05:09 read ...\n17:05:09 read: ok, 0 ms, 5 bytes');
  });

  it('keeps the name and the message of an error, and passes the error on', async () => {
    const log = new DeviceLog(storage(), now);
    const failure = new DOMException('no permission', 'NotReadableError');
    await expect(log.step('read', () => Promise.reject(failure))).rejects.toBe(failure);
    expect(log.text).toContain('read: FAILED after 0 ms, NotReadableError: no permission');
    expect(describeError('a string from ffmpeg')).toBe('a string from ffmpeg');
  });

  it('keeps the last 400 lines, and the head above them', () => {
    const log = new DeviceLog(storage(), now);
    log.head = ['Pixel 9'];
    for (let i = 0; i < 500; i++) log.add(`line ${i}`);
    const lines = log.text.split('\n');
    expect([lines.length, lines[0], lines[2], lines.at(-1)]).toEqual([402, 'Pixel 9', '17:05:09 line 100', '17:05:09 line 499']);
    log.clear();
    expect(log.text).toBe('Pixel 9\n');
  });

  it('works when the browser stores nothing', () => {
    const fail = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    const log = new DeviceLog({ getItem: fail, setItem: fail }, now);
    log.add('still here');
    expect(log.text).toContain('still here');
  });
});
