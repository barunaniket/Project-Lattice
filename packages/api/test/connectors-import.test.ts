import { describe, it, expect } from "vitest";
import { notionTitle, parseNotionPage } from "../src/connectors/notion/index.js";
import { parseEml, splitMbox, emailToDoc } from "../src/connectors/email/index.js";

/**
 * Notion + email connectors — the pure parsing halves (no DB, no Qdrant, no LLM). The import
 * plumbing reuses the already-tested bulk/daily ingestion paths.
 */

describe("notion export parsing", () => {
  it("strips the 32-hex export id from names", () => {
    expect(notionTitle("Deploy Process 0123456789abcdef0123456789abcdef.md")).toBe("Deploy Process");
    expect(notionTitle("Runbooks 89abcdef0123456789abcdef01234567")).toBe("Runbooks");
    expect(notionTitle("Plain Page.md")).toBe("Plain Page");
  });

  it("parses title, property dates, breadcrumb, and cleans internal links", () => {
    const raw = [
      "# Deploy Process",
      "",
      "Created time: July 1, 2026 3:04 PM",
      "Last edited time: July 2, 2026 9:00 AM",
      "",
      "Deploys go through the Release Train. See [Rollback Guide](Rollback%20Guide%200123456789abcdef0123456789abcdef.md).",
      "The on-call approves production pushes; Dana owns the release calendar.",
    ].join("\n");
    const page = parseNotionPage(
      "Engineering 89abcdef0123456789abcdef01234567/Runbooks 0123456789abcdef0123456789abcdef/Deploy Process 0123456789abcdef0123456789abcdef.md",
      raw
    );
    expect(page).not.toBe(null);
    expect(page!.title).toBe("Deploy Process");
    expect(page!.breadcrumb).toBe("Engineering/Runbooks/Deploy Process");
    expect(page!.date).toBe("2026-07-01"); // first date property wins (Created time)
    expect(page!.text).toContain("See Rollback Guide."); // id-suffixed link collapsed to its label
    expect(page!.text).not.toContain("0123456789abcdef");
  });

  it("keeps external links, and rejects stub pages", () => {
    const page = parseNotionPage("Docs/API.md", "# API\n\nSee [status](https://status.example.com) for uptime, and page the owner if the gateway is degraded.");
    expect(page!.text).toContain("[status](https://status.example.com)");
    expect(parseNotionPage("Docs/Empty.md", "# Empty\n\nTBD")).toBe(null);
  });
});

describe("email parsing", () => {
  const plain = [
    "From: Dana <dana@example.com>",
    "To: eng@example.com",
    "Subject: Billing handoff",
    "Date: Wed, 1 Jul 2026 10:30:00 +0000",
    "Message-ID: <abc123@example.com>",
    "",
    "Team, as of today Sam hands the Billing Service to me. Access transfer is done.",
  ].join("\r\n");

  it("parses a plain single-part message with headers and date", () => {
    const mail = parseEml(plain)!;
    expect(mail.from).toContain("dana@example.com");
    expect(mail.subject).toBe("Billing handoff");
    expect(mail.date).toBe("2026-07-01");
    expect(mail.messageId).toBe("abc123@example.com");
    expect(mail.body).toContain("Sam hands the Billing Service");
  });

  it("extracts the text/plain part from multipart, decoding quoted-printable", () => {
    const multipart = [
      "From: a@example.com",
      "Subject: QP test",
      'Content-Type: multipart/alternative; boundary="XYZ"',
      "",
      "--XYZ",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "The budget is =E2=82=AC50k for the migration =",
      "project this quarter.",
      "--XYZ",
      "Content-Type: text/html",
      "",
      "<p>The budget is &euro;50k</p>",
      "--XYZ--",
    ].join("\r\n");
    const mail = parseEml(multipart)!;
    expect(mail.body).toContain("€50k for the migration project");
  });

  it("falls back to tag-stripped html when no text/plain exists, and skips unusable messages", () => {
    const htmlOnly = [
      "From: a@example.com",
      "Subject: html",
      "Content-Type: text/html",
      "",
      "<html><body><p>The gateway now <b>requires</b> tokens.</p><script>x()</script></body></html>",
    ].join("\r\n");
    expect(parseEml(htmlOnly)!.body).toBe("The gateway now requires tokens.");
    expect(parseEml("From: a@b.c\r\nSubject: empty\r\n\r\n")).toBe(null);
  });

  it("splits mbox archives on From-separator lines and un-escapes quoted From", () => {
    const mbox = [
      "From dana@example.com Wed Jul  1 10:30:00 2026",
      "From: dana@example.com",
      "Subject: one",
      "",
      "First message body with enough length to pass.",
      ">From here it still belongs to message one.",
      "From sam@example.com Thu Jul  2 11:00:00 2026",
      "From: sam@example.com",
      "Subject: two",
      "",
      "Second message body with enough length to pass.",
    ].join("\n");
    const messages = splitMbox(mbox);
    expect(messages).toHaveLength(2);
    expect(parseEml(messages[0])!.body).toContain("From here it still belongs");
    expect(parseEml(messages[1])!.subject).toBe("two");
  });

  it("builds a dated comms doc with a stable ref", () => {
    const doc = emailToDoc(parseEml(plain)!);
    expect(doc.ref).toBe("email:abc123@example.com");
    expect(doc.date).toBe("2026-07-01");
    expect(doc.text).toContain("Email — Billing handoff");
    expect(doc.text).toContain("From: Dana <dana@example.com>");
  });
});
