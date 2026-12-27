# Verification

The package uses `node:test` cases across session naming, model-preserving clearing, history, prompt display, editor, image markers, model context, transcript cleanup, fullscreen, cancellation, footer, and filesystem behavior.

## Session-title fixture

A session integration fixture verifies first-response naming without a second model request.

Pi's in-memory session manager and OpenAI Responses serializer verify that the entire first request input remains the prefix of the follow-up after naming. The hidden request appears once, outside the system prompt. A forced prompt also stays free of title instructions.

The fixture checks marker hiding and control-character removal before `pi.setSessionName()`. After an abort, a retained request is reused and an abandoned request is supplied again. Completed output without metadata ends capture. Explicit names and branches with prior assistant output are never renamed.

## Session listing fixtures

Session-listing tests build real JSONL session files in temporary directories and read them back.

They verify header fields, message counts that ignore non-message entries, the first user message including multi-block text joined with a space, `created` from the header, and an empty `allMessagesText`. Activity time comes from the last user or assistant entry rather than the file, so a later branch append cannot move a finished session; renames are picked up wherever they appear with the newest winning and an explicit clear returning to unnamed. A boundary case sizes an entry so the next one begins inside the read overlap, then requires the exact count, that entry's time, a rename beyond it, and the padded first message. Headerless files and missing paths return nothing, and a session with no messages falls back to its header time.

A descriptor case reads forty sessions whose bodies are never reached and requires the process's open descriptors not to grow, since abandoning a line reader does not close its stream; it is skipped where `/proc/self/fd` is unavailable.

Lister cases prove newest-first ordering, that non-JSONL files are ignored, that a shared custom directory is filtered to the current working directory while the project's own directory is not, and that `listAll` spans project directories and reports progress. A backfill case waits for `allMessagesText` to arrive on the object the picker already holds. A real Pi `SessionSelectorComponent` enters a query before backfill completes, then proves the newly matching row appears while the prior selected session, query-driven relevance order, and current filter survive. Installation cases prove reload takeover, stale-disposer safety, restoration of both static methods, and the real `SessionManager` argument surface.

## Model-preserving clear fixture

A command fixture verifies `/clear` replaces the session before restoring the outgoing model, all seven thinking levels, both session Fast states, and the session context-window choice.

Separate outgoing and replacement extension instances prove that no stale API is used and no messages or session metadata are copied into `ctx.newSession()`. The replacement command selects the exact provider/model pair before restoring thinking, even when model selection resets it to a different default. A second capture verifies the real in-memory Fast flag, and repeated restoration cannot flip it. Malformed references, invalid thinking or Fast values, missing models, and failed model activation leave settings alone and report errors. Cancelled switches leave the outgoing session intact, and an absent outgoing model keeps native `/new` behavior. A session `max` choice travels in the encoded settings and is appended to the replacement session, while an invalid carried value is rejected.

## Sticky defaults fixture

A Pi 1.12.0 host fixture creates a real `AgentSession`, `SettingsManager`, `ModelRuntime`, resource loader, and extension lifecycle around the compatibility adapter.

It proves an explicit thinking choice updates the live settings cache and the next model-switch resolver reads it; an automatic switch to a non-reasoning model clamps the session to `off` without redefining the global preference; an explicit `off` persists even when Pi emits no event; a per-model level remains model-local; and selecting `llm-router/auto` persists neither its model identity nor its forced `off`. It also exercises `session_start` activation and `session_shutdown` restoration. A focused config case proves `"stickyDefaults": false` remains independent of sibling proper-base choices.

## Model scope fixture

A Pi 1.12.0 host fixture follows a real `AgentSession` whose scope was resolved by Pi's own resolver, then changes the catalog by re-registering a provider on a real `ModelRuntime`.

It proves a removed model leaves the scope and a new match joins it, as seen through `session.scopedModels`, an extension's `ctx.scopedModels`, and `cycleModel()`, and that re-registering the same models with new data replaces the stale entries. `--models` patterns win over `enabledModels`. A scope narrowed through `setScopedModels`, as `/scoped-models` does, survives catalog changes until the settings name the same models, after which it empties with the catalog and returns with it. A scope that lagged the catalog before activation is adopted for a fresh session and left alone on reload. A second follower, standing in for a reloaded extension, keeps following the marked scope and applies changed `enabledModels`.

The two rewrites Pi's selector performs on open, the same models without thinking levels and an empty scope when everything is enabled, are followed again and restore the levels. A session started unscoped and a scope the user emptied while the patterns select part of the catalog both stay empty. Under mocked timers a change is applied only when the poll fires, and not after disposal. A session without the required surface is ignored, a throwing host reports once and writes nothing, and a failure arriving after its session was replaced leaves the new session followed. The runtime uses an isolated credential file, so the catalog is exactly the registered provider.

## History fixtures

History tests cover timestamp ordering, newest-timestamp deduplication, stable ties, entry caps, repeated editor-factory unwrapping, and the recallable-submission rule.

The recall filter keeps plain text, prompt templates, and skills while excluding `/model <provider>/<id>`, `/new`, `/reload`, and extension commands. A guard fixture proves arbitrary session-replay text is rejected unless the recorder explicitly admits it.

A session integration fixture seeds a raw `/skill:unslop` invocation from the store, attempts to replay its expanded `<skill>` body, and verifies only the raw command enters history. It then submits another skill invocation and proves the recorder adds that exact slash command immediately.

## History recall fixture

A real pi-tui `Editor` proves Up enters history only from an empty prompt.

With `draft` in the editor, Home then Up leaves the text and the cursor at line 0, column 0 untouched, which is exactly the sequence Pi's own column-0 rule would have turned into a recall. A two-line draft walks Up through its rows, jumps to the line start on the top row, and still never recalls; a single space and a newline each count as a draft. Rendering the same multiline draft narrow and wide proves Home first reaches the wrapped row or hard line start, then the prompt start, where Up still preserves the draft. Clearing the prompt restores Pi's recall: Up loads the newest entry at line 0, column 0, Up again walks older, and Down returns to the empty draft.

## Reverse history search fixture

Reverse-search fixtures verify Ctrl+R follows terminal incremental-search conventions without losing the prompt draft.

They prove the first Ctrl+R selects the newest prompt, typed characters narrow by substring, repeated Ctrl+R moves to older matches, Backspace recovers from a failed query, and the border reports active and failing search states. Ctrl+G restores the exact draft cursor, Esc keeps the match for editing, Enter submits it through the wrapped editor, and newly recorded prompts become searchable immediately. A shifted key sent as an xterm `modifyOtherKeys` sequence must extend the query without reaching the wrapped editor. A real-editor fixture pastes a large block, enters and leaves search, and proves the restored draft's `[paste #N]` marker still expands to the pasted content on submit.

## Prompt clear fixture

Prompt-clear coverage verifies non-empty text does not count as the first press of Pi's empty-prompt exit sequence.

A focused wrapper fixture starts with draft text and proves the first Ctrl+C only clears it, the second renders `Press Ctrl+C again to exit` in the theme warning color, and the third requests shutdown and removes the row. It also waits past the 500 ms window and proves the warning disappears without entering transcript output. The base keybinding integration fixture repeats the three-press path through `session_start`, the installed editor factory, and Pi's real keybinding manager.

## Clipboard image fixture

A session integration fixture verifies Scribe Kitty previews and text fallback remain usable downstream.

It starts with text-only capabilities, loads proper-base under `TERM_PROGRAM=Scribe`, and verifies the Kitty and OSC 8 hyperlink capabilities are enabled before the fake fullscreen renderer snapshots them. A real one-pixel PNG becomes `[image 1]`; the non-capturing overlay emits a Kitty image sequence, then a forced text-only capability renders the marker and source path without Kitty escapes. Submission expands the marker so Pi's downstream handler receives the original path.

A bounds fixture derives the 24-by-6-cell pixel envelope without opening a source file. An asynchronous fixture injects deterministic preparation, verifies Pi's braille loader renders without exposing the source path, then observes the completed bounded PNG replace it with a Kitty preview. Waiting past one animation interval proves the loader timer stopped after completion, while a cancellation fixture completes work after marker removal and proves the stale result cannot repaint.

A real `sharp` fixture generates oversized PNG, JPEG, GIF, and WebP files, passes each through the default runtime thumbnailer, and requires every marker to promote from the loader to a Kitty sequence. A lockfile fixture verifies `@img/sharp-darwin-arm64` and `@img/sharp-darwin-x64` remain optional Darwin artifacts with matching CPU selectors, preventing Linux lock regeneration from silently dropping macOS installation support.

A measurement fixture proves frames without a visible preview never re-render the components below the editor, while an active marker resumes the overlay measurement.

A clearing fixture registers a marker, calls the controller's clear while that marker still sits in the editor — as when an image is pasted during an agent run and the turn settles — and proves submission preparation still expands it to the source path; after the marker leaves the editor, the same clear drops the preview so a stale tag no longer expands.

A paste-registry fixture pastes a large text block into a real pi-tui editor, then pastes a clipboard image so the path-to-marker rewrite runs `setText()`, and proves the submitted prompt still contains the pasted lines rather than a literal `[paste #1]` tag.

A focus-return fixture models pi-tui's fullscreen upload cache and viewport input handler. With an active Kitty preview, `CSI I` delegates to the original handler, clears the cached upload identities, requests one forced redraw, and disposal restores the original method.

A focused cursor fixture uses a fake editor whose `setText()` moves to prompt end. It proves path-to-marker replacement restores the cursor after the marker and deleting one marker character removes the full marker while restoring its former start position. An editor-navigation fixture proves Left and Right jump across a complete multi-digit marker from either boundary or interior, while movement outside it and malformed marker-like text remain native. A real pi-tui `Editor` fixture places the cursor on a complete marker, observes Pi inverse-highlight the whole token, presses Backspace, and verifies native deletion removes the marker and leaves the cursor at its former start; a zero-id malformed marker retains one-character highlighting. A history fixture recalls an image prompt followed by an older plain prompt and verifies marker replacement does not reset Pi's history index, so repeated Up presses keep moving backward.

## Clipboard backend fixture

A Node resolution hook verifies that importing and activating proper-base never looks up `@mariozechner/clipboard`, including attempts caught by the extension. The fixture needs no native addon or live clipboard.

## Image context fixture

Image fixtures verify that earlier turns keep only images needed for same-model replay, without editing stored messages.

User and tool images before signed reasoning in the same turn survive. Later images, unsigned turns, failed or aborted calls and provider, API or model mismatches use omission markers. A later signed turn cannot resurrect an omitted image. Split tool loops work without the original user. A no-op returns the original array by reference. Redacted thinking, signed tool calls and Google text signatures preserve images, but ordinary Responses text IDs do not. A real Pi session with an offline stream routes a virtual selection to the same physical model twice, then switches. Only the same-model follow-up receives the image, and shutdown restores the original request handler.

## Post-compaction replay

The real proper-base context hook and Pi's OpenAI Responses serializer preserve the complete input prefix after a split tool loop.

An in-memory session compacts away an invoked skill but retains a tool call and image result. The test appends synthetic signed reasoning, an ordinary follow-up and a repeated invocation. Earlier serialized items remain identical, the image and reasoning are still present, and the skill appears once without the original request. No credentials or inference are involved.

## Skill context fixture

Focused fixtures verify complete selected skill instructions appear once in outbound context and survive compaction without replaying requests.

Identical bodies preserve the first message by reference; new requests survive deduplication, and changed snapshots supersede older instructions. Multiple leading blocks, string and array content, non-text attachments, and already-transformed contexts remain deterministic. Native SessionManager fixtures exercise omission, plain replacement, skill replacement, repeated context edits, sibling branches and repeated compaction. Split-turn restoration stays on the summary as user messages arrive. A native checkpoint combines retained and restored skills, then repeats one and adds another through a tool. The checkpoint stays unchanged, removal clears the body, and reactivation starts at the new invocation. A host fixture verifies that loading a skill after clearing the selection leaves the cleared prefix intact. Custom selection controls and successful managed tool results share the branch-derived state; ordinary read results do not become selections. Large selections retain every full instruction during restoration without a character cap, and stored history remains unchanged.

## Skill management fixture

Native Pi dispatch fixtures verify command-chain expansion, selection controls, snapshots, large-selection confirmation and the disable fallback without provider inference.

The fixture drives AgentSession prompt, steering and follow-up methods with transport stubbed. It checks multiple skills, repeated names, literal examples, the explicit separator, RPC expansion opt-outs and atomic rejection of ambiguous and unreadable sources. Exact catalog matching is exercised against full and protocol-relative URLs, paths, queries, fragments, filename suffixes, punctuation, quoted/fenced/escaped text, case changes, incomplete names and unsupported shorthand spellings. The first nonmatching token preserves the entire remaining request, including later skill-like text; newline and tab separators between valid names work. Explicit control loads retain atomic unknown-name errors. Undelivered queues do not activate skills. Compaction and adapter replacement retain snapshots while disk changes require explicit refresh. Remove and clear are branch-local, and active-run mutation is refused. The model tool shares snapshot management, respects explicit-only skills and cannot refresh selected versions implicitly. Confirmation tests cover the exact 200,000-character boundary and one character above it, independent of model window size. Declining invocations, command loads, refreshes, model-tool loads and queued submissions preserves the prior selection; accepting retains complete bodies and reuses consent for unchanged snapshots. Refreshing a changed file requires another decision, while file changes during confirmation cannot replace the reviewed snapshot. Native expansion opt-outs remain literal. Reloaded large selections require fresh approval before restoration, and missing UI or declined request-time consent aborts dispatch. A skill larger than the old file-size cap remains loadable after approval. Disabled mode restores native expansion and bypasses projection, while reenabling restores management without stacked wrappers. A disabled restart with a recorded tool removal keeps the tool inactive until explicit `on` or a `/settings` enable on the next prepared run restores it; repeated activation does not duplicate it. Ordinary enabled startup preserves an excluded tool loadout, including through preparation and reload, until explicit `on`. Config writes preserve unrelated keys and refuse to overwrite malformed files. Tool-renderer checks keep each skill body hidden until expansion, preserve the full returned instructions, exercise narrow widths and retain list and error text.

## Skill host fixture

A real Pi session checks catalog access, tool-schema validation, provider-facing context and enable/disable behavior with an offline stream stub.

The fixture uses DefaultResourceLoader, ModelRuntime, AgentSession, ExtensionRunner, SessionManager and the same session-capture adapter as proper-base. A real model tool call loads a second skill through the ordinary validation and execution loop. Subsequent provider requests contain each full body once, compaction restores both snapshots, disabling removes the tool, and a new Pi session restores its recorded removal before explicit `on` reactivates it. Clearing selections strips bodies and invalidates historical skill guidance without provider inference.

## Prompt display fixture

Focused fixtures verify raw template display and independently collapsible skill sections without altering model-facing instructions.

The fixture invokes real Pi prompt dispatch, input handlers, expansion, and user-text extraction with transport stubbed. Handled and model-rejected submissions cannot relabel the next prompt. Direct steering, follow-ups, and queued prompts with identical expanded bodies retain separate raw invocations while plain identical text stays unchanged. Concurrent transformations finishing out of order retain identity, undelivered queue entries produce no records, and reload restores entry-ID links before session_start. Disposal restores native display; legacy hashes, foreign-branch IDs, and copied message objects cannot relabel a message. Native transcript components render multiple skills as separate disclosures before the visible request, both live and after reload. Mouse clicks expand one skill, the global expansion control toggles both, original messages and attachments stay intact, and editor replay receives one unsplit history entry. Ownership runs through the real `ExtensionRunner` registration record and its transformer closures, so a host change to either fails the fixture; a runner without the registration retains native behavior.

## Cross-package dispatch fixture

The root fixture loads both packages against one virtual Pi host and checks submission identity and teardown in every load and shutdown order.

Prompt, direct steer, direct follow-up, and streaming prompt calls must display the original template invocation while model-facing text and Pacify origins remain correct. Three reload cycles restore exact prototype and instance descriptors, including inherited methods, without accumulating inactive wrappers. A source-equality assertion keeps the separately shipped versioned interop helpers identical.

## Recorder fixtures

Recorder tests exercise pi's actual assignment shape through a class-field-style fake editor.

They cover handlers assigned before and after installation, per-instance property interception, recording before downstream delivery, later handler reassignment, repeated installation, and clearing a handler without resurrecting stale behavior.

## Autocomplete fixture

A `session_start` integration fixture installs proper-base around a fake editor and verifies selected autocomplete descriptions use a non-capturing overlay above the prompt.

The rendering fixture proves the editor returns the same lines and height, the overlay accounts for footer rows, description text uses the selected-item accent instead of muted styling, boxed text stays within terminal width, and visibility ends with the selected description.

A focused lifecycle fixture proves missing descriptions release the overlay immediately and unmounted editors release it after pi's current visibility pass. This guards the overlay-stack condition that otherwise prevents regular/fullscreen TUI mode changes. A measurement case proves a frame without a selected description never re-renders the components below the editor, while a selected description resumes the measurement.

An inline-command fixture verifies slash completion receives only the active command segment after whitespace or on a later line, replaces only that segment, supports command arguments, and ignores URL or path-internal slashes. Its acceptance cases prove Tab-accepting `/mo` into `/model ` reopens suggestions once so the argument menu shows without another keystroke, an Esc dismissal that changes no text stays closed, and an accepted multi-segment file path opens nothing. Its stale-list cases prove a word delete that changes the prompt under a still-open list re-requests suggestions exactly once, while native Backspace handling and text-preserving keys request no additional refresh. A model-completion fixture verifies the empty `/model ` list sorts descending, `opu` removes unrelated candidates and sorts Opus versions descending, `opus 4` requires both terms, and non-model suggestions preserve provider order. Its thinking-argument cases prove a completed `provider/id` reference followed by a space lists all seven levels even under a forced request with the level in effect leading, a partial word narrows them, and a second word naming no level keeps sorting models. Its submission cases prove Enter accepts and submits a selected model, Tab accepts the model and submits nothing while appending the separator and requesting the level menu exactly once, a hand-typed separator requests it again while a space outside a `/model` command requests nothing, Enter on a level submits both arguments as one model-and-level change instead of handing Pi a two-word search, Tab on a level submits the same way because nothing can follow it, and a reference matching no model is passed through to Pi untouched. Its ordering cases prove `/model ` results sort by model ID descending, strict term matches displace fuzzy ones, and a model its provider ranks goes below the unranked ones. With no literal `opus55` match, the provider's fuzzy Opus-before-Sonnet order survives. A real editor moves Home outside an open model token and confirms that neither Enter nor Tab acts on the stale selection even when the prompt already contains the selected value.

## Settled transcript fixture

Transcript fixtures verify thoughts and updates remain fully rendered after settlement, while tools, errors and skill sections expand independently.

A component-tree fixture installs the wrapper around Pi's document/chat shape and first renders thinking, tool-call commentary, tool cards, errors, and status updates unchanged. It then completes a tool-calling assistant message and one of two tools while the run remains active, proving the assistant's thinking and multiline commentary remain fully visible, updates keep blank rows around them, and the unfinished tool keeps its native live preview. A later phase completes the final active tool above a `Working (esc to interrupt)` indicator and an empty assistant component, proving the tool stays native until that assistant receives text, then compacts on the same render. The fully settled view retains thinking, direct assistant text, and agent-owned status updates while emitting separate descriptive rows for successful tools, failed tools, and errors in original component order. Assertions prove thoughts never receive `thought` summary labels, updates never receive `update` summary labels, MCP gateway rows retain `mcp` and append the proxied tool name, detail headers use bold `borderAccent`-colored `›` and `⌄` markers without click or keybinding instructions, and tool and error rows use distinct semantic colors while retaining text labels. Its fake fullscreen screen verifies compact controls emit no OSC 8 links, then clicks one tool summary through a scrolled viewport; the wrapper maps the screen row back to the document, claims the event ahead of Pi's consuming listener, expands only that tool, leaves every sibling collapsed, and fully expands the selected card without changing visible thoughts. The expanded item ends with a bottom collapse control that also emits no link and closes only that item. A stale-frame click then advances the reported scroll offset past the painted screen, proving a click that lands right after a wheel scroll still toggles the row the user actually saw and closes it again once the offsets agree. Global tool-output expansion remains available. Starting another run proves earlier item states remain stable while only newly appended components render live. A fake `/session` status appended after settlement remains native. A second user prompt proves grouping remains turn-local, repeated installation refreshes the live context without stacking, and uninstall restores the native renderer. A lifecycle fixture verifies `agent_settled` resets Pi's global tool-output state to collapsed before requesting the final redraw.

A custom-entry fixture settles a transcript holding an extension entry component whose renderer switches on its own expansion state, clicks its header row, and proves the click is claimed and the entry opens, so entry disclosure markers are not decoration that only the global binding moves. Native skill sections below cleaned tool output remain independently clickable during both active and settled runs, with global expansion still controlling all sections. Hit rows retain forward transcript order even though active content is rendered backwards to find completed tools.

An outline fixture settles a user prompt, a text-bearing assistant reply, a successful tool, and a failed tool, and proves the controller reports one entry per action with its kind, the scroll-content row of its first rendered line, and its short type name — `prompt`, `reply`, or the tool's name — in transcript order.

## Settled render memoization

A memoization fixture proves repeated same-width renders never rebuild completed component content.

It settles a transcript containing a tool-calling assistant message and a collapsed tool card, instruments the instance `updateContent` and `setExpanded` methods, and renders three frames at one width. Rebuild and expansion-call counts must not grow after the first frame, proving the wrapper serves memoized assistant subset lines and skips redundant tool expansion updates. A wider fourth render must recompute and still emit the thinking text, proving width changes invalidate the memo instead of serving stale lines. This guards the frame cost that once re-parsed the whole transcript's markdown every 16ms render and pinned the event loop.

## Transcript widget fixture

A fake fullscreen layout verifies widgets move into the document and give their rows back.

The fixture builds Pi's document/dock shape under a layout root, installs the wrapper, and proves the dock container renders only its blank spacer row while a widget padded with blank lines appears after the chat with those rows dropped; clearing the widget removes the mirror rows, and disposal restores the dock renderer. A second case proves a renderer without a layout root installs nothing, and that reinstallation leaves exactly one mirror whose older disposer is a no-op.

## Base keybinding fixture

A session integration fixture applies the real Pi 1.12.0 `KeybindingsManager` to the installed editor factory.

It verifies Ctrl+V and Ctrl+Shift+V both match Pi's clipboard paste action without removing an existing Alt+V alias. Alt+Enter matches prompt newline and no longer matches follow-up queueing, a user's own newline alias survives beside it, and proper-base adds no Shift+Enter of its own; under a user override that chord stops matching, while Pi's untouched defaults keep both Shift+Enter and Ctrl+J. Fullscreen transcript actions claim Ctrl+Shift+Home, Ctrl+Shift+End, Ctrl+Shift+PageUp, and Ctrl+Shift+PageDown instead of unmodified or Shift-only keys; the editor retains its native unmodified bindings; and modern modifier sequences match the intended actions. Navigation fixtures verify a recalled prompt ends at line 0, column 0; Home first reaches a soft-wrapped visible-row start and then the full prompt start, including across a hard newline; and End reaches the logical-line end and then the full prompt end. Reload cases prove native reload reapplies current bindings without losing unrelated user values, fresh code takes over the reload wrapper, a stale disposer cannot remove it, and shutdown restores the exact prior reload method and user bindings.

## Overlay scroll fixture

A fake fullscreen renderer with a consuming viewport listener verifies scroll keys reach the transcript only while an overlay is focused.

Without a focused overlay the renderer's earlier listener keeps every page key; once an overlay is focused a wheel report is still consumed by the renderer, PageUp and PageDown scroll by the viewport height minus pi's overlap, Ctrl+Home and Ctrl+End reach the top and bottom, and each key is consumed, while typing, arrow keys and plain Home stay unconsumed for the overlay. A shape without the public scroll methods installs nothing and disposal removes the listener.

## Smart selection fixture

Smart-selection fixtures verify token-aware ranges extend Pi's native fullscreen word selection without replacing it.

Pure cases cover wrapped URLs, source paths with line and column suffixes, command flags, qualified identifiers, quoted values, ANSI-styled paths, ordinary prose fallback, and fraction rejection. A fake fullscreen renderer proves only scroll-view points receive smart ranges, native selection handles other rows, and disposal restores the original resolver.

## Clipboard selection fixture

Real Markdown, Box, ScrollView, and fullscreen selection methods verify copied text loses display-only formatting without changing rendered output.

Cases cover the reported blockquote through Pi's native clipboard callback, nested quotes, paragraph boundaries and literal newlines, repeated blank lines between paragraphs with a partial selection of the wrapped last paragraph, wrapped paths, code indentation and literal pipes, partial Unicode selections, reverse drags, stale source fallback, unsupported list and non-transcript selections, missing renderer methods, reload takeover, and restoration of the prototype getter. Clipboard writes use a recording callback rather than touching the system clipboard.

## Hyperlink identity fixture

Pi's assistant renderer verifies that every wrapped fragment targets the same complete file. Fullscreen mouse tests distinguish generated paths from explicit links, including two links to the same file on one row.

A fullscreen list streams a filename missing its last character, then the complete filename. The first complete frame must write the full URI on both rows, including the unchanged first row. Simulated Ctrl-clicks on each row must open that URI before more text arrives, after another list item appears and after a one-row scroll. Separate fixtures check cached native output at first attachment and filesystem changes at completion with identical text and width.

With visible link targets enabled, a narrow table wraps plain and inline-code paths across at least three rows during streaming, at completion and after resize. The visible table stays identical, each fragment carries the same URI and id, and the linked text excludes padding and neighboring cells. Scope tests cover CRLF blockquotes, math, thinking, explicit links and code. Resolution cases exercise session and home paths, symlink traversal, quoted spaces, URI escaping, source references and per-render hit and miss reuse. Plain presses preserve double-click selection while Ctrl-click and explicit links still activate.

Two rows reopening the same URI receive the same id and a different URI receives a different one, with ST and BEL terminators both preserved. Closes, opens with explicit params, and plain text stay byte-identical. A fake terminal proves installation wraps `write`, reinstallation reuses the live wrapper, tagged output reaches the terminal, and disposal restores the original prototype method so later writes leave links anonymous. A shape without a terminal installs nothing.

## Selection dismissal fixture

A fake fullscreen renderer with a consuming viewport listener verifies typing dismisses the selection while every other input leaves it standing.

Classifier cases accept printable characters, non-ASCII graphemes, multi-character bursts, Enter, Backspace, bare escape, encoded keys, and a bracketed paste whose body resembles a release encoding, and reject empty input, cell-size reports, and key-release encodings. A keystroke with an active selection resets every selection field, stops auto-scroll, requests one render, and leaves the input unconsumed; without a selection nothing re-renders. Mouse gestures and viewport keys consumed by the renderer's earlier listener, terminal reports, and an in-progress drag all keep the selection. A keystroke the caller's preserved-input predicate matches — the copy action key in the installed wiring — keeps the selection without rendering while other keystrokes still dismiss. A shape without the selection surface installs nothing, reinstallation takes over with one live listener, the replaced install's stale disposer is a no-op, and the owning disposer removes the listener.

## Submission follow fixture

An editor-factory fixture proves a submitted prompt returns the fullscreen transcript to its newest output.

It initializes the extension's editor factory against a fake renderer and proves an interactive submission calls the native bottom-scroll method once, while extension-origin input does not.

## Prompt jump fixture

A fake alternate-screen TUI with scripted transcript content verifies the chips' geometry, prompt filtering, and mouse priority.

One case proves both chips composite into the top-right of row 0, leave every other row untouched, and disappear on a terminal too narrow to hold them. Another paints them over a background-filled banner row and proves that background survives underneath rather than resetting to the terminal default. A third walks the viewport down a scripted transcript and proves the reading moves from zero through each prompt, vanishes once the viewport follows output, stays absent when no prompts exist, centres within half a cell of the arrow pair, and renders in the weaker of the two colors. A cache case repaints an unchanged frame, then appends prompts and scrolls, proving the cached reading refreshes on line-count and viewport changes. A fourth paints over rows whose text ends part-way through an escape sequence and proves both the chips and the reading still appear, so the style scan cannot spin the renderer. A fifth installs a color function that always throws and proves the frame reaches the renderer byte-for-byte unchanged and the click region is released, so a failed decoration cannot end the session. A second case walks a transcript of alternating user and assistant zones: the down chip stops on the next user prompt, then scrolls to the end once no prompt remains below, and the up chip walks back to the first prompt and stays there. A third case registers a renderer-style consuming listener first, then verifies a click one row below the chips stays with the renderer and clicks stop scrolling after disposal. A fourth case replays the reload order — install, reinstall, then the first disposer — and proves the replacement wrapper still renders and still scrolls.

Rail cases supply a scripted typed outline. One proves the symbols anchor to the viewport bottom and grow upward in session order in the one-cell column against the scrollbar gap, each action showing its type's symbol — `›` prompt, `‹` reply, `≡` read, `×` failure; distinct types wear distinct colors while repeated types share one, failures carry the fixed error red, and the newest action carries the inverse current highlight while following output. A symbol click scrolls that action's row to the viewport top and a click above the stack stays with the renderer. An overflow case gives the rail fewer rows than actions and proves the stack fills up to the chips with the newest actions while following output — unmapped tool names falling back to the plain dot — then scrolling the viewport to the start slides the window back to the first action. A stale-viewport case paints a frame, moves the viewport rect afterwards — the reload shape, where the renderer assigns the frame's layout only after compositing — and proves exactly one corrective repaint is requested, while frames whose layout lands where the rail was painted request none. A hover case proves the rail keeps full intensity until pure pointer motion proves hover tracking — the multiplexer fallback — then rests faint and underneath the session text: blank rows show their symbols, a transcript row running through the column keeps its text and hides that symbol, clicks in the column still jump, and hovering the column lifts the stack over the same occupied row at full intensity with each row expanded to its symbol and name; the widened band keeps the stack open while the pointer travels a name, whose click still jumps, before the pointer's leave returns the rail to faint single cells, with one repaint request per intensity transition. Its motion arrives as multi-event chunks, matching the coalesced stdin reads of a moving pointer, and the last position in a chunk decides the hover state. A companion case sends Scribe's zero-base motion encoding and proves it drives the dim and sharpen transitions while nothing is held, stays inert as drag motion during an open press — wheel traffic not counting as a held press — and resumes hover behavior after the release.

## Settings fixture

A fake component tree verifies the native settings rows for the session rail, prompt mouse clicks and skill context management.

Skill preference tests cover persistence, reopening after a command-side change, malformed configuration disabling management, and failed saves preserving the displayed value and original file.

It installs onto a container already holding the editor, mounts a fake `SettingsSelectorComponent`, and proves both toggle items appear once with their persisted values while other mounted components and Pi's native items stay untouched. Toggling through the list's change callback flips only the matching live state, writes `sessionRail` or `editorMouse` to `proper-base.json` while preserving unrelated keys and the sibling toggle, and never reaches Pi's own handler, which native ids still do. A replacement install reads the persisted choices and takes over the wrapper instead of stacking second items, disposal restores the container's native `addChild`, and a missing or damaged config file reads both as enabled.

## Prompt mouse fixture

A real pi-tui `Editor` verifies the guard against Pi's own mouse handler rather than a fake.

With the setting off, a left click on the prompt's text row is reported handled while the cursor stays at the end of the draft; a click on the border row keeps Pi's native focus result, and a press on the text row stays unhandled so drag-to-select still reaches the renderer. Re-enabling hands the same click back to Pi, which moves the cursor to the clicked column. Disposal removes the instance override so the prototype handler is live again, and a stale disposer is a no-op. A second case proves repeated installation takes over instead of stacking and that an editor without `handleMouse` installs nothing.

## Footer fixture

A session integration fixture verifies the rearranged footer keeps its model, effort, and usage rows inside a safe terminal width.

The same fixture verifies distinct colors for path, branch, input, output, cache read/write/hit, cost, context, model, and effort; context changes at warning and danger thresholds; a narrow row retains `xhigh`; max and ultra animate; and shutdown restores the native footer without stale context access. It also replaces an inherited prototype renderer after shutdown and verifies the reused footer picks up the replacement instead of retaining proper-base's stale captured function.

A second fixture models pi's width-sensitive native render, which silently drops trailing model tags such as CLIProxyAPI's `fast` label when the one-line stats row overflows. It proves the layout's wide re-render recovers the full tag on the realigned model row at the original terminal width while extra status lines stay bounded.

A third fixture loads proper-base against a temporary agent directory whose catalog marks the model capable, submits `/fast` through the installed editor, and proves the model row gains the warning-colored `fast` tag at the original width with a repaint requested, that a provider row already carrying the tag is not doubled, and that a second `/fast` removes it.

A real Pi `FooterComponent` receives synthetic Radius response headers through Pi's billing handler. Without moving the leaf, the cost appears with `(sub)`, switches to `(payg)` and disappears when the pool clears. Both labels share the cost color on the path row. Counting `getEntries()` calls proves that repeated frames, the wide re-render, and a resize share one native session scan, while a leaf change and a new limits model each trigger a fresh scan.

## Early cancellation fixture

A session integration fixture verifies editable recovery of an unprocessed cancelled prompt.

It submits through the wrapped editor, captures the accepted user entry, and presses Esc before assistant processing. The prompt returns immediately, settlement schedules the internal command, a hidden anchor makes a leaf user entry navigable, and tree navigation abandons the cancelled turn. Further phases cover pre-input routing cancellation, processed-turn retention, delegation of queued streaming prompts to Pi's native restoration, and the streaming `pending` partial: an assistant start carrying it leaves the turn cancellable, and only a subsequent message update closes the window. A final phase appends another extension's transcript entry between submission and the user message and proves navigation targets the pre-submission leaf, so that entry leaves the branch with the prompt instead of remaining as its surviving parent.

## Proactive delegation fixture

The proactive-delegation fixture verifies the policy rewrite touches only the explicit-only sentences and stays inert where it does not apply.

Pi's actual `ExtensionRunner` chains the policy handler before a foreign section/tool contributor and the skill prompt helper. All contributions survive without setting `forceSystemPrompt`; both explicit-only sentences change while the catalog preflight remains. A session with only the `subagents_enable` loader gets the section and its tool-list line rewritten. Scoped choices deduplicate and omit the placeholder, and explicitly defer to an active router's advertised task-text override without detecting load order. No subagent tool is a no-op, repeated application is idempotent, and an existing opaque replacement retains its exclusions while accepting the new instructions. Config disabling and missing or damaged config defaults remain covered.

## Questionnaire cancellation fixture

A fixture drives the registered `tool_result` handler with synthetic tool results and records whether `ctx.abort()` was called.

It verifies a dismissed questionnaire aborts, while an answered one, a failure envelope carrying `error`, a missing `details` object, and another tool's cancelled result all run on.

## Transient retry fixture

The transient-retry fixture verifies CLIProxyAPI transient stream errors become retryable without touching other messages.

An errored assistant message whose text matches the CPA `empty_stream` pattern or Astra's `at capacity` wording must return a copy whose `errorMessage` gains the `network error:` prefix pi treats as retryable. User messages, non-error stops, unrelated error text, and already-prefixed messages must pass through by reference so the `message_end` handler performs no transform.

## Fast tier fixture

Fast-mode fixtures verify the session and global tier scopes against a temporary agent directory holding provider config and catalog files.

Cases prove a bare `/fast` submission is the only session toggle text; session Fast adds `service_tier: "priority"` for capable models of the configured provider while already-injected, non-object, foreign-provider, and non-capable payloads stay untouched; Fast off strips exactly the priority tier while other tier values survive; and the session reset restores the default. Global cases prove one overlay's toggle reaches another instance's next request through the shared config file, preserves unrelated keys and the provider's file format, and honors `CLIPROXYAPI_PROVIDER_ID`. Valid `CLIPROXYAPI_FAST` values make both the storage method and the real `/fast-global` command refuse the toggle, with command feedback naming the effective override; invalid values still fall back to the file. A rewritten catalog cache refreshes by modification time, a missing cache means no capable models, and recorder coverage proves `/fast` is swallowed before recording. A fake-clock regression instruments real filesystem methods: 1,000 display lookups perform no reads or stats. External changes reach display within one second but reach request decisions immediately, local toggles are immediate, unchanged refreshes cause no redraw, and disposal stops polling.

## Context window fixture

Context-window fixtures verify `/tokens` parsing, mode precedence, per-backend maxima, notices, and a real `AgentSession`.

Argument cases accept `max` or `default` with an optional trailing `global` and reject everything else. Completion cases list the scopes after a completed mode with the session scope first, and an editor fixture proves Tab on a mode appends the space and opens the scope menu, a typed space after a mode opens it, Tab on the session scope completes without reopening, and other commands, texts, and an already open menu are left alone. A fake session and registry prove no choice keeps the registry model; a session `max` installs a 922,000-token copy without mutating the registry object; global `max` applies when the session defers through a `null` entry, a session `default` restores the registry object, and a simulated registry refresh is corrected on the next apply. The write guard windows each assigned eligible model immediately, passes ineligible and `default` models through untouched, survives a stale remover after a reload installs a newer guard, and restores a plain writable property on removal. Backend cases prove CLIProxyAPI, `openai-codex`, and `openai` models (including API GPT-5.5 and GPT-5.4, and GPT-6.2 Sol and GPT-6.1 Terra from their 500,000 registration) reach 922,000, while Codex GPT-5.5, non-OpenAI models, other providers, unlisted OpenAI models, and a `models.json` override already at the maximum stay untouched. Notices report the trigger as window minus reserve, warn when the current context is past it, and warn when auto-compaction is off and the context exceeds the window. A Pi host fixture resolves the live session through the sticky-defaults capture for Pi's native `openai-codex/gpt-6-astra`, applies `max` under the guard, proves a provider re-registration through the extension API (which makes Pi write the fresh registry object with no event) keeps 922,000 on the refreshed model, and proves `getContextUsage()` reports 922,000 while a `compaction.modelOverrides` reserve still resolves for the copy.

## Commit guard fixtures

Commit-guard tests exercise the ported validator's command and message rules.

They verify that valid direct commits and non-commit commands pass; that compound, wrapped, env-prefixed, and assignment-prefixed invocations, dynamic tokens, unsupported flags, and missing literal messages are rejected with the hook's wording; that multiple and attached `-m` values extract and join as paragraphs; that message rules cover subject and body length, the blank second line, trailer-block exemption, and forbidden attribution lines; that blocked reasons aggregate every error at once; and that unparseable commands naming git commit block fail-safe.

## Store fixtures

Store tests use temporary directories and real Node filesystem operations.

They verify project-key encoding, path selection, round trips, whitespace and length limits, multiline JSONL, private file permissions, fail-open writes, missing and damaged data, bounded tail reads, compaction thresholds, newest-entry retention, and repeated multi-session appends.

## Strict validation

Strict compiler and coverage gates keep test fixtures from hiding unsafe assumptions or losing broad regression protection.

`npm run typecheck` enables strict mode, exact optional properties, unchecked-index diagnostics, unused checks, fallthrough checks, and no-emit compilation across runtime and tests. `npm run test:coverage` requires at least 93% lines, 78% branches, and 90% functions.

## Coverage boundary

Host-boundary fixtures instantiate Pi 1.12.0's real session, settings, model, selector, manager, extension-runner, editor, and footer surfaces.

The sticky-default fixture uses `AgentSession`, `SettingsManager`, `ModelRuntime`, the resource loader, and extension runner. Session search uses Pi's selector and manager, while image history uses pi-tui's `Editor`. These cover settings-cache resolution, lifecycle teardown, selector refiltering, native history state, and Up handling. Session-title, history-seeding, autocomplete, early-cancellation, fullscreen-keybinding, and footer fixtures run the extension's complete lifecycle callbacks against minimal fake API and component trees, and the questionnaire fixture calls its registered `tool_result` handler directly.

Package discovery, real terminal modifier reporting, real terminal color fidelity, selection key handling, replacement footers, built-in modal selectors, and interaction with later-loaded extensions remain startup or manual integration checks. Pure history and storage modules cover the ordering and persistence rules that carry the highest regression risk.
