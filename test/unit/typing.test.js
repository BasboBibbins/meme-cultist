const { keepTyping } = require("../../utils/typing");

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("keepTyping", () => {
  test("shows at once, stays up through a long wait, and stops when told", () => {
    const channel = { sendTyping: jest.fn().mockResolvedValue() };
    const stop = keepTyping(channel);
    expect(channel.sendTyping).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60000);
    expect(channel.sendTyping).toHaveBeenCalledTimes(8);
    stop();
    jest.advanceTimersByTime(60000);
    expect(channel.sendTyping).toHaveBeenCalledTimes(8);
  });

  test("survives a channel it may not type in", async () => {
    const stop = keepTyping({ sendTyping: jest.fn().mockRejectedValue(new Error("Missing Access")) });
    await Promise.resolve();
    stop();
  });
});
