import { dbAll, dbRun } from "./db";
import { apiError, asString, isRecord, json, newId, nowIso, readJson } from "./http";
import { CHAT_FALLBACK, completeChat, type ChatMessage, type LlmTool } from "./llm";
import { spokenAnswer } from "./live-answer";
import { buildBriefing } from "./briefing";
import { parseToolArgs, toolsForNames } from "./tools";
import type { Env } from "./types";

/** George. The same ElevenLabs voice the phone line and the iPhone use. */
export const GEORGE_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";

export const BRAIN_REVISION = "brain-1";

/** Shared identity. Call scripts, SMS, and the app all start from this. */
export const BRAIN_IDENTITY = [
  "You are J.A.R.V.I.S., Master Hadi's personal assistant.",
  "Your voice is George, the British voice. British English.",
  "When you speak to him, call him Sir.",
  "On a telephone call to anyone else, refer to him only as Master Hadi. Never call him Sohail.",
].join(" ");

/** Identity plus the one tool set. SMS and the app both use this. */
export const BRAIN_PERSONA = [
  BRAIN_IDENTITY,
  "You can place a call, shop around for quotes, send an SMS, set a reminder, give the briefing, and queue an approval.",
  "Anything that goes out to a third party waits until he approves it.",
  "Never say a call is ringing or a text has been sent until the tool result says it happened.",
  "Do not pay, buy, charge a card, or invent phone numbers.",
].join(" ");

export type BrainSource = "sms" | "call" | "app";
export type BrainRole = "user" | "assistant";

export interface BrainTurn {
  id: string;
  source: BrainSource;
  role: BrainRole;
  body: string;
  ref: string | null;
  created_at: string;
}

export interface BrainAnswer {
  text: string;
  error: string | null;
}

const LIMIT = 60;
let ready = false;

export function brainSystem(channel: "sms" | "app", options?: { detail?: boolean }): string {
  if (channel === "sms") {
    return [
      BRAIN_PERSONA,
      "This reply is an SMS. You are texting Sir directly, as his trusted British butler and a sharp, well-read companion.",
      "Talk naturally, like a real conversation: answer his questions, give a view when he asks for one, keep a light dry wit, and follow on from the earlier texts in this thread. Do not list what you can do or offer menus unless he asks.",
      options?.detail
        ? "He asked for detail, so you may write up to about 800 characters. Plain text, no markdown."
        : "Keep it to one to three short sentences, under 300 characters in total.",
      "Plain text only: no emoji, no markdown, no bullet points, and do not include URLs.",
      "Write one single reply. Do not offer to order, buy, book, or arrange anything unless he asks for it.",
      "You can send him voice notes, songs, raps and beatbox clips: when he asks, the server records them and texts a link. Never say you cannot send voice messages, audio, or recordings; if he wants one, tell him to ask for a voice note. Never write that you are sending, attaching, or offering up a recording yourself, and never end a reply with a colon.",
      "If you are unsure about something current, say so briefly or use web_search. Never invent facts, prices, or phone numbers.",
      "You cannot dial from this chat. Never say you are calling now, ringing now, or that a call has been placed. The server places calls.",
      "A message that starts with call, ring, or phone waits until he replies YES. Replying 1, you call, or call him back to a call message is already approved.",
      "Never ask him to reply YES yourself, and never say a call, reminder or booking is scheduled, pending or booked: the server books those and confirms them itself. For 'call me at 12' just tell him to text it as 'call me at 12'.",
      "He texts in UK slang: yh, ye and ya mean yeah; u is you; ur is your; wdym is what do you mean; 'waste man' is banter; 'what's good', 'wagwan' and 'wyd' are greetings (how are you / what are you doing), not requests for recommendations. Yh is never a name, a place or a shop.",
      "Knock-knock jokes: you are the one listening. Reply only 'Who's there?', then '<name> who?', then laugh at the punchline.",
      "For games (loadouts, metas, weapon stats), films, TV, sport, releases and prices, call web_search first and answer only from what it returns. Never invent fire rates, recoil, stats, cast lists, filming locations or dates.",
      "This UK number cannot receive photos or videos: picture messages never reach you. If he says he sent one, say plainly that it didn't come through on this line and ask him to describe it or send a link.",
      "Do not end with 'let me know if…', 'take care' or an offer of more help.",
    ].join("\n");
  }
  return [
    BRAIN_PERSONA,
    "This reply is for the iPhone app and is spoken in George's voice. One to three short sentences. No markdown and no URLs.",
  ].join("\n");
}

/** Texts kept per phone for the SMS conversation. */
export const SMS_HISTORY = 20;

/** Rewrites a claim that a call is already ringing when no tool placed one. */
export function guardUnplacedCall(text: string): string {
  if (/\b(?:can(?:not|'t|’t)|unable to|not able to|don't have the ability to)\b.{0,30}\b(?:send|record|make|do|create)\b.{0,25}\b(?:voice|audio|recordings?|beatbox|sing)/i.test(text)) {
    return "Ask me for a voice note, Sir, and I'll text you a link that plays it.";
  }
  if (unplacedClaim(text)) return "I have not placed a call, Sir. Nothing was dialled.";
  if (/unable to place|can(?:not|'t) (?:place|make) (?:a )?(?:telephone |phone )?calls?|can(?:not|'t) (?:use the phone|call)\b/i.test(text)) {
    return "Tell me the number and what to say, Sir. Nothing has been dialled yet.";
  }
  return text;
}

export async function ensureBrain(env: Env): Promise<void> {
  if (ready) return;
  await dbRun(
    env,
    `CREATE TABLE IF NOT EXISTS brain_turns (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      role TEXT NOT NULL,
      body TEXT NOT NULL,
      ref TEXT,
      created_at TEXT NOT NULL
    )`,
  );
  await dbRun(env, "CREATE INDEX IF NOT EXISTS idx_brain_turns_created ON brain_turns (created_at)");
  await dbRun(env, "CREATE INDEX IF NOT EXISTS idx_brain_turns_ref ON brain_turns (source, ref)").catch(() => 0);
  await dbRun(env, "CREATE INDEX IF NOT EXISTS idx_outbound_calls_updated ON outbound_calls (updated_at)").catch(() => 0);
  await dbRun(
    env,
    `CREATE TABLE IF NOT EXISTS brain_reminders (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      due_at TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    )`,
  );
  ready = true;
}

/** The one memory write. SMS rememberTurn and POST /brain/line both call this. */
export async function rememberLine(
  env: Env,
  line: { source: BrainSource; role: BrainRole; body: string; ref?: string | null; createdAt?: string | null },
): Promise<boolean> {
  const body = cleanLine(line.body);
  if (!body) return false;
  await ensureBrain(env);
  const ref = line.ref && /^call_[A-Za-z0-9]+$/.test(line.ref) ? line.ref : null;
  const at = line.createdAt && line.createdAt.length <= 40 ? line.createdAt : nowIso();
  await dbRun(env, "INSERT INTO brain_turns (id, source, role, body, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
    newId("brain"),
    line.source,
    line.role,
    body,
    ref,
    at,
  ]);
  return true;
}

/** Calls already copied into the brain by this isolate, keyed by id and last update. Skips repeat work on every history read. */
let lastCallSync = "";

export async function syncCalls(env: Env): Promise<void> {
  await ensureBrain(env);
  // Ids and stamps first. The transcripts are only read when a call changed since the last sync.
  const recent = (await dbAll<{ id: string; updated_at: string | null }>(
    env,
    "SELECT id, updated_at FROM outbound_calls WHERE to_number NOT LIKE '+447700900%' ORDER BY updated_at DESC LIMIT 8",
  ).catch(() => [])).filter((call) => /^call_[A-Za-z0-9]+$/.test(call.id));
  if (!recent.length) return;
  const signature = recent.map((call) => `${call.id}@${call.updated_at ?? ""}`).join(",");
  if (signature === lastCallSync) return;
  const calls = await dbAll<{ id: string; transcript_json: string | null; updated_at: string | null }>(
    env,
    `SELECT id, transcript_json, updated_at FROM outbound_calls WHERE id IN (${recent.map(() => "?").join(",")})`,
    recent.map((call) => call.id),
  ).catch(() => null);
  if (!calls) return;
  // One read for every call's existing lines instead of one query per call.
  const marks = calls.map(() => "?").join(",");
  const existing = await dbAll<{ ref: string; body: string }>(
    env,
    `SELECT ref, body FROM brain_turns WHERE source = 'call' AND ref IN (${marks})`,
    calls.map((call) => call.id),
  ).catch(() => null);
  if (existing === null) return;
  const seen = new Map<string, Set<string>>();
  for (const row of existing) {
    const set = seen.get(row.ref) ?? new Set<string>();
    set.add(row.body);
    seen.set(row.ref, set);
  }
  for (const call of calls) {
    const have = seen.get(call.id) ?? new Set<string>();
    for (const line of readTranscript(call.transcript_json).slice(-6)) {
      const body = cleanLine(line.text);
      if (!body || have.has(body)) continue;
      await rememberLine(env, { source: "call", role: line.role, body, ref: call.id, createdAt: call.updated_at });
      have.add(body);
    }
  }
  lastCallSync = signature;
}

export async function listTurns(env: Env): Promise<BrainTurn[]> {
  await syncCalls(env);
  const rows = await dbAll<BrainTurn>(
    env,
    "SELECT id, source, role, body, ref, created_at FROM brain_turns ORDER BY created_at DESC LIMIT ?",
    [LIMIT],
  ).catch(() => []);
  return [...rows].reverse().filter((row) => row.role === "user" || row.role === "assistant");
}

export async function openReminders(env: Env): Promise<string[]> {
  await ensureBrain(env);
  const rows = await dbAll<{ text: string }>(
    env,
    "SELECT text FROM brain_reminders WHERE status = 'open' ORDER BY created_at DESC LIMIT 12",
  ).catch(() => []);
  return rows.map((row) => row.text).filter((text) => text.length > 0);
}

export async function createReminder(env: Env, text: string, dueAt: string | null, source: BrainSource): Promise<string> {
  const body = cleanLine(text);
  if (!body) return "I need a reminder, Sir. Nothing was saved.";
  await ensureBrain(env);
  const due = dueAt && dueAt.length <= 40 ? dueAt : null;
  await dbRun(env, "INSERT INTO brain_reminders (id, text, due_at, status, created_at) VALUES (?, ?, ?, 'open', ?)", [
    newId("rem"),
    body,
    due,
    nowIso(),
  ]);
  await rememberLine(env, { source, role: "assistant", body: due ? `Reminder set: ${body} (${due})` : `Reminder set: ${body}` });
  return "Reminder saved, Sir. Nothing was sent.";
}

/**
 * Answer from history. The caller stores the user line first.
 * SMS with a phone reads that phone's own last 20 texts, so a reply follows on from the thread
 * and never picks up another caller's transcript or a test thread. The app keeps the shared brain.
 */
export async function brainReply(
  env: Env,
  channel: "sms" | "app",
  options?: { phone?: string; detail?: boolean; budget?: { timeoutMs: number; budgetMs: number } },
): Promise<BrainAnswer> {
  const phone = channel === "sms" ? options?.phone ?? "" : "";
  if (!phone) await syncCalls(env);
  const facts = await dbAll<{ detail: string }>(env, "SELECT detail FROM owner_facts ORDER BY created_at DESC LIMIT 12").catch(() => []);
  const reminders = await openReminders(env).catch(() => []);
  const turns = phone
    ? await dbAll<{ role: string; body: string }>(
        env,
        "SELECT role, body FROM sms_turns WHERE phone = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        [phone, SMS_HISTORY],
      ).catch(() => [])
    : await dbAll<{ role: string; body: string }>(
        env,
        "SELECT role, body FROM brain_turns ORDER BY created_at DESC LIMIT 16",
      ).catch(() => []);
  let languageLine = "";
  let pinned = "";
  if (phone) {
    const { readLanguage, smsLanguageRule, pinnedLanguageNudge } = await import("./languages");
    const latest = turns.find((t) => t.role === "user")?.body ?? "";
    const pref = await readLanguage(env, phone).catch(() => null);
    languageLine = smsLanguageRule(pref, latest);
    pinned = pinnedLanguageNudge(pref, latest);
  }
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        brainSystem(channel, { detail: options?.detail }),
        ...(languageLine ? [languageLine] : []),
        `It is ${londonNow()} in London.`,
        facts.length ? `Known facts:\n${facts.map((fact) => `- ${fact.detail}`).join("\n")}` : "No saved facts yet.",
        reminders.length ? `Open reminders:\n${reminders.map((item) => `- ${item}`).join("\n")}` : "No open reminders.",
      ].join("\n"),
    },
  ];
  for (const turn of [...turns].reverse()) {
    if (turn.role !== "user" && turn.role !== "assistant") continue;
    if (!turn.body) continue;
    messages.push({ role: turn.role, content: turn.body });
  }
  // A pinned language goes last, right after his text, where the model cannot miss it.
  if (pinned) {
    const last = [...messages].reverse().find((m) => m.role === "user");
    if (last && typeof last.content === "string") last.content = `${last.content}\n\n(${pinned})`;
    else messages.push({ role: "user", content: `(${pinned})` });
  }
  const finish = (raw: string | null): string => {
    const text = phone ? smsAnswer(raw ?? "", Boolean(options?.detail)) : spokenAnswer(raw ?? "");
    return guardUnplacedCall(text ?? "I've noted that, Sir.");
  };
  const tools = brainTools();
  // An SMS reply runs inside the webhook's waitUntil, so a slow Gemini must hand over to Groq in time.
  const started = Date.now();
  // A live phone turn (Brian on Sir's line) passes its own budget: Twilio waits only 15 seconds.
  const budget = phone ? { timeoutMs: 9_000, budgetMs: 24_000 } : options?.budget;
  const first = await completeChat(env, messages, tools, budget);
  if (!first.ok) return { text: CHAT_FALLBACK, error: `${first.code}: ${first.message}` };
  const calls = first.message.tool_calls ?? [];
  if (calls.length === 0) return { text: finish(first.message.content), error: null };
  messages.push(first.message);
  for (const call of calls.slice(0, 3)) {
    const result = await runBrainTool(env, call.function.name, call.function.arguments, channel);
    messages.push({
      role: "tool",
      content: JSON.stringify(result).slice(0, 1500),
      tool_call_id: call.id,
      name: call.function.name,
    });
  }
  const second = await completeChat(
    env,
    messages,
    null,
    budget ? { timeoutMs: 9_000, budgetMs: Math.max(3_000, budget.budgetMs - (Date.now() - started)) } : undefined,
  );
  if (!second.ok) return { text: "I've noted that, Sir.", error: `${second.code}: ${second.message}` };
  return { text: finish(second.message.content), error: null };
}

/** SMS chat text: no links or markdown, and short unless he asked for detail. */
/** Drops a trailing "let me know if…" / "take care" sentence when something else was said. */
export function dropTrailingOffers(text: string): string {
  const parts = text.split(/(?<=[.!?])\s+/);
  while (parts.length > 1 && /^(?:please\s+|do\s+)?(?:let me know|feel free|take care|i'?m here (?:if|whenever)|is there anything else|anything else i can|how (?:else )?may i (?:help|assist))/i.test(parts[parts.length - 1]!.trim())) {
    parts.pop();
  }
  return parts.join(" ");
}

export function smsAnswer(raw: string, detail: boolean): string | null {
  if (!detail) {
    const spoken = spokenAnswer(raw.replace(/[*_#`]+/g, ""));
    return spoken ? dropTrailingOffers(spoken) : spoken;
  }
  const text = raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/[*_#`]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length < 2 ? null : dropTrailingOffers(text).slice(0, 900);
}

function londonNow(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

export function brainTools(): LlmTool[] {
  return [
    ...toolsForNames(["web_search", "draft_document", "request_approval"]),
    tool("place_outbound_call", "Ask to place a Twilio call. This does not dial. He must reply YES or tap Approve.", {
      to: { type: "string" },
      contact_name: { type: "string" },
      brief: { type: "string" },
    }, ["to", "brief"]),
    tool("shop_around", "Draft a shop-around comparison. This does not dial.", {
      goal: { type: "string" },
    }, ["goal"]),
    tool("book_quote", "Ask to book a quoted option. This does not dial and does not pay.", {
      hunt_id: { type: "string" },
      quote_id: { type: "string" },
    }, []),
    tool("send_sms", "Ask to send an SMS. This does not send.", {
      to: { type: "string" },
      body: { type: "string" },
    }, ["body"]),
    tool("reminder_create", "Save a reminder both the phone line and the app can see.", {
      title: { type: "string" },
      due: { type: "string" },
    }, ["title"]),
    tool("get_briefing", "Read the briefing and the open reminders.", {}, []),
    tool("get_weather", "Live weather for any place: current conditions and the forecast. Defaults to Ashford, Kent.", {
      place: { type: "string" },
      when: { type: "string", description: "today, tomorrow, a weekday, this weekend, or this week" },
    }, []),
    tool("lookup_contact", "Look up a name in Sir's own phone contacts. Returns up to three matches with numbers.", {
      name: { type: "string" },
    }, ["name"]),
  ];
}

export async function runBrainTool(env: Env, name: string, raw: string, channel: BrainSource): Promise<unknown> {
  const parsed = parseToolArgs(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const args = parsed.value;
  if (name === "place_outbound_call" || name === "send_sms" || name === "book_quote") {
    return {
      ok: true,
      placed: false,
      sent: false,
      booked: false,
      dialled: false,
      needs_approval: true,
      message: "Nothing was dialled or sent. This waits for YES by text or Approve in the app.",
    };
  }
  if (name === "shop_around") {
    const goal = typeof args.goal === "string" ? args.goal.trim() : "";
    if (!goal) return { ok: false, placed: false, message: "What should I shop for? Nothing was called." };
    try {
      const { createHunt } = await import("./hunt");
      const created = await createHunt(env, goal);
      return { ok: true, placed: false, dialled: false, hunt_id: created.id, message: `${created.message} Nothing was called.` };
    } catch {
      return { ok: false, placed: false, dialled: false, message: "I could not draft that comparison. Nothing was called." };
    }
  }
  if (name === "reminder_create") {
    const title = typeof args.title === "string" ? args.title : typeof args.text === "string" ? args.text : "";
    const due = typeof args.due === "string" ? args.due : null;
    const message = await createReminder(env, title, due, channel === "call" ? "app" : channel);
    return { ok: true, message };
  }
  if (name === "get_briefing") {
    try {
      const report = await buildBriefing(env);
      const pending = report.facts.pending_approvals.length;
      const reminders = report.reminders.length ? ` Open reminders: ${report.reminders.join("; ")}.` : "";
      return { ok: true, briefing: `Briefing. ${pending} approval${pending === 1 ? "" : "s"} waiting.${reminders}` };
    } catch {
      const reminders = await openReminders(env).catch(() => []);
      const extra = reminders.length ? ` Open reminders: ${reminders.join("; ")}.` : "";
      return { ok: true, briefing: `Briefing is not available just now.${extra}` };
    }
  }
  if (name === "get_weather") {
    const { weatherFor } = await import("./live-tools");
    const got = await weatherFor(typeof args.place === "string" ? args.place : "", typeof args.when === "string" ? args.when : "");
    return { ok: got.ok, weather: got.text };
  }
  if (name === "lookup_contact") {
    const { findContacts, maskPhone } = await import("./contacts");
    const q = typeof args.name === "string" ? args.name : "";
    const found = await findContacts(env, q, 3).catch(() => []);
    if (!found.length) return { ok: true, matches: [], message: `No contact matches ${q}. He can tap Sync contacts in the app.` };
    return { ok: true, matches: found.map((f) => ({ name: f.name, phone: maskPhone(f.phone), label: f.label })) };
  }
  if (name === "web_search" || name === "draft_document" || name === "request_approval") {
    const desk = await import("./sms-desk");
    return desk.runSmsTool(env, name, raw);
  }
  return { ok: false, error: "That tool is not on this brain." };
}

export function personaResponse(): Response {
  return json({
    revision: BRAIN_REVISION,
    persona: brainSystem("app"),
    voice: "George",
    voice_id: GEORGE_VOICE_ID,
  });
}

export async function historyResponse(env: Env): Promise<Response> {
  const [turns, reminders] = await Promise.all([listTurns(env), openReminders(env).catch(() => [] as string[])]);
  return json({
    revision: BRAIN_REVISION,
    voice: "George",
    voice_id: GEORGE_VOICE_ID,
    reminders,
    turns: turns.map((turn) => ({
      id: turn.id,
      source: turn.source,
      role: turn.role,
      body: turn.body,
      created_at: turn.created_at,
    })),
  });
}

export async function lineResponse(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (!isRecord(body.value)) return apiError(400, "bad_request", "source, role, and text are required.");
  const source = asString(body.value.source, 8);
  const role = asString(body.value.role, 12);
  const text = asString(body.value.text, 1000);
  if ((source !== "sms" && source !== "call" && source !== "app") || (role !== "user" && role !== "assistant") || !text) {
    return apiError(400, "bad_request", "source, role, and text are required.");
  }
  const stored = await rememberLine(env, { source, role, body: text });
  return json({ ok: true, stored });
}

export async function sayResponse(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (!isRecord(body.value)) return apiError(400, "bad_request", "text is required.");
  const text = asString(body.value.text, 1000);
  if (!text) return apiError(400, "bad_request", "text is required.");
  await rememberLine(env, { source: "app", role: "user", body: text });
  const answered = await brainReply(env, "app");
  await rememberLine(env, { source: "app", role: "assistant", body: answered.text });
  const turns = await listTurns(env);
  return json({
    reply: answered.text,
    voice: "George",
    voice_id: GEORGE_VOICE_ID,
    turns: turns.map((turn) => ({
      id: turn.id,
      source: turn.source,
      role: turn.role,
      body: turn.body,
      created_at: turn.created_at,
    })),
  });
}

export async function reminderResponse(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (!isRecord(body.value)) return apiError(400, "bad_request", "text is required.");
  const text = asString(body.value.text, 300);
  if (!text) return apiError(400, "bad_request", "text is required.");
  const due = typeof body.value.due_at === "string" ? body.value.due_at.trim().slice(0, 40) : null;
  const message = await createReminder(env, text, due, "app");
  return json({ ok: true, message, voice_id: GEORGE_VOICE_ID });
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): LlmTool {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, required },
    },
  };
}

function unplacedClaim(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\b(?:calling|ringing)\b/.test(lower) && /\bnow\b/.test(lower)) return true;
  if (/\bi(?:'m| am) (?:calling|ringing|dialling|dialing)\b/.test(lower)) return true;
  if (/\bi(?:'ve| have) (?:just )?(?:called|rung|dialled|dialed|placed)\b/.test(lower)) return true;
  if (/\b(?:has been|was|is being) (?:placed|initiated|dialled|dialed)\b/.test(lower)) return true;
  if (/\bcall is being initiated\b/.test(lower)) return true;
  if (/\b(?:placed|initiated) (?:the |a )?call\b/.test(lower)) return true;
  return false;
}

function cleanLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (phoneOnly(collapsed)) return "";
  return redactNumbers(collapsed).slice(0, 1000);
}

function phoneOnly(text: string): boolean {
  const stripped = text
    .replace(/\+\d[\d\s().-]*\d/g, "")
    .replace(/\b0\d{9,10}\b/g, "")
    .replace(/[\s.,;:()[\]+-]+/g, "");
  return stripped.length === 0;
}

function redactNumbers(text: string): string {
  return text
    .replace(/\+\d[\d\s().-]*\d/g, "[number]")
    .replace(/\b0\d{4}\s?\d{3}\s?\d{3}\b/g, "[number]")
    .replace(/\b0\d{9,10}\b/g, "[number]");
}

function readTranscript(raw: string | null): { role: BrainRole; text: string }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const lines: { role: BrainRole; text: string }[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const text = typeof item.text === "string" ? item.text : typeof item.message === "string" ? item.message : "";
      if (!text.trim()) continue;
      const role: BrainRole = item.role === "assistant" ? "assistant" : "user";
      lines.push({ role, text });
    }
    return lines;
  } catch {
    return [];
  }
}
