const { REST } = require("discord.js");
const logger = require("./logger");

const FILE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const EXPIRY_MARGIN_MS = 60000;
const SMALL_PX = "320";

let _rest = null;

function isDiscordFile(url) {
  return FILE_HOSTS.has(url.hostname) && url.pathname.startsWith("/attachments/");
}

// Discord file links die after about a day, which is most of what people post from their favorites.
async function freshLink(link, now = Date.now()) {
  try {
    const url = new URL(link);
    if (!isDiscordFile(url)) return link;
    const expiresAt = parseInt(url.searchParams.get("ex"), 16) * 1000;
    if (url.searchParams.has("hm") && expiresAt > now + EXPIRY_MARGIN_MS) return link;
    _rest = _rest ?? new REST().setToken(process.env.TOKEN);
    const { refreshed_urls: links } = await _rest.post("/attachments/refresh-urls", { body: { attachment_urls: [link] } });
    return links?.[0]?.refreshed ?? link;
  } catch (err) {
    logger.warn(`[DiscordFiles] Could not refresh an expired link: ${err.message}`);
    return link;
  }
}

// Discord's proxy resizes a GIF with every frame intact, and can give just the first frame of anything.
function smallerCopies(link) {
  const url = new URL(link);
  if (!isDiscordFile(url) && !/^images-ext-\d+\.discordapp\.net$/.test(url.hostname)) return [];
  if (url.hostname === "cdn.discordapp.com") url.hostname = "media.discordapp.net";
  url.searchParams.set("width", SMALL_PX);
  url.searchParams.set("height", SMALL_PX);
  const resized = url.href;
  url.searchParams.set("format", "webp");
  return [resized, url.href];
}

module.exports = { isDiscordFile, freshLink, smallerCopies };
