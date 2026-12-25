import { setHtml } from "./dom";
import { tauri } from "./transport";

export interface Session {
  id: number;
  name: string | null;
  startedAt: number;
  lastAt: number;
  events: number;
  errors: number;
  warnings: number;
  current: boolean;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1 error", "3 errors" */
export function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

/** "Today 14:35", "Yesterday 09:02" or "Mon 21 Dec 14:35" */
export function formatWhen(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day = (t: number) => new Date(t).toDateString();
  if (day(ts) === day(now)) return `Today ${time}`;
  if (day(ts) === day(now - 86_400_000)) return `Yesterday ${time}`;
  const year = d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : "";
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year} ${time}`;
}

/** "under a minute", "12 min", "1 h 5 min" */
export function formatDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

export function sessionLabel(s: Session): string {
  return s.name ?? formatWhen(s.startedAt);
}

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface Handlers {
  /** Show a saved session instead of the live one */
  open(session: Session): void;
  /** Back to the session that's recording */
  live(): void;
}

/** The session picker in the app's toolbar */
export class Sessions {
  list: Session[] = [];
  /** The saved session being looked at, if not live */
  viewing?: Session;
  private renaming?: number;
  /** Delete needs a second click, the webview has no confirm() on Mac */
  private confirmDelete?: number;
  /** Why a file couldn't be opened, shown at the top of the menu */
  private problem?: string;

  constructor(
    private button: HTMLElement,
    private menu: HTMLElement,
    private banner: HTMLElement,
    private on: Handlers,
  ) {
    const t = tauri()!;
    t.event.listen("sessions-changed", () => this.refresh());
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });
    menu.addEventListener("click", (e) => this.click(e));
    menu.addEventListener("keydown", (e) => this.key(e));
    banner.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-act=live]")) this.goLive();
    });
    // clicking anywhere else closes the menu
    document.addEventListener("click", (e) => {
      if (!this.menu.hidden && !this.menu.contains(e.target as Node)) this.close();
    });
    this.refresh();
  }

  async refresh(): Promise<void> {
    this.list = await tauri()!.core.invoke<Session[]>("sessions_list");
    if (this.viewing) this.viewing = this.list.find((s) => s.id === this.viewing!.id);
    this.render();
  }

  private toggle(): void {
    if (this.menu.hidden) {
      this.menu.hidden = false;
      void this.refresh();
    } else this.close();
  }

  private close(): void {
    this.menu.hidden = true;
    this.problem = undefined;
    this.renaming = undefined;
    this.confirmDelete = undefined;
  }

  private goLive(): void {
    this.viewing = undefined;
    this.close();
    this.render();
    this.on.live();
  }

  render(): void {
    const v = this.viewing;
    setHtml(
      this.button,
      v ? `<span class="saved-dot"></span>${esc(sessionLabel(v))}<span class="caret">▾</span>` : `<span class="rec-dot"></span>Live<span class="caret">▾</span>`,
    );
    this.button.title = v ? "Looking at a saved session" : "Recording. Click for saved sessions";

    this.banner.hidden = !v;
    setHtml(
      this.banner,
      v
        ? `<span>Saved session from <b>${esc(formatWhen(v.startedAt))}</b>, ${esc(formatDuration(v.lastAt - v.startedAt))}, ${plural(v.events, "event")}. New events are still being recorded.</span>` +
          `<span class="spacer"></span><button data-act="live">Back to live</button>`
        : "",
    );

    if (this.menu.hidden) return;
    const rows = this.list
      .map((s) => {
        const label =
          this.renaming === s.id
            ? `<input class="rename" data-id="${s.id}" value="${esc(s.name ?? "")}" placeholder="${esc(formatWhen(s.startedAt))}" />`
            : `<span class="name">${esc(sessionLabel(s))}</span>`;
        const counts =
          `<span class="muted">${plural(s.events, "event")}</span>` +
          (s.errors ? `<span class="errs">${plural(s.errors, "error")}</span>` : "") +
          (s.warnings ? `<span class="warns">${plural(s.warnings, "warning")}</span>` : "");
        const when = s.name ? `${formatWhen(s.startedAt)}, ` : "";
        const state = s.current ? `<span class="rec">Recording</span>` : this.viewing?.id === s.id ? `<span class="muted">Open</span>` : "";
        const del =
          s.current
            ? ""
            : this.confirmDelete === s.id
              ? `<button data-act="delete" data-id="${s.id}" class="danger">Delete for good</button>`
              : `<button data-act="delete" data-id="${s.id}">Delete</button>`;
        return (
          `<div class="session ${s.current ? "current" : ""}" data-id="${s.id}">` +
          `<div class="line">${label}${state}</div>` +
          `<div class="line small">${counts}<span class="muted">${esc(when)}${esc(formatDuration(s.lastAt - s.startedAt))}</span></div>` +
          `<div class="acts"><button data-act="rename" data-id="${s.id}">Rename</button>${del}</div>` +
          `</div>`
        );
      })
      .join("");
    const changed = setHtml(
      this.menu,
      `<div class="menu-head"><b>Sessions</b><span class="muted">kept locally</span><span class="spacer"></span>` +
      `<button data-act="open" title="Open a recording someone exported">Open file…</button>` +
      `<button data-act="new" title="Start recording into a new session">New session</button></div>` +
      (this.problem ? `<p class="bad pad">${esc(this.problem)}</p>` : "") +
      `<div class="menu-list">${rows || `<p class="muted pad">Nothing saved yet.</p>`}</div>`,
    );
    // only when it was just drawn, or it would reselect what you typed
    const input = changed ? this.menu.querySelector<HTMLInputElement>("input.rename") : null;
    if (input) {
      input.focus();
      input.select();
    }
  }

  private async click(e: Event): Promise<void> {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    if (target.closest("input")) return;
    const act = target.closest<HTMLElement>("[data-act]");
    const t = tauri()!;
    if (act) {
      const id = Number(act.dataset.id);
      if (act.dataset.act === "open") {
        let id: number | null;
        try {
          id = await t.core.invoke<number | null>("import_recording");
        } catch (err) {
          this.problem = String(err);
          return this.render();
        }
        if (id === null) return;
        await this.refresh();
        const session = this.list.find((s) => s.id === id);
        if (!session) return;
        this.viewing = session;
        this.close();
        this.render();
        return this.on.open(session);
      }
      if (act.dataset.act === "new") {
        await t.core.invoke("session_new");
        return this.goLive();
      }
      if (act.dataset.act === "rename") this.renaming = id;
      if (act.dataset.act === "delete") {
        if (this.confirmDelete !== id) this.confirmDelete = id;
        else {
          this.confirmDelete = undefined;
          await t.core.invoke("session_delete", { id });
          if (this.viewing?.id === id) this.goLive();
          return this.refresh();
        }
      }
      return this.render();
    }
    const row = target.closest<HTMLElement>(".session");
    if (!row) return;
    const session = this.list.find((s) => s.id === Number(row.dataset.id));
    if (!session) return;
    if (session.current) return this.goLive();
    this.viewing = session;
    this.close();
    this.render();
    this.on.open(session);
  }

  private async key(e: KeyboardEvent): Promise<void> {
    const input = e.target as HTMLInputElement;
    if (!input.classList.contains("rename")) return;
    if (e.key === "Escape") {
      this.renaming = undefined;
      return this.render();
    }
    if (e.key !== "Enter") return;
    await tauri()!.core.invoke("session_rename", { id: Number(input.dataset.id), name: input.value });
    this.renaming = undefined;
    await this.refresh();
  }
}
