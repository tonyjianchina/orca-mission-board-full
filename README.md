# Mission Board for Orca

[中文说明](README.zh-CN.md) · [Changes](CHANGELOG.md)

Find the tasks that need you across paired Macs. Review a bot question, reply in the original conversation and catch up on completed work without switching between windows.

![Mission Board with sample projects and tasks across three Macs](assets/cover.png)

## What’s new in v1.7.22

- Select **Enable sidebar button** or **Sidebar button enabled** at the top of the board to manage the button and automatic recovery in one bar. Native chat and read sync are checked separately. Failed changes can roll back, and you can retry a restore or use **Disable and restore**.
- Default Home chat titles still include the Bot name. Custom titles stay unchanged.
- Verified cross-host worker chats appear under their parent task. Expand the task details to see progress. Requests without a safe route remain separate.
- Collapse the approval card at the bottom of the **Needs review** drawer to read the conversation, then expand it to respond.

## Get started

**On first run, after compatibility checks, Mission Board backs up and modifies the Orca.app renderer to enable the activity bar button, exact navigation and automatic recovery. This causes strict signature verification to fail.**

Use Orca 1.4.323 or later in `/Applications/Orca.app` on macOS. In **Settings → Plugins**, install from the Git repository `https://github.com/tonyjianchina/orca-mission-board-full` at a published version tag, or select a local release folder. Review the permissions and approve the installation in Orca.

Click the counts at the bottom left or run **Open Mission Board**. The board follows Orca’s interface language, using Chinese for Chinese locales and English otherwise. The editor file retains its Chinese name to preserve existing workspaces.

- **Groups** shows bots with board entries in their Orca folders and pinned order within each host. Press ⌘K to search by folder, bot or project, then use [ and ] to move between groups.
- **Needs review** brings requests to the top. A single-choice answer can send immediately. Use Submit for multi-select questions and Enter to send text.
- **Unread** keeps your reading list in place. Once you can see a result, its unread count drops. The card stays where it was through automatic updates and after you close the drawer. Select **Refresh** to remove read results from this filter and sort the list again. Renaming a task or updating its timestamp keeps it read. Tasks that resume move to their current column, and new results appear as unread. Use the arrow keys to continue through the original batch and Esc to go back.
- **Workers** lists verified assignments under the original task. Completed work stays in the details when a worker leaves the Agent list. A worker without a verified chat has no shortcut.
- **Open** takes you to the bot chat or project workspace when available. A paired host may open its own window.

![Sample tasks shown in board, detail and unread views](assets/walkthrough.gif)

Scroll up in the drawer to read earlier turns. **Task details** keeps the summary, related files and actions. On a wide board, the original tab must be open in the same window. The board checks the actual chat components, their imports and exports, and the current window’s live APIs. The native view appears only after the tab, draft owner, session and visible composer are verified. The original tab stays open.

**Upgrading from v1.7.16** — Updating the plugin alone leaves an installed bridge untouched, including one that previously reported native chat as unavailable. Open **Sidebar button enabled** at the top of the board and choose **Update and check native chat** if offered. Save your drafts and use **View → Reload** in that window. A successful bridge update changes the renderer and invalidates strict signature verification. A negative chat-only recheck keeps the old bridge. Recovery consent stays unchanged. A checked fallback will not prompt you repeatedly.

In a narrow drawer, with a closed tab or when native chat is unavailable, the board reads visible user and assistant messages from up to 100 recent events for the selected task only. Use **Original chat** for older or shortened messages. A failed history read leaves the summary and a notice. Replies are disabled when the destination cannot be verified.

## What installation changes

The board reads sidebar preferences from the active local Orca profile and the folder and pin entries in Orca's local storage. It falls back to the regular directory when these are unavailable.

Agent status notifications (`agent:read`) and workspace changes trigger a refresh. The board combines bursts of events. With a visible panel or editor, it normally checks agents four seconds after collection ends, reusing bot items and assignments for up to 12 seconds on routine polls. Events, replies and manual refreshes bypass this cache. Hidden boards poll every 60 seconds. Slow or failed reads increase the interval.

Normal use needs no terminal commands or package downloads. The plugin runs as a **trusted worker** with your account’s access. It calls the bundled Orca CLI and host API to read workspaces, agents and bot items on local and paired hosts. A reply goes to the selected session through Orca. Opening the full board creates a dedicated editor file and hides that folder from the project list. Read markers, unread summaries, delivery receipts and layout preferences use plugin storage. There is no analytics service.

## Activity bar and upgrade recovery

Setup adds the button below **Customize** in Orca's own toolbar, enables exact navigation and includes model switching on compatible builds. The red badge counts requests, then switches to orange for unread results when requests reach zero. Click to open the full board.

The embedded button replaces the separate floating helper and needs no macOS Accessibility permission. Check the sidebar button at the top of the board. Open **Enable sidebar button**, keep **Auto-recover after Orca upgrades** checked (or uncheck it for a single-build install, which persists your revoked recovery preference before clearing both `disabled-v2` stop flags even if later checks fail), and click **Enable sidebar button**. Once active, toggle **Auto-recover after Orca upgrades** to turn upgrade recovery on or off without disabling the active sidebar, or click **Disable and restore** to revoke and restore `Orca.app` in one step. Technical details and **Check again** live under **Diagnostics**. If a valid installation was paused only by the stop flags, clearing them can reactivate it even if checks later fail. A failed check grants no new automatic recovery permission. Check the current button and switch states before retrying.

The plugin checks Orca on startup. With automatic recovery enabled, it checks bundle metadata every minute while running. It verifies compatible upgrades on an isolated copy before restoring the button and retries temporary verification failures up to three times.

If the activity bar is still disconnected after setup, open the board from the status bar, save your drafts and click **Reload window** at the top. The button disappears when the window connects. It uses existing macOS Accessibility access to invoke Orca’s **View → Reload**. If access is unavailable, press ⌘R. The ↻ button only refreshes task data.

Basic mode works on Orca 1.4.323 and later. It can open local Bot chats, copy links and open workspace-only tasks. Project and paired chats retain their exact session targets. First-time setup retries transient failures up to three times. The jump button reports setup progress, settings to check or a window reload prompt.

Unchecking auto-recovery leaves upgrade recovery off and persists that choice. Updating the plugin preserves earlier choices, including revocations. If exact navigation is already active, toggle **Auto-recover after Orca upgrades** on or off without reinstalling; turning it off only stops future upgrade recovery while keeping the sidebar and live native views active.

In v1.6.3, **Original chat** asks Orca to select the chat in the window that owns its workspace or detached tab. For an older integration, open **Sidebar button enabled** and choose **Update cross-window navigation** or **Update cross-window navigation and model switching**, then **View → Reload** in the board window.

Automatic recovery requires an authorized, strictly newer Orca installation, matching plugin identity and permissions, and enabled profiles. The detector checks the factory signature, runtime, component structure, dependency integrity, reversible layout and navigation in isolation. It checks chat, read sync and model controls separately. It does not use a list of accepted Orca releases. A replacement or reload cannot reuse an old chat lease. Routine refreshes do not repeat the installation checks. Reinstalls, downgrades and unclear continuity pause automatic recovery. Same-version replacements and external removal require explicit action. No login item or additional Bot badge patch is installed.

**Changing the renderer makes strict application signature verification fail.** Python 3.9+ verifies a temporary factory copy first. Control records and read-only backups live under `~/Library/Application Support/orca/mission-board/rail-state/`. Use **Sidebar button enabled → Disable and restore** before uninstalling. **Retry restore** is offered only when revocation is confirmed and the original target still matches; otherwise follow the latest diagnostics. A recognized grouping preference or independent badge modification is preserved and may still affect signature checks.

Exact navigation requires a fresh handshake in the originating window. Local success without a new matching remote receipt is reported as local only. The integration checks native read sync during installation and authorized recovery. Orca 1.4.324 and 1.4.326 passed isolated replay. For an existing installation, open **Sidebar button enabled** and choose **Update and check read sync** when offered, then reload the window. Only uniquely matched local completions sync. If the check fails, **Diagnostics** shows the reason and the board keeps local read receipts.

From the extracted plugin directory, inspect the state, resume an interrupted transaction if present, or explicitly revoke and restore offline.

```sh
python3 -IB rail/restore.py audit
python3 -IB rail/restore.py recover
python3 -IB rail/restore.py revoke-revert
```

Use `revoke` to stop access without changing the application or `revert` for an independent restore. In `conflict-manual-recovery`, preserve the control directory and displaced files. Automatic writes stop. An unknown reconstructable patch only allows explicit restore. A corrupted script cannot be restored automatically.

## Choose a model for a reply

With the optional integration active on a supported build, click the current model beside **Reply**. For an **Other** answer, focus the text box to reveal the control. This opens Orca’s own model picker. Search for a model or agent, then adjust reasoning and Fast mode where available. Closing the picker applies your selection to the original conversation. Your draft stays in place until you send it.

The board checks the native picker and session controls together. If the catalog interface has changed, the separate board model control stays hidden. Verified replies and the original native composer can still work independently.

Changing agents stages a selection for the next message. You can cancel the selection before sending. Orca determines which agent actually runs. Changing the owner's Bot Home chat can also change the Bot's default for new chats, automations and groups. The board asks for a second confirmation there.

If cross-window navigation already works, open **Sidebar button enabled** and choose **Update and check model switching**, then reload the window. Updating changes the renderer and invalidates strict signature verification. Basic replies remain available without this integration.

Version 1.7.0 requests `agent:read` for status updates. Review the plugin permissions during the upgrade. If automatic recovery is paused, review the source and permissions, then toggle **Auto-recover after Orca upgrades** on to opt in again, or stop saved auto-recovery under **Diagnostics**. Updating navigation or the model picker alone never grants recovery.

## Copy and open a chat link

Click **Copy original chat link** next to the title in the detail pane. Paste the link into the board’s task search box and press Enter or click **Open**. With direct navigation enabled, you can find a chat after its card leaves the board, as long as its history and the host connection are available. Workspaces and terminals without a chat ID have no copy button.

A board link (`orca-board://session/…?host=…`) includes only the session ID and the host selector as known to the Mac that copied it. Open it in Mission Board on that Mac. If clipboard access is unavailable in the isolated panel, the worker writes the validated link using macOS `pbcopy`.

## Development

Use Node.js 22.14+ and a clean checkout. Keep dependencies outside the plugin tree.

```sh
qa="$(mktemp -d)"
mkdir "$qa/plugin"
git archive HEAD | tar -x -C "$qa/plugin"
cp native/package*.json "$qa/"
npm ci --prefix "$qa" --ignore-scripts --no-audit --no-fund
(cd "$qa/plugin" && node --test)
orca plugin check . --json
```

Run `node rail/test_navigation.cjs`, `python3 -B -m unittest discover -s rail -p 'test_*.py' -v` and `bash rail/check-archive.sh`. Rebuild the vendored analyzer and templates using `node rail/build-analyzer.cjs` and `node rail/build-bridge.cjs` with the pinned native lockfile dependencies on Node's search path. See [third-party notices](rail/vendor/THIRD_PARTY_NOTICES.txt).

To build the installable ZIP, run `python3 -IB rail/package-release.py ..` in a clean checkout. The archive uses committed files and omits tests, fixtures and repository metadata. Run the tests from a source checkout.

On macOS, use an isolated signed test application for release checks. The optional clone test accepts `BOARD_TEST_APP` and `BOARD_RUN_ISOLATED_INTEGRATION=1`. Set `BOARD_EXPECT_PICKER=0` or `BOARD_EXPECT_CHAT=0` when deliberately testing those fallback cases. For the release lab, point `BOARD_QA_ROOT` at the React test tools, `BOARD_ELECTRON` at the matching standalone Electron executable and `BOARD_EXPECTED_ELECTRON` at the framework version. Run `python3 -B rail/test_loader.py`. Historical evidence is for review only. Native read sync still requires a fresh local replay. Do not distribute local builds of Orca’s native components. See [release notes](CHANGELOG.md).

[MIT](LICENSE) for Mission Board. Bundled [markdown-it](https://github.com/markdown-it/markdown-it) and [DOMPurify](https://github.com/cure53/DOMPurify) retain their respective licenses.
