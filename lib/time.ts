/**
 * Durations as automations take them: `30s`, `15m`, `24h`, `7d`; and a moment as the clock on the
 * wall of a time zone says it.
 */

const SCALE: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Milliseconds, or undefined when it is not a duration. */
export const parseDuration = (text: string): number | undefined => {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(text.trim());
  return match ? Number(match[1]) * SCALE[match[2]] : undefined;
};

type LocalTime = { day: string; minute: number; weekday: number };

/** For each time zone asked for, how it is written and the minutes read lately: automations ask for the same few over and over. */
const zones = new Map<string, { format: Intl.DateTimeFormat; read: Map<number, LocalTime> }>();
const MAX_READ = 10_000;

const zoneOf = (timeZone: string) => {
  const known = zones.get(timeZone);
  if (known) return known;
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const zone = { format, read: new Map<number, LocalTime>() };
  zones.set(timeZone, zone);
  return zone;
};

/** The day, the minute of the day and the weekday (Monday 0) at `ms`, in `timeZone`. */
export const localTimeIn = (ms: number, timeZone: string): LocalTime => {
  const { format, read } = zoneOf(timeZone);
  const minute = Math.floor(ms / 60_000);
  const known = read.get(minute);
  if (known) return known;
  const parts = format.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const local = {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    minute: Number(get('hour')) * 60 + Number(get('minute')),
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')),
  };
  if (read.size >= MAX_READ) read.clear();
  read.set(minute, local);
  return local;
};
