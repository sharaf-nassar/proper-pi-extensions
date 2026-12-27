# proper-compact

[Pi](https://pi.dev) summarizes older conversation to make room for new work.
Stock Pi builds a separate request for that, with each tool result cut to its
first 2,000 characters, and pays full input price for it.

proper-compact asks the model that did the work instead. It repeats the
session's last request, which the provider still has cached, and appends one
instruction. The model sees the whole conversation, and the conversation is
billed at the cached rate. Three things are then added from the session itself,
without a model: your messages word for word, the files changed and read, and
the latest tool calls. Anything left out stays searchable with `compact_recall`.

Replayed on real sessions, checkpoints from the cached conversation answered
more questions about the lost history than stock Pi's in three of four test
groups, at a quarter to about half of the cost. On the strongest model tested
the quality difference was small.

Summaries remain lossy, and a better checkpoint does not guarantee a better
result. See [Evaluation](#evaluation) for the method and its limits.

Requires Pi **0.87.0+** and Node **22.19+**.

## Install

Install an npm release:

```bash
pi install npm:proper-compact
```

Or install from the repository root of this checkout:

```bash
pi install ./proper-compact
```

Then run these commands inside Pi to load the extension and open its settings:

```text
/reload
/compact-config
```

The defaults use the current session model. Configuration is optional; continue
working normally or run `/compact` to compact manually.

Pi supplies the peer packages. `npm install` is needed only for development.
Do not run another custom compaction replacement alongside this package:
Pi's last truthy before-hook result wins, and cancellation short-circuits.

**CLIProxyAPI:** load `@router-for-me/pi-cliproxyapi-provider` before
proper-compact. Its proactive-compaction controller can otherwise answer the
first summary request with a synthetic overflow, which costs the cached replay;
the transcript request that follows still produces the checkpoint.

## Behavior

Native `/compact`, automatic compaction, overflow recovery, and ordinary
`/tree` summaries use the extension. Pi still owns when compaction happens,
which recent messages stay, history storage, and navigation. Ordinary requests
are never changed.

### Where the checkpoint comes from

1. **Cached conversation.** Used when the last request is recent enough to be
   cached (five minutes unless the model declares otherwise), the summarizer is
   the session model, and about 10,000 tokens of the window are free. If a
   replay is billed as new input anyway, the session stops using it. The
   rebuilt request is checked against the one Pi sent, and is not sent if they
   differ.
2. **Transcript.** Otherwise one request carries the conversation as text. Long
   tool output and arguments keep their beginning and end, clipped just enough
   to fit. Only if that is not enough are the oldest records dropped, with a
   marker.
3. **Stock Pi or cancel,** as configured, if neither produced a valid checkpoint.

### What a checkpoint contains

- The model's summary: goal, constraints, progress, decisions, next steps,
  critical context, and evidence.
- Your messages, quoted from the session on every compaction. The first request
  and the newest messages win when space is short.
- Files changed and files read, newest first.
- Recent tool calls, each with an ID that reopens its output.

These sections use about 25,000 tokens at most, and less on small windows.

Earlier checkpoints stay word for word in front of the new one, without their
outdated next steps. Details are not reworded at every compaction. Once they
pass 48 KiB, one request folds them together.

Private thinking and images are never copied into a checkpoint or a transcript.
The cached conversation contains whatever the provider had already received.
Compaction and branch summaries respect Pi's context edits. Custom-format
`/tree` requests go to stock Pi untouched.

## Recall original evidence

The model can call `compact_recall` without another database or service:

```text
compact_recall({"query":"replica shard count"})
compact_recall({"role":"user"})
compact_recall({"entryId":"returned-entry-id","offset":0,"limit":8000})
```

A query returns the passages that contain the phrase, or else those that contain
the most of its words. Results are newest first, eight at a time, with a
`nextOffset`. `role` lists or narrows entries by `user`, `assistant`, or
`toolResult`. Messages still in context appear only when nothing else matches.

An entry ID returns the original text after one line of offsets. The default
page is 8,000 characters and the maximum 16,000. Recall reads original history,
not context-edit replacements or omissions.

Access is limited to the current session's branch and source branches explicitly
referenced by its branch summaries. No arbitrary files, unrelated branches,
other sessions, hidden custom state, private thinking, or image bytes are read.
A fork/export may omit a referenced branch's original entries; recall reports
unavailability rather than reading a different session file. Mechanical access
does not guarantee that the model will request the right evidence.

## Configuration

`/compact-config` opens a native settings menu showing every current value.
Choose a setting to edit it; valid changes save immediately. Select Done or
press Escape to close. Cancelling a submenu or input leaves that setting alone;
invalid limits show a warning and return to the menu.

The model picker lists authenticated models within the session scope and offers
Current session model. Choose an exact `provider/model-id` to keep summary
billing on the intended provider when you switch session models.

Pi 1.12.0 removed the Bedrock catalog entries `anthropic.claude-fable-5-1`
and `anthropic.claude-fable-5-2`. Replace saved `amazon-bedrock/` targets for
those IDs with an available `global.` or `us.` variant of the same model,
for example `amazon-bedrock/global.anthropic.claude-fable-5-1`.

Thinking offers Inherit session. On models that cannot change effort within a
conversation without losing the cache, Claude included, the cached request keeps
the session's effort instead. For the input or output token limit, enter
`auto` or leave the input blank to restore automatic budgeting. Numeric inputs
use tokens and milliseconds as labelled.

Settings live in `~/.pi/agent/proper-compact.json` (or the corresponding
`PI_CODING_AGENT_DIR` location). No reload is needed; active summary requests
keep their captured settings. Without a UI, the command prints the settings
and an update hint to stderr. JSON updates remain available for automation:

```text
/compact-config {"maxOutputTokens":8192,"thinking":"low"}
/compact-config {"model":"provider/exact-model-id"}
/compact-config {"model":null,"onError":"cancel"}
/compact-config {"enabled":false}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Use custom summaries; false delegates to Pi. |
| `model` | `null` | Current model, or an exact authenticated `provider/model` within session model scope. Naming the current model keeps its session limits, such as a `/tokens` window. |
| `thinking` | `"low"` | Independent effort; null inherits the session; off disables explicit reasoning. |
| `maxInputTokens` | `null` | Transcript budget. Automatic uses the window minus output room. |
| `maxOutputTokens` | `null` | Output ceiling, including reasoning. Automatic allows up to 64,000 tokens for a transcript, or a quarter of the window, and sets nothing on a cached request. |
| `timeoutMs` | `300000` | Deadline for the whole operation. A cached request may use half of it. |
| `onError` | `"stock"` | Warn and use stock Pi, or cancel and retain original context. |

`maxCalls` was retired in 0.5.0 and is ignored in saved settings.

Input size is estimated from UTF-8 bytes, at two per token for Claude and three
for other models. It is not an exact tokenizer. The model's text may use at most
32 KiB.

### Budget and provider limits

Requests go through Pi's authenticated `modelRegistry.streamSimple`, preserving
request-time credentials, endpoint overrides, headers, environment, and provider
selection. The extension never handles API keys or implements HTTP transports.

The model descriptor's output ceiling is constrained for transcript calls so
Anthropic/Bedrock's additive thinking allowance cannot exceed it. Pi 0.87.1's
Codex-style transport may omit the wire output cap. Accordingly,
`maxOutputTokens` is **not a guaranteed spending limit** on every backend. The
deadline bounds local waiting, including a provider that ignores cancellation,
but cannot guarantee cancellation of remote billing.

A cached request reuses the session's routing ID and its parameters. Transcript
requests use a fresh ID and ask for no cache retention. Cache rules belong to
the provider and can change.

### Failure and accounting

With the default `onError: "stock"`, expected failures visibly delegate to Pi.
**Stock's tool-output truncation applies on that fallback.** Use `"cancel"` if
that degradation is unacceptable. User cancellation or session shutdown never
starts stock fallback. Unexpected programming/I/O errors are surfaced through
Pi's extension runner, whose own fallback policy remains authoritative.

Returned response usage is summed across requests and passed to Pi for successful
checkpoint accounting. Hidden `proper-compact:attempt` entries record generated,
failed, or cancelled attempts, with the reason for each failed request,
including the start of the provider's error text.
`generated` means returned by this hook, not necessarily committed: another
extension can override it. Failed-attempt usage is retained in those entries.
On Pi 1.8.0 or newer, the usage of a failed or cancelled attempt is also added
to Pi's footer cost and `/session` totals; older Pi does not count it. Responses
delivered before cancellation are accounted before checking the signal. No
attempt entry is appended after session shutdown/replacement, to avoid writing
into a different session. Providers may not report final usage when interrupted.

Custom replacement-format `/tree` requests delegate untouched to stock Pi;
ordinary branch focus instructions stay under the checkpoint contract.

## Development

```bash
npm install
npm test
npm run typecheck
npm run test:coverage
```

Tests use Pi 1.12.0 compaction/persistence and registry routing with mocked model
responses. They cover request reuse and every reason to skip it, fallback order,
checkpoint layout, repeated compaction, clipping, context-edit provenance,
invalid output, cancellation, branch summaries, recall, skill recovery, and
bundled-module loading. No credentials or live provider calls are required.

From the repository root, both pre-commit gates include this package. Release
configuration uses `proper-compact-v*` tags and npm trusted publishing.

## Evaluation

Real compactions from the maintainer's own Pi sessions were replayed through
stock Pi 1.12.0, proper-compact 0.4.7, and this version. For each one, a model
with the full history wrote ten questions that the session's actual next steps
depended on. Another model answered them from the checkpoint alone, and a third
graded the answers without knowing which version wrote the checkpoint.

| Summarizer, session size | Stock Pi | 0.4.7 | Transcript | Cached |
| --- | --- | --- | --- | --- |
| GPT-6.1 Terra, 184K to 272K tokens (14) | 62% | 61% | 89% | **91%** |
| Claude Haiku 5.5, same sessions (13) | 53% | 41% (8) | 61% | **77%** |
| Claude Haiku 5.5, 616K to 985K tokens (6) | 29% | 23% (3) | 31% | **58%** |
| Claude Sonnet 5.6, 230K to 260K tokens (5) | 67% | 70% | 72% | 74% |

| Cost per compaction | Stock Pi | 0.4.7 | Transcript | Cached |
| --- | --- | --- | --- | --- |
| GPT-6.1 Terra | $0.09 | $0.22 | $0.16 | **$0.03** |
| Claude Haiku 5.5 | $0.08 | $0.17 | $0.13 | **$0.04** |
| Claude Haiku 5.5, large sessions | $0.22 | $0.41 | $0.26 | **$0.12** |
| Claude Sonnet 5.6 | $0.31 | $0.78 | $0.53 | **$0.08** |

Case counts are in parentheses. They are lower for 0.4.7 where its checkpoints
were rejected. The first three gains of the cached request over stock Pi have
95% bootstrap intervals above zero; the Sonnet one does not. Costs are list
prices, with no cache discount for requests that start fresh.

In a second test, a Pi agent read ten files through several compactions, the
files were deleted, and it then had to write twelve values from them. With
GPT-6.1 Terra (5 runs) stock Pi recovered 22%, and 0.4.7 and this version 100%.
With Claude Haiku 5.5 (10 runs) stock Pi recovered 5%, 0.4.7 81%, and this
version 78%. Haiku stopped reading early in two of ten runs with either version
of this package, and never with stock Pi.

Limits: one person's sessions, one run per case, model-written questions and
grades, and caches warmed just before each replay. The large-session and Sonnet
rows were measured shortly before the final fixes. None of this measures whether
long tasks end better.

## Design evidence

- [Prompt caching in Claude Code](https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything): compaction as the same request plus one message.
- [Compaction Laundering](https://arxiv.org/abs/2610.29869): flattened transcripts let tool output pose as the user. Pi is one of the tested harnesses. Replays keep roles; transcripts escape them.
- [Governance Decay](https://arxiv.org/abs/2606.22528): constraints lost in a summary were later violated, and pinning them verbatim prevented it.
- [CompactionBench](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf): appending summaries beat rewriting them, in one small benchmark without confidence intervals.
- [Compact-Bench](https://arxiv.org/abs/2610.31710): repairs failed when a summary kept file names but lost the progress and reasons tied to them.
- [The Complexity Trap](https://arxiv.org/abs/2508.21433): dropping old tool output matched model summaries at half the cost of keeping everything.
- [Addressable Recall Compaction](https://arxiv.org/abs/2607.25066): retrieval by ID. This package reuses Pi's session history, not the paper's storage system.

Most of these are recent preprints. Defaults are starting points, not optima for
every model.
