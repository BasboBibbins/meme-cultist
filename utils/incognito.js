const { db: usersDb } = require("../database");

// Read-only on purpose: getUserChatbotData would write a partial row for every historical author.
async function isArchiveOptedOut(userId, channelId) {
  const chatbot = await usersDb.get(`${userId}.chatbot`);
  if (!chatbot) return false;
  const channels = Array.isArray(chatbot.incognitoChannels) ? chatbot.incognitoChannels : [];
  return Boolean(chatbot.incognitoMode) || channels.includes(channelId);
}

async function optedOutCached(cache, userId, channelId) {
  const key = `${userId}:${channelId}`;
  if (!cache.has(key)) cache.set(key, await isArchiveOptedOut(userId, channelId));
  return cache.get(key);
}

module.exports = { isArchiveOptedOut, optedOutCached };
