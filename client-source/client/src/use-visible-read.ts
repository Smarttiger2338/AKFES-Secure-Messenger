import { useEffect, useMemo, useRef, type RefObject } from "react";
import { markConversationRead } from "./api";
import { compareMessagePositions } from "./read-position";
import type { ChatMessage, Session } from "./types";

export function useVisibleRead(list: RefObject<HTMLDivElement>, session: Session | null,
                               conversationId: string | undefined, enabled: boolean, bounded: boolean,
                               messages: ChatMessage[], refreshInbox: () => Promise<void>) {
  const progress = useMemo(() => ({ pending: false, confirmed: null as ChatMessage | null }),
    [session?.userId, session?.deviceId, conversationId]);
  const onSettled = useRef<() => void>();

  useEffect(() => {
    const pane = list.current;
    if (!pane || !session || !conversationId || !enabled) return;
    const rows = Array.from(pane.querySelectorAll<HTMLElement>("[data-incoming-id]"));
    const byId = new Map(messages.map(message => [message.message_id, message]));
    const visible = new Set<HTMLElement>();
    let timer: number | undefined;
    let disposed = false;
    function schedule(delay = 120) {
      window.clearTimeout(timer);
      if (!disposed) timer = window.setTimeout(check, delay);
    }
    const check = async () => {
      if (disposed || progress.pending || document.visibilityState !== "visible") return;
      if (!bounded && pane.scrollHeight - pane.scrollTop - pane.clientHeight > 2) return;
      const bounds = pane.getBoundingClientRect();
      let newest: ChatMessage | undefined;
      for (const row of visible) {
        const m = byId.get(row.dataset.incomingId ?? "");
        if (row.dataset.readable !== "true" || !m?.created_at || m.conversation_id !== conversationId) continue;
        if (!bounded && row !== rows[rows.length - 1]) continue;
        // The footer enters view after the end of long messages. Hit testing
        // also excludes clipped and covered panes in native webviews.
        const rect = row.getBoundingClientRect();
        const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
        if (y < bounds.top || y >= bounds.bottom || !row.contains(document.elementFromPoint(x, y))) continue;
        if (!newest || compareMessagePositions(m.created_at, m.logical_message_id,
            newest.created_at!, newest.logical_message_id) > 0) newest = m;
      }
      if (!newest) return;
      const seen = progress.confirmed;
      if (seen && compareMessagePositions(newest.created_at!, newest.logical_message_id,
          seen.created_at!, seen.logical_message_id) <= 0) return;
      let delay = 120;
      progress.pending = true;
      try {
        await markConversationRead(conversationId, session, bounded ? newest.message_id : undefined);
        progress.confirmed = newest;
        await refreshInbox();
      } catch {
        delay = 4000;
      } finally {
        progress.pending = false;
        if (disposed) onSettled.current?.();
        else schedule(delay);
      }
    };
    const observe = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const row = entry.target as HTMLElement;
        if (entry.isIntersecting) visible.add(row);
        else visible.delete(row);
      }
      schedule();
    }, { root: pane, threshold: [0, 0.5, 1] });
    rows.forEach(row => observe.observe(row));
    const changed = () => schedule();
    onSettled.current = changed;
    pane.addEventListener("scroll", changed, { passive: true });
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("focus", changed);
    window.addEventListener("online", changed);
    return () => {
      disposed = true;
      onSettled.current = undefined;
      window.clearTimeout(timer);
      observe.disconnect();
      pane.removeEventListener("scroll", changed);
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("focus", changed);
      window.removeEventListener("online", changed);
    };
  }, [list, session, conversationId, enabled, bounded, messages, progress, refreshInbox]);
}
