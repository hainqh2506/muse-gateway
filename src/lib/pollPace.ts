/** Time between two reads of the Muse page. Each read walks the whole DOM, on
 *  every open lane, for as long as a render takes — so once a media render has
 *  gone quiet, look every 2s instead of every 0.4s. Text keeps the fast pace
 *  (it is streamed to the caller), and any change brings it back. */
export function pollDelayMs(wantsMedia: boolean, elapsedMs: number, sinceChangeMs: number): number {
  return wantsMedia && elapsedMs > 20000 && sinceChangeMs > 8000 ? 2000 : 400;
}
