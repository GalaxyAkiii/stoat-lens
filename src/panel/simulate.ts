import { setHtml } from "./dom";
import { describeFault } from "../shared/classify";
import type { Fault, FaultCommand, LensEvent } from "../shared/types";

/** What's being simulated right now, going by the events the page sent */
export function activeFaults(events: LensEvent[], now: number): { fault: Fault; until: number }[] {
  const active = new Map<Fault["kind"], { fault: Fault; until: number }>();
  for (const e of events) {
    if (e.raw.kind !== "simulate") continue;
    const { action, fault, until } = e.raw;
    if (action === "start" && fault && until) active.set(fault.kind, { fault, until });
    else if (action === "stop" && fault) active.delete(fault.kind);
    else if (action === "stop") active.clear();
  }
  return [...active.values()].filter((a) => a.until > now);
}

interface Choice {
  fault: Fault;
  title: string;
  about: string;
  /** Needs a second click, for the ones that will log you out */
  confirm?: string;
}

const CHOICES: Choice[] = [
  { fault: { kind: "drop-socket" }, title: "Drop the socket", about: "Really closes the tab's connection, like a network blip. Stoat should reconnect by itself." },
  {
    fault: { kind: "expire-session", seconds: 30 },
    title: "Expire the session",
    about: "For 30 s the API answers 401 InvalidSession and the socket gets an InvalidSession error. Stoat will probably log you out.",
    confirm: "Stoat will probably log you out and you'll have to sign in again. Click again to go ahead.",
  },
  { fault: { kind: "rate-limit", seconds: 30 }, title: "Rate limit the API", about: "Every API call gets a 429 for 30 s." },
  { fault: { kind: "slow", ms: 3000, seconds: 60 }, title: "Slow down the API", about: "Holds every API call back 3 s for a minute, then sends it." },
  { fault: { kind: "offline", seconds: 15 }, title: "Go offline", about: "For 15 s API calls fail and the socket can't connect." },
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The Simulate menu in the toolbar */
export class Simulator {
  private confirming?: Fault["kind"];
  private active: { fault: Fault; until: number }[] = [];
  private ticker?: ReturnType<typeof setInterval>;

  constructor(
    private button: HTMLElement,
    private menu: HTMLElement,
    private send: (command: FaultCommand) => void,
    private events: () => LensEvent[],
  ) {
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      this.menu.hidden = !this.menu.hidden;
      this.menu.style.left = `${this.button.offsetLeft}px`;
      this.confirming = undefined;
      this.render();
    });
    menu.addEventListener("click", (e) => this.click(e));
    document.addEventListener("click", (e) => {
      if (!this.menu.hidden && !this.menu.contains(e.target as Node)) {
        this.menu.hidden = true;
        this.confirming = undefined;
      }
    });
    this.update();
  }

  /** Call when new events arrive */
  update(): void {
    this.active = activeFaults(this.events(), Date.now());
    // count down while something's running, stop ticking once it's over
    if (this.active.length && !this.ticker) this.ticker = setInterval(() => this.update(), 1000);
    if (!this.active.length && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    this.render();
  }

  private render(): void {
    const left = this.active.length ? Math.max(...this.active.map((a) => a.until)) - Date.now() : 0;
    this.button.classList.toggle("simulating", this.active.length > 0);
    setHtml(
      this.button,
      this.active.length
        ? `<span class="sim-dot"></span>Simulating, ${Math.ceil(left / 1000)} s<span class="caret">▾</span>`
        : `Simulate<span class="caret">▾</span>`,
    );
    this.button.title = this.active.length ? this.active.map((a) => describeFault(a.fault)).join(", ") : "Make something go wrong on purpose";
    if (this.menu.hidden) return;

    const running = new Set(this.active.map((a) => a.fault.kind));
    const rows = CHOICES.map((c) => {
      const on = running.has(c.fault.kind);
      const asking = this.confirming === c.fault.kind;
      return (
        `<button class="choice${asking ? " asking" : ""}" data-kind="${c.fault.kind}">` +
        `<span class="line"><b>${esc(c.title)}</b>${on ? `<span class="sim-on">Running</span>` : ""}</span>` +
        `<span class="about">${esc(asking ? c.confirm! : c.about)}</span></button>`
      );
    }).join("");
    setHtml(
      this.menu,
      `<div class="menu-head"><b>Simulate</b><span class="muted">only in the Stoat tab, never your account</span></div>` +
      `<div class="menu-list">${rows}</div>` +
      (this.active.length ? `<div class="menu-foot"><button data-act="stop">Stop all</button></div>` : ""),
    );
  }

  private click(e: Event): void {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    if (target.closest("[data-act=stop]")) {
      this.send({ action: "stop" });
      this.menu.hidden = true;
      return;
    }
    const row = target.closest<HTMLElement>("[data-kind]");
    const choice = row && CHOICES.find((c) => c.fault.kind === row.dataset.kind);
    if (!choice) return;
    if (choice.confirm && this.confirming !== choice.fault.kind) {
      this.confirming = choice.fault.kind;
      return this.render();
    }
    this.confirming = undefined;
    this.menu.hidden = true;
    this.send({ action: "start", fault: choice.fault });
    this.render();
  }
}
