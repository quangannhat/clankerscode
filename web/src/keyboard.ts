import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export type VimMode = "NORMAL" | "INSERT" | "PENDING_G";

export type VimAction =
  | "nav_down"
  | "nav_up"
  | "nav_first"
  | "nav_last"
  | "open"
  | "back"
  | "view_tasks"
  | "view_chat"
  | "view_office"
  | "toggle_app_mode"
  | "toggle_3d"
  | "focus_composer"
  | "focus_search"
  | "dispatch"
  | "jira"
  | "hire"
  | "task_done"
  | "task_open_chat"
  | "filter_prev"
  | "filter_next"
  | "help"
  | "escape";

export type VimKeyEvent =
  | { readonly type: "mode"; readonly mode: VimMode }
  | { readonly type: "action"; readonly action: VimAction };

function isEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function focusComposer(): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLTextAreaElement>(".composer-textarea");
    if (el) {
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  });
}

export function focusSearch(): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLInputElement>(".search-input");
    if (el) {
      el.focus();
      el.select();
    }
  });
}

export function scrollFocusedIntoView(): void {
  requestAnimationFrame(() => {
    const el =
      document.querySelector<HTMLElement>(".task-card.kb-focused") ??
      document.querySelector<HTMLElement>(".bot-row.active");
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
}

const SINGLE_KEY_MAP: Record<string, VimAction> = {
  j: "nav_down",
  ArrowDown: "nav_down",
  k: "nav_up",
  ArrowUp: "nav_up",
  G: "nav_last",
  Enter: "open",
  l: "open",
  h: "back",
  "1": "view_tasks",
  "2": "view_chat",
  "3": "view_office",
  m: "toggle_app_mode",
  v: "toggle_3d",
  i: "focus_composer",
  a: "focus_composer",
  "/": "focus_search",
  d: "dispatch",
  J: "jira",
  n: "hire",
  x: "task_done",
  o: "task_open_chat",
  "[": "filter_prev",
  "]": "filter_next",
  "?": "help",
  Escape: "escape",
};

const G_CHORD_MAP: Record<string, VimAction> = {
  g: "nav_first",
  i: "view_tasks",
  c: "view_chat",
  o: "view_office",
};

export function keyboardStream(): Stream.Stream<VimKeyEvent> {
  return Stream.callback<VimKeyEvent>((queue) =>
    Effect.sync(() => {
      let pendingG = false;
      let pendingTimer: number | null = null;

      const clearPendingG = () => {
        if (pendingTimer !== null) {
          window.clearTimeout(pendingTimer);
          pendingTimer = null;
        }
        if (pendingG) {
          pendingG = false;
          Effect.runSync(
            Queue.offer(queue, {
              type: "mode",
              mode: isEditableElement(document.activeElement) ? "INSERT" : "NORMAL",
            }),
          );
        }
      };

      const onFocusIn = (ev: FocusEvent) => {
        if (isEditableElement(ev.target)) {
          pendingG = false;
          if (pendingTimer !== null) {
            window.clearTimeout(pendingTimer);
            pendingTimer = null;
          }
          Effect.runSync(Queue.offer(queue, { type: "mode", mode: "INSERT" }));
        }
      };

      const onFocusOut = () => {
        requestAnimationFrame(() => {
          if (!isEditableElement(document.activeElement)) {
            Effect.runSync(
              Queue.offer(queue, { type: "mode", mode: pendingG ? "PENDING_G" : "NORMAL" }),
            );
          }
        });
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        const editable = isEditableElement(document.activeElement);

        if (editable) {
          if (ev.key === "Escape") {
            ev.preventDefault();
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
            Effect.runSync(Queue.offer(queue, { type: "mode", mode: "NORMAL" }));
            Effect.runSync(Queue.offer(queue, { type: "action", action: "escape" }));
          }
          return;
        }

        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

        if (pendingG) {
          const chord = G_CHORD_MAP[ev.key];
          clearPendingG();
          if (chord) {
            ev.preventDefault();
            Effect.runSync(Queue.offer(queue, { type: "action", action: chord }));
          }
          return;
        }

        if (ev.key === "g") {
          ev.preventDefault();
          pendingG = true;
          Effect.runSync(Queue.offer(queue, { type: "mode", mode: "PENDING_G" }));
          pendingTimer = window.setTimeout(clearPendingG, 900);
          return;
        }

        const action = SINGLE_KEY_MAP[ev.key];
        if (action) {
          // Don't hijack Enter when user is focused on an interactive button
          if (
            ev.key === "Enter" &&
            document.activeElement instanceof HTMLElement &&
            document.activeElement.tagName === "BUTTON"
          ) {
            return;
          }
          ev.preventDefault();
          Effect.runSync(Queue.offer(queue, { type: "action", action }));
        }
      };

      window.addEventListener("focusin", onFocusIn);
      window.addEventListener("focusout", onFocusOut);
      window.addEventListener("keydown", onKeyDown);

      return Effect.sync(() => {
        if (pendingTimer !== null) window.clearTimeout(pendingTimer);
        window.removeEventListener("focusin", onFocusIn);
        window.removeEventListener("focusout", onFocusOut);
        window.removeEventListener("keydown", onKeyDown);
      });
    }),
  );
}
