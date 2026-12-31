# Usage and cost

SessionsAI shows what each Claude Code session used and cost, keeps a session's prompt cache warm while you're away, and sums up all your sessions on the Overview.

GitHub Copilot CLI sessions show their tokens and an estimated cost too, worked out from what their logs record. See [Copilot CLI sessions](#copilot-cli-sessions). VS Code Chat logs record no token usage, so those sessions show none.

## What a session used and cost

![Usage stats above a transcript: context, prompt cache, cost and tokens, the cost breakdown expanded, and Plan usage with the 5-hour and weekly limits](../images/stats.png)

The top of each transcript shows the numbers Claude Code's status line shows while a session runs, so you can check them for any session, long after it ended:

| Stat | What it tells you |
| --- | --- |
| **Context** | How full the context window was at the last request. Once it's filling up, continuing in a new session gives Claude room again. |
| **Prompt cache** | Whether the conversation is still cached, with a countdown, how long ago the last request was, and whether it's a 1-hour or 5-minute cache. Resuming while it's warm reads the context at a fraction of the price. After it expires, the whole context is written to the cache again. |
| **Cost at API prices** | What the session's tokens cost at Claude API prices, subagents included. Expand **Cost breakdown** to see each token type. On a Pro or Max plan you aren't billed per token, so this shows what the session would cost through the API. |
| **Tokens** | Tokens in and out, and how much of the input was read from the cache. |

Each prompt also shows what Claude's reply to it cost and how long it took. See [Transcripts](transcripts.md#reading-a-session).

### Plan usage

Under the stats, **Plan usage** shows how much of your plan's limits you've used, like the 5-hour limit in Claude Code's status line: the 5-hour window and the weekly one, each with a bar and when it resets. The bar is green under 50%, yellow under 80% and red from 80%.

If your plan also has a weekly limit for one model, as some plans have for Opus, it shows after the weekly window, named the way Claude Code's `/usage` names it (for example **Weekly Opus**), with its own bar and reset time. It appears only once that limit has some use, so it isn't there at 0% even where `/usage` lists it. A plan with no per-model limit shows just the two windows. The top bar keeps showing the 5-hour window.

The figures belong to your account, not to one session, so every Claude Code transcript shows the same ones. They come from Claude Code while you chat in a transcript ([Chat here](chat-here.md)) and update after each reply. Without a chat running, the transcript shows the last figures read, with how long ago that was, and a window whose reset time has passed shows as **reset** (`5h reset` in the top bar) instead of its old figure.

While a Claude Code transcript is open and in view, the figures refresh by themselves once they are more than 15 minutes old, so working in a terminal doesn't leave them hours behind. Click **Check now** on the Plan usage line to read them fresh at any time: it asks Claude Code for them in a second or so, without starting a chat or touching a session.

#### Extra usage

If your plan has paid extra usage turned on (what Claude Code's `/usage` calls usage credits), the line adds **Extra usage** after the windows: what you've spent this month against your monthly limit, in the currency Claude Code gives, for example "25% $12.50 of $50.00", with a bar coloured like the windows' and when the month starts again. With no monthly limit, it shows the amount alone, and never says reached. Once a monthly limit is reached (or your organization's spend cap is), it reads **reached** with a full red bar. The tooltip carries Claude Code's own note about the figure, which counts use on every computer. With extra usage turned off, the line shows the windows only, except when your monthly limit has been reached: then the line still shows **Extra usage** as reached, as Claude Code's `/usage` does, because extra usage can be switched off when you hit the limit.

The top bar keeps showing the 5-hour figure. Only when every window has reset, or none are known, does it show the extra usage instead (`extra 25%`).

#### API billing: API spend

If Claude Code is billed through the Claude API rather than a Pro or Max plan, there are no 5-hour or weekly limits. That covers an API key, a Claude Console login, a key from an `apiKeyHelper`, and Amazon Bedrock or Google Vertex AI. Once Claude Code says so, after **Check now** or a reply in [Chat here](chat-here.md), the line becomes **API spend**, followed by the kind of login it found (for example "API key" or "Console login"). It shows what your Claude Code sessions have cost so far this month, at Claude API list prices. The month runs in UTC, as the next section explains.

To see it against a budget, set a monthly limit in `claudeSessions.apiSpendLimitUsd` (the line's **Set a monthly limit** link opens the setting). The line then shows a bar, the share of the limit used, and when the month starts again. The bar is coloured as the plan's are, and the top bar shows it as `mo 25%`. With no limit set, the line shows the amount alone. If you set a limit before Claude Code has said how you're billed, the line shows API spend straight away, unless a check has already found a Pro or Max login.

Claude Code doesn't report an API login's actual spend or its Console spend limit, so the figure is summed from the Claude Code sessions on this computer only, and the line says "on this computer". Use on other computers, in other apps or straight through the API isn't counted. A request that a [forked session](#the-overview) repeats counts once. Set the limit to match your Console spend limit, or lower to leave room for that other use.

#### Plans billed by usage: Usage spend

Some Claude Team and Enterprise organisations are billed by usage instead of by seat, so their logins have no 5-hour or weekly limits either. For one of these, the line reads **Usage spend**, followed by the plan, for example "Claude Enterprise, billed by usage". When Claude Code reports your spend and its limit, as `/usage` shows them, the line shows those figures with "per Claude Code", in the currency Claude Code gives, and their tooltip carries Claude Code's own note about them. They count use on every computer. If Claude Code reports no spend, the line falls back to this computer's sessions against `claudeSessions.apiSpendLimitUsd`, as for API billing. When a new month has started since Claude Code's figure was read, the line shows **reset** until the figure is read again.

A Pro or Max plan signed in with a token from `claude setup-token` has no usage figures for Claude Code to report, so once Claude Code has been asked, its line is **Plan usage** with **Check now**, even with a monthly limit set. If you switch to a Pro or Max login, the plan's windows come back the next time Claude Code is asked.

#### When the month starts again

The monthly figures (Extra usage, API spend and Usage spend) start again at 00:00 UTC on the 1st. That is when Anthropic's monthly spend limits reset, and it is usually not your local midnight. The line shows that moment in your own time and with the day, as Claude Desktop does. In US Mountain time, for example, December's figure reads "resets Dec 31, 5:00 PM", and in Brisbane "resets Jan 1, 10:00 AM". If Claude Code passes on a different reset time from Anthropic for your paid usage, the line uses that time instead.

The spend summed from this computer's sessions is split at the same moment, request by request. In the Americas, a request made on the evening of the 31st counts towards the next month.

### The compact bar

When you scroll down into the conversation, a one-line version of the stats stays in the bar at the top, with the 5-hour figure and the switch for showing tool calls. Click it to go back to the top.

In a narrow editor, for example with Session details open, the figures that don't fit are shortened with an ellipsis, starting from the last one (the tokens). Hover a figure to see its full value. In a very narrow editor, the last figures are left out, and the switch for showing tool calls always stays in the bar.

### Keep the header in view

To keep the full header in view instead, click the pin button in the top bar, next to the Session details button. The title, chips, stats tiles and Plan usage then stay under the top bar while the conversation scrolls beneath them, and a prompt you jump to from Session details lands just below them. Click the pin again to let the header scroll away. Pinning applies to every transcript tab and is remembered for next time (`claudeSessions.pinTranscriptHeader`).

## Usage on the sidebar cards

![Session cards with cost, context and prompt cache badges, under the source chips](../images/cards.png)

Cards keep it short. Each one shows the cost, plus two badges that only appear when they're worth acting on:

- **Context**, once the window is more than half full. It turns yellow from 80%.
- **Prompt cache countdown**, while the cache is still warm. It turns orange and says "kept warm" while the cache is [kept warm](#keep-the-prompt-cache-warm).

## How the numbers are worked out

The numbers are worked out on your machine from the token counts in the session logs, using Claude API list prices. They leave out the few small background requests Claude Code doesn't log, such as naming the session.

## Copilot CLI sessions

A Copilot CLI session shows the same kind of figures, in the same places: the stats at the top of its transcript, the compact bar, each prompt's cost and time, the cost on its sidebar card, and the Overview. Where they differ:

- **Estimated cost** takes the place of **Cost at API prices**. Copilot CLI logs how many AI credits each request used, and SessionsAI counts 1 AI credit as $0.01, GitHub's price. Under the figure are the AI credits, the number of requests, the premium requests, and what subagents cost. Premium requests are a count only, never turned into dollars.
- The estimate is not your bill. Your plan's included credits aren't taken off, and neither are promotional prices or the discounts GitHub gives when you pick **Auto** or **Fusion**. It's what the requests would cost at the rates the log records.
- **Cost breakdown** lists input, cache writes, cache reads and output. Logs from older Copilot CLI versions record only totals, so part or all of a session's cost can show as **Not split by type**, and those prompts show no cost of their own.
- Each prompt's cost covers the main agent's requests. Subagents count in the session's total, as for Claude Code.
- The checks that [Assisted](chat-here.md#assisted) makes use AI credits too, but Copilot CLI doesn't record them, so no figure here has them.
- **Prompt cache** counts down Copilot's own cache, usually 30 minutes. Keep warm works only for Claude Code sessions, and the message box never suggests a handoff because a Copilot CLI session's cache has expired.

A session whose log records no usage, such as one from before Copilot CLI wrote these records, shows no figures rather than $0.

## Keep the prompt cache warm

If you'll come back to a Claude Code session later, you can keep its prompt cache from expiring in the meantime, so resuming reads the conversation from the cache instead of paying to write all of it again.

### Start it

![The Keep Prompt Cache Warm menu over a transcript: each duration with the refreshes it takes and what they cost, and what a cold resume would cost](../images/keep-warm.png)

Click the **Prompt cache** tile, or the cache countdown in the bar at the top, while the cache is still warm, and pick **Keep warm for 30 min**, **1 hour**, **4 hours** or **until I stop**. Each choice shows about how many refreshes it takes and what they cost, next to what a cold resume would cost. For another length, pick **Keep warm for a custom time…** and type a number of hours, such as 2 or 1.5, from a minute (0.02) up to 24. As you type, the box shows when the run would end and about what it would cost; press Escape to start nothing. You can also find **Keep prompt cache warm…** at the end of the ⌄ menu next to **Continue in new session**.

The menu opens with your usual duration already selected, so pressing Enter starts it. That's 1 hour unless you change `claudeSessions.keepWarm.defaultDuration`.

You don't need the transcript open for it:

- **In the sidebar**, right-click a Claude Code session and choose **Keep Prompt Cache Warm…**. While it's kept warm, its cache badge turns orange and reads "kept warm", and the right-click menu has **Stop Keeping Warm**.
- **From the Command Palette**, **SessionsAI: Keep Session's Prompt Cache Warm…** lists your Claude Code sessions whose cache is still warm, most recent first.

### How it works

Just before the cache would expire, SessionsAI sends the session one short message in the background, which reads the cached conversation and so restarts the cache's timer. On a 1-hour cache that's one refresh every 50 minutes, each costing a small fraction of a cold resume. It adds nothing to the session's log or the transcript.

A refresh is skipped while the session is busy somewhere else (a reply in its transcript, or a terminal), since that work keeps the cache warm by itself.

While a session is kept warm, the tile says until when and how much this run has spent, and the countdown starts again from each refresh. The message box counts the cache as warm until then too, so it doesn't suggest a handoff because the cache has expired. After your next turn in a kept-warm session, the tile says whether that turn read its context from the cache.

### See and stop it

While anything is kept warm, an item in the status bar shows how many sessions are kept warm and what their refreshes have cost so far, for example "2 kept warm, $0.06". Click it to see each session with its end time and spend, then pick one to stop it, or **Stop all**. **SessionsAI: Stop Keeping Sessions Warm** in the Command Palette opens the same list.

Click **Stop** on the tile, or pick **Stop keeping warm** from the same menu, to stop one session. It also stops by itself:

- when the time you picked is up;
- when the next refresh would go past the spend cap (`claudeSessions.keepWarm.spendCapUsd`, $1.00 by default);
- when the cache expired anyway (for example while the computer was asleep);
- when you close the VS Code window.

The tile says why it stopped. The spend cap counts each run on its own: starting again, or picking a new duration, starts again from $0. Each VS Code window counts its own refreshes.

### Limits

It's offered only for Claude Code sessions whose cache is still warm: a refresh can't bring back a cache that has already expired. If two VS Code windows keep the same session warm, only one of them refreshes it each time.

## The Overview

![The Overview for the last 30 days: totals, cost per day split by model, and the projects and models by cost](../images/overview-page.png)

Click the dashboard button at the top of the sidebar, or run **SessionsAI: Open Overview**, to open a summary in an editor tab. For the current week (from Monday) or month, the last 7, 30 or 90 days, or all time, it shows:

- **Totals:** cost (at API prices for Claude Code, estimated for Copilot CLI), sessions, prompts, projects and active days.
- **Cost per day:** each bar is split by model or by project, whichever you pick under **Color by** (or **Total** for plain bars), with a legend below. Hover a bar for that day's breakdown. A model or project keeps its color when you change the range.
- **Projects and Models:** each one's sessions, prompts, cost and share.
- **Sessions:** the most recently active, or switch to the most expensive. Click one to read its transcript.

The overview starts with the projects in your current workspace. Use the **Projects** menu to switch to **All projects** or tick the ones you want, or click a project's name in the table to show just that one. The page remembers your range, projects and color choice. A project you picked stays picked when the [source chips](copilot-and-vscode-chat.md#source-chips) hide all its sessions, and shows them again when you turn their tool back on.

Cost is counted on the day each request was made, so a session that ran over several days is split across them.

**Forked sessions.** A fork (`claude --fork-session`) starts with a copy of the original's conversation, so its card and transcript show a cost that includes what it inherited. The Overview counts each request once, in the session that made it. The original keeps the shared part and the fork's row shows only what the fork added, so it can be lower than the fork's card. This holds when the original is in a project you aren't showing: its share isn't moved to the fork, so your projects always add up to **All projects**. If the original's log has been deleted, the shared part counts in the earliest fork that is left. **API spend** counts the same way. Prompts aren't split: a fork's count includes the ones it inherited.

Copilot CLI sessions count at their [estimated cost](#copilot-cli-sessions), so the cost reads **Estimated cost** when only Copilot CLI sessions are shown and **Cost (Copilot estimated)** when they are shown with Claude Code sessions. Their models are listed under the names Copilot CLI uses, such as `claude-sonnet-4.5`, apart from Claude Code's. Hover the cost to see how each tool's sessions are priced. When VS Code Chat sessions are shown, the cost is labelled **VS Code Chat not counted**, because their logs record no token usage. The overview has its own [source chips](copilot-and-vscode-chat.md#source-chips).
