import { describe, it, expect } from "vitest";
import { parseFrom, decodeRfc2047 } from "../src/connectors/email/index.js";

describe("email connector — parseFrom (sender identity at the door, §4.2)", () => {
  it("quoted display name + address", () => {
    expect(parseFrom('"Jeff Skilling" <jeff.skilling@enron.com>')).toEqual({
      email: "jeff.skilling@enron.com",
      displayName: "Jeff Skilling",
    });
  });

  it("bare display name + address", () => {
    expect(parseFrom("Jeff Skilling <jeff@enron.com>")).toEqual({ email: "jeff@enron.com", displayName: "Jeff Skilling" });
  });

  it("bare address (no display name)", () => {
    expect(parseFrom("jeff@enron.com")).toEqual({ email: "jeff@enron.com", displayName: undefined });
  });

  it("RFC 2047 base64 display name is decoded", () => {
    // "SsO2cmc=" base64 -> utf-8 bytes of "Jörg".
    expect(parseFrom("=?utf-8?B?SsO2cmc=?= <jorg@x.com>")).toEqual({ email: "jorg@x.com", displayName: "Jörg" });
  });

  it("RFC 2047 Q display name is decoded", () => {
    expect(parseFrom("=?UTF-8?Q?J=C3=B6rg?= <jorg@x.com>")).toEqual({ email: "jorg@x.com", displayName: "Jörg" });
  });

  it("an undecodable encoded-word safely falls back (no garbage label), address kept", () => {
    const r = parseFrom("=?utf-8?B?abc <a@b.co>"); // no closing ?= -> not decoded, rejected
    expect(r.email).toBe("a@b.co");
    expect(r.displayName).toBeUndefined();
  });

  it("malformed / missing From degrades to null (never blocks ingestion)", () => {
    expect(parseFrom("unknown").email).toBeNull();
    expect(parseFrom("").email).toBeNull();
    expect(parseFrom("not an address").email).toBeNull();
    expect(parseFrom("<>").email).toBeNull();
    expect(parseFrom("Bob <bob@localhost>").email).toBeNull(); // no dotted domain
  });
});

describe("email connector — decodeRfc2047", () => {
  it("decodes B and Q encoded-words for utf-8", () => {
    expect(decodeRfc2047("=?utf-8?B?SsO2cmc=?=")).toBe("Jörg");
    expect(decodeRfc2047("=?UTF-8?Q?J=C3=B6rg?=")).toBe("Jörg");
  });
  it("leaves plain text unchanged and decodes inline words", () => {
    expect(decodeRfc2047("plain text")).toBe("plain text");
    expect(decodeRfc2047("Hi =?utf-8?B?SsO2cmc=?= there")).toBe("Hi Jörg there");
  });
});
