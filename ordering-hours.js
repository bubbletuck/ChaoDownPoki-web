// ================================================================
// Store and online ordering hours on holidays. Used by both the order
// page (order.js) and the Worker (src/menu.js), so they always agree.
// Regular hours and one-off closures are in MENU.hours in src/menu.js.
// The holiday list shown to customers is in hours.html.
// ================================================================

// Give a holiday `closed: true`, or its own `close` time.
export const HOLIDAYS = {
  newYearsDay:     { name: "New Year's Day",   closed: true },
  easter:          { name: "Easter",           closed: true },
  halloween:       { name: "Halloween",        close: "15:30" },
  thanksgivingEve: { name: "Thanksgiving Eve", close: "15:30" },
  thanksgiving:    { name: "Thanksgiving",     closed: true },
  christmasEve:    { name: "Christmas Eve",    close: "15:30" },
  christmas:       { name: "Christmas Day",    closed: true },
};

const ymd = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

// Each holiday's date in one year → { "YYYY-MM-DD": key in HOLIDAYS }
export function holidayDates(year) {
  // Thanksgiving: 4th Thursday of November
  const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const thanks = 1 + (4 - nov1 + 7) % 7 + 21;
  // Easter Sunday (Gregorian calendar)
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - g + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return {
    [ymd(year, 1, 1)]: "newYearsDay",
    [ymd(year, Math.floor(n / 31), n % 31 + 1)]: "easter",
    [ymd(year, 10, 31)]: "halloween",
    [ymd(year, 11, thanks - 1)]: "thanksgivingEve",
    [ymd(year, 11, thanks)]: "thanksgiving",
    [ymd(year, 12, 24)]: "christmasEve",
    [ymd(year, 12, 25)]: "christmas",
  };
}

// Hours for a "YYYY-MM-DD" date → { closed, open, close, name } (name is "" on a normal day)
export function hoursOn(hours, date) {
  if (hours.closedDates.includes(date)) return { closed: true, name: "" };
  const holiday = HOLIDAYS[holidayDates(Number(date.slice(0, 4)))[date]];
  return { closed: false, open: hours.open, close: hours.close, ...holiday, name: holiday?.name || "" };
}

const toMinutes = time => {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
};

const label = minutes =>
  `${Math.floor(minutes / 60) % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${minutes < 720 ? "AM" : "PM"}`;

// The shop's date and minutes since midnight
function shopClock(hours, now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: hours.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(now).map(p => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function nextDate(date) {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

// Is online ordering open right now? Returns { open, message }.
export function orderingStatus(hours, now = new Date()) {
  if (!hours.enforced) return { open: true, message: "" };
  const { date, minutes } = shopClock(hours, now);
  const day = hoursOn(hours, date);

  if (day.closed) {
    return { open: false, message: `We're closed today${day.name ? ` for ${day.name}` : ""}, so online ordering is off.` };
  }
  const open = toMinutes(day.open);
  const lastOrder = toMinutes(day.close) - hours.lastOrderMinutes;
  const holiday = day.name ? `${day.name} hours today. ` : "";
  if (minutes < open) {
    return { open: false, message: `${holiday}Online ordering opens today at ${label(open)}. You can build your order now and check out then.` };
  }
  if (minutes >= lastOrder) {
    const tomorrow = hoursOn(hours, nextDate(date));
    const next = tomorrow.closed
      ? `We're closed tomorrow${tomorrow.name ? ` for ${tomorrow.name}` : ""}.`
      : `We start taking orders again tomorrow at ${label(toMinutes(tomorrow.open))}.`;
    return { open: false, message: `${holiday}Online ordering is closed for today (last orders at ${label(lastOrder)}). ${next}` };
  }
  return { open: true, message: `${holiday}Taking online orders until ${label(lastOrder)} today.` };
}

// Today's and tomorrow's hours, for notices. Each day is hoursOn() plus
// `early` (a holiday that closes before the regular time) and `closeLabel` ("3:30 PM").
export function upcomingHours(hours, now = new Date()) {
  const { date } = shopClock(hours, now);
  const describe = day => ({
    ...day,
    early: !day.closed && !!day.name && toMinutes(day.close) < toMinutes(hours.close),
    closeLabel: day.closed ? "" : label(toMinutes(day.close)),
  });
  return { today: describe(hoursOn(hours, date)), tomorrow: describe(hoursOn(hours, nextDate(date))) };
}

// Minutes until today's closing time, or null when hours aren't enforced.
// Pickup times must fit before it.
export function minutesUntilClose(hours, now = new Date()) {
  if (!hours.enforced) return null;
  const { date, minutes } = shopClock(hours, now);
  const day = hoursOn(hours, date);
  return day.closed ? 0 : toMinutes(day.close) - minutes;
}
