// Quick add: reading a date, a repeat and a list out of one typed line.
//
// "Book dentist friday #personal" becomes the task "Book dentist", due Friday, in Personal. Each thing it
// recognises is reported in `found`, which the page shows as a pill; a pill's x adds the phrase to `ignored`,
// and the phrase then stays in the title as plain words. A time of day ("3pm") is left in the title: tasks
// have a due day, not a due time.
//
// To teach it a new phrase, add a `take(...)` line below; the earliest `take` to match a phrase wins.

import { MONTHS, WEEKDAYS, addDays, localDay } from "/assets/dates.js";

const WEEKDAY = "(sun|mon|tue|wed|thu|fri|sat)[a-z]*";
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const LEAD = "(?:on\\s|by\\s|due\\s)?";
const END = "(?=\\s)";
const AMBIGUOUS_WEEKDAYS = ["sun", "sat", "wed"];
const COMMON_FRACTIONS = ["1/2", "1/3", "2/3", "1/4", "3/4"];

/** Which weekday a word names (0 Sunday to 6 Saturday), or -1: "tues" is Tuesday, "sunny" is nothing. */
function weekdayIndex(word) {
  const lower = word.toLowerCase();
  return lower.length < 3 ? -1 : WEEKDAYS.findIndex((name) => name.startsWith(lower));
}

/** The next day that falls on `weekday`: today counts only when `orToday`. */
function nextWeekday(weekday, orToday) {
  const ahead = (weekday - new Date().getDay() + 7) % 7;
  return addDays(ahead || (orToday ? 0 : 7));
}

/** This year's month and day, or next year's when that day has passed. */
function monthDay(monthIndex, day) {
  if (monthIndex < 0 || day < 1 || day > 31) return null;
  const year = new Date().getFullYear();
  const on = (y) => `${y}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return on(year) < localDay() ? on(year + 1) : on(year);
}

/** Whether people here write the month before the day ("12/15"), as the browser's own date format does. */
function monthComesFirst() {
  const parts = new Intl.DateTimeFormat().formatToParts(new Date(2020, 11, 31));
  return parts.findIndex((part) => part.type === "month") < parts.findIndex((part) => part.type === "day");
}

/**
 * Read `text` as a task. `lists` are the lists a "#name" can pick; `ignored` holds the phrases to leave alone.
 * Answers { title, found: [{ kind, raw, value, label? }], due?, list?, repeat? }.
 */
export function parseQuick(text, lists, ignored = new Set()) {
  let title = " " + text + " ";
  const found = [];
  const take = (kind, pattern, read) => {
    // One of each kind: the first due day found is the due day, and a later date-like word stays in the title.
    if (found.some((earlier) => earlier.kind === kind || (kind === "due" && earlier.due))) return;
    const match = title.match(new RegExp("\\s" + pattern + END, "iu"));
    if (!match) return;
    const raw = match[0].trim();
    if (ignored.has(kind + ":" + raw.toLowerCase())) return;
    const value = read(match);
    if (value == null) return;
    found.push({ kind, raw, ...(typeof value === "object" ? value : { value }) });
    title = title.replace(match[0], " ");
  };

  // A list: #name, matching a list's whole name or the start of it (spaces in the name are skipped).
  take("list", "#([\\p{L}\\p{N}_-]+)", (m) => {
    const wanted = m[1].toLowerCase();
    const squashed = (list) => list.name.toLowerCase().replace(/\s+/g, "");
    const list = lists.find((l) => squashed(l) === wanted) || lists.find((l) => squashed(l).startsWith(wanted));
    return list ? list.id : null;
  });

  // Repeats. "every monday" also sets the first due day.
  take("repeat", `every\\s${WEEKDAY}`, (m) => {
    const weekday = weekdayIndex(m[0].trim().split(/\s+/)[1]);
    if (weekday < 0) return null;
    return {
      value: "weekly",
      due: nextWeekday(weekday, true),
      label: "Every " + WEEKDAYS[weekday].replace(/^./, (c) => c.toUpperCase()),
    };
  });
  take("repeat", "(?:every\\sweekday|weekdays)", () => "weekdays");
  take("repeat", "(?:every\\sday|daily)", () => "daily");
  take("repeat", "(?:every\\sweek|weekly)", () => "weekly");
  take("repeat", "(?:every\\smonth|monthly)", () => "monthly");
  take("repeat", "(?:every\\syear|yearly|annually)", () => "yearly");

  // Due days, the most specific phrases first.
  take("due", LEAD + "(?:today|tonight|tod|eod|end\\sof\\sday)", () => addDays(0));
  take("due", LEAD + "(?:tomorrow|tmrw?|tmw)", () => addDays(1));
  take("due", "in\\s(\\d{1,3})\\s(days?|weeks?)", (m) => addDays(Number(m[1]) * (m[2].startsWith("week") ? 7 : 1)));
  take("due", "next\\sweek", () => nextWeekday(1, false));
  take("due", "next\\smonth", () => {
    const first = new Date();
    first.setMonth(first.getMonth() + 1, 1);
    return localDay(first);
  });
  take("due", "this\\sweekend", () => nextWeekday(6, true));
  take("due", LEAD + "(next\\s)?" + WEEKDAY, (m) => {
    const words = m[0].trim().split(/\s+/);
    const weekday = weekdayIndex(words.at(-1));
    // "sun", "sat" and "wed" are words of their own ("sun cream"): alone, they are left in the title.
    if (weekday < 0 || (words.length === 1 && AMBIGUOUS_WEEKDAYS.includes(words[0].toLowerCase()))) return null;
    const day = nextWeekday(weekday, false);
    // "next friday" said within a week of Friday means the one after.
    return m[1] ? addDays(7, new Date(day + "T12:00:00")) : day;
  });
  take("due", LEAD + MONTH + "\\s(\\d{1,2})(?:st|nd|rd|th)?", (m) =>
    monthDay(MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2])),
  );
  take("due", LEAD + "(\\d{1,2})(?:st|nd|rd|th)?\\s" + MONTH, (m) =>
    monthDay(MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()), Number(m[1])),
  );
  take("due", LEAD + "(\\d{4})-(\\d{2})-(\\d{2})", (m) =>
    isNaN(new Date(m[0].trim().slice(-10) + "T12:00:00")) ? null : m[0].trim().slice(-10),
  );
  take("due", LEAD + "(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?", (m) => {
    const [month, day] = monthComesFirst() ? [Number(m[1]), Number(m[2])] : [Number(m[2]), Number(m[1])];
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    // "1/2 of the book" is a fraction, not the second of January, unless a word like "on" or "by" says otherwise.
    if (!m[3] && COMMON_FRACTIONS.includes(`${m[1]}/${m[2]}`) && m[0].trim() === `${m[1]}/${m[2]}`) return null;
    if (!m[3]) return monthDay(month - 1, day);
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  });
  take("due", "(?:on\\s|by\\s|due\\s)?the\\s(\\d{1,2})(?:st|nd|rd|th)", (m) => {
    // "the 15th": this month's, or next month's once it has passed.
    const day = Number(m[1]);
    if (day < 1 || day > 31) return null;
    const date = new Date();
    if (date.getDate() > day) date.setMonth(date.getMonth() + 1, 1);
    date.setDate(day);
    return localDay(date);
  });

  const task = { title: title.replace(/\s+/g, " ").trim(), found };
  for (const each of found) {
    if (!(each.kind in task)) task[each.kind] = each.value;
    if (each.due && !found.some((other) => other.kind === "due")) task.due = each.due;
  }
  return task;
}
