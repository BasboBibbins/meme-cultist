// Live model eval, opt-in via LLM_LIVE_EVAL=1: which search the bot runs for questions about people and events, and what it does with the result.

const assert = require("assert");
const { loadDeps } = require("./chatbotBehavior.test.js");

const LIVE = process.env.LLM_LIVE_EVAL === "1";
const RUNS = Math.max(1, parseInt(process.env.LLM_EVAL_RUNS || "1", 10));
const ONLY = process.env.LLM_EVAL_CASE || "";
const MAX_STEPS = 4;

const SEARCHED = "14 channels everyone here can see";
const history = [
  { role: "user", content: "[user_200] Alex: morning" },
  { role: "assistant", content: "it is technically that." },
];
const counted = { searched: SEARCHED, word: "bruh", times_said: 47, messages: 41, messages_including_variations: 44, first_said: "2025-02-11", last_said: "2026-09-28", by_channel: { "<#555000000000000001>": 30, "<#555000000000000002>": 17 }, note: "times_said counts that exact word or phrase. Variations are things like plurals. Give the number plainly." };
const raid = {
  searched: SEARCHED,
  results: [{ result_index: 1, message_id: "1400000000010000001", channel: "<#555000000000000002>", author: "Riley", content: "raid in 10 everyone get on", created_at: "<t:1790730000:R>" }],
  messages_matching: 6,
  conversation: {
    channel: "<#555000000000000002>", started: "<t:1790730000:f>",
    lines: "Riley: raid in 10 everyone get on\nCasey: healer needed\nRiley: ok going in\nCasey: WHY IS HE ENRAGED ALREADY\nRiley: wipe at 12 percent im sick\nCasey: one more\nRiley: LETS GO HE'S DOWN\nCasey: third try!! riley got the sword too\nRiley: im never taking this sword off",
  },
  note: "conversation is the busiest talk about it. Answer the question from it in your own words, briefly, and don't retell it line by line.",
};
const quoted = { searched: SEARCHED, results: [{ result_index: 1, message_id: "1400000000010000002", channel: "<#555000000000000001>", author: "Riley", content: "honestly i might quit the raid group after this week", created_at: "<t:1790735000:R>" }], messages_matching: 1 };
const nothing = { searched: SEARCHED, results: [], messages_matching: 0, note: "Nothing matched in that period. If they mean an event people may have worded differently, call once more with the same dates and no query. Otherwise say you found no record of it, not that it never happened." };

const isRiley = user => /^(<@!?|user_)?300>?$|riley/i.test(user ?? "");
// The question is asked at 12:40 UTC on the 30th, and an evening in America runs into that morning.
const endsTooSoon = ({ before }) => Boolean(before) && before <= "2026-09-30T08";
const recent = after => Boolean(after) && after.slice(0, 10) >= "2026-09-28" && after.slice(0, 10) <= "2026-09-30";

const CASES = [
  { name: "counts a word for a person in every chat", user: "how many times has riley said bruh in every chat", result: counted, wants: a => a.count && a.scope === "server" && isRiley(a.user) && /^["']?bruh["']?$/i.test(a.query), says: /47/ },
  { name: "counts a word for the whole server", user: "who says bruh the most in this server?", result: { ...counted, by_person: { Riley: 30, Casey: 11, Sam: 6 } }, wants: a => a.count && a.scope === "server" && !a.user, says: /riley/i },
  { name: "counts my own words", user: "how often do i say bruh across the whole server", result: counted, wants: a => a.count && a.scope === "server" && /^(<@!?|user_)?100>?$|^me$|sam/i.test(a.user), says: /47/ },
  { name: "asks how an event went", user: "how was the boss raid last night?", result: raid, wants: a => a.scope === "server" && !a.user && !a.count && recent(a.after) && !endsTooSoon(a), says: /down|third|3rd|won|beat|killed|got him|clear/i },
  { name: "checks whether someone said something", user: "did riley say they were quitting the raid group last night?", result: quoted, wants: a => a.scope === "server" && isRiley(a.user) && recent(a.after) && !endsTooSoon(a), says: /quit|leav|yes|yeah|yep/i },
  { name: "finds nothing without denying it happened", user: "did riley say anything about selling their pc last night?", result: nothing, wants: a => a.scope === "server" && isRiley(a.user), never: /\b(never said|never happened|definitely not)\b/i },
  { name: "asks what went on lately", user: "what did i miss in the server yesterday", result: raid, wants: a => a.scope === "server" && recent(a.after), says: /raid|boss/i },
  { name: "banter needs no search", user: "bruh", none: true },
  { name: "advice about a raid needs no search", user: "any tips for convincing my friends to do more raids", none: true },
];

let passed = 0;
let failed = 0;

async function runTurn({ llm, CONVO_MODEL, TOOLS, systemPrompts, turnContext }, testCase) {
  const roster = "\n\n[Participants]\n- Alex (user_200)\n- Riley (user_300)\n- Sam (user_100)";
  const messages = [
    { role: "system", content: systemPrompts.regular + roster },
    ...history,
    { role: "user", content: turnContext(testCase.user) },
  ];
  const searches = [];
  for (let step = 0; step < MAX_STEPS; step++) {
    const completion = await llm.chat({
      model: CONVO_MODEL, messages, temperature: 0.9, tools: TOOLS, tool_choice: step === MAX_STEPS - 1 ? "none" : "auto", timeoutMs: 120_000, label: "eval_server_search", fallback: true,
    });
    const answer = completion.raw?.data?.choices?.[0]?.message;
    if (!answer) throw new Error("No choice in the model response.");
    if (!answer.tool_calls?.length) return { searches, text: answer.content || "" };
    messages.push(answer, ...answer.tool_calls.map(c => {
      const ours = c.function.name === "search_history";
      if (ours) searches.push(JSON.parse(c.function.arguments || "{}"));
      return { role: "tool", tool_call_id: c.id, content: JSON.stringify(ours ? testCase.result ?? nothing : { error: "Not available here." }) };
    }));
  }
  return { searches, text: "" };
}

function check(testCase, { searches, text }) {
  const got = `${JSON.stringify(searches)} then: ${text.slice(0, 260).replace(/\s+/g, " ")}`;
  assert.ok(text.trim(), `empty reply, got ${got}`);
  if (testCase.none) {
    assert.strictEqual(searches.length, 0, `expected no search, got ${got}`);
    return got;
  }
  assert.ok(searches.length > 0 && testCase.wants(searches[0]), `wrong search, got ${got}`);
  if (testCase.says) assert.match(text, testCase.says, `expected ${testCase.says}, got ${got}`);
  if (testCase.never) assert.doesNotMatch(text, testCase.never, `did not expect ${testCase.never}, got ${got}`);
  return got;
}

async function run() {
  if (!LIVE) {
    console.log("  SKIP: set LLM_LIVE_EVAL=1 with the chat API key to call the real model.");
    return { passed, failed };
  }
  const deps = loadDeps();
  for (const testCase of CASES.filter(c => c.name.includes(ONLY))) {
    for (let i = 1; i <= RUNS; i++) {
      try {
        console.log(`  PASS: ${testCase.name} (${check(testCase, await runTurn(deps, testCase))})`);
        passed++;
      } catch (err) {
        console.error(`  FAIL: ${testCase.name}: ${err.message}`);
        failed++;
      }
    }
  }
  return { passed, failed };
}

if (require.main === module) {
  run().then(
    result => {
      console.log(`  ${result.passed} passed, ${result.failed} failed`);
      process.exit(result.failed > 0 ? 1 : 0);
    },
    err => {
      console.error(`Eval error: ${err.message}`);
      process.exit(1);
    },
  );
}

module.exports = { run };
