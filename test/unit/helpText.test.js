const explanations = require("../../utils/explanations");
const { formatExplanation } = require("../../utils/helpText");

const DESCRIPTION_MAX = 4096;
const FIELD_MAX = 1024;
const MENU_OPTIONS_MAX = 25;
const topics = Object.entries(explanations);

describe("formatExplanation", () => {
  test("leaves out the sections a topic does not have", () => {
    expect(formatExplanation({ description: "Spin it." })).toBe("**Explanation:** Spin it.\n\n");
  });

  test("labels every section in order", () => {
    const text = formatExplanation({ description: "a", rules: "b", example: "c", note: "d" });
    expect(text).toBe("**Explanation:** a\n\n**Rules:** b\n\n**Example:** c\n\n**Note:** d\n\n");
  });
});

describe("help topics fit Discord's limits", () => {
  test.each(topics)("%s fits in one embed", (key, topic) => {
    expect(formatExplanation(topic).length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect((topic.limits ?? "").length).toBeLessThanOrEqual(FIELD_MAX);
    expect((topic.cooldown ?? "").length).toBeLessThanOrEqual(FIELD_MAX);
  });

  test("every topic fits in the select menu", () => {
    expect(topics.length).toBeLessThanOrEqual(MENU_OPTIONS_MAX);
  });
});
