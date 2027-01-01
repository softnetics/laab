import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatNames } from "../chatList";
import { coalesce, coalesceByKey } from "../coalesce";
import { readersOf } from "../reads";
import { shareChatList, shareMessages } from "../share";
import { type Row, ROW_WINDOW, windowStart } from "../timeline";
import type { Chat, ChatList, Message } from "../types";

const msg = (id: string, more: Partial<Message> = {}) =>
  ({ id, text: `t${id}`, createdTime: Number(id), mine: true, metadata: {}, reactions: [], ...more }) as Message;
const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

describe("sharing across refetches", () => {
  it("keeps unchanged messages when a new one pushes the oldest out", () => {
    const before = [msg("1"), msg("2"), msg("3")];
    const after = shareMessages(before, copy([msg("2"), msg("3", { text: "edited" }), msg("4")]));
    expect(after[0]).toBe(before[1]);
    expect(after[1]).not.toBe(before[2]);
    expect(after.map((m) => m.text)).toEqual(["t2", "edited", "t4"]);
  });
  it("returns the same list when nothing changed, and a new one when the order did", () => {
    const before = [msg("1"), msg("2")];
    expect(shareMessages(before, copy(before))).toBe(before);
    const swapped = shareMessages(before, copy([msg("2"), msg("1")]));
    expect(swapped.map((m) => m.id)).toEqual(["2", "1"]);
    expect(shareMessages(before, [])).toEqual([]);
  });
  it("keeps the other chats when one moves to the top", () => {
    const chat = (id: string, preview: string) => ({ id, name: id, preview }) as Chat;
    const before: ChatList = { chats: [chat("a", "1"), chat("b", "1")], workspaces: [], pins: { main: ["a"] } };
    const after = shareChatList(before, copy({ ...before, chats: [chat("b", "2"), chat("a", "1")] }));
    expect(after.chats.map((c) => c.preview)).toEqual(["2", "1"]);
    expect(after.chats[1]).toBe(before.chats[0]);
    expect(after.pins).toBe(before.pins);
    expect(shareChatList(before, copy(before))).toBe(before);
  });
});

describe("coalescing backend events", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  it("runs at once, then once more for everything that came meanwhile", async () => {
    const run = vi.fn(async () => {});
    const call = coalesce(run, 100);
    for (let i = 0; i < 50; i++) call();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    call();
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("never runs twice at the same time, and goes on after a failure", async () => {
    let fail = (_: Error) => {};
    const run = vi.fn(() => new Promise<void>((_, no) => (fail = no)));
    const call = coalesce(run, 10);
    call();
    call();
    await vi.advanceTimersByTimeAsync(500);
    expect(run).toHaveBeenCalledTimes(1);
    fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("keeps keys apart", () => {
    const run = vi.fn(async (_: string) => {});
    const call = coalesceByKey(run, 10);
    call("a");
    call("b");
    call("a");
    expect(run.mock.calls.map(([k]) => k)).toEqual(["a", "b"]);
  });
});

describe("drawn rows", () => {
  const rows: Row[] = Array.from({ length: 300 }, (_, i) => ({ message: msg(String(i)), dayStart: false, runStart: true, notice: false }));
  it("opens on the newest rows and stays put when messages come or go", () => {
    expect(windowStart(rows, null, [])).toBe(300 - ROW_WINDOW);
    expect(windowStart(rows.slice(0, 5), null, [])).toBe(0);
    const from = { id: "200", time: 200 };
    expect(windowStart(rows, from, [])).toBe(200);
    expect(windowStart(rows.slice(50), from, [])).toBe(150);
    // The first drawn message was deleted.
    expect(windowStart(rows.filter((r) => r.message.id !== "200"), from, [])).toBe(200);
  });
  it("goes back to a message asked for, also inside a photo grid", () => {
    expect(windowStart(rows, null, ["100", null])).toBe(90);
    expect(windowStart(rows, null, ["3"])).toBe(0);
    expect(windowStart(rows, null, ["missing", "290"])).toBe(300 - ROW_WINDOW);
    const grid = rows.map((r, i) => (i === 50 ? { ...r, photos: [r.message, msg("9999")] } : r));
    expect(windowStart(grid, null, ["9999"])).toBe(40);
  });
});

describe("readers", () => {
  it("places ids past 2^53, unsorted rows and local ids", () => {
    const ms = [msg("500000000000000002"), msg("500000000000000001"), msg("local-1")];
    expect(readersOf(ms, { a: "500000000000000001", b: "local-1", c: "7", d: "" })).toEqual({
      "500000000000000002": ["a", "b"],
      "500000000000000001": ["a", "b"],
      "local-1": ["b"],
    });
  });
});

describe("chat names", () => {
  it("leaves out chats that only have an id", () => {
    const list = { chats: [{ id: "u1", name: "Arthit" }, { id: "u2", name: "u2" }], workspaces: [], pins: {} } as unknown as ChatList;
    expect([...chatNames(list)]).toEqual([["u1", "Arthit"]]);
    expect(chatNames(list)).toBe(chatNames(list));
    expect(chatNames(undefined).size).toBe(0);
  });
});
