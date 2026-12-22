// Code that runs INSIDE the Muse page (passed to page.evaluate). Each function
// is sent over as text, so it must be self-contained: no imports, no outer
// variables. Kept apart from the driver so it can be tested on a saved page
// in a real browser without a Muse account (driverPage.test.ts).

/** What Muse has answered so far to the prompt `rawPrompt`: text, media, and
 *  whether the reply still looks unfinished. */
export const readReply = (rawPrompt: string) => {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const target = norm(rawPrompt);
  const snip = norm(rawPrompt.slice(0, 40));
  const ta = document.querySelector('textarea') as HTMLTextAreaElement | null;
  const allEls = Array.from(document.querySelectorAll('body *')) as HTMLElement[];

  const depthOf = (el: Element | null): number => {
    let d = 0;
    while (el && el.parentElement) { d++; el = el.parentElement; }
    return d;
  };
  const taAnc: Element[] = [];
  for (let n: Element | null = ta; n; n = n.parentElement) taAnc.push(n);
  // How deep this element shares an ancestor with the composer —
  // chat-column content scores high, side-panel content scores low.
  const lcaScore = (el: Element): number => {
    for (let n: Element | null = el; n; n = n.parentElement) {
      if (taAnc.includes(n)) return depthOf(n);
    }
    return 0;
  };
  const noMatchChild = (el: Element, test: (e: Element) => boolean) =>
    !Array.from(el.children).some(test);

  const exact = (el: Element) => norm((el as HTMLElement).innerText) === target;
  const starts = (el: Element) => norm((el as HTMLElement).innerText).startsWith(snip);
  const tailSnip = norm(rawPrompt.slice(-40));

  // Structural anchor: the newest user-message bubble (Tailwind
  // `group/msg` container) holding any part of the prompt — robust
  // even when long messages render collapsed/truncated.
  let bubble: Element | null = null;
  const groups = allEls.filter(
    (el) =>
      typeof el.className === 'string' &&
      el.className.includes('group/msg') &&
      !el.querySelector('textarea') // never the composer row
  );
  for (let i = groups.length - 1; i >= 0; i--) {
    const t = norm(groups[i].innerText);
    if (t.includes(snip) || t.includes(tailSnip) || t.includes(target)) {
      bubble = groups[i];
      break;
    }
  }

  if (!bubble) {
    let cands = allEls.filter((el) => exact(el) && noMatchChild(el, exact));
    if (cands.length === 0) {
      cands = allEls.filter((el) => starts(el) && noMatchChild(el, starts));
    }
    // Bubble not rendered yet (heavy attachments post slowly) — the
    // caller reads result.media.length, so EVERY field it touches
    // must exist or this early return 500s the whole request.
    if (cands.length === 0)
      return { reply: '', failed: false, media: [], mediaDbg: [], rcFound: false };

    const best = Math.max(...cands.map(lcaScore));
    const pool = cands
      .filter((c) => lcaScore(c) === best)
      .map((el) => ({ el, i: allEls.indexOf(el) }));
    // Newest user bubble: closest in length to the prompt (assistant
    // echoes are longer), ties go to the last in document order.
    pool.sort(
      (a, b) =>
        Math.abs(norm(a.el.innerText).length - target.length) -
          Math.abs(norm(b.el.innerText).length - target.length) || b.i - a.i
    );
    bubble = pool[0].el;
  }

  // Composer root = the subtree containing the textarea — everything
  // after it in the chat column is composer/side-panel chrome.
  const bubbleAnc: Element[] = [];
  for (let n: Element | null = bubble; n; n = n.parentElement) bubbleAnc.push(n);
  const lca = taAnc.find((a) => bubbleAnc.includes(a)) || null;
  let composerRoot: Element | null = ta;
  while (composerRoot && composerRoot.parentElement && composerRoot.parentElement !== lca) {
    composerRoot = composerRoot.parentElement;
  }

  // Assistant reply = the next group/msg container after our bubble.
  // Scope collection to it; without one, stay inside the chat column —
  // nodes sharing no ancestor with the composer are side panels
  // (history / activity lists) and must not leak into the reply.
  const replyContainer =
    groups.find(
      (el) =>
        el !== bubble &&
        (bubble!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    ) || null;
  const inScope = (el: Element): boolean =>
    replyContainer ? replyContainer.contains(el) : !!(lca && lca.contains(el));

  // The NEXT user turn after ours — user bubbles are the
  // right-aligned (ms-auto) group/msg containers. Anything after it
  // belongs to a later turn and must not leak into this reply
  // (batch runs: the next job's prompt/media must never attach to us).
  const isUserGroup = (el: Element) =>
    typeof el.className === 'string' &&
    el.className.includes('ms-auto') &&
    norm((el as HTMLElement).innerText).toLowerCase().startsWith('you:');
  const nextUserGroup =
    groups.find(
      (el) =>
        el !== bubble &&
        isUserGroup(el) &&
        (bubble!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    ) || null;
  const beforeNextUser = (el: Element): boolean =>
    !nextUserGroup ||
    (el.compareDocumentPosition(nextUserGroup) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  const STOP_WORDS = new Set([
    'invite', 'connected', 'message', 'today', 'chats', 'you', 'you:',
    'show in library', 'open chat and side chats', 'log in', 'sign up',
  ]);
  const SKIP_WORDS = new Set([
    'muse', 'copy', 'copied', 'share', 'regenerate', 'edit', 'retry',
    'like', 'dislike', 'read aloud', 'report', 'thanks',
    'delivered', 'seen', 'sent', 'just now',
    'no activity yet', 'activity',
    'assistant message:', 'user message:', 'assistant message', 'user message',
  ]);
  // Transient status lines shown while the assistant generates
  // ("Muse is working", "is working...", timestamps, ...).
  const TRANSIENT =
    /^((muse|assistant)\s+)?(is\s+)?(working|thinking|typing|generating|writing|searching|processing|responding|reasoning)/i;
  // Muse's own agent activity lines ("Listing files", "Reading file"...).
  const ACTIVITY =
    /^(listing|reading|writing|running|searching|opening|fetching|loading|analyzing|creating|updating|checking|building|installing|previewing|exporting|summarizing|structuring|animating|compiling|downloading|uploading|rendering|scanning|reviewing|auditing|editing|deleting|renaming|moving|copying|counting|measuring|calculating|estimating|gathering|preparing|waiting)\b/i;
  // Generic activity label: a bare "Xxx-ing <few words>" line with no
  // sentence punctuation — Muse's internal agent status lines.
  const GERUND_LINE = /^[a-z]+ing\b( [\w.:/\\-]+){0,4}[.…]{0,3}$/i;
  const TIME_RE = /^\d{1,2}:\d{2}\s?(am|pm)?$/i;

  // Collect text nodes in document order right after our bubble.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) textNodes.push(n as Text);

  let startIdx = -1;
  for (let i = 0; i < textNodes.length; i++) {
    if (bubble.contains(textNodes[i].parentElement)) startIdx = i;
  }

  // Muse renders streamed tokens as separate text nodes / inline
  // spans. Group them by block ancestor (p/li/heading…) — or by the
  // reply container's direct child when no block exists — and read
  // the group's innerText so real paragraph breaks survive instead
  // of shredding the reply into one word per line.
  const groupOf = (parent: Element): Element => {
    const block = parent.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th');
    if (block) return block;
    if (replyContainer && replyContainer.contains(parent)) {
      let a = parent;
      while (a.parentElement && a.parentElement !== replyContainer) a = a.parentElement;
      return a;
    }
    return parent;
  };

  const chunks: string[] = [];
  const seenCode = new Set<Element>();
  const seenGroup = new Set<Element>();
  let failed = false;
  for (let i = startIdx + 1; i < textNodes.length; i++) {
    const parent = textNodes[i].parentElement;
    if (!parent) continue;
    if (composerRoot && composerRoot.contains(parent)) break;
    if (nextUserGroup && nextUserGroup.contains(parent)) break;
    const peek = norm(textNodes[i].textContent);
    if (peek && peek.toLowerCase() === 'delivery not confirmed') {
      failed = true;
      continue;
    }
    // Code blocks: innerText of the whole pre/code element preserves
    // real newlines — emit it once as a fenced block instead of
    // letting it shred into one text node per inline span.
    const codeEl = parent.closest('pre, code') as HTMLElement | null;
    if (codeEl) {
      if (seenCode.has(codeEl) || !inScope(codeEl)) continue;
      seenCode.add(codeEl);
      const codeText = (codeEl.innerText || '').trim();
      if (codeText) chunks.push('```\n' + codeText + '\n```');
      continue;
    }
    // Out-of-column text (history/activity panels) — skip, never break.
    if (!inScope(parent)) continue;
    const key = groupOf(parent);
    if (seenGroup.has(key)) continue;
    seenGroup.add(key);
    chunks.push((key as HTMLElement).innerText ?? key.textContent ?? '');
  }

  const lines: string[] = [];
  let stop = false;
  let busy = false;
  for (const chunk of chunks) {
    if (stop) break;
    for (const rawLine of String(chunk).split('\n')) {
      const t = norm(rawLine);
      if (!t) continue;
      const low = t.toLowerCase();
      if (STOP_WORDS.has(low)) { stop = true; break; }
      // Generation still in progress — status lines ("Rendering…",
      // activity labels) are filtered from the reply but mark the
      // wait busy so settled text can't end a long render early.
      if (TRANSIENT.test(low) || ACTIVITY.test(low) || GERUND_LINE.test(low)) {
        busy = true;
        continue;
      }
      if (
        SKIP_WORDS.has(low) ||
        TIME_RE.test(low) ||
        !/[a-zA-ZÀ-ỹ0-9]/.test(t)
      ) {
        continue;
      }
      lines.push(t.replace(/^(assistant|user) message:\s*/i, ''));
      if (lines.length >= 200) { stop = true; break; }
    }
  }

  // Media attachments in the same post-bubble region: <video>,
  // <img>, <source>, downloadable <a>, and hatch data-* attributes.
  // blob: URLs are kept — the driver resolves them after the reply
  // (they're only fetchable inside this page). Skips chrome
  // (icons/emoji/avatars); the region is only the assistant reply.
  const media: { src: string; name?: string; kind?: string; durationSec?: number }[] = [];
  const mediaDbg: any[] = [];
  const preMedia: Set<string> | undefined = (window as any).__musePreMedia;
  const pushUrl = (u?: string | null, name?: string, kind?: string, duration?: number) => {
    const s = (u || '').trim();
    if (!/^(https?:|blob:)/i.test(s)) return;
    if (/emoji|avatar|sprite|favicon|logo-|profile|icon-\d|\.svg(\?|$)/i.test(s)) return;
    if (preMedia?.has(s)) return; // existed before this prompt — not ours
    let item = media.find((m) => m.src === s);
    if (!item) {
      item = name ? { src: s, name } : { src: s };
      media.push(item);
    }
    if (kind) item.kind = kind;
    if (duration && Number.isFinite(duration) && duration > 0) {
      item.durationSec = Math.round(duration * 10) / 10;
    }
  };
  const videoLengthOf = (el: Element): number | undefined =>
    (el instanceof HTMLVideoElement ? el : el.querySelector('video'))?.duration;
  const fileNameOf = (el: Element): string | undefined => {
    const label = (el.closest('[aria-label]')?.getAttribute('aria-label')) || '';
    return label.match(/[\w.-]+\.(mp4|webm|mov|png|jpe?g|webp|gif|mp3|wav)/i)?.[0];
  };
  // Only elements inside a real attachment card count. Muse marks
  // generated media with hatch data-* attrs / test ids / filenames;
  // decorative <video>/<img> (the animated side-panel avatar, logo,
  // message avatars) have none of these markers.
  const ATTACHMENT =
    '[data-testid^="hatch-chat-attachment"], [data-hatch-video-wrapper], [data-hatch-image-wrapper], [data-hatch-audio-wrapper], [data-hatch-video-src], [data-hatch-image-src], [data-hatch-audio-src]';
  const isMediaAttachment = (el: Element): boolean =>
    !!el.closest(ATTACHMENT) ||
    !!fileNameOf(el) ||
    (el instanceof HTMLAnchorElement &&
      (el.hasAttribute('download') ||
        /\.(mp4|webm|mov|mkv|m3u8|png|jpe?g|webp|gif|mp3|wav|zip)(\?|#|$)/i.test(el.href)));
  const inReplyRegion = (el: Element): boolean => {
    if (!(bubble!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    if (composerRoot && composerRoot.contains(el)) return false;
    if (!beforeNextUser(el)) return false;
    // Attachments WE sent (e.g. a bridge frame) render inside the
    // right-aligned user group — never count them as reply media.
    if (el.closest('[class*="ms-auto"]')) return false;
    // With a reply text container present, media must sit at/after it;
    // anything between our bubble and the reply is user-side chrome.
    if (
      replyContainer &&
      !replyContainer.contains(el) &&
      !(replyContainer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) return false;
    // Media lives in the same chat column as the reply but outside
    // the reply's group/msg text node (attachment cards are siblings,
    // not descendants, of the text group) — scope by the column, then
    // let the attachment-marker gate reject chrome like the avatar.
    return !!(lca && lca.contains(el));
  };
  const mediaEls = document.querySelectorAll(
    'video, source, img, a[href], [data-hatch-video-src], [data-hatch-image-src], [data-hatch-audio-src]'
  );
  // Debug: ALL candidate media elements (even out-of-scope) so we can
  // see why something like the side-panel avatar leaked in.
  for (const el of Array.from(mediaEls)) {
    const name = fileNameOf(el);
    const attrSrc =
      el.getAttribute('data-hatch-video-src') ||
      el.getAttribute('data-hatch-image-src') ||
      el.getAttribute('data-hatch-audio-src');
    const src =
      attrSrc ||
      (el instanceof HTMLVideoElement ? el.src || el.currentSrc : null) ||
      (el instanceof HTMLSourceElement ? el.src : null) ||
      (el instanceof HTMLImageElement ? el.currentSrc || el.src : null) ||
      ((el as HTMLAnchorElement).href || null);
    if (src && mediaDbg.length < 20) {
      const pos = bubble!.compareDocumentPosition(el);
      mediaDbg.push({
        src: src.slice(0, 40),
        name,
        idx: allEls.indexOf(el as HTMLElement),
        pos,
        dur: el instanceof HTMLVideoElement ? Math.round(el.duration || 0) : undefined,
        att: isMediaAttachment(el),
        inRegion: inReplyRegion(el),
        inRc: !!replyContainer?.contains(el),
        inLca: !!lca?.contains(el),
        cls: String(el.className).slice(0, 36),
      });
    }
    if (!inReplyRegion(el) || !isMediaAttachment(el)) continue;
    // A <video> with no duration is still rendering/loading.
    if (el instanceof HTMLVideoElement && !(el.duration > 0)) busy = true;
    if (attrSrc) {
      const isVideo = el.hasAttribute('data-hatch-video-src');
      const kind = isVideo ? 'video' : el.hasAttribute('data-hatch-image-src') ? 'image' : 'audio';
      pushUrl(attrSrc, name, kind, isVideo ? videoLengthOf(el) : undefined);
      continue;
    }
    if (el instanceof HTMLVideoElement) { pushUrl(el.src || el.currentSrc, name, 'video', el.duration); }
    else if (el instanceof HTMLSourceElement) {
      const parent = el.parentElement;
      pushUrl(el.src, name, parent instanceof HTMLVideoElement ? 'video' : undefined, parent instanceof HTMLVideoElement ? parent.duration : undefined);
    }
    else if (el instanceof HTMLImageElement) {
      if (el.closest('[data-hatch-video-wrapper]')) continue; // poster frame — video src already collected
      if (el.naturalWidth > 0 && el.naturalWidth < 48) continue;
      const src = el.currentSrc || el.src;
      pushUrl(src, name, 'image');
      // The card's <img> is a 498px preview; Muse's presentation data
      // declares the full render (1600px) that its viewer loads.
      const card = el.closest('[data-testid="hatch-chat-attachment-presentation-image"]');
      const item = media.find((m) => m.src === src.trim());
      if (card && item) {
        const key = Object.keys(card).find((k) => k.startsWith('__reactFiber'));
        let fiber = key ? (card as any)[key] : null;
        let pres: any = null;
        for (let i = 0; fiber && i < 12 && !pres; i++, fiber = fiber.return) {
          if (fiber.memoizedProps?.presentation?.kind === 'image') pres = fiber.memoizedProps.presentation;
        }
        const index = Array.from(card.querySelectorAll('img')).indexOf(el);
        const decl = pres?.data?.images?.[index];
        if (pres?.presentationId && decl?.width > el.naturalWidth) {
          (item as any).full = { card: pres.presentationId, index, width: decl.width, height: decl.height };
          if (!item.name && decl.path) item.name = String(decl.path).split('/').pop();
        }
      }
    } else {
      const a = el as HTMLAnchorElement;
      if (a.hasAttribute('download') || /\.(mp4|webm|mov|mkv|m3u8|png|jpe?g|webp|gif|mp3|wav|zip)(\?|#|$)/i.test(a.href)) {
        pushUrl(a.href, name);
      }
    }
  }
  // Voice replies are an audio card with a play button and no media
  // element: the file's name, type and size live in the card's React
  // props, and the bytes only reach the page (as a blob:) once Play
  // is pressed. Record the card by its presentation id; the driver
  // plays it and saves the blob after the reply settles.
  for (const card of Array.from(document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-audio"]'))) {
    if (!inReplyRegion(card)) continue;
    const key = Object.keys(card).find((k) => k.startsWith('__reactFiber'));
    let fiber = key ? (card as any)[key] : null;
    let presentation: any = null;
    for (let i = 0; fiber && i < 12 && !presentation; i++, fiber = fiber.return) {
      if (fiber.memoizedProps?.presentation?.kind === 'audio') presentation = fiber.memoizedProps.presentation;
    }
    const audio = presentation?.data?.audio;
    if (!presentation?.presentationId || !audio) continue;
    if (audio.missing) { busy = true; continue; }
    const src = `muse-audio:${presentation.presentationId}`;
    if (preMedia?.has(src) || media.some((m) => m.src === src)) continue;
    const file = String(audio.path || '').split('/').pop() || 'voice.mp3';
    media.push({ src, name: file, kind: 'audio' });
  }

  // Newer Muse chats draw a finished video as a card with a poster and a
  // length badge: no <video> source exists until the card is clicked. Record
  // it by its thread-media id; the driver opens it once the reply settles.
  for (const card of Array.from(document.querySelectorAll('[data-hatch-video-wrapper="true"]'))) {
    if (!inReplyRegion(card) || card.closest('[data-slot="skeleton"]')) continue;
    if (card.hasAttribute('data-hatch-video-src') || card.querySelector('[data-hatch-video-src]')) continue;
    const loaded = card.querySelector('video');
    if (loaded && /^(https?:|blob:)/i.test(loaded.currentSrc || loaded.src || '')) continue;
    const id = card.getAttribute('data-hatch-thread-media');
    if (!id) continue;
    const src = `muse-video:${id}`;
    if (preMedia?.has(src) || media.some((m) => m.src === src)) continue;
    const badge = Array.from(card.querySelectorAll('span'))
      .map((el) => (el.textContent || '').trim())
      .map((t) => t.match(/^(?:(\d+):)?(\d+):(\d{2})$/))
      .find(Boolean);
    const seconds = badge ? Number(badge[1] || 0) * 3600 + Number(badge[2]) * 60 + Number(badge[3]) : 0;
    media.push({ src, name: fileNameOf(card) || 'video.mp4', kind: 'video', ...(seconds > 0 ? { durationSec: seconds } : {}) });
  }

  // Spinners / progress bars inside the reply region also mean the
  // generation is still running even when no status text matched.
  // An image card still showing its skeleton is counted apart: Muse
  // leaves a card whose generation died server-side as a skeleton
  // forever (it stays one after a reload — no data ever arrives), so
  // it must not hold the wait the way a real spinner does.
  let pendingCards = 0;
  for (const el of Array.from(document.querySelectorAll(
    '[role="progressbar"], [aria-busy="true"], .animate-spin, .animate-pulse'
  ))) {
    if (!inReplyRegion(el)) continue;
    if (el.closest('[data-slot="skeleton"]') && el.closest('[data-testid="hatch-chat-attachment-presentation-image"]')) pendingCards++;
    else busy = true;
  }
  return {
    reply: lines.join('\n'),
    failed,
    busy,
    pendingCards,
    media,
    mediaDbg,
    rcFound: !!replyContainer,
    lcaCls: lca ? String((lca as HTMLElement).className).slice(0, 60) : 'none',
    bubCls: String((bubble as HTMLElement).className).slice(0, 60),
    bubTxt: norm((bubble as HTMLElement).innerText).slice(0, 50),
    idxB: allEls.indexOf(bubble as HTMLElement),
    groupsIdx: groups.slice(0, 6).map((g) => ({
      idx: allEls.indexOf(g),
      txt: norm((g as HTMLElement).innerText).slice(0, 24),
    })),
  };
};

/** Open a click-to-load video card and return the source it mounts. */
export const openVideoCard = async (id: string, waitMs: number) => {
  const card = document.querySelector<HTMLElement>(
    `[data-hatch-video-wrapper][data-hatch-thread-media="${CSS.escape(id)}"]`
  );
  if (!card) return null;
  const srcOf = (v: HTMLVideoElement) => v.currentSrc || v.src || '';
  const before = new Set(Array.from(document.querySelectorAll('video')).map(srcOf).filter(Boolean));
  card.click();
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 250));
    const video = Array.from(document.querySelectorAll('video')).find(
      (v) => /^(blob:|https?:)/i.test(srcOf(v)) && !before.has(srcOf(v))
    );
    if (!video) continue;
    video.muted = true;
    video.pause();
    return {
      src: srcOf(video),
      durationSec: video.duration > 0 && Number.isFinite(video.duration) ? Math.round(video.duration * 10) / 10 : null,
    };
  }
  return null;
};
