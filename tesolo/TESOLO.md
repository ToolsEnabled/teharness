# TESolo

Personal GGUF files can run in chat mode even when a tool check fails.
TESolo marks the connection **Chat only** and keeps workspace tools off.
Use `/settings` to see the complete model ID, response limit and timeout.


Run `instance-manager` to choose TESolo or TEHarness. Use `tesolo` to go straight to
the single-agent choices. Select ToolsEnabled to choose a GPU, check the current
price, and pick a model or supply your own. Colab and local slots are available
on machines with the corresponding GPU manager installed. A CLI agent uses your
existing CLI session and needs no GPU rental.

## Choose the model of a chat

Type `/model` or press Alt+M in any chat to see everything it can run on: the
installed CLI agents, running GPUs, local servers, saved private endpoints and
`instance-manager`, which picks a GPU. Type to filter, move with the arrow keys
and press Enter. The chat goes on with the new model and takes the conversation
along. While an answer is running, a new model of another agent, GPU or server
starts once that answer is finished. If a change fails, the old model stays.

- `/model NAME` chooses a model directly, for example `/model opus` or
  `/model codex:`. `/model list` reads all lists again.
- Alt+↑ and Alt+↓ step through the effort levels of the current model.
- Entries that cannot be used on this computer say why, such as “not installed”,
  “not signed in” or “GPU off”.
- With a TEHarness hub on this computer the list is the same as in TEHarness.
  Without one it comes from the installed CLIs and this computer’s own servers.
  Set `TESOLO_TEHARNESS_URL=off` to leave the hub out.
- A GPU you leave stays attached to the window until the window closes. A rented
  one is charged until then.

In a Colab or local GPU window, `/preset` opens the settings of that GPU. Change
context, concurrent slots, idle minutes, windows and reply length there. Use
`/preset list` to show presets or preview changes with
`/preset --slots 4 --idle-timeout 0 --dry-run`. Remove `--dry-run` to apply. The
manager reuses the current GPU. The last attached window releases its instance
on exit. Ctrl+P searches the commands for the active route.

On Desktop, choose **Fine-tune → Engine** to preview the CPU or mixed CPU and
GPU engines. Try `/preset --engine mixed --device-budget-mib 2048 --experts auto --dry-run`
to check the placement before changing it. The GPU budget covers weights.
The previews have no measured speed or memory estimate for the full model.
Applying an engine change reloads the shared model for every attached window.
`/preset --engine gguf` returns to the standard engine.

Existing classic profiles and histories remain available with `tesolo --classic`
on installations with that client. `tesolo --native` and `tesolo-native` open the
native terminal directly. Use `--port 8080` or `--endpoint URL` for an existing
private endpoint. Direct port connections do not own the GPU lifetime.
TESolo keeps each GPU agent on its original allocation. If that allocation
ends or the slot changes hands, the agent stops. No other machine receives
its work. A window with unsent drafts stays open for review. Use `/queue edit N`
to copy a draft and `/exit` to close. To reopen a saved Colab conversation,
select the GPU explicitly. Reopening a conversation sends no request.

## Run one CLI agent

Use `tesolo --provider codex`, `tesolo --provider grok`, `tesolo --provider gemini`
or `tesolo --provider claude`. Each opens a TESolo chat in the current folder
without starting or attaching to a GPU. `--workspace DIR` selects a different
folder. Use `--model ID` or `--effort high` to override the CLI’s own defaults.
For Gemini, TESolo checks both `agy` and `gemini`. TELogins Antigravity
profiles use `agy`.

### Choose a login

Open a CLI from Instance Manager or run `tesolo codex`, `tesolo claude`,
`tesolo gemini` or `tesolo grok`. If several logins are available, choose a
name or number. To skip the picker, use `tesolo codex NAME` or
`tesolo --provider codex --account NAME`. Use `cli` for the current local CLI
profile. Noninteractive launches without a selection use `cli`.

- `tesolo --list-accounts` shows local profiles for all providers. Add
  `--json` for scripts or run `tesolo grok --list-accounts` for one provider.
  “Profile found” means the login file exists. Only the provider can confirm
  that the subscription has access and usage remaining.
- `/account` shows the current login and choices. `/account NAME` opens a
  fresh chat under that login. Finish or stop the current turn first.
  To switch providers too, use `/use claude --account NAME --fresh`.
- The lead and native subagents use one CLI profile. Queued turns, retries,
  branches and resumed chats keep that choice. A missing named login, failed
  check or usage limit stops the turn. TESolo never rotates to another login.
  `--resume ID` restores the original profile. A conflicting selection is refused.

TESolo discovers the local TELogins terminal catalog and optionally an absolute
`TELOGINS_REGISTRY` path containing local CLI profiles. TELogins handles login
delivery. TESolo saves the account name and a profile fingerprint alongside
the provider thread ID. Credentials stay with the login provider.
`tesolo --list-providers` checks CLI installation. Both listings work offline.
Every CLI runs without permission prompts, so tool actions start at once.
The CLI controls usage and its own conversation history.

- Press F2 or type `/settings` to see the CLI, folder, model, effort and timeout.
- Type `/model ` with a blank, or `/effort`, to see the selected login’s CLI
  choices above the composer. Type to filter, move with the arrow keys, press
  Enter to select, Tab to insert, or Escape to dismiss. The effort menu follows
  the selected model. A model change clears an incompatible effort. Some models
  manage effort themselves.
- `/model ID` and `/effort LEVEL` apply to the next turn. Choose `auto` to let
  the CLI decide. Saved turns retain explicit choices for resume. Switching
  logins starts with that login’s own defaults.
- `tesolo codex --account NAME --list-models` lists choices without sending a
  prompt. Substitute `claude`, `gemini` or `grok` as needed. Add `--json` for
  machine-readable results. The vendor CLI may need a network connection.
- `/thinking on` shows public reasoning summaries when offered by the CLI.
  Some models report only activity. `/thinking off` clears the display.
  Summaries stay out of the chat archive, handoffs and subsequent prompts.
- Set `--timeout 300` at launch or `/timeout 300` for five minutes per turn.
  The timer measures elapsed time from the start of the current turn. Zero
  disables it. GPU preset limits and J-Lens apply to compatible GPU chats.
- Use Ctrl+C or `/stop` to interrupt a turn. After an interruption, check for
  work the agent already completed before using `/retry` to send the prompt again.
  Review unsent follow-ups with `/queue edit`.
- Use `tesolo --provider codex --list` and `tesolo --provider codex --resume ID`
  to reopen a saved Codex chat. Substitute another provider to see its chats.
  `--ephemeral` leaves no TESolo transcript. Your CLI may still retain its own session.

## During a GPU turn

Use `/trace` or Ctrl+O to expand or collapse the latest turn. On a GPU you can
see the time spent in each model call, the tools used and the size of each result.
Token counts and decode speed appear when the server reports them. The expanded
view keeps up to 256 activity entries. `/trace on` and `/trace off` remember your
preference. CLI chats show the activity the CLI reports. Trace details stay out
of saved conversations. Use `/thinking` separately to control thinking text.

If the model reports that the prompt is too long, you can shorten the input,
use `/clear` to start fresh, or increase context in Instance Manager. If the
input fits but the requested output does not, lower `/limit`. A failed request
leaves your settings unchanged. Check `/settings` for the last model call.

Use `/jlens off` to close the viewer and stop live queries, or `/jlens on` to restore it while a reply is streaming. `/jlens toggle` switches views. F2 opens the full inspector. Hiding the viewer leaves steering already applied to the model unchanged. Use `/jlens clear` to clear steering.

`/thinking on` shows the thinking text that the model sends for the current turn. Scroll with PgUp and PgDn. `/thinking off` hides that text and discards it. This display is separate from J-Lens, `/effort` and `/budget`. Only the final reply is saved with your prompt. Installed CLIs may expose just a progress signal.

`/clear` stops the active turn and starts a fresh conversation on the same connection. Previous saved conversations are still available with `--resume`. Unsent drafts stay on hold for review with `/queue edit`.

Use `/rename Release review` to give this chat a local name. Type `/resume` for recent chats or `/resume page 2` for an older page. Use the arrow keys and Enter, type `/resume #1` to reopen the first entry, or supply a complete chat ID. The list shows names and local dates for this folder and client. A saved workspace stays attached to the chat even if you use its full ID. Older entries without folder information show only a date and ID. A title is never sent with a model request. Temporary chats have no saved list.

`/workspace` shows the current folder. Switch to another existing folder with `/workspace PATH` or return with `/workspace back`. Each switch opens a fresh chat. `/files` lists names in the workspace. Choose a file with the arrow keys and Enter or type `/files #1` to open a folder or insert a file path in your draft. To pick a file while writing, press Ctrl+P, find `/files` and press Enter to insert the command. Press Enter again to browse. Esc restores the draft. Type `/files ..` to go up one level. Browsing never sends file contents.

Instance Manager sets the reply budget for each GPU preset. Use F6 in its setup screen or
pass `--output-limit 16K`. In this terminal, `/limit` shows the current number,
`/limit 16K` changes it for this chat and `/limit auto` follows the active preset again.
The budget includes thinking, text and tool arguments for each model call. Long chats can
leave less room. A new chat starts from the preset or the launcher's explicit `--limit`.
`instance-manager status` shows recent runtime errors and subsequent recoveries.

- Use **/theme light**, **/theme dark**, **/theme tokyo night** (also **/theme tokyo-night** or **/theme tokyonight**) or **/theme auto** to change the appearance of chat and the inspector. Type **/theme** to check the current setting. When a desktop profile is present, native TESolo shares this preference with classic TESolo and Instance Manager.
- The panel follows the model through prompt processing, thinking, tool calls and the answer. A sample comes from one decision at the indicated position. The model keeps decoding between samples. Older samples are labeled.
- Press **F2** or type **/jlens** to expand the panel. **Q** returns to chat. **Alt+J** cycles views. **Alt+E** opens the editor. **0** opens the quick menu. **/** inside the inspector searches actions and explanations.
- **P** pins tokens, **A** compares them, **K** sets a minimum J-score gap, **Z** samples one decision across layers, **4** reviews the trace, and **O** shows the learning process. **3** opens the layer map. Highlight a layer and press **D** for evidence.
- Type `/jlens edit +ocean -forest 3%` during a reply to apply an activation edit. `/jlens clear` removes steering on subsequent decisions in this generation. An edit expires when the model call ends. Already generated text and the previously computed context remain unchanged.
- Press **2** then **W** to choose when steering applies. `/jlens scope thinking` limits edits to thinking decisions. `/jlens scope answer` arms them for the answer. `/jlens scope all` restores the default. These settings affect all the vectors in this one model call.
- Press **R** on Live or type `/jlens finder` to rank layers by a test. **Tab** changes the test. **Enter** inspects the evidence and a second **Enter** switches layers. Current and later direction agreement are separate tests. Steering wins compare an edit against a matched control. A weak fit failed the prediction checks, even if a particular steering test went well.
- `/jlens pin ocean forest` watches two tokens. `/jlens gap ocean forest 1 5%` requests a score difference of one, with a 5% cap. The gap is measured in the lens. A token can become more likely and still lose to other tokens.
- COEF measures a token direction’s contribution to a sparse fit. J MASS comes from the estimated projection. RAW is the decoder’s pre-sampling probability when the token is in its top 16. A dash means unavailable. Weak layers failed the prediction checks. The guide explains the estimation and tests.
- Ordinary messages submitted during a turn queue for the next one. Slash controls act immediately. `/queue` shows the queue and `/unqueue` removes the last queued message. Ctrl+C clears a draft, stops a turn or exits an empty idle chat. Page Up and Page Down scroll the chat.

If the model finishes a tool request with malformed arguments, TESolo skips
the entire batch and returns the error to the same agent. The model can
correct the request without a manual `/retry`. Completed work stays in the
turn, and queued messages wait for the final answer. An incomplete stream
cannot authorize a tool call.

If a GPU reply drops or times out after a complete tool step, `/retry` continues with the tool results held in this chat. TESolo tells you when those results are available. It can read updated files and reuse the result of an identical write from the interrupted turn. It discards those results on a toolset change, a new prompt or a new chat. They never go in saved history. Use `/retry fresh` to start the prompt over. This can repeat actions. Check any work already done before restarting after a partial tool step or a manual stop.

After a successful retry, queued follow-ups resume in order. If the model ends the stream without confirming a complete reply, you can review the text and the queue stays paused. If a CLI reports tool activity or a GPU turn has incomplete tool results, review the work before `/retry fresh`. The CLI keeps its own conversation and can repeat actions. Stopping a turn, sending a different prompt or starting `/new` holds any unsent messages as drafts in this terminal. Use `/queue edit` to review the next draft, then Enter to send it. Drafts stay in memory until you close the terminal.

The status line shows received characters when a model gives no live token rate. A speed marked `decode` comes from the model server. A speed marked `avg` divides reported output tokens by elapsed turn time, including setup and tool calls. If only the last step reports tokens, TESolo labels that count separately.

## Reload the current window

After a turn, use `/hotload` in a saved native GPU chat to load the installed TESolo release. The terminal, chat, GPU allocation, tool mode and Fleet selection stay in place. The command checks the release before switching. It never installs source files or submits a prompt.

## Hooks and loops

During a reply, press **F2** then **B** or type **/jlens hooks**. From a preset preview, **B** carries over the phase and strength. Choose a row with the arrow keys. Use **+** or **−** to adjust it, **W** to change phase and **Enter** to review the start row. Choose **Start loop** or **Arm hook** to confirm. **Q** returns to chat and leaves the hook running.

| Goal | Command |
| --- | --- |
| Run a single burst after a token | `/jlens hook verify after=#1716 thinking on=8` |
| Repeat four times during thinking | `/jlens loop verify 2% thinking on=8 every=32 times=4` |
| Pulse the current vectors until the answer ends | `/jlens loop current answer on=4 every=16 times=0` |
| Recheck a score gap each active decision | `/jlens loop gap ocean forest 1 2% all on=2 every=8 times=4` |

One schedule controls the current layer in this model call. A preset or gap replaces existing vectors. **Current** keeps them. The gap adjusts the activation only when the measured J score difference falls short, up to the chosen cap. Steering can change what happens next. It cannot guarantee a particular word or action.

**After** waits for the first accepted matching token in any phase. Use a single word or an exact token ID. Then **Wait** skips a chosen number of eligible decisions once. Only decisions in the selected phase count. Options are thinking, answer, tool and all. **On** sets the burst length. **Every** measures from one burst start to the next. For example, 2 on every 5 over 3 bursts covers decisions 1–2, 6–7 and 11–12. A zero burst count repeats until the current call ends.

**B** shows progress, actual changes and the last affected position. Press **Space** there or use `/jlens loop pause` to freeze steering while chat continues. Use `resume`, `restart`, `status` or `stop` in place of `pause`. Stop clears the scheduled vectors. **U** undoes a manual change. **G** saves timing with the vectors. Loading a timed preset starts it over. Manual steering and single hooks expire after one model call. A loop restarts its schedule on the first available sample of each new call in this chat, including after tools. Use `/jlens loop current on=1 every=1 times=0` to repeat the current vectors continuously. Use `/jlens loop stop` or `/jlens clear` to stop it, including between turns. `/jlens persist off` limits loops to one generation. `/jlens persist on` restores loop persistence. A model or adapter change clears the loop. J-Lens biases future tokens. For an instruction, use the chat input.

## Feedback during thinking

Type `/jlens track` for the editor, or press **B** then **T** from Live. From a preset preview, **B** then **T** keeps the chosen phase and cap. Type `/jlens track verify` to start immediately with the defaults. **B** opens the monitor and **Space** pauses or resumes steering. **Inspect feedback measurements** shows the baseline, changes and shortfall. **Q** closes the panel without stopping the tracker.

The tracker measures how strongly the current activation projects onto the signed vector. A 16-decision baseline measures the mean and standard deviation σ for this call and phase selection. If that projection barely varies, the tracker skips edits. Restart to take another baseline. Saved presets keep the settings and take a fresh baseline on load.

The default target is half a standard deviation above the baseline mean. When the current projection falls short, a running average of recent errors helps choose which decisions to correct. Each change stops at the target or the strength cap, whichever comes first. The tracker spends at most eight edits per block of 32 eligible decisions for four blocks. It can leave edits unused.

| Goal | Command |
| --- | --- |
| Set the cap, baseline, target and memory | `/jlens track verify 2% thinking warm=16 target=0.5 memory=8` |
| Track your own fixed vectors until the call ends | `/jlens track current on=4 every=16 times=0` |
| Adjust a running or paused tracker | `/jlens tune target=0.75 memory=4 cap=2.5%` |
| Check progress or release the vectors | `/jlens loop status` or `/jlens loop stop` |

While tracking, press **B** then **T** or type `/jlens tune`. Use **↑** and **↓** to pick a field, **+** and **−** to adjust it, then **Home** and **Enter** to apply. A command can change any subset of the fields. The target ranges from −3 to +3σ. Memory spans 1 to 1,024 eligible decisions. The cap limits the strength of each correction. A target change clears accumulated error. The baseline, block budget, pause state and edit count survive the change. **U** restores the previous settings and leaves generated tokens in place.

**Inspect feedback measurements** shows up to 32 decisions with the newest on the right. **·** met the target, **−** skipped a correction, **+** corrected a shortfall and **!** reached the strength cap. The decoder records these decisions even with the menu closed. During tuning, the totals include decisions under earlier settings.

Keep the same direction and phase during measurement. Start a new tracker to change either. The combined norm of fixed vectors can be up to 10% of the residual norm. Gap corrections and coefficient refits have their own controls. Use **Loop** for those. A target in σ describes a projection, not a probability.

The timing rule adapts the standardized projection and recent-error feedback from [Right Token, Right Time, equations 6–9](https://arxiv.org/abs/2611.18274). TESolo uses a signed J direction, a deterministic budget and a capped correction. The displayed shortfall compares the projection immediately before and after edits. Evaluate task results separately, as [research on J-space](https://arxiv.org/abs/2612.06539) distinguishes readable activations from causal effects and functional outcomes.

## Presets during thinking

Type `/jlens presets` or press **F2** then **G**. Highlight a preset and press **Enter** to preview it. Choose **Watch tokens** to add its terms to the live display without changing the activation. **+** and **−** adjust the strength from 1% to 10%. **W** cycles thinking, answer and all decisions. **Apply** replaces this layer’s vectors and phase together. **U** reverses that change.

| Built-in | Default phase | Signed token directions |
| --- | --- | --- |
| verify | Thinking | +check +verify -guess |
| proof | Thinking | +proof +therefore -maybe |
| test | Thinking | +test +error -ignore |
| brief | Answer | +summary +answer -also |
| explain | Answer | +example +because -brief |
| ocean | All | +ocean -forest |
| first | All | +first -second |

`/jlens preset use verify` applies a 2% edit immediately. `/jlens preset use ocean 3% answer` arms a 3% edit for the answer. The model resolves each term to one vocabulary token. The lens combines signed unit directions from the layer’s current Jacobian estimate and normalizes the sum. The percentage sets the edit norm relative to the residual norm. The names describe experiments. Improving factual accuracy or changing the response style requires separate behavioral tests.

`/jlens preset save focus` saves the current bank in this chat for the current checkpoint, adapter combination and layer. `/jlens preset load focus` restores its stored directions, strengths and phase. Legacy saves retain the current phase. `/jlens preset rebuild focus` recomputes the directions from the saved token IDs using the current estimate. Rebuild is available for complete token recipes with up to 48 distinct IDs. Prompt contrasts require Load.

After an edit at the output layer, open **5 Details** for the edit check. It compares the average Jacobian prediction, the local derivative at the pre-edit activation and the reconstructed nonlinear head change on the same token rows. Direction cosine near one means close directional agreement. Relative error near zero means a close quantitative prediction. Select a token on **1 Live** for its signed changes. Earlier layers show predictions only. Clearing an edit leaves the existing context intact.

The preview table shows the exact resolved tokens at a single decision. **J Δ** predicts the logit change from the learned layer estimate. **Local Δ** uses the derivative of the current output head. **Head Δ** reconstructs the nonlinear change there. At earlier layers, only J Δ is available. Press **V** to refresh the snapshot while the agent works. Changing the percentage updates the same snapshot so you can compare strengths.

On calibrated checkpoints **Cal Δ** predicts the size of a logit change using the average Jacobian and the current output gates and lane norms. The correction leaves the requested activation strength, token directions and sparse coefficients intact. **5 Details** shows the raw and calibrated errors for an applied edit. Individual decisions can get worse. The held-out numbers describe the calibration run on synthetic prompts, with separate measurements for each quant and adapter mix.

## Tools, history and settings

### Commands in one chat

Type `/` to browse. Type a few letters to filter the menu, then press Tab to insert a choice. `/help` lists the main groups. `/help scheduler` gives examples for that command.

| Command | What happens |
| --- | --- |
| `/goal 4t finish the tests` | Continue for up to four turns, finishing earlier when the task is done or needs your input. |
| `/loop 5m 3t check the build` | Check now and again five minutes after each reply, for up to three checks. |
| `/scheduler 2h 6t watch the results` | Let the agent choose when to check again within two hours or six turns. |
| `/hillclimb 10m 4t improve the tests` | Keep improving and checking the result for at least ten minutes and four turns. |
| `/monitor watch the build` | Live monitor that stays alive continuously without stopping on replies, token limits, tool errors or transient failures. |

These commands run only in this open chat. Every model turn can use the connected service. Your messages go first. Use `status`, `pause`, `resume` or `stop` after the command name. For example, `/loop pause` pauses checks and `/monitor stop` ends live monitoring. `/stop` interrupts an active turn and pauses continuations. Reopening a saved chat requires an explicit resume.

Choose a folder with `/project-list` and `/project NAME`. A folder change opens a fresh chat. Use `/agents.md view` to inspect its instructions. `/mention PATH` inserts a file reference. `/attach PATH` stages an image for your next message. Use `/copy code` to copy the latest code block. `/rewind 2` opens a branch to edit your second message. `/rewind undo` returns to the original.

Use `/messages` to list finished messages and `/messages N` to copy one.
`/fork` starts a separate branch from the last complete exchange.
`/fork undo` takes you back to the original chat.

In a local GPU chat, `/pricing` refreshes Colab usage and `/im` lists instances.
Choose a new GPU in the standalone Instance Manager. `/size 4f` enables up to
four workers in this chat. `/size preset` restores the preset.
Concurrent GPU requests use `/preset --slots N` and the timer for each turn
uses `/timeout SECONDS`. Use `/timeout 0` to disable that timer.

`/request`, `/task` and `/ask` save instructions, tasks and questions in this workspace. Add `Session`, `Tree` or `Thread` to narrow their scope. Use `/tasks` to list tasks, `/tasks done T01` to close one and `/tasks restore T01` to reopen it. Use `/move` to review parent chats or `/cloud` to draft a plan for review.

### System prompt

In native Desktop and Colab chats, use `/system-prompt` to see your template,
`/system-prompt path` to locate it or `/system-prompt edit` to edit it.
Save the file and send another message. A turn already in progress keeps its original prompt.
TESolo reads the local UTF-8 template at `$XDG_CONFIG_HOME/tesolo/system-prompt.md`
(default `~/.config/tesolo/system-prompt.md`). The editor follows a configured link.
A file containing only plain text replaces the template. The optional markers
`<!-- tools -->`, `<!-- local -->` and `<!-- followup -->` start sections for tools,
direct file access and the follow-up message prefix. In the last section,
`{{permissions}}` expands to the current local access report. Project instructions
are added separately when you select a project. External rental endpoints and
provider CLIs do not receive your local prompt file.

### Toolsets

Start in the project folder or choose it with `tesolo --workspace ./project`. Type `/` to browse commands. Type `/tools ` with a trailing space for choices. Arrow keys move through the list, Tab inserts the selected option and Esc dismisses the menu. Use `/tools list` to see what this session can call.

| Command | Access |
| --- | --- |
| `/tools minimal` | Keep native local access plus basic web and discovery tools. |
| `/tools on` | Use 30–40 everyday tools. The list includes project files, search, Git and checks where available. A configured Computer Card adds screen, keyboard and mouse control. |
| `/tools off` | Desktop and Colab keep local files and command settings. Optional connectors disconnect. External endpoints and CLI bridges disconnect TESolo tools. |
| `/tools full` | Use the full catalog including every installed shared connector. Knowledge and Fleet keep separate state per workspace. |
| `/tools list` | Search enabled tools by name or keywords. Use the arrow keys and press Enter for details. This never invokes a tool. |
| `/tools NAME` | Add the local connectors named in `NAME.json` to the full catalog. |

`/tools on` and `/tools full` include `grep`, `find`, `ls`, `cat`, `head`, `tail` and `wc`. Use grep for regular expressions, literal matches, file filters and surrounding lines. Use `computer_exec` for local commands. Use `/sandbox restricted` for this folder or `/sandbox full` for a disposable copy.

Type `/hooks` to see this workspace’s hooks. Use `/hooks help` for prompt, turn and tool events. For example, `/hooks add after workspace_patch_file note Review the diff` adds a reminder to each patch result. Hook changes apply on the next turn. Checks run in a disposable copy. Hooks matching `workspace_exec` continue to match `test_suite`.

Use `/workflows add review Inspect {{input}} => Summarize the tests` to save two messages. Type `/workflows run review src` to send them in order. Use `/queue` to inspect pending steps. Interruptions keep unsent steps for review. The mouse wheel scrolls chat or the open menu. New messages typed during a reply appear above the input until sent.

Try `/tools list table` to explore data analysis or `/tools list python_imports` for
one tool's inputs. Press Esc to return to the chat. The catalog follows the
current workspace and toolset. You can inspect the same definitions outside chat
with `tesolo --tools full --tools-list --json`.

Full includes file comparisons, Markdown outlines, local HTML checks, CSS colors,
contrast checks, static Python analysis, CSV and JSON readers, and readers for
macro-free Word, Excel and PowerPoint documents. These work offline with Python.
The document readers inspect stored values. They do not execute code, recalculate
formulas, follow external links or render the page. Large results include page
offsets or instructions for narrowing a selection. Project scans indicate when
they cover only part of the project.

When many tools are installed, TESolo gives the model two additional functions.
`tesolo_find_tools` searches by task, connector or exact name and shows the inputs.
`tesolo_call_tool` runs the selected tool. This keeps large catalogs out of
short conversations. The MCP interface still provides the complete list.
Optional kits include documents, local search, slides, data, simulations and site editing.

TESolo includes a portable core that runs with Python alone. It can list, read, write and search visible files in the selected project, fetch public HTTPS text or JSON, extract text and links from HTML, show tool status and find capabilities. To replace a file, read it first and pass its current SHA-256 digest. Each file must fit within 1 MiB. Link traversal is blocked. The full catalog grows as you install shared connectors.

Changing access during a tool-enabled turn stops that turn. Review any completed work before using `/retry`. A missing connector appears in `/settings`. A model that fails its tool check stays in chat mode.

Create custom toolsets in `~/.config/tesolo/toolsets/` or under `$XDG_CONFIG_HOME/tesolo/toolsets/`. Only the current user should have write access. Put additional shared connectors in `full.json`. Each custom file adds to that set. A local program can run with your user permissions, so choose one you trust. For example, save the following as `notes.json` after installing your notes connector.

```json
{
  "mcpServers": {
    "notes": {
      "command": "{home}/.local/bin/notes-mcp",
      "args": ["--directory", "{workspace}"]
    }
  }
}
```

Use `/tools notes` in chat. Run `tesolo --tools-list --json` to list modes without starting a connector. Add `--tools notes --workspace ./project` to check available tools. Connector names must be unique. A connector can include `env`, `include` or `exclude` settings. TESolo reads these files from your own configuration directory and keeps them outside the application package.

Use `/effort off`, `low`, `medium`, `high` or `xhigh` and `/limit 8192` to configure the next turn. To leave room for an answer, `/budget 384` requests a 384-token thinking budget inside the total limit. `/budget auto` restores the default. This takes effect on the next model call with thinking enabled. During a turn you can still adjust vectors instantly.

Use `/new` for a fresh conversation. Saved pins and presets belong to this conversation and model. Each model call has a separate live activation stream, even if you open the same conversation in two terminals. The native client saves completed user and assistant messages in the private local state directory and excludes reasoning, tool output and activation history from its transcript. `--ephemeral` skips that transcript. Server-side model calibration and normal service logs have their own lifecycles.

`tesolo --native --list` shows native conversation IDs. `tesolo --native --resume ID` continues a conversation. The native client does not import existing chat histories or provide all the integrations available through the classic launcher.

### Local access

Use `/sandbox` or `/sandbox status` to see the mode. Saved native chats remember their mode. Changing modes keeps the conversation history.

| Command | Access | What persists |
| --- | --- | --- |
| `/sandbox off` (default) | Programs start directly under your OS account, with your environment and network. | All real edits, anywhere your account can work. |
| `/sandbox restricted` | The selected folder is mounted at `/work` on this computer. File tools and programs share it. | Changes in the real folder. |
| `/sandbox full` | The same tools share a disposable copy at `/work`. | No edits to the original. The copy resets when you leave the mode, switch chats or close the workspace. |

Choose the folder with `/workspace PATH`. In restricted and full modes, Linux provides a read-only runtime, private temporary space and isolated processes. Host networking, optional connectors and worker tools are unavailable. Folders containing special files, sockets, hard links or nested mounts are refused. A failed setup blocks tool access. The full copy skips files over 16 MiB and copies up to 256 MiB in total. Use `/sandbox status` after tools connect to check omissions. The old `/sandbox on` command selects full isolation.

Use `computer_exec` with an `argv` list such as `["git", "status", "--short"]`. No shell interprets the arguments. The `/tools` setting controls optional connectors when the sandbox is off. `/open-shell` manages a separate service.
