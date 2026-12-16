const mockStored = new Map();
jest.mock("../../utils/messageArchive", () => ({
  saveTranscript: jest.fn((id, transcript) => mockStored.set(id, transcript)),
  getTranscript: jest.fn(id => mockStored.get(id) ?? null),
}));

const archive = require("../../utils/messageArchive");
const { findAudioAttachment, rememberVoiceNote, hydrateVoiceNote } = require("../../utils/voiceNotes");

function voice(id, content = "", type = "audio/ogg") {
  return { id, content, createdTimestamp: 1, attachments: new Map([["a", { contentType: type, url: "u" }]]) };
}

beforeEach(() => {
  mockStored.clear();
  jest.clearAllMocks();
});

describe("voice notes", () => {
  test("only audio counts", () => {
    expect(findAudioAttachment(voice("1"))).toMatchObject({ url: "u" });
    expect(findAudioAttachment(voice("1", "", "image/png"))).toBeNull();
    expect(findAudioAttachment({ attachments: new Map() })).toBeNull();
  });

  test("a transcript becomes the message text, after any caption", () => {
    const bare = voice("2");
    rememberVoiceNote(bare, "hello there", { persist: true });
    expect(bare.content).toBe("[voice note] hello there");

    const captioned = voice("3", "listen to this");
    rememberVoiceNote(captioned, "hello there", { persist: true });
    expect(captioned.content).toBe("listen to this\n[voice note] hello there");
  });

  test("a refetched message gets its text back exactly once", () => {
    rememberVoiceNote(voice("4"), "hi", { persist: false });
    const refetched = voice("4");
    hydrateVoiceNote(hydrateVoiceNote(refetched));
    expect(refetched.content).toBe("[voice note] hi");
  });

  test("a stored transcript survives a restart", () => {
    mockStored.set("5", "from last week");
    expect(hydrateVoiceNote(voice("5")).content).toBe("[voice note] from last week");
  });

  test("an incognito transcript is never stored", () => {
    rememberVoiceNote(voice("6"), "secret", { persist: false });
    expect(archive.saveTranscript).not.toHaveBeenCalled();
  });

  test("messages without audio skip the lookup", () => {
    hydrateVoiceNote({ id: "7", content: "text", attachments: new Map() });
    expect(archive.getTranscript).not.toHaveBeenCalled();
  });
});
