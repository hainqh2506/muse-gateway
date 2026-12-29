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
      return { reply: '', failed: false, waiting: false, media: [], mediaDbg: [], rcFound: false };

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
  // Dấu hiệu yếu hơn `busy`: Muse nói bằng chữ là đang làm.
  let waiting = false;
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

  // Câu cuối là câu hỏi hoặc lời từ chối thì Muse đang đợi mình, không phải đang làm.
  const closing = lines.slice(-3);
  waiting =
    closing.some((line) =>
      /đang (được )?(tạo|dựng|render|xử lý|ghép|kết xuất|hoàn thiện)|sẽ (gửi|hiển thị|xuất hiện)|khi (nào )?(xong|hoàn tất)|\b(generating|rendering|in progress|will appear|when it.s ready)\b/i.test(line)
    ) &&
    !closing.some((line) => /\?\s*$|không thể|không được phép|\b(can.t|cannot|unable|won.t)\b/i.test(line));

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
    // Video không mang dấu "file đính kèm" thì bỏ qua hẳn, kể cả làm dấu hiệu:
    // Muse luôn hiện một video trang trí 5 giây trong câu trả lời, cả khi thẻ
    // kết quả thật đã nằm cạnh nó lẫn khi chỉ trả lời bằng chữ.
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
  // Khung chờ của thẻ video (có khi không mang lớp nhấp nháy nào), và nút dừng
  // thay cho nút gửi trong ô soạn tin: Muse còn đang làm.
  for (const card of Array.from(document.querySelectorAll('[data-hatch-video-wrapper]'))) {
    if (card.closest('[data-slot="skeleton"]') && inReplyRegion(card)) busy = true;
  }
  if (
    Array.from(composerRoot?.querySelectorAll('button[aria-label]') ?? []).some((button) =>
      /^(stop|dừng)\b/i.test(button.getAttribute('aria-label') || '')
    )
  ) {
    busy = true;
  }
  return {
    reply: lines.join('\n'),
    failed,
    busy,
    waiting,
    pendingCards,
    // Đếm cả trang, như bản chẩn đoán: khung chờ của lượt bị kẹt không nằm trong thẻ nào.
    skeletons: document.querySelectorAll('[data-slot="skeleton"]').length,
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

/** Nguồn của các video đang có trên trang nhưng KHÔNG thuộc thẻ `id`
 *  (ảnh động đại diện, video cũ) — không bao giờ là kết quả của thẻ đó. */
export const otherVideoSources = (id: string) => {
  const card = document.querySelector(`[data-hatch-video-wrapper][data-hatch-thread-media="${CSS.escape(id)}"]`);
  return Array.from(document.querySelectorAll('video'))
    .filter((v) => !card?.contains(v))
    .map((v) => v.currentSrc || v.src || '')
    .filter(Boolean);
};

/** Thẻ video `id` đang thế nào sau khi bấm: đã có nguồn chưa, có đang tải
 *  không, cú bấm có tác dụng gì không. `skip` là các nguồn đã biết là sai. */
export const videoCardState = (id: string, skip: string[], expectedSec: number | null) => {
  const card = document.querySelector<HTMLElement>(
    `[data-hatch-video-wrapper][data-hatch-thread-media="${CSS.escape(id)}"]`
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"], dialog[open]');
  const srcOf = (v: HTMLVideoElement) => v.currentSrc || v.src || '';
  const usable = (src: string) => /^(blob:|https?:)/i.test(src) && !skip.includes(src);
  const secondsOf = (v: HTMLVideoElement) =>
    v.duration > 0 && Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null;
  const near = (v: HTMLVideoElement) => !!card?.contains(v) || !!dialog?.contains(v);
  const videos = Array.from(document.querySelectorAll('video'));
  // Trong thẻ, rồi trong khung xem, rồi video mới mọc ở chỗ khác. Loại ảnh động
  // đại diện (nhỏ) và video có độ dài khác hẳn số giây ghi trên thẻ.
  const candidates = [
    ...videos.filter((v) => card?.contains(v)),
    ...videos.filter((v) => dialog?.contains(v) && !card?.contains(v)),
    ...videos.filter((v) => !near(v) && !(v.offsetWidth > 0 && v.offsetWidth < 120)),
  ].filter((v) => {
    const seconds = secondsOf(v);
    // Không loại video báo lỗi: bản Chromium thiếu bộ giải mã H.264 vẫn tải được bytes.
    return usable(srcOf(v)) && !(expectedSec && seconds && Math.abs(seconds - expectedSec) > 2);
  });
  const found = candidates[0];
  if (found) {
    found.muted = true;
    found.pause();
  }
  const attr = card?.getAttribute('data-hatch-video-src') || card?.querySelector('[data-hatch-video-src]')?.getAttribute('data-hatch-video-src') || '';
  const download = (window as any).__museDownload as string | undefined;
  const src = download && usable(download) ? download : found ? srcOf(found) : usable(attr) ? attr : null;
  const spinning = [card, dialog].some((el) => !!el?.querySelector('[role="progressbar"], [aria-busy="true"], .animate-spin'));
  const pending = videos.some((v) => near(v) && !v.error && v.networkState === HTMLMediaElement.NETWORK_LOADING);
  return {
    found: !!card,
    src,
    durationSec: found && src === srcOf(found) ? secondsOf(found) : null,
    loading: spinning || pending || card?.getAttribute('aria-busy') === 'true',
    reacted: !!dialog || videos.some((v) => near(v)),
    dialog: !!dialog,
  };
};

/** Bấm vào thẻ theo một trong các cách; false khi không có gì để bấm. */
export const clickVideoCard = (id: string, way: 'card' | 'play' | 'download') => {
  const card = document.querySelector<HTMLElement>(
    `[data-hatch-video-wrapper][data-hatch-thread-media="${CSS.escape(id)}"]`
  );
  if (!card) return false;
  if (way === 'card') {
    card.click();
    return true;
  }
  const dialog = document.querySelector('[role="dialog"], dialog[open]');
  // Nút của thẻ có khi nằm cạnh khung video chứ không nằm trong.
  const shell = card.closest('[data-testid^="hatch-chat-attachment"]') ?? card;
  const buttons = [dialog, shell].flatMap((el) =>
    el ? Array.from(el.querySelectorAll<HTMLElement>('button, [role="button"], a[href]')) : []
  );
  const label = (el: HTMLElement) =>
    `${el.getAttribute('aria-label') || ''} ${el.title || ''} ${el.textContent || ''}`.toLowerCase();
  const isDownload = (el: HTMLElement) => el.hasAttribute('download') || /download|tải (về|xuống)|save|lưu/.test(label(el));
  let target: HTMLElement | undefined;
  if (way === 'play') {
    target =
      buttons.find((el) => /play|phát|xem/.test(label(el)) && !isDownload(el)) ??
      buttons.find((el) => !(el instanceof HTMLAnchorElement) && !label(el).trim() && card.contains(el));
  } else {
    target = buttons.find(isDownload);
    if (target instanceof HTMLAnchorElement && /^(blob:|https?:)/i.test(target.href)) {
      (window as any).__museDownload = target.href;
      return true;
    }
    if (target) {
      // Nút tải về thường tạo một thẻ <a download> rồi tự bấm: chặn lại, lấy địa chỉ.
      const w = window as any;
      if (!w.__museDownloadHook) {
        w.__museDownloadHook = true;
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
          if (this.hasAttribute('download') || this.href.startsWith('blob:')) w.__museDownload = this.href;
          else click.call(this);
        };
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (url: string) => {
          if (url !== w.__museDownload) revoke(url);
        };
      }
    }
  }
  if (!target) return false;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  }
  target.click();
  return true;
};

/** Tải một địa chỉ ngay trong trang, theo từng khúc để biết còn chạy hay đứng. */
export const startPageFetch = (url: string) => {
  const stop = new AbortController();
  const job: any = { state: 'loading', got: 0, mime: '', error: '', bytes: null, stop: () => stop.abort() };
  (window as any).__museFetch?.stop();
  (window as any).__museFetch = job;
  void (async () => {
    const res = await fetch(url, { signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    job.mime = (res.headers.get('content-type') || '').split(';')[0];
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      job.got += value.length;
      if (job.got > 512 * 1024 * 1024) throw new Error('too large');
    }
    const bytes = new Uint8Array(job.got);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    job.bytes = bytes;
    job.state = job.got ? 'done' : 'error';
  })().catch((e) => {
    job.state = 'error';
    job.error = String(e?.name || 'Error');
  });
};

export const pageFetchProgress = () => {
  const job = (window as any).__museFetch;
  return job ? { state: job.state as string, got: job.got as number, mime: job.mime as string, error: job.error as string } : null;
};

export const readPageFetch = (from: number, size: number) => {
  const part: Uint8Array = (window as any).__museFetch.bytes.subarray(from, from + size);
  let text = '';
  for (let i = 0; i < part.length; i += 0x8000) text += String.fromCharCode(...part.subarray(i, i + 0x8000));
  return btoa(text);
};

export const endPageFetch = () => {
  (window as any).__museFetch?.stop();
  (window as any).__museFetch = null;
};

/**
 * Trạng thái phần media của trang để tìm nguyên nhân khi lấy video hỏng. Chỉ
 * giữ cấu trúc: chữ thay bằng độ dài, địa chỉ thay bằng loại, tên file và mã bị bỏ.
 */
export const mediaDiagnostics = () => {
  const kindOf = (src: string) =>
    !src ? 'none' : /^blob:/i.test(src) ? 'blob' : /^data:/i.test(src) ? 'data' : /^https?:/i.test(src) ? 'http' : 'other';
  const UI_LABEL = /^(play|pause|stop|download|close|open|share|mute|unmute|expand|fullscreen|more|copy|retry|phát|tạm dừng|dừng|tải về|tải xuống|đóng|mở|chia sẻ|thêm)$/i;
  const SAFE_NAMES = new Set(['class', 'role', 'type', 'hidden', 'disabled', 'controls', 'preload', 'muted', 'loop', 'autoplay', 'playsinline', 'tabindex', 'download']);
  const SAFE_VALUE = /^(true|false|\d{1,4}|)$/;
  const clean = (node: Node, depth: number): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const length = (node.textContent || '').trim().length;
      return length ? `[chữ:${length}]` : '';
    }
    if (!(node instanceof Element)) return '';
    const tag = node.tagName.toLowerCase();
    if (['script', 'style', 'path', 'textarea', 'input'].includes(tag)) return `<${tag}/>`;
    const attrs = Array.from(node.attributes).map(({ name, value }) => {
      if (/^(src|href|poster|currentsrc|srcset)$/.test(name) || /-src$/.test(name)) return `${name}="${kindOf(value)}"`;
      if (name === 'aria-label' || name === 'title') return `${name}="${UI_LABEL.test(value.trim()) ? value.trim() : `[chữ:${value.length}]`}"`;
      if (name === 'download') return 'download';
      // Địa chỉ ảnh nền có khi nằm ngay trong tên lớp.
      if (name === 'class') return `class="${value.replace(/\S*(url\(|https?:|@\S+\.)\S*/gi, '[bỏ]').slice(0, 200)}"`;
      if (SAFE_NAMES.has(name)) return `${name}="${value.slice(0, 40)}"`;
      if (/^data-(testid|slot|state|status)$/.test(name) && /^[a-z][a-z-]{0,59}$/i.test(value)) return `${name}="${value}"`;
      if (/^(data|aria)-/.test(name)) return SAFE_VALUE.test(value) ? `${name}="${value}"` : `${name}="[${value.length}]"`;
      return name;
    });
    const inner = depth > 14 ? '…' : Array.from(node.childNodes).map((child) => clean(child, depth + 1)).join('');
    return `<${[tag, ...attrs].join(' ')}>${inner}</${tag}>`;
  };
  const cards = Array.from(document.querySelectorAll('[data-hatch-video-wrapper], [data-testid^="hatch-chat-attachment"]'));
  const dialog = document.querySelector('[role="dialog"], dialog[open]');
  return {
    page: location.pathname.replace(/\/thread\/(?!new\b).*/, '/thread/[mã]').slice(0, 40),
    visibility: document.visibilityState,
    videos: Array.from(document.querySelectorAll('video')).slice(0, 20).map((v) => ({
      src: kindOf(v.currentSrc || v.src || ''),
      readyState: v.readyState,
      networkState: v.networkState,
      error: v.error ? v.error.code : null,
      durationSec: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null,
      width: v.offsetWidth,
      height: v.offsetHeight,
      inCard: cards.some((card) => card.contains(v)),
      inDialog: !!dialog?.contains(v),
    })),
    signs: {
      spinners: document.querySelectorAll('[role="progressbar"], .animate-spin').length,
      busy: document.querySelectorAll('[aria-busy="true"]').length,
      skeletons: document.querySelectorAll('[data-slot="skeleton"]').length,
      dialog: !!dialog,
    },
    cards: cards
      .filter((card) => !cards.some((other) => other !== card && other.contains(card)))
      .slice(-4)
      .map((card) => clean(card.parentElement ?? card, 0).slice(0, 20_000)),
    dialogHtml: dialog ? clean(dialog, 0).slice(0, 20_000) : null,
  };
};
