import type { LocalTime } from '../lib/automations/engine.ts';

/** Timers that run when the test moves the clock, in the order they are due. */
export class FakeClock {
  now = Date.UTC(2026, 10, 9, 6, 0); // a Monday, 06:00 in UTC, the time zone the tests read in
  private timers: { at: number; fn: () => void; order: number }[] = [];
  private order = 0;

  schedule = (fn: () => void, ms: number): () => void => {
    const timer = { at: this.now + ms, fn, order: this.order++ };
    this.timers.push(timer);
    return () => this.timers = this.timers.filter((each) => each !== timer);
  };

  localTime = (ms: number): LocalTime => {
    const date = new Date(ms);
    return { day: date.toISOString().slice(0, 10), minute: date.getUTCHours() * 60 + date.getUTCMinutes(), weekday: (date.getUTCDay() + 6) % 7 };
  };

  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const next = this.timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      this.timers = this.timers.filter((timer) => timer !== next);
      this.now = Math.max(this.now, next.at);
      next.fn();
    }
    this.now = until;
  }
}
