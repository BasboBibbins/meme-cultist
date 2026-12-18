async function completeChat(client, args) {
  const payload = {
    model: args.model,
    messages: args.messages || [],
  };
  if (args.temperature !== undefined) payload.temperature = args.temperature;
  if (args.max_tokens !== undefined) payload.max_tokens = args.max_tokens;
  if (args.tools !== undefined) payload.tools = args.tools;
  if (args.tool_choice !== undefined) payload.tool_choice = args.tool_choice;
  if (args.response_format !== undefined) payload.response_format = args.response_format;

  const raw = await client.createChatCompletion(payload);
  const choice = raw?.data?.choices?.[0];
  const message = choice?.message || {};
  return {
    result: {
      content: message.content ?? "",
      tool_calls: message.tool_calls,
      finish_reason: choice?.finish_reason,
    },
    usage: raw?.data?.usage || {},
    raw,
  };
}

module.exports = { completeChat };
