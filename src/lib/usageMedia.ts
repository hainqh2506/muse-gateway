// Media counts for the usage log. Muse bills nothing in tokens, and a
// chars/4 estimate says nothing about images or videos, so each request also
// records what went in (reference images) and what came out.

import { mediaKindOf, type MediaInfo } from './mediaResult';

export interface MediaUsage {
  /** Reference images attached to the prompt. */
  imagesIn?: number;
  imagesOut?: number;
  videosOut?: number;
  /** Total length of the videos delivered, in seconds. */
  videoSec?: number;
  audioOut?: number;
}

export const MEDIA_USAGE_KEYS = ['imagesIn', 'imagesOut', 'videosOut', 'videoSec', 'audioOut'] as const;

/** Only non-zero fields, so text-only entries stay as small as before. */
export function mediaUsage(
  imagesIn: number,
  result?: { media?: string[]; mediaInfo?: MediaInfo[] } | null,
): MediaUsage {
  const items: { kind: string; duration_sec: number | null }[] =
    result?.mediaInfo?.length
      ? result.mediaInfo
      : (result?.media ?? []).map((url) => ({ kind: mediaKindOf(url), duration_sec: null }));
  const out: Required<MediaUsage> = { imagesIn, imagesOut: 0, videosOut: 0, videoSec: 0, audioOut: 0 };
  for (const m of items) {
    if (m.kind === 'image') out.imagesOut++;
    else if (m.kind === 'video') {
      out.videosOut++;
      out.videoSec += m.duration_sec && m.duration_sec > 0 ? m.duration_sec : 0;
    } else if (m.kind === 'audio') out.audioOut++;
  }
  out.videoSec = Math.round(out.videoSec);
  const trimmed: MediaUsage = {};
  for (const k of MEDIA_USAGE_KEYS) if (out[k] > 0) trimmed[k] = out[k];
  return trimmed;
}

/** Sum the media fields of many usage entries. */
export function sumMediaUsage(entries: MediaUsage[]): Required<MediaUsage> {
  const sum: Required<MediaUsage> = { imagesIn: 0, imagesOut: 0, videosOut: 0, videoSec: 0, audioOut: 0 };
  for (const e of entries) for (const k of MEDIA_USAGE_KEYS) sum[k] += e[k] || 0;
  return sum;
}
