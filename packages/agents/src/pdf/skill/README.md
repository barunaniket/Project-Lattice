# PDF skill

Drop your PDF skill markdown here as **`skill.md`**.

The PDF agent loads this file verbatim as the "how-to" the LLM must follow when writing the
PDF-generation code (which library/approach, layout rules, formatting conventions, etc.).

Once `skill.md` is here, we wire the concrete `PdfBuilder` (the tool that runs the generated code)
to match the approach the skill prescribes.
