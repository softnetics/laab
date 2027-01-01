import { replaceEqualDeep } from "@tanstack/react-query";
import type { ChatList, Message } from "./types";

// Keeping objects that did not change across refetches, so memoized rows stay
// as they are. TanStack Query does this by position, but these lists shift: a
// new message pushes the oldest out of the page, and a chat with a new message
// moves to the top. By position every later item then counts as changed.

/** `next`, reusing each item of `prev` with the same id and content. */
function shareById<T extends { id: string }>(prev: T[] | undefined, next: T[]): T[] {
  if (!prev) return next;
  const old = new Map(prev.map((x) => [x.id, x]));
  const out = next.map((x) => {
    const before = old.get(x.id);
    return before ? replaceEqualDeep(before, x) : x;
  });
  return out.length === prev.length && out.every((x, i) => x === prev[i]) ? prev : out;
}

export const shareMessages = (prev: unknown, next: unknown) => shareById(prev as Message[] | undefined, next as Message[]);

export function shareChatList(prev: unknown, next: unknown): ChatList {
  const before = prev as ChatList | undefined;
  const after = next as ChatList;
  if (!before) return after;
  const chats = shareById(before.chats, after.chats);
  const workspaces = replaceEqualDeep(before.workspaces, after.workspaces);
  const pins = replaceEqualDeep(before.pins, after.pins);
  return chats === before.chats && workspaces === before.workspaces && pins === before.pins ? before : { chats, workspaces, pins };
}
