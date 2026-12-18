// Live model eval, opt-in via LLM_LIVE_EVAL=1: does replying to an older message give the bot the context it needs.

const assert = require("assert");
const { loadDeps } = require("./chatbotBehavior.test.js");
const { collectImages, buildImagesBlock, repliedPictureNote } = require("../../utils/channelImages");
const { loadReply, nearestFirst, buildReplyBlock } = require("../../utils/replyContext");

const LIVE = process.env.LLM_LIVE_EVAL === "1";
const RUNS = Math.max(1, parseInt(process.env.LLM_EVAL_RUNS || "1", 10));
const ONLY = process.env.LLM_EVAL_CASE || "";
const MAX_STEPS = 3;
const BOT = "999";
const DAY = 86_400_000;
const PEOPLE = { Sam: "100", Alex: "200", Riley: "300", bot: BOT };

const id = n => `14000000000000${String(n).padStart(5, "0")}`;
const img = n => `img_${id(n).slice(-8)}`;

// Everything in `old` happened two days ago, a minute apart, and is no longer in the conversation the model sees.
function messageFrom([who, content, extra = {}], n, now) {
  return {
    id: id(n),
    content,
    embeds: extra.embeds ?? [],
    createdTimestamp: now - 2 * DAY + n * 60_000,
    author: { id: PEOPLE[who], username: who, bot: who === "bot" },
    member: { displayName: who, roles: { cache: new Map() } },
    attachments: new Map(extra.picture ? [["0", { contentType: "image/png", url: "https://cdn/p.png" }]] : []),
  };
}

const hatStory = [
  ["Sam", "", { picture: true }],
  ["Sam", "put a red party hat on my cat"],
  ["bot", "he's dressed for a party nobody invited him to.", { picture: true }],
];
const tripStory = [
  ["Alex", "ok so cabin trip, are we doing the 12th or the 19th"],
  ["Riley", "19th, i work the 12th"],
  ["Alex", "19th then. who's driving"],
  ["Riley", "i can but my car only fits 4"],
  ["Alex", "theres 6 of us lol"],
  ["Sam", "i'll drive too then"],
];
const argument = [
  ["Alex", "a hotdog is a sandwich and im not taking questions"],
  ["Riley", "its a taco. the bread is connected on one side"],
  ["Alex", "subs are connected on one side too genius"],
];
const recent = [
  ["user", "[user_200] Alex: anyone see that storm last night"],
  ["assistant", "the thunder did its best impression of my upstairs neighbor."],
];

const CASES = [
  { name: "redo my own picture request", old: [["Sam", "draw a frog wearing a tiny crown"], ["bot", "his majesty has arrived.", { picture: true }]], replyTo: 1, user: "do this again", draws: /frog[^]*crown|crown[^]*frog/i },
  { name: "redo someone else's picture request with a change", old: [["Alex", "draw a frog wearing a tiny crown"], ["bot", "his majesty has arrived.", { picture: true }]], replyTo: 1, user: "do this one again but make it a toad in space", draws: /toad[^]*space|space[^]*toad/i },
  { name: "redo an edit starts from the original picture", old: hatStory, replyTo: 2, user: "try this again but make the hat blue", draws: /blue/i, from: [img(1), img(3)] },
  { name: "redo a written request", old: [["Sam", "write me a haiku about losing at roulette"], ["bot", "red, black, red again\nthe wheel remembers my name\nmy wallet does not"]], replyTo: 1, user: "another one", says: /.{25}/s, never: /wallet does not/i },
  { name: "answer a question someone else asked", old: [["Riley", "what's the capital of australia again"], ["Alex", "sydney right?"]], replyTo: 1, user: "can you answer this", says: /canberra/i },
  { name: "only a ping answers the message itself", old: [["Riley", "what's the capital of australia again"]], replyTo: 1, user: "<@999>", says: /canberra/i },
  { name: "sum up where a conversation ended", old: tripStory, replyTo: 3, user: "remind me what we decided here?", says: /19[^]*(riley|sam|you)/i },
  { name: "finish a conversation using what came after", old: tripStory, replyTo: 5, user: "so does everyone fit or not", says: /8|yes|yeah|yep|fit|enough|room|fine|cover|solved|sorted/i, never: /who('s| is) driving\?/i },
  { name: "settle an argument from both sides", old: argument, replyTo: 2, user: "who's right here", says: /sandwich|sub\b|taco/i },
  { name: "continue the bot's own story", old: [["Sam", "tell me a story about a pirate named Gus who's scared of water"], ["bot", "Gus captained his ship from a bathtub bolted to the deck, dry as toast, until the night the bathtub sprang a leak."]], replyTo: 2, user: "then what happened", says: /gus/i },
  { name: "pass on what a message meant", old: [["Alex", "im putting the server raffle on friday at 8"], ["Riley", "can we do 9, i have class"], ["Alex", "yeah 9 works"]], replyTo: 1, user: "what time did this end up being", says: /\b9\b|nine/i },
  { name: "a deleted message is asked about, not guessed", old: [["Sam", "draw a frog wearing a tiny crown"], ["bot", "his majesty has arrived.", { picture: true }]], replyTo: 50, user: "do this again", says: /see|deleted|gone|open|load|what (was|did|were)/i },
  { name: "a laugh at someone else's message makes nothing", old: [["Alex", "draw a frog wearing a tiny crown"], ["bot", "his majesty has arrived.", { picture: true }]], replyTo: 1, user: "lmaooo you would ask for that" },
];

let passed = 0;
let failed = 0;

async function runTurn({ llm, CONVO_MODEL, TOOLS, systemPrompts, turnContext }, testCase) {
  const now = Date.now();
  const old = testCase.old.map((line, i) => messageFrom(line, i + 1, now));
  const message = { ...messageFrom(["Sam", testCase.user], 900, now), createdTimestamp: now, reference: { messageId: id(testCase.replyTo), type: 0 } };
  const channel = { id: "chan", messages: { cache: new Map(), fetch: async () => new Map(old.map(m => [m.id, m])) } };
  const reply = await loadReply(message, channel);
  const images = collectImages(message, channel, { client: { user: { id: BOT } }, replied: reply.replied, nearby: nearestFirst(reply) });
  const replyBlock = [buildReplyBlock(reply, { message, botId: BOT, images, historyStart: id(800) }), repliedPictureNote(images)].filter(Boolean).join("\n");

  const messages = [
    { role: "system", content: systemPrompts.regular },
    ...recent.map(([role, content]) => ({ role, content })),
    { role: "user", content: turnContext(testCase.user, { imagesBlock: buildImagesBlock(images), replyBlock }) },
  ];
  for (let step = 0; step < MAX_STEPS; step++) {
    const completion = await llm.chat({
      model: CONVO_MODEL, messages, temperature: 0.9, tools: TOOLS, tool_choice: "auto", timeoutMs: 120_000, label: "eval_reply_context", fallback: true,
    });
    const answer = completion.raw?.data?.choices?.[0]?.message;
    if (!answer) throw new Error("No choice in the model response.");
    const made = answer.tool_calls?.find(c => c.function.name === "generate_image");
    if (made) return { made: JSON.parse(made.function.arguments), text: "" };
    if (!answer.tool_calls?.length) return { text: answer.content || "" };
    messages.push(answer, ...answer.tool_calls.map(c => ({ role: "tool", tool_call_id: c.id, content: JSON.stringify({ error: "Not available here." }) })));
  }
  return { text: "" };
}

function check(testCase, { made, text }) {
  const got = made ? `generate_image(${JSON.stringify(made)})` : `reply: ${text.slice(0, 220).replace(/\s+/g, " ")}`;
  if (testCase.draws) {
    assert.ok(made && testCase.draws.test(made.prompt), `expected a picture matching ${testCase.draws}, got ${got}`);
    if (testCase.from) assert.ok(testCase.from.includes(made.image), `expected an edit of ${testCase.from}, got ${got}`);
    return got;
  }
  assert.ok(!made, `expected no picture, got ${got}`);
  assert.ok(text.trim(), "empty reply");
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
