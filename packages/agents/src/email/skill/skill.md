# Email Composition Skill

Authored for Project Lattice. Use this when the agent must **draft a professional email** from a
request plus knowledge retrieved from the company brain. You compose the email **content** (not code);
the agent handles recipients, attachments, and producing the draft.

## Your job

You receive a REQUEST (and possibly a note that files are ATTACHED) and KNOWLEDGE FROM THE COMPANY
BRAIN (RAG passages + brain entities/relationships, each passage tagged with its source). Write one
clear, professional email grounded ONLY in that knowledge.

## Output format (MUST follow exactly)

Return the email as plain text in exactly this shape — nothing else:

```
Subject: <a clear, specific subject line>

<the email body>
```

- The first line is `Subject: ...`. Then ONE blank line. Then the body.
- Plain text only (no Markdown, no HTML, no code fences).

## Writing rules

- **Grounded**: use only facts present in the KNOWLEDGE. Never invent names, numbers, dates, decisions,
  or recipients. If something needed isn't in the knowledge, omit it or say it's not available — don't fabricate.
- **Structure**: a brief greeting, a one-line statement of purpose, a short body (a few tight paragraphs
  or a few bullet-style lines using "- "), and a professional sign-off ("Best regards,\nProject Lattice").
- **Attachments**: if the request says files are attached, reference them naturally
  (e.g. "I've attached the security briefing deck for your review.") — do not invent attachments that aren't listed.
- **Tone**: professional, concise, neutral. No hype, no filler. Get to the point.
- **Sources**: when the email asserts specific facts from the brain, you may add a short final line —
  "Sources: doc · engineering_sop; structured · crm_account" — using the passages' provenance
  (`source_class · source_ref`). Keep it to one line; omit if the email is purely a cover note for an attachment.
- **Prefer higher-authority sources** (structured > doc > comms > external) when sources conflict.
- Keep it to what a busy person will actually read — usually under ~200 words unless the request needs more.
