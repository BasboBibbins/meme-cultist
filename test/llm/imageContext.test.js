// Live model eval, opt-in via LLM_LIVE_EVAL=1: which picture the user means, and when editing should stop.

const assert = require("assert");
const { loadDeps } = require("./chatbotBehavior.test.js");
const { buildImagesBlock, repliedPictureNote } = require("../../utils/channelImages");

const LIVE = process.env.LLM_LIVE_EVAL === "1";
const RUNS = Math.max(1, parseInt(process.env.LLM_EVAL_RUNS || "1", 10));
const ONLY = process.env.LLM_EVAL_CASE || "";
const MAX_STEPS = 3;
const MIN = 60_000;

const CAT = "img_10000001";
const HAT = "img_10000002";
const DOG = "img_10000003";

const cat = { id: CAT, role: "recent", at: 10 * MIN, owner: "Sam", seen: "a tabby cat sitting on a grey sofa" };
const hat = { id: HAT, role: "recent", at: 4 * MIN, mine: true, made: { prompt: "Add a red party hat to the cat. Keep everything else the same.", image: CAT, requestedBy: "Sam" } };
const dog = { id: DOG, role: "recent", at: MIN, owner: "Alex", seen: "a golden retriever standing next to a wooden sign on a beach" };
const unseenDog = { ...dog, seen: null };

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
];

let passed = 0;
let failed = 0;

async function firstPictureCall({ llm, CONVO_MODEL, TOOLS, systemPrompts, turnContext }, testCase) {
  const now = Date.now();
  const images = testCase.images.map(image => ({ ...image, at: now - image.at }));
  const pictureNote = repliedPictureNote(images);
  const replyBlock = pictureNote ? `[ReplyTo target="${testCase.replyTo[0]}"]\n${testCase.replyTo[1]}\n${pictureNote}` : undefined;
  const messages = [
    { role: "system", content: systemPrompts.regular },
    ...testCase.history,
    { role: "user", content: turnContext(testCase.user, { imagesBlock: buildImagesBlock(images, now), replyBlock, speaker: testCase.speaker }) },
  ];
  for (let step = 0; step < MAX_STEPS; step++) {
    const completion = await llm.chat({
      model: CONVO_MODEL, messages, temperature: 0.9, tools: TOOLS, tool_choice: "auto", timeoutMs: 120_000, label: "eval_image_context", fallback: true,
    });
    const message = completion.raw?.data?.choices?.[0]?.message;
    if (!message) throw new Error("No choice in the model response.");
    const picture = message.tool_calls?.find(c => ["generate_image", "view_image"].includes(c.function.name));
    if (picture) return { tool: picture.function.name, args: JSON.parse(picture.function.arguments) };
    if (!message.tool_calls?.length) return { tool: null, text: message.content || "" };
    messages.push(message, ...message.tool_calls.map(c => ({ role: "tool", tool_call_id: c.id, content: JSON.stringify({ error: "Not available here." }) })));
  }
  return { tool: null, text: "" };
}

function check(testCase, { tool, args, text }) {
  const got = tool ? `${tool}(${JSON.stringify(args)})` : `reply: ${text.slice(0, 160).replace(/\s+/g, " ")}`;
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
