jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

jest.mock("dns/promises", () => ({ lookup: jest.fn() }));

const dns = require("dns/promises");
const { fetchMedia } = require("../../utils/llm/media");
const { CODES } = require("../../utils/toolErrors");

const URL_OK = "https://cdn.discordapp.com/a.png";
const realFetch = global.fetch;

function respond(body, { headers = {}, status = 200 } = {}) {
  global.fetch = jest.fn().mockResolvedValue(new Response(body, { status, headers }));
}

beforeEach(() => {
  dns.lookup.mockResolvedValue([{ address: "162.159.130.233", family: 4 }]);
});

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

  test("blocks a redirect to an unsafe URL without following it", async () => {
    respond(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    expect(await fetchMedia(URL_OK)).toMatchObject({ error_code: CODES.NOT_PERMITTED });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test("reports a failed download", async () => {
    respond("gone", { status: 404 });
    expect(await fetchMedia(URL_OK)).toMatchObject({ error_code: CODES.NOT_FOUND });
  });
});
