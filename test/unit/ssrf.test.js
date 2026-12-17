jest.mock("dns/promises", () => ({ lookup: jest.fn() }));

const dns = require("dns/promises");
const { isSafeUrl, fetchSafely } = require("../../utils/ssrf");

const START = "https://example.com/a";
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const realFetch = global.fetch;

const redirectTo = location => new Response(null, { status: 302, headers: { location } });

beforeEach(() => {
  dns.lookup.mockReset().mockResolvedValue(PUBLIC);
  global.fetch = jest.fn().mockImplementation(async () => new Response("ok"));
});

afterAll(() => {
  global.fetch = realFetch;
});

describe("isSafeUrl", () => {
  test.each(["ftp://example.com/", "http://localhost/", "http://192.168.1.1/", "http://2130706433/", "http://printer.local/", "nonsense"])("refuses %s", url => {
    expect(isSafeUrl(url).safe).toBe(false);
  });
});

describe("fetchSafely", () => {
  test("returns the response of an ordinary link", async () => {
    const { res } = await fetchSafely(START, { headers: { accept: "text/html" } });
    expect(await res.text()).toBe("ok");
    expect(global.fetch).toHaveBeenCalledWith(START, { headers: { accept: "text/html" }, redirect: "manual" });
  });

  test("follows redirects, including relative ones", async () => {
    global.fetch.mockResolvedValueOnce(redirectTo("/b"));
    expect((await fetchSafely(START)).res.status).toBe(200);
    expect(global.fetch).toHaveBeenLastCalledWith("https://example.com/b", { redirect: "manual" });
  });

  test("never contacts a private address it is redirected to", async () => {
    global.fetch.mockResolvedValueOnce(redirectTo("http://10.0.0.5/admin"));
    expect(await fetchSafely(START)).toMatchObject({ blocked: expect.any(String), target: "http://10.0.0.5/admin" });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["192.168.1.1", 4], ["127.0.0.1", 4], ["::1", 6], ["fd00::1", 6], ["fe80::1", 6], ["::ffff:7f00:1", 6],
  ])("refuses a host that leads to %s", async (address, family) => {
    dns.lookup.mockResolvedValue([...PUBLIC, { address, family }]);
    expect((await fetchSafely(START)).blocked).toBeTruthy();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("gives up on a redirect loop", async () => {
    global.fetch.mockImplementation(async () => redirectTo(START));
    await expect(fetchSafely(START)).rejects.toThrow("too many times");
  });
});
