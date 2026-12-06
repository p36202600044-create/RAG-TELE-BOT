import { Env, TelegramUser } from "./types";
import { ensureStockDb } from "./stock";

// Telegram admins = IDs in the TELEGRAM_ADMIN_IDS secret + IDs that redeemed a
// one-time invite code created on the password-protected admin page.

const INVITE_TTL_MS = 10 * 60 * 1000;
const FAIL_WINDOW_MS = 60 * 60 * 1000;
export const MAX_FAILS_PER_USER = 3;
export const MAX_FAILS_GLOBAL = 10; // stops many throwaway accounts guessing in parallel

export function envAdminIds(env: Env): string[] {
  return (env.TELEGRAM_ADMIN_IDS || "").split(/[\s,;]+/).map((id) => id.trim()).filter(Boolean);
}

export async function listDbAdmins(env: Env): Promise<{ user_id: string; name: string; added_at: string }[]> {
  if (!(await ensureStockDb(env))) return [];
  const res = await env.DB!.prepare(`SELECT user_id, name, added_at FROM telegram_admins ORDER BY added_at`).all<any>();
  return (res.results || []).map((r) => ({ user_id: String(r.user_id), name: String(r.name || ""), added_at: String(r.added_at) }));
}

export async function adminChatIds(env: Env): Promise<string[]> {
  const db = (await listDbAdmins(env)).map((a) => a.user_id);
  return Array.from(new Set([...envAdminIds(env), ...db]));
}

// Empty lists mean no Telegram admins, never "everyone".
export async function isTelegramAdmin(from: TelegramUser | undefined, env: Env): Promise<boolean> {
  if (!from) return false;
  const id = String(from.id);
  if (envAdminIds(env).includes(id)) return true;
  if (!(await ensureStockDb(env))) return false;
  return Boolean(await env.DB!.prepare(`SELECT 1 FROM telegram_admins WHERE user_id = ?`).bind(id).first());
}

export async function createAdminInvite(env: Env): Promise<{ code: string; expires_at: string }> {
  if (!(await ensureStockDb(env))) throw new Error("Database (D1) belum dikonfigurasi.");
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32^8 ≈ 10^12 codes
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  const expires_at = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await env.DB!.prepare(`DELETE FROM admin_invites WHERE expires_at < ?`).bind(new Date().toISOString()).run();
  await env.DB!.prepare(`INSERT INTO admin_invites (code, expires_at) VALUES (?, ?)`).bind(code, expires_at).run();
  return { code, expires_at };
}

export async function removeDbAdmin(env: Env, userId: string): Promise<boolean> {
  if (!(await ensureStockDb(env))) return false;
  const res = await env.DB!.prepare(`DELETE FROM telegram_admins WHERE user_id = ?`).bind(userId).run();
  return Number(res.meta?.changes || 0) > 0;
}

export type RedeemResult =
  | { ok: true }
  | { ok: false; reason: "locked" | "closed" | "invalid"; failsLeft: number; justClosed: boolean };

/** Throttled: 3 failures per Telegram ID per hour, 10 failures across everyone per hour. */
export async function redeemAdminInvite(env: Env, from: TelegramUser, rawCode: string): Promise<RedeemResult> {
  if (!(await ensureStockDb(env))) throw new Error("Database (D1) belum dikonfigurasi.");
  const userId = String(from.id);
  const now = new Date().toISOString();
  const since = new Date(Date.now() - FAIL_WINDOW_MS).toISOString();

  await env.DB!.prepare(`DELETE FROM admin_login_fails WHERE created_at < ?`).bind(since).run();
  const counts = await env.DB!.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(user_id = ?), 0) AS mine FROM admin_login_fails`
  ).bind(userId).first<any>();
  const mine = Number(counts?.mine || 0);
  const total = Number(counts?.total || 0);
  if (mine >= MAX_FAILS_PER_USER) return { ok: false, reason: "locked", failsLeft: 0, justClosed: false };
  if (total >= MAX_FAILS_GLOBAL) return { ok: false, reason: "closed", failsLeft: 0, justClosed: false };

  const code = rawCode.trim().toUpperCase();
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "";
  // Claim the code and add the admin in one transaction; changes() makes the
  // INSERT run only if this request claimed the (unused, unexpired) code.
  const [claim] = await env.DB!.batch([
    env.DB!.prepare(
      `UPDATE admin_invites SET used_by = ?1 WHERE code = ?2 AND used_by = '' AND expires_at > ?3`
    ).bind(userId, code, now),
    env.DB!.prepare(
      `INSERT OR REPLACE INTO telegram_admins (user_id, name, added_at) SELECT ?1, ?2, ?3 WHERE changes() = 1`
    ).bind(userId, name.slice(0, 80), now),
  ]);
  if (Number(claim.meta?.changes || 0) === 1) return { ok: true };

  await env.DB!.prepare(`INSERT INTO admin_login_fails (user_id, created_at) VALUES (?, ?)`).bind(userId, now).run();
  return {
    ok: false,
    reason: "invalid",
    failsLeft: MAX_FAILS_PER_USER - mine - 1,
    justClosed: total + 1 === MAX_FAILS_GLOBAL,
  };
}
