/**
 * Sir's own line without ElevenLabs: Polly Brian speaks, Twilio listens, and the one shared brain
 * (the same brain as the app and the briefing call) answers. Also the guard that keeps his call
 * alive when an ElevenLabs session is refused or dies (past-due plan, credits gone, socket closed).
 */
import { FALLBACK_SAY_VOICE } from "./calls";
import { dbFirst, dbRun, getState, setState } from "./db";
import { nowIso } from "./http";
import type { Env } from "./types";

/** A stream that ends sooner than this after the hand-off is a refused or broken session, not a goodbye. */
export const EARLY_DROP_MS = 25_000;
/** After an early drop, skip ElevenLabs for this long and answer with Brian straight away. */
export const SKIP_ELEVEN_MS = 30 * 60_000;
/** Below this many credits left, a call would die mid-sentence, so Brian answers. */
export const MIN_ELEVEN_CREDITS = 1_500;
const HEALTH_KEY = "eleven_voice_health";
const DOWN_KEY = "eleven_voice_down_until";
const HEALTH_TTL_MS = 10 * 60_000;
const BAD_STATUS = new Set(["past_due", "unpaid", "canceled", "cancelled", "incomplete", "incomplete_expired", "paused"]);
const MAX_TURNS = 30;
const MAX_SILENCES = 2;

export interface ElevenHealth {
  ok: boolean;
  reason: string;
}

/**
 * Reads the ElevenLabs plan. Unhealthy only on a clear signal (bad billing status, credits nearly gone,
 * or a reset date long past, which is how a past-due plan shows). Anything unreadable counts as healthy,
 * so a slow API never blocks George.
 */
export function judgeSubscription(body: unknown, now = Date.now()): ElevenHealth {
  if (!body || typeof body !== "object") return { ok: true, reason: "unread" };
  const b = body as { status?: unknown; character_count?: unknown; character_limit?: unknown; next_character_count_reset_unix?: unknown };
  const status = typeof b.status === "string" ? b.status.toLowerCase() : "";
  if (BAD_STATUS.has(status)) return { ok: false, reason: `status_${status}` };
  const used = Number(b.character_count);
  const limit = Number(b.character_limit);
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && limit - used < MIN_ELEVEN_CREDITS) {
    return { ok: false, reason: "credits_low" };
  }
  const reset = Number(b.next_character_count_reset_unix);
  if (Number.isFinite(reset) && reset > 0 && reset * 1000 < now - 6 * 3_600_000) return { ok: false, reason: "reset_overdue" };
  return { ok: true, reason: status || "ok" };
}

/** Whether George (ElevenLabs) should take Sir's call. Cached for ten minutes; fresh=true skips the cache. */
export async function elevenVoiceHealth(env: Env, fresh = false, now = Date.now()): Promise<ElevenHealth> {
  const flag = (env.ELEVENLABS_FORCE_POLLY ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(flag)) return { ok: false, reason: "forced_polly" };
  const downUntil = Number((await getState(env, DOWN_KEY).catch(() => null)) ?? 0);
  if (!fresh && downUntil > now) return { ok: false, reason: "recent_drop" };
  if (!fresh) {
    const cached = await getState(env, HEALTH_KEY).catch(() => null);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as { ok: boolean; reason: string; at: number };
        if (typeof parsed.at === "number" && now - parsed.at < HEALTH_TTL_MS) return { ok: parsed.ok, reason: parsed.reason };
      } catch {
        /* re-read below */
      }
    }
  }
  const key = (env.ELEVENLABS_API_KEY ?? "").trim();
  if (!key) return { ok: false, reason: "no_key" };
  let health: ElevenHealth = { ok: true, reason: "unread" };
  try {
    const response = await fetch("https://api.elevenlabs.io/v1/user/subscription", {
      headers: { "xi-api-key": key },
      signal: AbortSignal.timeout(2_500),
    });
    if (response.status === 401 || response.status === 402) health = { ok: false, reason: `http_${response.status}` };
    else if (response.ok) health = judgeSubscription(await response.json().catch(() => null), now);
  } catch {
    health = { ok: true, reason: "unread" };
  }
  await setState(env, HEALTH_KEY, JSON.stringify({ ...health, at: now })).catch(() => undefined);
  return health;
}

/** Marks ElevenLabs down for a while after a session died in the first seconds. */
export async function markElevenDown(env: Env, now = Date.now()): Promise<void> {
  await setState(env, DOWN_KEY, String(now + SKIP_ELEVEN_MS)).catch(() => undefined);
}

/** Adds an action to ElevenLabs' <Connect>, so Twilio asks us what to do when the stream ends instead of hanging up. */
export function withStreamGuard(twiml: string, action: string): string {
  if (!/<Connect\b/i.test(twiml)) return twiml;
  const attr = `action="${escapeXml(action)}" method="POST"`;
  return twiml.replace(/<Connect\b([^>]*?)(\/?)>/i, (_m, rest: string, self: string) => {
    const cleaned = rest.replace(/\s+(?:action|method)\s*=\s*("[^"]*"|'[^']*')/gi, "");
    return `<Connect${cleaned} ${attr}${self}>`;
  });
}

export function ownerVoiceAction(origin: string, id: string, quiet = 0): string {
  return `${httpsOrigin(origin)}/calls/owner-voice/${id}${quiet ? `?q=${quiet}` : ""}`;
}

export function streamEndedAction(origin: string, id: string): string {
  return `${httpsOrigin(origin)}/calls/eleven-ended/${id}`;
}

/** Brian speaks inside a Gather so Sir can barge in; silence comes back to us rather than ending the call. */
export function ownerVoiceTwiml(line: string, action: string): string {
  const say = line ? `<Say language="en-GB" voice="${FALLBACK_SAY_VOICE}">${escapeXml(line)}</Say>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="en-GB" speechTimeout="auto" timeout="6" actionOnEmptyResult="true" action="${escapeXml(action)}" method="POST">${say}</Gather><Redirect method="POST">${escapeXml(action)}</Redirect></Response>`;
}

function goodbye(line: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB" voice="${FALLBACK_SAY_VOICE}">${escapeXml(line)}</Say><Hangup/></Response>`;
}

export function saidGoodbye(speech: string): boolean {
  return /^\s*(?:ok(?:ay)?[, ]+)?(?:good\s*bye|bye(?:\s*bye)?|cheerio|that(?:'s| is) (?:all|it)|hang up|speak (?:to you )?later|see you|ta[- ]?ra|later)\b/i.test(speech);
}

/** One spoken turn on Sir's line with Brian. */
export async function ownerVoiceTurn(env: Env, id: string, speech: string, origin: string, quiet: number): Promise<string> {
  if (!/^call_[A-Za-z0-9]+$/.test(id)) return goodbye("Sorry, Sir, this call is not set up. Goodbye.");
  const row = await dbFirst<{ transcript_json: string | null; status: string }>(
    env,
    "SELECT transcript_json, status FROM outbound_calls WHERE id = ?",
    [id],
  ).catch(() => null);
  const lines = readLines(row?.transcript_json ?? null);
  const heard = speech.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!heard) {
    if (quiet >= MAX_SILENCES) return goodbye("I'll let you go, Sir. Ring me any time.");
    return ownerVoiceTwiml(quiet === 0 ? "I'm still here, Sir." : "Are you there, Sir?", ownerVoiceAction(origin, id, quiet + 1));
  }
  lines.push({ role: "user", text: heard });
  if (saidGoodbye(heard) || lines.filter((l) => l.role === "user").length > MAX_TURNS) {
    const bye = "Very good, Sir. Goodbye.";
    lines.push({ role: "assistant", text: bye });
    await saveLines(env, id, lines, "completed");
    return goodbye(bye);
  }
  const { rememberLine, brainReply } = await import("./brain");
  await rememberLine(env, { source: "call", role: "user", body: heard, ref: id }).catch(() => false);
  // Twilio waits 15 seconds for a webhook, so the brain gets a hard budget.
  const answer = await brainReply(env, "app", { budget: { timeoutMs: 6_000, budgetMs: 11_000 } }).catch(() => null);
  const text = answer?.text || "Forgive me, Sir, I lost my train of thought. Say that again?";
  await rememberLine(env, { source: "call", role: "assistant", body: text, ref: id }).catch(() => false);
  lines.push({ role: "assistant", text });
  await saveLines(env, id, lines, "in_progress");
  return ownerVoiceTwiml(text, ownerVoiceAction(origin, id));
}

/** Opening TwiML when Brian answers Sir's call from the start. */
export async function ownerVoiceOpening(env: Env, id: string, greeting: string, origin: string, note = ""): Promise<string> {
  const line = note ? `${greeting} ${note}` : greeting;
  await saveLines(env, id, [{ role: "assistant", text: line }], "in_progress");
  return ownerVoiceTwiml(line, ownerVoiceAction(origin, id));
}

/**
 * Twilio's <Connect action>: the ElevenLabs stream ended while Sir is still on the line.
 * Early end (refused session) or a broken plan: carry on with Brian. Otherwise George said goodbye: hang up.
 */
export async function streamEnded(env: Env, id: string, origin: string, now = Date.now()): Promise<string> {
  if (!/^call_[A-Za-z0-9]+$/.test(id)) return "<Response><Hangup/></Response>";
  const row = await dbFirst<{ created_at: string; updated_at: string | null }>(
    env,
    "SELECT created_at, updated_at FROM outbound_calls WHERE id = ?",
    [id],
  ).catch(() => null);
  const started = row ? Date.parse(row.created_at) : NaN;
  const early = Number.isFinite(started) && now - started < EARLY_DROP_MS;
  if (early) {
    await markElevenDown(env, now);
    console.error("elevenlabs stream ended early, Brian takes over", JSON.stringify({ call: id, ms: now - started }));
    return ownerVoiceOpening(env, id, "Apologies, Sir, my main voice dropped out.", origin, "I'm still here. What can I do for you?");
  }
  const health = await elevenVoiceHealth(env, true, now);
  if (!health.ok) {
    await markElevenDown(env, now);
    console.error("elevenlabs stream ended on a broken plan, Brian takes over", JSON.stringify({ call: id, reason: health.reason }));
    return ownerVoiceOpening(env, id, "Apologies, Sir, my main voice has run out.", origin, "I'm carrying on in my standby voice. Where were we?");
  }
  return "<Response><Hangup/></Response>";
}

type Line = { role: "user" | "assistant"; text: string };

function readLines(raw: string | null): Line[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as { role?: string; text?: string; message?: string }[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((t) => ({ role: t.role === "user" || t.role === "them" ? ("user" as const) : ("assistant" as const), text: String(t.text ?? t.message ?? "") }))
      .filter((t) => t.text)
      .slice(-80);
  } catch {
    return [];
  }
}

async function saveLines(env: Env, id: string, lines: Line[], status: string): Promise<void> {
  await dbRun(env, "UPDATE outbound_calls SET transcript_json = ?, status = ?, updated_at = ? WHERE id = ?", [
    JSON.stringify(lines.slice(-80)),
    status,
    nowIso(),
    id,
  ]).catch(() => undefined);
}

function httpsOrigin(origin: string): string {
  const url = new URL(origin);
  url.protocol = "https:";
  return url.origin;
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
