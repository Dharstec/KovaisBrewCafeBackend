/* Small input validators. Each returns a clean value or null. */

const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;

/** Round to paise; avoids 0.1 + 0.2 style drift in totals. */
function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** Positive integer id, or null. */
function toId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

/** Money amount >= 0 rounded to paise, or null. */
function toMoney(value, { max = 10000000 } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > max) return null;
  return round2(n);
}

/** Calendar date 'YYYY-MM-DD' that really exists, or null. */
function toDate(value) {
  if (typeof value !== 'string' || !DATE_RX.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
}

/** Trimmed string up to max chars; empty becomes null. */
function toText(value, max = 255) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

/** Local calendar date of the server, 'YYYY-MM-DD'. */
function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Days between two 'YYYY-MM-DD' dates (end - start). */
function daysBetween(start, end) {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
}

module.exports = { DATE_RX, round2, toId, toMoney, toDate, toText, today, daysBetween };
