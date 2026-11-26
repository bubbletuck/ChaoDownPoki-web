const HOLIDAY_CLOSE = "15:30";
const FIXED_HOLIDAYS = {
  "01-01": { closedFor: "New Year's Day" },
  "12-24": { close: HOLIDAY_CLOSE },
  "12-25": { closedFor: "Christmas Day" },
  "12-31": { close: HOLIDAY_CLOSE },
};

function holidayFor(date) {
  const fixed = FIXED_HOLIDAYS[date.toISOString().slice(5, 10)];
  if (fixed) return fixed;
  if (date.getUTCMonth() !== 10) return {};

  const day = date.getUTCDate();
  const weekday = date.getUTCDay();
  if (weekday === 4 && day >= 22 && day <= 28) return { closedFor: "Thanksgiving" };
  if (weekday === 3 && day >= 21 && day <= 27) return { close: HOLIDAY_CLOSE };
  return {};
}

const toMinutes = time => {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
};

const label = minutes =>
  `${Math.floor(minutes / 60) % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${minutes < 720 ? "AM" : "PM"}`;

function shopDay(hours, now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: hours.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(now).map(p => [p.type, p.value])
  );
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  // Use a UTC date to do calendar arithmetic on the shop's local date.
  const date = new Date(`${dateKey}T00:00:00Z`);
  const holiday = holidayFor(date);
  return {
    date,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    close: toMinutes(holiday.close ?? hours.close),
    shortened: Boolean(holiday.close),
    closedFor: holiday.closedFor,
    closed: Boolean(holiday.closedFor) || hours.closedDates.includes(dateKey),
  };
}

export function orderingStatus(hours, now = new Date()) {
  if (!hours.enforced) return { open: true, message: "" };
  const day = shopDay(hours, now);
  const open = toMinutes(hours.open);
  const lastOrder = day.close - hours.lastOrderMinutes;
  const accepting = day.minutes >= open && day.minutes < lastOrder;

  if (day.closedFor) {
    return { open: false, message: `We're closed for ${day.closedFor} today. Online ordering will resume tomorrow at ${label(open)}.` };
  }
  if (day.closed) {
    return { open: false, message: "We're closed today, so online ordering is off. Please check back tomorrow." };
  }
  if (day.shortened) {
    const tomorrow = new Date(day.date);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const { closedFor } = holidayFor(tomorrow);
    const tomorrowNotice = closedFor ? ` We're closed tomorrow for ${closedFor}.` : "";
    const ended = day.minutes >= lastOrder ? "Online ordering has ended for today. " : "";
    return {
      open: accepting,
      message: `${ended}Today's online ordering hours are ${label(open)}–${label(lastOrder)}.${tomorrowNotice}`,
    };
  }
  if (day.minutes < open) {
    return { open: false, message: `Online ordering opens today at ${label(open)}. You can build your order now and check out then.` };
  }
  if (!accepting) {
    return { open: false, message: `Online ordering is closed for today (last orders at ${label(lastOrder)}). We start taking orders again at ${label(open)}.` };
  }
  return { open: true, message: `Taking online orders until ${label(lastOrder)} today.` };
}

// Pickup times must fit before the day's closing time.
export function minutesUntilClose(hours, now = new Date()) {
  if (!hours.enforced) return null;
  const day = shopDay(hours, now);
  return day.closed ? 0 : day.close - day.minutes;
}
