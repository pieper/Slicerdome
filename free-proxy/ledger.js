// What free use has cost: for each visitor this month, and for everyone today and this month. One
// Durable Object keeps it all. It handles one call at a time, and admit() and settle() wait for
// nothing between reading and writing, so requests sent together cannot get past a limit together.
//
// Amounts are whole millionths of a dollar. Visitors are known only as a hash that changes each
// month (rules.js), and what is kept of a month is deleted when it is over.

import { DurableObject } from "cloudflare:workers";
import { dates } from "./rules.js";

const VERIFIED_MS = 24 * 3600 * 1000; // how long a visitor need not be checked again
const HOLD_MS = 5 * 60 * 1000; // a request not heard of for this long no longer counts as running
const MAX_RUNNING = 2; // requests of one visitor at a time

/** Ten minutes into the month (UTC) after a time, in ms. */
function nextMonth(time) {
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 10);
}

export class Ledger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS spent (key TEXT PRIMARY KEY, month TEXT NOT NULL, micro INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS verified (visitor TEXT PRIMARY KEY, month TEXT NOT NULL, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS holds (id TEXT PRIMARY KEY, month TEXT NOT NULL, visitor TEXT NOT NULL,
        day TEXT NOT NULL, micro INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
  }

  /** A limit in millionths of a dollar. One that is missing or not a number is 0: nothing is free then. */
  limit(name) {
    const dollars = Number(this.env[name]);
    return dollars > 0 ? Math.floor(dollars * 1e6) : 0;
  }

  spent(key) {
    return this.sql.exec("SELECT micro FROM spent WHERE key = ?", key).toArray()[0]?.micro ?? 0;
  }

  /** The visitor has passed the bot check. Returns the US$ left of their free share. */
  async verify(visitor) {
    const now = Date.now();
    const { month } = dates(now);
    this.sql.exec("INSERT OR REPLACE INTO verified (visitor, month, until) VALUES (?, ?, ?)", visitor, month, now + VERIFIED_MS);
    const left = Math.max(0, this.limit("CAP_IP") - this.spent(`visitor ${visitor}`)) / 1e6;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextMonth(now));
    return left;
  }

  /**
   * Charge a request its estimate before it is sent. Returns {id}, for settle(), or {refused}:
   * "verify" (the bot check first), "running", or the limit it would pass: "visitor", "day", "month".
   */
  admit(visitor, micro) {
    if (!(Number.isSafeInteger(micro) && micro > 0)) throw new Error("admit: not an amount");
    const now = Date.now();
    const { day, month } = dates(now);
    const until = this.sql.exec("SELECT until FROM verified WHERE visitor = ?", visitor).toArray()[0]?.until ?? 0;
    if (until < now) return { refused: "verify" };
    this.sql.exec("DELETE FROM holds WHERE at < ?", now - HOLD_MS); // stays charged
    const running = this.sql.exec("SELECT COUNT(*) AS n FROM holds WHERE visitor = ?", visitor).one().n;
    if (running >= MAX_RUNNING) return { refused: "running" };
    const limits = [[`visitor ${visitor}`, "CAP_IP", "visitor"], [`day ${day}`, "CAP_DAY", "day"], [`month ${month}`, "CAP_MONTH", "month"]];
    for (const [key, cap, refused] of limits) if (this.spent(key) + micro > this.limit(cap)) return { refused };
    for (const [key] of limits) {
      this.sql.exec("INSERT INTO spent (key, month, micro) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET micro = micro + excluded.micro", key, month, micro);
    }
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO holds (id, month, visitor, day, micro, at) VALUES (?, ?, ?, ?, ?, ?)", id, month, visitor, day, micro, now);
    return { id };
  }

  /** The request has ended: charge what it cost instead of the estimate, or keep the estimate when that is not known (null). */
  settle(id, micro) {
    const hold = this.sql.exec("SELECT * FROM holds WHERE id = ?", id).toArray()[0];
    if (!hold) return;
    if (Number.isSafeInteger(micro) && micro >= 0) {
      for (const key of [`visitor ${hold.visitor}`, `day ${hold.day}`, `month ${hold.month}`]) {
        this.sql.exec("UPDATE spent SET micro = micro + ? WHERE key = ?", micro - hold.micro, key);
      }
    }
    this.sql.exec("DELETE FROM holds WHERE id = ?", id);
  }

  /** At the start of a month: delete what was kept of the months before, and come back for this one's. */
  async alarm() {
    const now = Date.now();
    for (const table of ["spent", "verified", "holds"]) this.sql.exec(`DELETE FROM ${table} WHERE month < ?`, dates(now).month);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM verified").one().n) await this.ctx.storage.setAlarm(nextMonth(now));
  }
}
