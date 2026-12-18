const fs = require("fs");
const { loadImage } = require("canvas");
const { themes } = require("../../themes/configs");

const SPRITE_PX = 64;

function imagePaths(value) {
  if (typeof value === "string") return /\.(png|jpe?g|svg)$/i.test(value) ? [value] : [];
  return value && typeof value === "object" ? Object.values(value).flatMap(imagePaths) : [];
}

describe("theme artwork", () => {
  test.each(Object.entries(themes))("%s has every image it points to", (id, theme) => {
    expect([...new Set(imagePaths(theme))].filter(file => !fs.existsSync(file))).toEqual([]);
  });

  test.each(Object.entries(themes).filter(([, theme]) => theme.overrides?.slots?.symbols?.[0]?.type === "sprite"))("%s has a sprite for every slot symbol", async (id, theme) => {
    const { symbols } = theme.overrides.slots;
    const sheet = await loadImage(symbols[0].path);
    expect([sheet.width, sheet.height]).toEqual([symbols.length * SPRITE_PX, SPRITE_PX]);
  });
});
