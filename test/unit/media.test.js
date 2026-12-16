jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { fetchMedia } = require("../../utils/llm/media");
const { CODES } = require("../../utils/toolErrors");

const URL_OK = "https://cdn.discordapp.com/a.png";
const realFetch = global.fetch;

function respond(body, { headers = {}, status = 200, url = URL_OK } = {}) {
  const res = new Response(body, { status, headers });
  Object.defineProperty(res, "url", { value: url });
  global.fetch = jest.fn().mockResolvedValue(res);
}

afterEach(() => {
  global.fetch = realFetch;
});

describe("fetchMedia", () => {
  test("returns base64 and a bare mime type", async () => {
    respond("hello", { headers: { "content-type": "image/png; charset=binary" } });
    expect(await fetchMedia(URL_OK)).toEqual({ mimeType: "image/png", base64: Buffer.from("hello").toString("base64") });
  });

  test("rejects an oversized body even when the header does not admit it", async () => {
    respond("x".repeat(50));
    expect(await fetchMedia(URL_OK, { maxBytes: 10 })).toMatchObject({ error_code: CODES.INVALID_INPUT });
  });

  test("blocks an unsafe URL without fetching it", async () => {
    respond("secret");
    expect(await fetchMedia("http://127.0.0.1/a.png")).toMatchObject({ error_code: CODES.NOT_PERMITTED });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("blocks a redirect to an unsafe URL", async () => {
    respond("secret", { url: "http://169.254.169.254/" });
    expect(await fetchMedia(URL_OK)).toMatchObject({ error_code: CODES.NOT_PERMITTED });
  });

  test("reports a failed download", async () => {
    respond("gone", { status: 404 });
    expect(await fetchMedia(URL_OK)).toMatchObject({ error_code: CODES.NOT_FOUND });
  });
});
