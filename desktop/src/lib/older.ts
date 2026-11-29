import { useCallback, useEffect, useRef, useState } from "react";
import { api, messageLimit, queryClient, setMessageLimit } from "./api";

export interface Older {
  state: "idle" | "loading" | "end" | "error";
  load: () => void;
}

/** Scrolling to the top shows more of the stored messages, then asks LINE
 *  for the page before them, 100 at a time. */
export function useOlder(chatId: string, count: number): Older {
  const [state, setState] = useState<Older["state"]>("idle");
  useEffect(() => setState("idle"), [chatId]);
  const busy = useRef(false);
  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setState("loading");
    try {
      const limit = messageLimit(chatId);
      const grow = count >= limit ? 200 : await api.olderMessages(chatId);
      if (grow > 0) {
        setMessageLimit(chatId, Math.max(limit, count) + grow);
        await queryClient.refetchQueries({ queryKey: ["messages", chatId] });
        setState("idle");
      } else setState("end");
    } catch {
      setState("error");
    } finally {
      busy.current = false;
    }
  }, [chatId, count]);
  return { state, load };
}
