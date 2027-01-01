import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Avatar } from "./Avatar";
import { ChevronIcon } from "./Icons";
import { ranges } from "../lib/inChatSearch";
import { readersOf } from "../lib/reads";
import { dayHeader } from "../lib/time";
import { buildRows, ROW_WINDOW, windowStart, type Row, type WindowStart } from "../lib/timeline";
import type { Message } from "../lib/types";
import { setUi, ui, useUi } from "../lib/ui";
import { MessageRow, NoticeRow, type RowContext } from "./MessageRow";
import { readerList, type Reader } from "./ReadMark";
import { Spinner } from "./kit";

const NO_READERS: Reader[] = [];

interface Day {
  id: string;
  label: string;
  rows: Row[];
}

export interface Older {
  state: "idle" | "loading" | "end" | "error";
  load: () => void;
}

export const Timeline = memo(function Timeline({
  messages,
  loading,
  failed,
  older,
  reads,
  ctx,
  search,
  unreadFrom,
  jumpToUnread = false,
  onCaughtUp,
}: {
  messages: Message[];
  /** The first page is still loading (nothing cached yet). */
  loading: boolean;
  /** Loading failed; the error strip above says so. */
  failed: boolean;
  older: Older;
  reads: Record<string, string>;
  ctx: RowContext;
  search: { query: string; hits: string[]; index: number } | null;
  /** The first message that was unread when the chat opened: LINE draws its
   *  unread mark above it and opens the chat there (`lq1/x.java`). */
  unreadFrom?: string | null;
  /** Scroll to the divider once (persisted reopen). False when marked mid-visit. */
  jumpToUnread?: boolean;
  /** Discord-style: user scrolled to the bottom after opening with unread_from. */
  onCaughtUp?: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const focusId = useUi((s) => s.focusMessageId);
  const rows = useMemo(() => buildRows(messages, ctx.name), [messages, ctx.name]);
  // Each day starts with its date chip in the stream. One sticky copy lives
  // inside the scroller at `top-2` (same content box as the stream chips) and
  // stays there — in-flow chips that enter that band are hidden so two pills
  // never stack or drift sideways from the scrollbar.
  const hitSet = useMemo(() => new Set(search?.hits ?? []), [search?.hits]);
  const currentHit = search && search.hits.length ? search.hits[search.index] : null;
  // Only the newest rows are drawn when a chat opens; scrolling up draws more.
  // The first drawn row is kept by id, so new and older messages don't move it.
  const [from, setFrom] = useState<WindowStart | null>(null);
  const start = windowStart(rows, from, [focusId, currentHit, jumpToUnread ? unreadFrom : null]);
  const startId = rows[start]?.message.id;
  if (rows.length && startId !== from?.id) setFrom({ id: startId, time: rows[start].message.createdTime });
  const days = useMemo(() => {
    const groups: Day[] = [];
    for (const r of rows.slice(start)) {
      if (r.dayStart || !groups.length) {
        groups.push({ id: r.message.id, label: dayHeader(r.message.createdTime), rows: [r] });
      } else {
        groups[groups.length - 1]!.rows.push(r);
      }
    }
    return groups;
  }, [rows, start]);
  // #9: place read marks once per render, not once per row.
  const marks = useMemo(() => {
    const cursors = { ...reads };
    delete cursors[ctx.me];
    return readersOf(messages, cursors);
  }, [messages, reads, ctx.group, ctx.me]);
  const focusLoads = useRef(0);
  const previousTarget = useRef<string | null>(null);

  // Stay pinned to the newest message while content grows (images load after
  // layout). The scroll position itself decides: any scroll that leaves the
  // bottom unpins (wheel, trackpad, keys, dragging the scrollbar), except our
  // own scrolling, which is marked with `autoUntil`.
  const pinned = useRef(true);
  const autoUntil = useRef(0);
  const inner = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const [dateLabel, setDateLabel] = useState("");
  const [dateShown, setDateShown] = useState(false);
  const [coveredDays, setCoveredDays] = useState<ReadonlySet<string>>(() => new Set());
  const dateRaf = useRef(0);
  const syncDateChip = () => {
    const el = scroller.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    // Sticky slot matches the floating chip at `top-2` (8px). One fixed
    // position owns that slot — never hand off to the in-flow pill, or the
    // label jumps between `top-2` and the stream's `pt-[18px]`.
    const bandTop = top + 8;
    const bandBottom = bandTop + 28;
    let label = "";
    for (const section of el.querySelectorAll<HTMLElement>("[data-day-label]")) {
      if (section.getBoundingClientRect().top <= top + 12) label = section.dataset.dayLabel ?? "";
      else break;
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const floatingOwns = !!label && !atBottom;
    const covered = new Set<string>();
    if (floatingOwns) {
      for (const chip of el.querySelectorAll<HTMLElement>("[data-day-chip]")) {
        const id = chip.dataset.dayChip;
        if (!id) continue;
        const r = chip.getBoundingClientRect();
        if (r.bottom > bandTop && r.top < bandBottom) covered.add(id);
      }
    }
    setDateLabel(label);
    setCoveredDays((prev) => {
      if (prev.size === covered.size && [...covered].every((id) => prev.has(id))) return prev;
      return covered;
    });
    setDateShown(floatingOwns);
  };
  const scheduleDateChip = () => {
    if (dateRaf.current) return;
    dateRaf.current = requestAnimationFrame(() => {
      dateRaf.current = 0;
      syncDateChip();
    });
  };
  useEffect(
    () => () => {
      if (dateRaf.current) cancelAnimationFrame(dateRaf.current);
    },
    [],
  );
  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    autoUntil.current = Date.now() + 100;
    el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    if (!inner.current) return;
    const ro = new ResizeObserver(() => pinned.current && !focusId && toBottom());
    ro.observe(inner.current);
    return () => ro.disconnect();
  }, [focusId]);
  const lastId = messages[messages.length - 1]?.id;
  const lastMine = messages[messages.length - 1]?.mine;
  useLayoutEffect(() => {
    // Only a message sent from this app pulls the view down; one sent from
    // your phone while you read older messages does not.
    if (lastMine && Date.now() - ui.state.sentAt < 15_000) pinned.current = true;
    if (pinned.current && !focusId) toBottom();
  }, [lastId, lastMine, focusId]);
  useLayoutEffect(() => {
    pinned.current = true;
    setDateShown(false);
    setDateLabel("");
    setCoveredDays(new Set());
    if (!focusId) toBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.chatId]);
  // Near the top, load older messages. Keep the same message under the
  // reader when they arrive above it.
  const fromBottomBeforeOlder = useRef<number | null>(null);
  const drawOlder = () => {
    const el = scroller.current;
    if (!el || !start) return;
    fromBottomBeforeOlder.current = el.scrollHeight - el.scrollTop;
    const { message } = rows[Math.max(0, start - ROW_WINDOW)];
    setFrom({ id: message.id, time: message.createdTime });
  };
  const loadOlder = () => {
    const el = scroller.current;
    if (!el || older.state !== "idle" || !messages.length) return;
    if (start) return drawOlder();
    fromBottomBeforeOlder.current = el.scrollHeight - el.scrollTop;
    older.load();
  };
  const firstId = messages[0]?.id;
  const drawnFrom = useRef(startId);
  useLayoutEffect(() => {
    const el = scroller.current;
    const kept = fromBottomBeforeOlder.current;
    const moved = drawnFrom.current !== startId;
    drawnFrom.current = startId;
    if (!el || kept == null) return;
    // The older page is here but not drawn yet; this runs again once it is.
    if (!moved && start) return drawOlder();
    fromBottomBeforeOlder.current = null;
    autoUntil.current = Date.now() + 100;
    el.scrollTop = el.scrollHeight - kept;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstId, startId]);
  // A chat too short to scroll asks for more on its own.
  useEffect(() => {
    const el = scroller.current;
    if (el && older.state === "idle" && el.scrollHeight <= el.clientHeight) loadOlder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [older.state, firstId, startId]);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (fromBottom < 40) {
      pinned.current = true;
      // Caught up: clear a Discord-style unread_from that survived reopen.
      if (unreadFrom && Date.now() > autoUntil.current) onCaughtUp?.();
    } else if (Date.now() > autoUntil.current) pinned.current = false;
    setAway(fromBottom > 400);
    // Stored rows are drawn well before the top, so the reader never waits.
    if (el.scrollTop < 300 || (start && el.scrollTop < 1500)) loadOlder();
    // Skip our own scrolls (pin-to-bottom, load-older, jump) so the chip
    // does not flash on every incoming message.
    if (Date.now() > autoUntil.current) scheduleDateChip();
  };
  // A message that arrives while scrolled up shows as a strip over the
  // composer, as in LINE ("O Finally Human…").
  const [incoming, setIncoming] = useState<Message | null>(null);
  const seenLast = useRef(lastId);
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last && last.id !== seenLast.current && !last.mine && !pinned.current) setIncoming(last);
    seenLast.current = last?.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId]);
  useEffect(() => {
    if (!away) setIncoming(null);
  }, [away]);
  const jumpDown = () => {
    pinned.current = true;
    setIncoming(null);
    setAway(false);
    // A jump, not a smooth scroll: smooth scrolling a long chat is slow.
    autoUntil.current = Date.now() + 100;
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  };

  // Open at the unread mark, once, unless a message or search hit was asked
  // for. Fewer than a screen of unread messages leaves the view at the bottom.
  // `unreadShown` must stay set for the current id so rows.length changes
  // (incoming messages) do not re-jump or re-call onCaughtUp.
  const unreadShown = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!unreadFrom || unreadShown.current === unreadFrom || focusId || currentHit) return;
    // Marked mid-visit: draw the divider only, keep the reader's place.
    if (!jumpToUnread) {
      unreadShown.current = unreadFrom;
      return;
    }
    const node = scroller.current?.querySelector(`[data-unread-mark]`);
    if (!node) return;
    unreadShown.current = unreadFrom;
    const el = scroller.current!;
    const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 8;
    if (top < el.scrollHeight - el.clientHeight) {
      pinned.current = false;
      autoUntil.current = Date.now() + 100;
      el.scrollTop = top;
      requestAnimationFrame(() => syncDateChip());
    } else {
      // Already near the bottom: no scroll fires, so clear the persisted anchor.
      onCaughtUp?.();
    }
  }, [unreadFrom, jumpToUnread, rows.length, focusId, currentHit, onCaughtUp]);

  // ⌘K or a deep link asked for a message; in-chat search steps through hits.
  const target = currentHit ?? focusId;
  // A message asked for, or the first unread one, may be older than the
  // loaded page: load older pages until it arrives, 20 at most.
  const wanted = target ? (target === focusId ? target : null) : unreadShown.current !== unreadFrom ? unreadFrom : null;
  useEffect(() => {
    if (wanted !== previousTarget.current) {
      previousTarget.current = wanted ?? null;
      focusLoads.current = 0;
    }
    if (wanted && !messages.some((m) => m.id === wanted) && !loading && !failed) {
      if (focusLoads.current < 20 && older.state === "idle") {
        focusLoads.current += 1;
        older.load();
      } else if (older.state === "end" || focusLoads.current >= 20) {
        // Gone (deleted history / unsent bookmark): stop paging.
        if (focusId && wanted === focusId) setUi({ focusMessageId: null });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, loading, failed, messages, older.state, focusId]);
  useLayoutEffect(() => {
    if (!target) return;
    const node = scroller.current?.querySelector(`[data-message="${CSS.escape(target)}"]`);
    if (!node) return;
    pinned.current = false;
    // ⌘G / Return steps through hits: jump, don't smooth-scroll.
    autoUntil.current = Date.now() + 100;
    node.scrollIntoView({ block: "center" });
    // Programmatic jumps skip onScroll's chip update; sync after layout.
    requestAnimationFrame(() => syncDateChip());
    if (focusId && target === focusId) {
      node.animate([{ background: "color-mix(in srgb, var(--color-line-green) 18%, transparent)" }, { background: "transparent" }], {
        duration: 1400,
      });
      const timer = setTimeout(() => {
        if (ui.state.focusMessageId === focusId) setUi({ focusMessageId: null });
      }, 1500);
      return () => {
        clearTimeout(timer);
        if (ui.state.focusMessageId === focusId) setUi({ focusMessageId: null });
      };
    }
  }, [target, focusId, rows.length]);

  // One list per set of readers: messages everyone read share theirs, and a
  // row whose readers did not change keeps the same list.
  const readerLists = useMemo(() => new Map<string, Reader[]>(), [ctx.name, ctx.picture]);
  const readersFor = useMemo(
    () => (id: string) => {
      const mids = marks[id];
      if (!mids) return NO_READERS;
      const key = mids.join();
      let list = readerLists.get(key);
      if (!list) readerLists.set(key, (list = readerList(mids, ctx.name, ctx.picture)));
      return list;
    },
    [marks, readerLists, ctx.name, ctx.picture],
  );
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-[18px] pb-4" onScroll={onScroll}>
        {/* Inside the scroller so the sticky chip shares the same content box
            as in-flow chips (scrollbar no longer shifts it sideways). h-0
            keeps it out of the document flow. */}
        <div className="pointer-events-none sticky top-2 z-10 h-0">
          <div
            aria-hidden={!dateShown}
            className={`flex justify-center motion-safe:transition-opacity motion-safe:duration-150 motion-safe:ease-out ${
              dateShown ? "opacity-100" : "opacity-0"
            }`}
          >
            {dateLabel && (
              <span className="chip-text rounded-full bg-date-chip px-3 py-[5px] text-[12px] leading-[15px]">
                {dateLabel}
              </span>
            )}
          </div>
        </div>
        <div ref={inner}>
          {rows.length === 0 && !failed && (
            <div className="grid place-items-center pt-24 text-[13px] text-secondary">
              {loading ? <Spinner size={18} /> : "ยังไม่มีข้อความในแชทนี้"}
            </div>
          )}
          {older.state === "error" && (
            <div className="flex justify-center pt-4 text-[12px] text-secondary">
              <button onClick={older.load} className="hover:text-primary">
                โหลดข้อความก่อนหน้าไม่สำเร็จ · ลองอีกครั้ง
              </button>
            </div>
          )}
          <Days
            days={days}
            covered={coveredDays}
            ctx={ctx}
            byId={byId}
            readersFor={readersFor}
            unreadFrom={unreadFrom}
            query={search?.query}
            hits={hitSet}
            currentHit={currentHit}
          />
        </div>
      </div>
      {older.state === "loading" && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="grid h-8 w-8 place-items-center rounded-full bg-popover shadow-[0_2px_10px_rgba(0,0,0,0.3)]">
            <Spinner size={14} />
          </span>
        </div>
      )}
      <AnimatePresence>
        {incoming && (
          <motion.button
            key="incoming"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            onClick={jumpDown}
            className="absolute inset-x-0 bottom-0 flex h-[30px] items-center gap-2 bg-[#1f1f1f]/90 px-3 text-left text-[12.5px] text-[#e6e6e6]"
          >
            <Avatar
              id={incoming.senderId ?? ""}
              name={ctx.name(incoming.senderId ?? "")}
              picture={ctx.picture(incoming.senderId ?? "")}
              size={20}
            />
            <span className="shrink-0 font-semibold">{ctx.name(incoming.senderId ?? "")}</span>
            <span className="truncate text-secondary">{incoming.text || "ส่งข้อความ"}</span>
          </motion.button>
        )}
        {away && !incoming && (
          <motion.button
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            onClick={jumpDown}
            title="ไปที่ข้อความล่าสุด"
            className="absolute right-5 bottom-4 grid h-9 w-9 place-items-center rounded-full bg-popover text-secondary shadow-[0_2px_10px_rgba(0,0,0,0.3)] ring-1 ring-black/10"
          >
            <ChevronIcon dir="down" size={16} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
});

/** The drawn rows. On its own so scrolling, which moves the date chip and the
 *  jump button, does not go through every row. */
const Days = memo(function Days({
  days,
  covered,
  ctx,
  byId,
  readersFor,
  unreadFrom,
  query,
  hits,
  currentHit,
}: {
  days: Day[];
  /** Days whose chip is under the floating one. */
  covered: ReadonlySet<string>;
  ctx: RowContext;
  byId: Map<string, Message>;
  readersFor: (messageId: string) => Reader[];
  unreadFrom?: string | null;
  query?: string;
  hits: ReadonlySet<string>;
  currentHit: string | null;
}) {
  return days.map((day) => (
    // By date, not first message: drawing older rows must not remount the day.
    <section key={day.label || day.id} data-day-id={day.id} data-day-label={day.label}>
      {day.rows[0]?.dayStart && (
        <div className="flex justify-center pt-[18px]">
          <span
            data-day-chip={day.id}
            aria-hidden={covered.has(day.id)}
            className={`chip-text rounded-full bg-date-chip px-3 py-[5px] text-[12px] leading-[15px] ${
              covered.has(day.id) ? "opacity-0" : "opacity-100"
            }`}
          >
            {day.label}
          </span>
        </div>
      )}
      {day.rows.map((r) => (
        <div key={r.message.id}>
          {unreadFrom && (r.message.id === unreadFrom || r.photos?.some((p) => p.id === unreadFrom)) && (
            <div data-unread-mark className="flex items-center gap-3 pt-[18px] text-[12px] text-secondary">
              <span className="h-px flex-1 bg-current opacity-30" />
              ข้อความที่ยังไม่ได้อ่าน
              <span className="h-px flex-1 bg-current opacity-30" />
            </div>
          )}
          {r.notice ? (
            <NoticeRow m={r.message} ctx={ctx} />
          ) : (
            <MessageRow
              m={r.message}
              ctx={ctx}
              runStart={r.runStart}
              photos={r.photos}
              readers={readersFor((r.photos?.[r.photos.length - 1] ?? r.message).id)}
              quoted={r.message.replyTo ? byId.get(r.message.replyTo) : undefined}
              highlight={query && hits.has(r.message.id) ? ranges(r.message.text, query) : undefined}
              current={r.message.id === currentHit}
            />
          )}
        </div>
      ))}
    </section>
  ));
});
