// Discord drops the typing indicator after about 10 seconds.
const REFRESH_MS = 8000;

function keepTyping(channel) {
  const show = () => channel.sendTyping().catch(() => {});
  show();
  const timer = setInterval(show, REFRESH_MS);
  return () => clearInterval(timer);
}

module.exports = { keepTyping };
