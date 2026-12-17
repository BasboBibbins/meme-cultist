function formatExplanation(explanation) {
  return `**Explanation:** ${explanation.description}\n\n${explanation.rules ? `**Rules:** ${explanation.rules}\n\n` : ""}${explanation.example ? `**Example:** ${explanation.example}\n\n` : ""}${explanation.note ? `**Note:** ${explanation.note}\n\n` : ""}`;
}

module.exports = { formatExplanation };
