import { describe, it, expect } from "vitest";
import { parseGoogleNewsRss } from "../src/insights/external.js";

const SAMPLE = `<?xml version="1.0"?><rss><channel>
<item><title>Postgres 17 released with big perf gains</title><link>https://example.com/a</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item>
<item><title><![CDATA[Kubernetes outage hits cloud providers & users]]></title><link>https://example.com/b</link></item>
<item><title>Third &amp; final item</title><link>https://example.com/c</link></item>
</channel></rss>`;

describe("parseGoogleNewsRss", () => {
  it("extracts items with title/url/date", () => {
    const items = parseGoogleNewsRss(SAMPLE, 10);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ title: "Postgres 17 released with big perf gains", url: "https://example.com/a", trust: "low" });
    expect(items[0].date).toContain("2024");
  });

  it("strips CDATA and decodes entities", () => {
    const items = parseGoogleNewsRss(SAMPLE, 10);
    expect(items[1].title).toBe("Kubernetes outage hits cloud providers & users");
    expect(items[2].title).toBe("Third & final item");
  });

  it("respects the limit", () => {
    expect(parseGoogleNewsRss(SAMPLE, 2)).toHaveLength(2);
  });

  it("returns [] for non-RSS input", () => {
    expect(parseGoogleNewsRss("<html>nope</html>", 5)).toEqual([]);
  });
});
