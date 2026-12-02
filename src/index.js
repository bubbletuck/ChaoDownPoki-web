// Cloudflare Worker: Square online ordering backend + static site fallback.
//
// GET  /api/menu          → the ordering menu and prices (src/menu.js)
// GET  /api/status        → { busyExtra, busy, untilClose, turnstileSiteKey } → how busy we are (for pickup times)
// POST /api/quote         → { bowls, extras }               → exact subtotal, tax and total from Square
// POST /api/create-order  → { bowls, extras, customer, pickupNote, pickupMinutes, sourceId, expectedTotal,
//                             idempotencyKey, turnstileToken, tipPercent }
//                           (refused outside the ordering hours in src/menu.js, rate limited per IP,
//                           and needs a Turnstile token once Turnstile is set up)
//                           paymentMethod "giftCard": sourceId is a Square gift card
//                           paymentMethod "split": giftSourceId + giftAmount go on a gift card, the rest
//                           of the order and the tip on the card in sourceId
// POST /api/gift-card-balance → { sourceId }               → { balance } in cents (rate limited per IP)
//
// A bowl looks like:
//   { size: "regular", base: "white-rice", proteins: { salmon: 1, tuna: 1 }, prep: { salmon: "seared" },
//     sauces: ["ponzu"], sauceOn: ["protein"], toppings: ["avocado"], note: "", quantity: 1 }
// An extra (side, drink, dessert) looks like:
//   { id: "egg-roll", option: "4", quantity: 1 }
//
// Every price comes from src/menu.js. The browser only says what was picked.

import {
  MENU, bowlToLineItem, extraToLineItem, orderingStatus,
  prepMinutes, busyState, earliestPickup, pickupChoices, minutesUntilClose, normalizePhone, tipAmount,
} from "./menu.js";
import { upcomingHours } from "../ordering-hours.js";

const SQUARE_VERSION = "2025-01-23";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/menu") {
      // no-cache: browsers re-check after every deploy, so the page and prices never disagree
      return json(MENU, 200, { "Cache-Control": "no-cache" });
    }
    if (url.pathname === "/api/status" || url.pathname === "/api/quote" || url.pathname === "/api/create-order"
        || url.pathname === "/api/gift-card-balance") {
      // Names (never values) of missing settings, to make setup problems easy to spot
      const missing = ["SQUARE_ACCESS_TOKEN", "SQUARE_LOCATION_ID"].filter(name => !env[name]);
      if (missing.length) {
        console.log("Missing settings:", missing.join(", "));
        return json({ error: "Online ordering is not set up yet. Please call us to order.", missing }, 500);
      }
      if (url.pathname === "/api/status") return status(env);
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      if (url.pathname === "/api/create-order" || url.pathname === "/api/gift-card-balance") {
        const blocked = await rateLimited(ip, env);
        if (blocked) return json({ error: blocked }, 429);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      if (url.pathname === "/api/quote") return quote(body, env);
      if (url.pathname === "/api/gift-card-balance") {
        const res = await giftCardBalance(body, env);
        if (res.headers.get("X-Payment-Failed")) failedPayment(ip);  // guessing gift card numbers counts as declines
        return res;
      }
      // Bot check before anything touches Square
      if (!(await humanCheck(body.turnstileToken, ip, env))) {
        return json({ error: "Our security check didn't go through. Please wait a moment and try again.", turnstileFailed: true }, 403);
      }
      const res = await createOrder(body, env);
      if (res.headers.get("X-Payment-Failed")) failedPayment(ip);
      return res;
    }

    // Apple Pay domain check: Apple looks here for the file from the Square
    // Developer Dashboard, saved in the site as apple-pay-domain-association.txt
    if (url.pathname === "/.well-known/apple-developer-merchantid-domain-association") {
      return env.ASSETS.fetch(new Request(new URL("/apple-pay-domain-association.txt", url)));
    }

    return env.ASSETS.fetch(request);
  },
};

// Builds the Square order (line items + tax) from the cart, or returns { error }.
function buildOrder(body, env) {
  const bowls = Array.isArray(body?.bowls) ? body.bowls : [];
  const extras = Array.isArray(body?.extras) ? body.extras : [];
  if (bowls.length + extras.length === 0) return { error: "Your order is empty" };
  if (bowls.length + extras.length > MENU.maxBowlsPerOrder) return { error: "That's a big order! Please call us for catering." };

  const line_items = [];
  for (const bowl of bowls) {
    const { lineItem, error } = bowlToLineItem(bowl);
    if (error) return { error };
    line_items.push(lineItem);
  }
  for (const extra of extras) {
    const { lineItem, error } = extraToLineItem(extra);
    if (error) return { error };
    line_items.push(lineItem);
  }

  return {
    order: {
      location_id: env.SQUARE_LOCATION_ID,
      line_items,
      taxes: [{ uid: "sales-tax", name: MENU.taxName, percentage: MENU.taxPercent, scope: "ORDER" }],
    },
  };
}

function totals(order) {
  return {
    subtotal: order.total_money.amount - order.total_tax_money.amount,
    tax: order.total_tax_money.amount,
    total: order.total_money.amount,
    currency: order.total_money.currency,
  };
}

async function quote(body, env) {
  const { order, error } = buildOrder(body, env);
  if (error) return json({ error }, 400);

  const res = await square(env, "/v2/orders/calculate", { order });
  if (!res.ok) return json({ error: "Could not price your order", details: res.errors }, res.status);
  return json(totals(res.data.order));
}

async function createOrder(body, env) {
  const status = orderingStatus();
  if (!status.open) return json({ error: status.message, closed: true }, 403);

  const { order, error } = buildOrder(body, env);
  if (error) return json({ error }, 400);

  const { sourceId, customer = {}, pickupNote, expectedTotal, idempotencyKey } = body;
  const giftCard = body.paymentMethod === "giftCard";  // only changes the wording of payment errors
  const split = body.paymentMethod === "split";
  if (split && (typeof body.giftSourceId !== "string" || !body.giftSourceId || !Number.isInteger(body.giftAmount) || body.giftAmount <= 0)) {
    return json({ error: "Missing gift card details" }, 400);
  }

  if (typeof sourceId !== "string" || !sourceId) {
    return json({ error: "Missing payment details" }, 400);
  }
  const name = typeof customer.name === "string" ? customer.name.trim() : "";
  if (!name) return json({ error: "Please enter a name for pickup" }, 400);

  const phone = normalizePhone(customer.phone);
  if (!phone) return json({ error: "Please enter a valid 10-digit phone number, like (916) 555-0123" }, 400);

  // Tip: one of the % choices in src/menu.js, or none
  const tipPercent = Number(body.tipPercent ?? 0);
  if (tipPercent !== 0 && !MENU.tipPercents.includes(tipPercent)) return json({ error: "Please choose a tip" }, 400);

  // Pickup time: no sooner than this order takes to make, plus extra when we're busy
  const busyExtra = await busyExtraNow(env);
  const earliest = earliestPickup(prepMinutes(body.bowls, body.extras), busyExtra);
  const choices = pickupChoices(earliest);
  const pickupMinutes = Number(body.pickupMinutes);
  if (!choices.length) {
    const { today } = upcomingHours(MENU.hours);
    const early = today.early ? `We're closing early today at ${today.closeLabel} for ${today.name}, so it's` : "It's";
    return json({ error: `${early} too close to closing time for online orders. Please call us at (916) 918-2936.`, closed: true }, 403);
  }
  if (!choices.includes(pickupMinutes)) {
    return json({
      error: `The earliest pickup for your order is now about ${choices[0]} minutes${busyExtra ? " because we just got busy" : ""}. Please pick a new time.`,
      pickupChanged: true, ...statusFor(busyExtra),
    }, 409);
  }
  const pickupAt = new Date(Date.now() + pickupMinutes * 60000);
  const pickupTime = clockTime(pickupAt);

  // One key per checkout attempt from the browser, so a retried request
  // can't create a second order or charge the card twice.
  const key = typeof idempotencyKey === "string" && /^[\w-]{16,40}$/.test(idempotencyKey)
    ? idempotencyKey
    : crypto.randomUUID();

  // A scheduled pickup shows the time on Square's order screen; the ticket name
  // ("Maria @ 7:40 PM") makes it easy to match orders to customers at the counter.
  const note = typeof pickupNote === "string" ? pickupNote.trim() : "";
  const pickupDetails = {
    recipient: { display_name: name.slice(0, 255), phone_number: phone },
    schedule_type: "SCHEDULED",
    pickup_at: pickupAt.toISOString(),
    note: `Pickup ~${pickupTime} (ordered for ${pickupMinutes} min).${note ? " " + note : ""}`.slice(0, 500),
  };
  order.fulfillments = [{ type: "PICKUP", state: "PROPOSED", pickup_details: pickupDetails }];
  order.ticket_name = `${name.slice(0, 18)} @ ${pickupTime}`.slice(0, 30);

  // 1. Create the order with a PICKUP fulfillment.
  const orderRes = await square(env, "/v2/orders", { idempotency_key: `${key}-order`, order });
  if (!orderRes.ok) {
    return json({ error: "We couldn't create your order. Please try again.", details: orderRes.errors }, orderRes.status);
  }
  const created = orderRes.data.order;

  // Never charge a different amount from the one the customer saw.
  if (Number.isInteger(expectedTotal) && expectedTotal !== created.total_money.amount) {
    return json({ error: "Your total changed. Please review your order and try again.", ...totals(created) }, 409);
  }

  const tip = tipAmount(totals(created).subtotal, tipPercent);
  if (split) return splitPayment({ env, key, created, tip, cardSource: sourceId, giftSource: body.giftSourceId, giftAmount: body.giftAmount, pickupMinutes, pickupTime });

  // 2. Charge the card for the order total plus the tip, and attach the payment to the order.
  const paymentRes = await square(env, "/v2/payments", {
    idempotency_key: `${key}-pay`,
    source_id: sourceId,
    amount_money: created.total_money,
    ...(tip > 0 && { tip_money: { amount: tip, currency: created.total_money.currency } }),
    order_id: created.id,
    location_id: env.SQUARE_LOCATION_ID,
    autocomplete: true,
  });
  if (!paymentRes.ok) {
    // A gift card without enough on it: the page offers to split the payment with a card
    const short = giftCard && ["INSUFFICIENT_FUNDS", "GIFT_CARD_AVAILABLE_AMOUNT"].includes(paymentRes.errors[0]?.code);
    return json({ error: paymentMessage(paymentRes.errors, giftCard), details: paymentRes.errors, ...(short && { giftCardShort: true }) },
      paymentRes.status, { "X-Payment-Failed": "1" });
  }
  const payment = paymentRes.data.payment;
  busy.orderTimes = [...busy.orderTimes, Date.now()];  // count it right away so the next customer sees the busier kitchen

  return json({
    orderId: created.id,
    paymentId: payment.id,
    status: payment.status,
    receiptUrl: payment.receipt_url,
    pickupMinutes,
    pickupTime,
    ...totals(created),
    tip,
    totalPaid: created.total_money.amount + tip,
  });
}

// ---------- Gift cards ----------

// In a split payment the card pays at least this much of the order (before the tip),
// so the card charge is never a few cents. Same as SPLIT_CARD_MIN in order.js.
const SPLIT_CARD_MIN = 100;

// The balance on a Square gift card, from a gift card token made by the page
async function giftCardBalance(body, env) {
  if (typeof body.sourceId !== "string" || !body.sourceId) return json({ error: "Missing gift card details" }, 400);
  const res = await square(env, "/v2/gift-cards/from-nonce", { nonce: body.sourceId });
  const card = res.ok ? res.data.gift_card : null;
  if (!card) {
    return json({ error: "We couldn't find that gift card. Please check the number." }, res.status || 400, { "X-Payment-Failed": "1" });
  }
  if (card.state !== "ACTIVE") return json({ error: "That gift card isn't active. Please pay with a card instead." }, 400);
  return json({ balance: card.balance_money?.amount ?? 0 });
}

// Pays one order with a Square gift card plus a card. Square only allows this as:
// a gift card payment on hold (partial authorization, never more than its balance),
// a card payment on hold for the rest plus the tip (tips can't go on a partial gift
// card payment), then PayOrder to take both. If any step fails, the holds are
// cancelled so nothing is charged.
async function splitPayment({ env, key, created, tip, cardSource, giftSource, giftAmount, pickupMinutes, pickupTime }) {
  const total = created.total_money.amount;
  const currency = created.total_money.currency;
  const money = amount => ({ amount, currency });
  if (giftAmount > total - SPLIT_CARD_MIN) {
    return json({ error: "Your total changed. Please review your order and try again.", ...totals(created) }, 409);
  }
  const cancel = ids => Promise.all(ids.map(id => square(env, `/v2/payments/${id}/cancel`, {})));
  const failed = (message, details, ids = []) => cancel(ids).then(() =>
    json({ error: message, details }, 400, { "X-Payment-Failed": "1" }));

  // 1. Hold the gift card amount the customer agreed to
  const giftRes = await square(env, "/v2/payments", {
    idempotency_key: `${key}-gift`,
    source_id: giftSource,
    amount_money: money(giftAmount),
    accept_partial_authorization: true,
    autocomplete: false,
    order_id: created.id,
    location_id: env.SQUARE_LOCATION_ID,
  });
  if (!giftRes.ok) return failed(paymentMessage(giftRes.errors, true), giftRes.errors);
  const gift = giftRes.data.payment;
  // Less on the card than when they checked: don't charge the card more than they saw
  if (gift.amount_money.amount < giftAmount) {
    return cancel([gift.id]).then(() => json({ error: "Your gift card balance has changed. Please check it again. Nothing was charged.", recheckGift: true }, 409));
  }

  // 2. Hold the rest of the order plus the tip on the card
  const cardRes = await square(env, "/v2/payments", {
    idempotency_key: `${key}-pay`,
    source_id: cardSource,
    amount_money: money(total - giftAmount),
    ...(tip > 0 && { tip_money: money(tip) }),
    autocomplete: false,
    order_id: created.id,
    location_id: env.SQUARE_LOCATION_ID,
  });
  if (!cardRes.ok) {
    return failed(paymentMessage(cardRes.errors).replace("Your card was not charged.", "Nothing was charged."), cardRes.errors, [gift.id]);
  }
  const cardPayment = cardRes.data.payment;

  // 3. Take both payments and mark the order paid
  const payRes = await square(env, `/v2/orders/${created.id}/pay`, {
    idempotency_key: `${key}-payorder`,
    payment_ids: [gift.id, cardPayment.id],
  });
  if (!payRes.ok) {
    return failed("Payment didn't go through. Nothing was charged. Please try again.", payRes.errors, [gift.id, cardPayment.id]);
  }
  busy.orderTimes = [...busy.orderTimes, Date.now()];

  return json({
    orderId: created.id,
    paymentId: cardPayment.id,
    status: "COMPLETED",
    receiptUrl: cardPayment.receipt_url,
    pickupMinutes,
    pickupTime,
    ...totals(created),
    tip,
    giftCardPaid: giftAmount,
    cardPaid: total - giftAmount + tip,
    totalPaid: total + tip,
  });
}

// ---------- Spam and card-fraud protection ----------

// Limits on order attempts from one IP address:
//   ORDER_LIMITER (wrangler.jsonc ratelimits): a few attempts a minute, across all of Cloudflare
//   FAILED_PAYMENTS_MAX declined cards per FAILED_PAYMENTS_MINUTES, which stops people
//   trying stolen cards one after another. Kept in this Worker's memory, so it's a
//   best-effort count per Cloudflare server.
const FAILED_PAYMENTS_MAX = 5;
const FAILED_PAYMENTS_MINUTES = 15;
const failedPayments = new Map();  // ip → [times]

function recentFailures(ip) {
  const since = Date.now() - FAILED_PAYMENTS_MINUTES * 60000;
  const times = (failedPayments.get(ip) || []).filter(t => t > since);
  if (times.length) failedPayments.set(ip, times); else failedPayments.delete(ip);
  return times;
}

function failedPayment(ip) {
  failedPayments.set(ip, [...recentFailures(ip), Date.now()]);
}

// An error message if this IP should wait, or null
async function rateLimited(ip, env) {
  if (recentFailures(ip).length >= FAILED_PAYMENTS_MAX) {
    return "Too many declined cards. Please wait a few minutes, or call us at (916) 918-2936 to order.";
  }
  if (env.ORDER_LIMITER) {
    try {
      const { success } = await env.ORDER_LIMITER.limit({ key: ip });
      if (!success) return "Too many tries in a short time. Please wait a minute and try again.";
    } catch (err) {
      console.log("Rate limiter unavailable:", err);  // don't block real customers
    }
  }
  return null;
}

// Cloudflare Turnstile ("are you human"). On only when both keys are set:
// TURNSTILE_SITE_KEY (wrangler.jsonc vars) and TURNSTILE_SECRET_KEY (dashboard Secret).
const turnstileOn = env => !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY);

async function humanCheck(token, ip, env) {
  if (!turnstileOn(env)) return true;  // not set up yet
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET_KEY);
  form.append("response", token);
  if (ip !== "unknown") form.append("remoteip", ip);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const data = await res.json();
    if (!data.success) console.log("Turnstile failed:", data["error-codes"]);
    return !!data.success;
  } catch (err) {
    console.log("Turnstile check unavailable:", err);
    return false;
  }
}

// ---------- Busy-kitchen pickup times ----------

// When recent paid online pickup orders still being made were placed (ms).
// Orders marked ready or done don't count. Cached for 20s so a page full of
// customers doesn't hammer Square.
let busy = { at: 0, live: false, orderTimes: [] };
async function recentOrderTimes(env) {
  if (Date.now() - busy.at < 20000) return busy.orderTimes;
  const since = new Date(Date.now() - MENU.pickup.countOrdersFromLastMinutes * 60000).toISOString();
  const res = await square(env, "/v2/orders/search", {
    location_ids: [env.SQUARE_LOCATION_ID],
    limit: 500,
    query: {
      filter: {
        state_filter: { states: ["OPEN"] },
        date_time_filter: { created_at: { start_at: since } },
        fulfillment_filter: { fulfillment_types: ["PICKUP"], fulfillment_states: ["PROPOSED", "RESERVED"] },
      },
      sort: { sort_field: "CREATED_AT", sort_order: "DESC" },
    },
  });
  if (!res.ok) {  // Square hiccup: keep the last known times
    busy.live = false;
    return busy.orderTimes;
  }
  // Only paid orders: a declined card leaves an unpaid order behind that nobody is making
  const orderTimes = (res.data.orders || []).filter(o => o.tenders?.length).map(o => Date.parse(o.created_at));
  busy = { at: Date.now(), live: true, orderTimes };
  return orderTimes;
}

// How many minutes to add to pickup times right now
const busyExtraNow = async env => busyState(await recentOrderTimes(env)).busyExtra;

// The page works out each order's earliest pickup from these
function statusFor(busyExtra) {
  return {
    busyExtra,
    busy: busyExtra > 0,
    untilClose: minutesUntilClose(),  // null when hours aren't enforced
    live: !!busy.live,  // false = couldn't check Square, so showing normal times
  };
}

async function status(env) {
  return json({
    ...statusFor(await busyExtraNow(env)),
    turnstileSiteKey: turnstileOn(env) ? env.TURNSTILE_SITE_KEY : null,  // public; the page shows the check when set
  });
}

// "7:40 PM" in the shop's time zone
function clockTime(date) {
  return new Intl.DateTimeFormat("en-US", { timeZone: MENU.hours.timeZone, hour: "numeric", minute: "2-digit" }).format(date);
}

function paymentMessage(errors = [], giftCard = false) {
  const code = errors[0]?.code;
  if (giftCard) {
    switch (code) {
      case "INSUFFICIENT_FUNDS":
      case "GIFT_CARD_AVAILABLE_AMOUNT":
        return "Your gift card doesn't have enough on it for this order. You can split the payment between your gift card and a card, or pay with just a card. Your gift card was not charged.";
      case "CARD_DECLINED":
      case "GENERIC_DECLINE":
      case "INVALID_CARD":
      case "CARD_NOT_SUPPORTED":
        return "That gift card didn't work. Please check the number, or pay with a card.";
      default:
        return "Payment didn't go through. Your gift card was not charged. Please try again.";
    }
  }
  switch (code) {
    case "CARD_DECLINED":
    case "GENERIC_DECLINE":
    case "INSUFFICIENT_FUNDS":
      return "Your card was declined. Please try another card.";
    case "CVV_FAILURE":
    case "INVALID_CARD":
      return "Please check your card's security code and try again.";
    case "ADDRESS_VERIFICATION_FAILURE":
    case "INVALID_POSTAL_CODE":
      return "Please check your card's ZIP code and try again.";
    case "INVALID_EXPIRATION":
    case "CARD_EXPIRED":
      return "Please check your card's expiration date.";
    default:
      return "Payment didn't go through. Your card was not charged. Please try again.";
  }
}

async function square(env, path, payload) {
  const base = env.SQUARE_ENVIRONMENT === "sandbox"
    ? "https://connect.squareupsandbox.com"
    : "https://connect.squareup.com";

  const res = await fetch(base + path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Only pass Square's error codes/details to the client, not the raw response.
    const errors = (data.errors || []).map(({ code, detail, category }) => ({ code, detail, category }));
    console.log(`Square ${path} failed`, res.status, JSON.stringify(errors));
    return { ok: false, status: res.status >= 500 ? 502 : 400, errors };
  }
  return { ok: true, data };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}
