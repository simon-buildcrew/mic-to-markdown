/** What to show for a caught value. ffmpeg.wasm, for one, rejects with a string instead of an Error. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e));
