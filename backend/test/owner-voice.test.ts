// @ts-nocheck -- uses the Node SQLite helper.
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearElevenLabsTelephonyCache, twilioSignature } from "../src/calls";
import { EARLY_DROP_MS, judgeSubscription, withStreamGuard } from "../src/owner-voice";
import { route } from "../src/routes";
import { sqliteD1 } from "./helpers/sqlite-d1";

const HOST = "https://jarvis-backend.jarvis-hadi.workers.dev";
const OWNER = "+447700900555";
const TWIML =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://api.elevenlabs.io/v1/convai/conversation?agent_id=x"/></Connect></Response>';

function env(extra = {}) {
  const { db, raw } = sqliteD1();
  return {
    env: {
      DB: db,
      JARVIS_APP_TOKEN: "secret-token",
      TWILIO_ACCOUNT_SID: "ACexampleaccountsid000000000000",
      TWILIO_AUTH_TOKEN: "twilio-auth-token-example",
      TWILIO_FROM_NUMBER: "+447700900000",
      ELEVENLABS_API_KEY: "elevenlabs-key-example-value",
      ELEVENLABS_AGENT_ID: "agent_main",
      ELEVENLABS_FORCE_POLLY: "false",
      GROQ_API_KEY: "groq-example",
      OWNER_PHONE: OWNER,
      ...extra,
    },
    raw,
  };
}

function ctx() {
  const jobs = [];
  return { waitUntil: (p) => jobs.push(Promise.resolve(p).catch(() => undefined)), passThroughOnException() {}, props: {} };
}

function stub(subscription: unknown, reply = "Lovely day for it, Sir.") {
  const seen = [];
  vi.stubGlobal("fetch", async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url.includes("register-call")) return new Response(JSON.stringify(TWIML), { status: 200 });
    if (url.includes("/v1/user/subscription")) return new Response(JSON.stringify(subscription), { status: 200 });
    if (url.includes("groq") || url.includes("generativelanguage")) {
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
  return seen;
}

async function post(e, path: string, params: Record<string, string>) {
  const signature = await twilioSignature(`${HOST}${path}`, params, "twilio-auth-token-example");
  const req = new Request(`${HOST}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
    body: new URLSearchParams(params).toString(),
  });
  return route(req, e, ctx());
}

const ring = (e) => post(e, "/calls/inbound", { CallSid: `CA${Math.random().toString(16).slice(2, 12)}`, From: OWNER, To: "+447700900000", Called: "+447700900000" });
const callIdOf = (twiml: string) => /\/calls\/(?:eleven-ended|owner-voice)\/(call_[A-Za-z0-9]+)/.exec(twiml)?.[1] ?? "";
const healthy = { status: "active", character_count: 1000, character_limit: 30000, next_character_count_reset_unix: Math.floor(Date.now() / 1000) + 86400 * 10 };

afterEach(() => {
  vi.unstubAllGlobals();
  clearElevenLabsTelephonyCache();
});

describe("ElevenLabs plan health", () => {
  it("flags a past-due plan, an overdue reset and nearly-spent credits; unreadable counts as healthy", () => {
    const now = Date.parse("2026-11-28T13:00:00Z");
    expect(judgeSubscription({ status: "past_due" }, now).ok).toBe(false);
    expect(judgeSubscription({ status: "active", next_character_count_reset_unix: Date.parse("2026-11-20T23:15:16Z") / 1000 }, now).reason).toBe("reset_overdue");
    expect(judgeSubscription({ status: "active", character_count: 29_000, character_limit: 30_000 }, now).reason).toBe("credits_low");
    expect(judgeSubscription({}, now).ok).toBe(true);
    expect(judgeSubscription(null, now).ok).toBe(true);
    expect(judgeSubscription({ ...healthy }, now).ok).toBe(true);
  });

  it("adds an action to the ElevenLabs Connect so a closed stream asks us before hanging up", () => {
    const out = withStreamGuard(TWIML, "https://x.example/calls/eleven-ended/call_abc");
    expect(out).toContain('<Connect action="https://x.example/calls/eleven-ended/call_abc" method="POST">');
    expect(withStreamGuard("<Response><Say>hi</Say></Response>", "https://x")).toBe("<Response><Say>hi</Say></Response>");
  });
});

describe("Sir's line when ElevenLabs fails", () => {
  it("answers with Brian and the shared brain when the plan is past due, without registering an ElevenLabs call", async () => {
    const { env: e } = env();
    const seen = stub({ status: "past_due", character_count: 25970, character_limit: 30111 });
    const response = await ring(e);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("Polly.Brian-Neural");
    expect(body).toContain("<Gather");
    expect(body).not.toContain("<Hangup/>");
    expect(body).toMatch(/\/calls\/owner-voice\/call_/);
    expect(seen.some((u) => u.includes("register-call"))).toBe(false);

    const id = callIdOf(body);
    const turn = await post(e, `/calls/owner-voice/${id}`, { CallSid: "CAturn", SpeechResult: "What's the weather like?" });
    const spoken = await turn.text();
    expect(spoken).toContain("Lovely day for it, Sir.");
    expect(spoken).toContain("<Gather");
    expect(spoken).not.toContain("<Hangup/>");

    const quiet = await (await post(e, `/calls/owner-voice/${id}`, { CallSid: "CAturn", SpeechResult: "" })).text();
    expect(quiet).toContain("I'm still here, Sir.");
    expect(quiet).not.toContain("<Hangup/>");

    const bye = await (await post(e, `/calls/owner-voice/${id}`, { CallSid: "CAturn", SpeechResult: "Bye" })).text();
    expect(bye).toContain("<Hangup/>");
  });

  it("carries on with Brian when the ElevenLabs stream ends in the first seconds, and skips ElevenLabs on the next call", async () => {
    const { env: e } = env();
    stub(healthy);
    const first = await (await ring(e)).text();
    expect(first).toContain("<Connect action=");
    const id = callIdOf(first);
    const ended = await (await post(e, `/calls/eleven-ended/${id}`, { CallSid: "CA1", CallStatus: "in-progress" })).text();
    expect(ended).toContain("Polly.Brian-Neural");
    expect(ended).toContain("<Gather");
    expect(ended).not.toContain("<Hangup/>");

    const seen = stub(healthy);
    const second = await (await ring(e)).text();
    expect(second).toMatch(/\/calls\/owner-voice\/call_/);
    expect(seen.some((u) => u.includes("register-call"))).toBe(false);
  });

  it("hangs up normally when George ends a real conversation on a healthy plan", async () => {
    const { env: e, raw } = env();
    stub(healthy);
    const first = await (await ring(e)).text();
    const id = callIdOf(first);
    const old = new Date(Date.now() - EARLY_DROP_MS - 60_000).toISOString();
    raw.prepare("UPDATE outbound_calls SET created_at = ? WHERE id = ?").run(old, id);
    const ended = await (await post(e, `/calls/eleven-ended/${id}`, { CallSid: "CA1", CallStatus: "in-progress" })).text();
    expect(ended).toBe("<Response><Hangup/></Response>");
  });

  it("switches to Brian mid-call when the plan breaks during a long conversation", async () => {
    const { env: e, raw } = env();
    stub(healthy);
    const id = callIdOf(await (await ring(e)).text());
    raw.prepare("UPDATE outbound_calls SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 5 * 60_000).toISOString(), id);
    stub({ status: "past_due" });
    const ended = await (await post(e, `/calls/eleven-ended/${id}`, { CallSid: "CA1" })).text();
    expect(ended).toContain("standby voice");
    expect(ended).not.toContain("<Hangup/>");
  });

  it("rejects an unsigned stream-ended webhook", async () => {
    const { env: e } = env();
    const req = new Request(`${HOST}/calls/eleven-ended/call_abc`, { method: "POST", body: "CallSid=CA1" });
    const res = await route(req, e, ctx());
    expect(res.status).toBe(403);
  });
});
