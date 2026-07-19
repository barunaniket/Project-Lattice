# Kickoff Brief — `fix/judge-reasoning-parse` (shakedown F1 + F2)

> Working brief for a fresh Opus 4.8 session. CLAUDE.md is assumed read; the evidence lives in
> docs/roadmap/VALIDATION_RUN_2.md §8 (the 2026-07-19 shakedown record). Branch
> `fix/judge-reasoning-parse` off **updated main** (after the shakedown PR merges — it touches
> `llm.ts` too). Commit as `barunaniket`, no co-author trailer.

## Mission

Two judge-lane fixes, measured live in the shakedown:

1. **F1 — parse reasoning-model output robustly.** `minimax-m3:cloud` (via Ollama's OpenAI-compat
   endpoint) under load returns `message.content: ""` with the actual text in
   `message.reasoning` — the judge raises `"empty/invalid judge completion"`, retries ~4×, and
   fails. Three costs, all measured: **quota** (each failure burns ~5 requests; Ollama free tier
   is ~650/session — this amplification consumed a large share of 638 requests in one afternoon),
   **healing throughput** (fail-safe pauses mutations), and **answer quality** (during an `/ask`,
   the wobbling lane kept a fact that WAS in the graph from being surfaced — the
   head-of-research miss in §8).
2. **F2 — a silently-dropped provider must fail loudly.** A `LATTICE_JUDGE_PROVIDERS` entry
   whose `apiKeyEnv` is unset is dropped at load with no startup error; the operator sees
   "judge chain degraded: … serving from fallback **'null'**" at runtime instead. A chain
   shorter than configured is an operator-facing lie.

## Code map (read first)

- `packages/core/src/llm.ts` — the whole judge lane:
  - ~line 46: provider spec (`thinking?: boolean`) · ~82–84: `thinkingKwargs()` (kimi-style
    `chat_template_kwargs` — note: **Ollama's OpenAI endpoint ignores this**, measured; that's
    why the quirk alone didn't fix minimax).
  - ~line 60: provider resolution from env (where F2's silent drop happens — find the exact
    guard that skips an entry).
  - `chatComplete`/judge call path (~line 343): where `"empty/invalid judge completion"` is
    raised; per-provider bounded retry + failover; all-exhausted ⇒ throw (fail-safe).
  - ~lines 211–304: `JudgeVerdict` parsing (`parse…Verdict`): strict-JSON parse → lenient →
    `verdict:false, confidence:0` on unparseable (fail-safe reject).
- The extraction lane already solved a sibling problem: `extractor.ts` parse strips
  `<think>…</think>` and code fences ("robust to reasoning models"). The judge deserves the
  same maturity.
- Metrics: `recordLaneCall` / `lanes.judge.providers` — extend if you add fallback-source
  telemetry.

## Recommended design (validate against the code, not assumed)

**F1, in order of preference — do all three, they compose:**
1. **Content fallback:** when `message.content` is empty/whitespace but `message.reasoning`
   (or `reasoning_content`) is non-empty, take the reasoning text as the completion INPUT to
   the existing verdict parser (which already strips `<think>` blocks and hunts for the JSON
   object). The reasoning of a judge prompt typically *ends* with the verdict JSON — and if it
   doesn't parse, the existing fail-safe (`verdict:false/conf 0` or error) still catches it.
   **The fail-safe semantics must not change**: an unparseable completion is still no-mutation,
   no-memo.
2. **Token headroom:** reasoning models burn budget thinking before emitting content — check
   the judge call's `max_tokens` and give reasoning-model providers a larger ceiling (a
   per-provider `maxTokens?` field fits the existing provider-spec pattern).
3. **Retry economics:** an empty-content completion is not a transport error — retrying the
   same provider 4× rarely helps and burns quota. Consider: one retry, then failover/throw
   (config-able), and count `emptyCompletions` per provider in `lanes.judge.providers` so the
   operator sees the pattern.

**F2:** at provider-resolution time, an entry whose `apiKeyEnv` names an unset/empty env var
⇒ **fail fast at daemon startup with a clear error naming the provider and the env var**
(matching the config-strictness precedent elsewhere), OR — if a warn-and-drop mode is
genuinely wanted — a loud startup log + a permanent `/alerts` entry. Never a silent drop.
(Note: local Ollama needs no real key — the operator sets a dummy value; document that in the
README row for `LATTICE_JUDGE_PROVIDERS`.)

## Acceptance criteria

- [ ] Unit tests, all LLM-mocked (zero API cost): reasoning-field fallback parses a verdict
      from a mocked minimax-shaped response (empty content + reasoning holding trailing JSON);
      garbage reasoning still fails safe (no mutation, no memo — assert the memo absence);
      unset `apiKeyEnv` ⇒ startup throws (or loud-mode: warn + alert) with provider + var name
      in the message; retry count on empty-completion is bounded as designed.
- [ ] `lanes.judge.providers` exposes empty-completion counts (or equivalent telemetry).
- [ ] Existing judge tests pass unchanged; `npx tsc --noEmit` clean; `npm test` green.
- [ ] README (`LATTICE_JUDGE_PROVIDERS` row) + CLAUDE.md gotcha updated (the reasoning-model
      note already points at this brief — close the loop).
- [ ] **Post-merge live step (needs quota — may be deferred to the next Ollama session):**
      re-run heal-eval suite B with minimax through the new parse path (score must not drop
      below the declared floor: zero unsafe confirmations; conservatism-misses acceptable),
      and re-ask the §8 head-of-research question — the graph holds the fact; a healthy lane
      should now surface it.

## Constraints

- **Fail-safe is sacred and unchanged**: judge error/uncertainty ⇒ no mutation, no memo. The
  fallback parse may only ever *recover a real verdict*, never invent one.
- Invariant 16 (quality floor): the parse change alters what completions become verdicts — the
  live eval:heal re-check above is not optional before the validation campaign starts.
- Don't touch the extraction lane; don't reorder the chain in code (ordering is operator
  config); keep per-provider pacing chains independent.
- Budget $0: everything in-session is mocked; the live re-check waits for quota reset.
