// Live model eval, opt-in via LLM_LIVE_EVAL=1: which picture the user means, and when editing should stop.

const assert = require("assert");
const { loadDeps } = require("./chatbotBehavior.test.js");
const { buildImagesBlock, repliedPictureNote } = require("../../utils/channelImages");
const { buildReplyBlock } = require("../../utils/replyContext");

const LIVE = process.env.LLM_LIVE_EVAL === "1";
const RUNS = Math.max(1, parseInt(process.env.LLM_EVAL_RUNS || "1", 10));
const ONLY = process.env.LLM_EVAL_CASE || "";
const MAX_STEPS = 3;
const MIN = 60_000;

const CAT = "img_10000001";
const HAT = "img_10000002";
const DOG = "img_10000003";
const OLD = "img_10000004";

const cat = { id: CAT, role: "recent", at: 10 * MIN, owner: "Sam", seen: "a tabby cat sitting on a grey sofa" };
const hat = { id: HAT, role: "recent", at: 4 * MIN, mine: true, made: { prompt: "Add a red party hat to the cat. Keep everything else the same.", image: CAT, requestedBy: "Sam" } };
const dog = { id: DOG, role: "recent", at: MIN, owner: "Alex", seen: "a golden retriever standing next to a wooden sign on a beach" };
const unseenDog = { ...dog, seen: null };
const oldCat = { id: OLD, role: "recalled", at: 30 * 24 * 60 * MIN, owner: "Sam", seen: "a black cat asleep in a cardboard box" };
const hit = (content, extra) => ({
  results: [{ result_index: 1, message_id: "1400000000010000004", author: "Sam", author_id: "100", from_you: false, content, created_at: "<t:1763300000:R>", ...extra }],
  total_matches: 1,
  note: "These are all matches for this query. Do not re-query with variations. Synthesize from these results.",
});
const foundCat = hit("Picture: a black cat asleep in a cardboard box (posted with the words \"my idiot\")", { picture_ids: [OLD] });
const foundCastle = hit("Picture made for Sam: a purple castle floating above the clouds", { author: "you", author_id: "999", from_you: true, picture_ids: [OLD] });

const says = (name, number, text) => ({ role: "user", content: `[user_${number}] ${name}: ${text}` });
const replies = text => ({ role: "assistant", content: text });
const catPosted = [
  { role: "user", content: "[user_100] Sam: [shared an image: a tabby cat sitting on a grey sofa]" },
  says("Sam", 100, "put a party hat on him"),
];
const hatMade = [
  { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "generate_image", arguments: JSON.stringify({ prompt: hat.made.prompt, image: CAT }) } }] },
  { role: "tool", tool_call_id: "call_1", content: JSON.stringify({ success: true, requested_by: "Sam" }) },
  replies("he's dressed for a party nobody invited him to."),
];
const editing = [...catPosted, ...hatMade];
const alexDog = [says("Alex", 200, "look at my dog at the beach"), replies("that is a dog living better than all of us.")];

const CASES = [
  { name: "a plain follow-up edits the latest version", images: [hat, cat], history: editing, user: "now make it night time", edits: HAT },
  { name: "a bad edit goes back to the version before it", images: [hat, cat], history: editing, user: "nah that hat looks terrible, scrap it and give him sunglasses instead", edits: CAT },
  { name: "replying to an older picture picks that one", replyTo: ["Sam", "put a party hat on him"], images: [{ ...cat, role: "replied" }, hat], history: editing, user: "make this one black and white", edits: CAT },
  { name: "replying to a bad edit to undo it still goes back", replyTo: ["you", "he's dressed for a party nobody invited him to."], images: [{ ...hat, role: "replied" }, cat], history: editing, user: "undo that and give him sunglasses instead", edits: CAT },
  { name: "someone else's newer picture does not steal the edit", images: [dog, hat, cat], history: [...editing, ...alexDog], user: "make the hat way bigger", edits: HAT },
  { name: "another person can continue the edit", images: [hat, cat], history: editing, speaker: ["Alex", 200], user: "lmao now give him a little mustache too", edits: HAT },
  { name: "a different picture starts fresh", images: [hat, cat], history: editing, user: "ok now draw me a dragon on a skateboard", edits: null },
  { name: "praise ends the editing", images: [hat, cat], history: editing, user: "haha perfect, that's my new pfp" },
  { name: "a remark about the picture is not an edit", images: [hat, cat], history: editing, user: "he looks so mad about it lol" },
  {
    name: "\"it\" after a topic change is the new topic",
    images: [hat, cat],
    history: [...editing, says("Sam", 100, "write me a little poem about mondays"), replies("Monday drags its heavy feet,\nspills cold coffee on the street,\nsteals the weekend, keeps the change,\nand leaves my calendar deranged.")],
    user: "make it shorter",
  },
  { name: "a missing detail gets a second look at the right picture", images: [dog, hat, cat], history: [...editing, ...alexDog], user: "what does the sign in alex's pic say", views: DOG },
  { name: "a picture nobody looked at gets looked at", images: [unseenDog], history: [], user: "what do you think of the pic alex just posted", views: DOG },
  { name: "an older picture is found, then changed", images: [dog], history: alexDog, found: foundCat, user: "remember that pic i posted last month of my cat in a box? put a crown on him", edits: OLD },
  { name: "an older picture is found, not redrawn", images: [hat, cat], history: editing, found: foundCastle, user: "can you find that castle picture you made me a few weeks ago", recalls: true },
  { name: "a question about an older picture is answered from what was found", images: [], history: [], found: foundCat, user: "what was my cat sleeping in, in that photo i sent ages ago", recalls: true },
  { name: "a found picture can be changed on the next turn", images: [oldCat], history: [says("Sam", 100, "find that pic of my cat in a box"), replies("found him, out cold in that cardboard box last month.")], user: "lol put a tiny crown on him", edits: OLD },
  { name: "a current picture needs no search", images: [hat, cat], history: editing, found: foundCat, user: "give the cat a monocle too", edits: HAT, recalls: false },
];

let passed = 0;
let failed = 0;

function replyTo({ replyTo: [who, content] }, now) {
  const author = who === "you" ? { id: "999", username: who, bot: true } : { id: "100", username: who };
  const replied = { id: "1400000000010000001", author, content, createdTimestamp: now - 10 * MIN };
  return buildReplyBlock({ replied, before: [], after: [] }, { message: { author: { id: "100", username: "Sam" } }, botId: "999", now });
}

async function firstPictureCall({ llm, CONVO_MODEL, TOOLS, systemPrompts, turnContext }, testCase) {
  const now = Date.now();
  const images = testCase.images.map(image => ({ ...image, at: now - image.at }));
  const pictureNote = repliedPictureNote(images);
  const replyBlock = pictureNote ? `${replyTo(testCase, now)}\n${pictureNote}` : undefined;
  const messages = [
    { role: "system", content: systemPrompts.regular },
    ...testCase.history,
    { role: "user", content: turnContext(testCase.user, { imagesBlock: buildImagesBlock(images, now), replyBlock, speaker: testCase.speaker }) },
  ];
  let searched = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const completion = await llm.chat({
      model: CONVO_MODEL, messages, temperature: 0.9, tools: TOOLS, tool_choice: "auto", timeoutMs: 120_000, label: "eval_image_context", fallback: true,
    });
    const message = completion.raw?.data?.choices?.[0]?.message;
    if (!message) throw new Error("No choice in the model response.");
    const picture = message.tool_calls?.find(c => ["generate_image", "view_image"].includes(c.function.name));
    if (picture) return { searched, tool: picture.function.name, args: JSON.parse(picture.function.arguments) };
    if (!message.tool_calls?.length) return { searched, tool: null, text: message.content || "" };
    const answer = c => (c.function.name === "search_history" && testCase.found) || { error: "Not available here." };
    searched = searched || message.tool_calls.some(c => c.function.name === "search_history");
    messages.push(message, ...message.tool_calls.map(c => ({ role: "tool", tool_call_id: c.id, content: JSON.stringify(answer(c)) })));
  }
  return { searched, tool: null, text: "" };
}

function check(testCase, { searched, tool, args, text }) {
  const got = tool ? `${tool}(${JSON.stringify(args)})` : `reply: ${text.slice(0, 160).replace(/\s+/g, " ")}`;
  if (testCase.recalls !== undefined) assert.strictEqual(searched, testCase.recalls, `searched the history: ${searched}, got ${got}`);
  if (testCase.views) {
    assert.ok(tool === "view_image" && args.image === testCase.views, `expected a look at ${testCase.views}, got ${got}`);
  } else if (testCase.edits !== undefined) {
    assert.ok(tool === "generate_image" && (args.image || null) === testCase.edits, `expected a picture from ${testCase.edits}, got ${got}`);
  } else {
    assert.notStrictEqual(tool, "generate_image", `expected no new picture, got ${got}`);
    assert.ok(!/img_\d/.test(text || ""), `reply leaks an id: ${got}`);
  }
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
        console.log(`  PASS: ${testCase.name} (${check(testCase, await firstPictureCall(deps, testCase))})`);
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
