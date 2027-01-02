# v1.7.22

- 在看板顶部点「开启左侧入口」或「左侧入口已开启」，即可在同一栏管理入口和升级自动恢复。原生会话与已读同步分别检测，保留失败回滚、重试还原和「关闭并还原」。
- 默认主对话标题继续显示「【Bot 名】-主对话」，自定义标题保持原样。
- 能确认归属的跨主机派生会话归入主任务卡，可在详情查看工作者进度。无法安全跳转的待处理问题仍单独保留。
- 「待我处理」右栏底部的批复卡可收起为小条，查看会话时可随时展开继续处理。

本版不增加权限。启用或更新原生入口会备份并修改 Orca.app，严格签名校验会失败。卸载前请先选择「关闭并还原」。

- Select **Enable sidebar button** or **Sidebar button enabled** at the top of the board to manage the button and automatic recovery in one bar. Native chat and read sync are checked separately. Failed changes can roll back, and you can retry a restore or use **Disable and restore**.
- Default Home chat titles still include the Bot name. Custom titles stay unchanged.
- Verified cross-host worker chats appear under their parent task. Expand the task details to see progress. Requests without a safe route remain separate.
- Collapse the approval card at the bottom of the **Needs review** drawer to read the conversation, then expand it to respond.

No new permissions are required. Enabling or updating the native integration backs up and modifies Orca.app, which invalidates strict signature verification. Choose **Disable and restore** before uninstalling.

# v1.7.21

- 修复同一会话切换 Agent 后，右栏误报「会话已变更」、回复框获得焦点却不能输入的问题。
- 右栏使用已授权且与实时会话一致的 Agent。目标变化、授权失效或同一会话标识对应多个标签时，仍会拦截输入或发送。
- 已开启原生会话的用户，请在看板「更多设置」中选择「更新并检测原生会话」，完成后重新加载看板窗口。

本版不增加权限。启用或更新原生入口会备份并修改 Orca.app，严格签名校验会失败。卸载前请先选择「撤销并还原」。

- Fixed a false conversation change warning that left the reply box focused but read-only after switching agents in the same chat.
- The drawer uses the authorized agent after checking the live session. It still blocks input or sending when the target changes, authorization expires or the session ID is ambiguous.
- If you already use native chat, choose **Update and check native chat** in **More settings**, then reload the board window.

No new permissions are required. Enabling or updating the native integration backs up and modifies Orca.app, which invalidates strict signature verification. Choose **Revoke and restore** before uninstalling.

# v1.7.20

- Bot 主对话卡片使用默认标题时，中文界面显示「【Bot 名】-主对话」，英文界面显示 `<Bot 名> · Home chat`；Bot 名为空时回退为「主对话」或 `Home chat`。
- 自定义标题保持原样，不会改写；已带 Bot 名前缀的默认主对话标题不会重复拼接。
- 卡片列表、右侧详情抽屉以及未读/归档记录保持一致的主对话标题格式，并在中英文界面下同步切换。

本版不增加权限。启用或更新原生入口会备份并修改 Orca.app，严格签名校验会失败。卸载前请先选择「撤销并还原」。

- Default Bot Home chat cards now include the Bot name: `【<Bot>】-主对话` in Chinese and `<Bot> · Home chat` in English, falling back to `主对话` or `Home chat` when the Bot name is empty.
- Custom chat titles remain unchanged, and already-prefixed default Home chat titles are not prefixed twice.
- Board cards, the detail drawer and unread or archived entries keep consistent Home chat titles and follow the active interface language.

No new permissions are required. Enabling or updating the native integration backs up and modifies Orca.app, which invalidates strict signature verification. Choose **Revoke and restore** before uninstalling.

# v1.7.19

- 在看板顶部点「开启左侧入口」并确认，即可添加入口。升级后自动恢复可在「更多设置」中单独授权。
- 修复「待我处理」右栏漏显示当前问题、选项和自定义回答入口的问题。窗口连接就绪后会重新检查，旧入口需要重载时会给出提示。
- 无法确认唯一会话时，看板会刷新并重试一次校验。若仍未通过，会用中文或英文说明原因和处理方法。目标或问题变化时暂停发送，不会自动重发消息。
- 自动恢复未开启时，设置里只说明开启后的作用。已开启和已暂停的状态仍会显示。

本版不增加权限。启用或更新原生入口会备份并修改 Orca.app，严格签名校验会失败。卸载前请先选择「撤销并还原」。

- Choose **Enable sidebar button** at the top of the board and confirm. You can authorize automatic recovery after upgrades separately in **More settings**.
- Fixed a missing question, options and custom answer field in the **Needs review** drawer. The board checks again when the window connects and prompts you to reload an outdated integration.
- If the board cannot verify a unique chat, it refreshes and retries verification once. If that fails, it explains why and what to do in English or Chinese. A change of chat or question blocks sending. Messages are never resent automatically.
- When automatic recovery is off, settings explain what it does without repeating its status. The on and paused states remain visible.

No new permissions are required. Enabling or updating the native integration backs up and modifies Orca.app, which invalidates strict signature verification. Choose **Revoke and restore** before uninstalling.

# v1.7.18

- 默认卡片改用 12 px 标题和 11 px 正文，缩小段间留白，方便在同一屏浏览更多任务。标题仍可显示三行，任务说明和进展各保留两行。
- 常规卡片将归属、时间和直达操作排在一行。待处理卡片保留两行底栏，处理和直达按钮仍有 24 px 的可点击高度。单行模式和快捷键保持不变。
- 本次更新不增加权限。首次启用完整版集成会备份并修改兼容的 Orca 渲染器，严格签名校验会失败。

- Default cards use 12 px titles and 11 px body text with tighter spacing. Titles still span up to three lines, with two lines each for context and progress.
- Standard cards put ownership, time and Open on one line. Cards that need review keep a two-line footer with 24 px click targets for Review and Open. Compact rows and shortcuts are unchanged.
- No new permissions are required. Enabling full integration backs up and modifies compatible Orca renderer files, which invalidates strict signature verification.

# v1.7.17

- 原生会话改为按实际组件、依赖和窗口握手自动检测。请在宽屏看板所在窗口打开原会话。检测未通过时显示最近消息，无法确认目标时暂停回复。
- 从 v1.7.16 升级后，已安装的旧入口需要在「左侧入口与精准跳转 → 更多设置」中选择「更新并检测原生会话」（如有），保存草稿后重新加载窗口。此前显示不支持的旧入口也可重新检测。模型选择器和已读同步单独检测。
- 没有增加插件权限。启用或更新集成会备份并修改 Orca 渲染器，严格签名校验会失败。卸载前请选择「撤销并还原」。原有自动恢复选择保持不变。

- Native chat now checks actual components, dependencies and a live window handshake. Keep the original tab open in the same window as the wide board. Failed checks show recent messages. Replies pause if the destination is unclear.
- After upgrading from v1.7.16, choose **Activity bar & navigation → More settings → Update and check native chat** when offered, including for an older integration that reported no support. Save drafts and reload the window. The model picker and native read sync are checked independently.
- No new plugin permissions. Enabling or updating the integration backs up and modifies the Orca renderer, which invalidates strict signature verification. Choose **Revoke and restore** before uninstalling. Your automatic recovery preference is preserved.

# v1.7.16

- 在右栏向上滚动，回看同一会话的多轮问答。已核准的 Orca 1.4.328 宽屏看板可直接使用当前窗口原有的聊天和输入框，保留原标签页及草稿。
- 窄栏、原标签页已关闭或原生会话不可用时，按需显示最近 100 条事件中可见的用户和助手消息。较早的内容可在「原会话」查看。无法确认唯一目标时暂停回复。
- 阅读完成结果时，未读数更新，卡片仍停在原位。自动刷新和关闭右栏保留顺序。点「刷新」重新排序，并从「未读」视图移除已读卡片。
- 已核实的工作者合并到原任务。工作者离开 Agent 列表后，详情仍保留已确认的派单进展。没有可核实的会话时不提供直达按钮。
- 本次不增加插件权限。首次启用完整版集成会备份并修改兼容的 Orca 渲染器，严格签名校验会失败。已有旧版入口时，可在「左侧入口与精准跳转 → 更多设置」选择「更新并检测原生会话」，保存草稿后重新加载窗口。

- Scroll up in the drawer to read earlier turns. On the verified Orca 1.4.328 build, the wide board can use the original chat and composer in the same window, keeping the tab and draft.
- A narrow drawer, a closed source tab or an unavailable integration falls back to visible user and assistant messages from the latest 100 events. Open **Original chat** for older messages. Replies pause when the target is uncertain.
- Unread counts update as you read. Automatic updates and closing the drawer keep cards in place. Select **Refresh** to sort again and remove read results from **Unread**.
- Verified workers appear under their original task. Details retain confirmed progress after workers leave the Agent list. Shortcuts appear only for verified destinations.
- No additional plugin permissions are required. Initial full integration backs up and changes the compatible Orca renderer, which invalidates strict signature verification. For an older integration, choose **Activity bar & navigation → More settings → Update and check native chat** if available. Save your drafts and reload the window.

# v1.7.10

- 选中「全部主机」时，各主机标签显示任务总数、待我处理数、进行中数量和未读提示。同步异常时，受影响主机的总数位置显示「同步异常」。
- With All hosts selected, each host tab shows its task total, review and running counts, and unread indicator. A sync warning replaces the total when that host’s data is incomplete.

# v1.7.9

- 同一会话的同一轮任务更新后，可继续输入自由回复。点「重读并保留草稿」查看最新详情，再发送。重读失败时草稿仍可编辑。
- 右侧栏的原始问题、执行结果和回复框采用主对话的默认字体、字号和行高，标题也相应缩小。
- Keep typing when a task updates in the same chat and round. Select **Reload and keep draft** to review the latest details before sending. Your draft stays editable if reloading fails.
- The original question, result and reply box now use the main chat’s default font, size and line spacing. Sidebar headings are smaller.

# v1.7.8

- 刷新按钮旁按设备汇总同步异常。点击警告可查看受影响的数据源、上次成功时间和错误码，并重试。恢复后提示自动消失。
- 单台设备采集失败时，其他数据正常的设备仍可回复任务、提交选项和切换模型。
- Sync warnings appear beside Refresh, grouped by host. Open the warning to review sources, timestamps and errors or retry. It clears on recovery.
- Replies, answers and model changes stay available on healthy hosts when another host fails to sync.

# v1.7.7

- 安装或升级后，如果当前窗口的左侧入口还没接通，从底部状态栏打开看板，保存草稿后点击顶部的「重新加载窗口」。入口接通后，按钮自动消失。
- 按钮使用 macOS 已有的辅助功能权限调用 Orca 的「查看 → 重新加载」。看板有未发送的回复或选项、窗口切换时会取消重载。权限不足时可按 ⌘R。
- If the activity bar hasn’t connected after installation or an upgrade, open the board from the status bar, save your drafts and click **Reload window**. The button disappears once connected.
- The button uses existing macOS Accessibility access to invoke Orca’s **View → Reload**. Pending board replies, unsent selections or a window switch cancel the request. If access is unavailable, press ⌘R.

# v1.7.6

- 首次安装时遇到授权记录延迟等临时问题，自动重新检查，最多重试三次。安装完成后，仍在使用旧界面的窗口会提示重载。
- 项目和配对会话始终按原会话定位。无法直达时，按钮旁显示安装进度或处理方法。增加 Orca 1.4.327 隔离验证。
- Retry transient first-install failures up to three times. Prompt stale windows to reload after setup.
- Keep exact targets for project and paired chats and show guidance beside the jump button. Added isolated coverage for Orca 1.4.327.

# v1.7.5

- 完整版首次运行时，兼容性检查通过后自动备份并修改 Orca.app，开启左侧入口、精准跳转和升级自动恢复。修改后严格签名校验会失败，可在看板中撤销并还原。
- 保留已撤销和仅本次启用的选择。换源或权限变化可能暂停自动恢复。常用设置显示当前状态，其他操作收进「更多设置」。
- On first use, the full edition backs up and modifies compatible Orca.app builds for the activity bar, exact navigation and upgrade recovery. Strict signature checks fail after modification. Use Revoke and restore to undo it.
- Previous revocations and build-only choices are respected. A source or permission change can pause recovery. Advanced controls are under More settings.

# v1.7.4

- 完整版详情页对照展示本轮原始问题和执行结果，底部回复框保持可用。
- The full edition shows the original question and result together and keeps the reply box in view.

# v1.7.3

- 更新看板后，同一 Orca 构建中已验证兼容的旧窗口可自动恢复跳转。重连期间首次点击「原会话」会等待当前窗口响应。
- 跳转超时或窗口未响应时，按钮下方会提示按 ⌘R 重新加载当前 Orca 窗口。任务更新和草稿提示仍可见。
- Compatible windows on the same Orca build reconnect after a board update. The first click waits for the originating window to respond.
- If navigation times out or the window stops responding, a hint below the button explains how to reload with ⌘R. Task and draft notices stay visible.

# v1.7.2

- 「状态」和「分组」视图将「最近完成」移到「待我处理」右侧。顶部筛选按钮也按新顺序排列。
- Both views now show Completed immediately after Needs review, followed by Running and Waiting. The status filters follow the same order.

# v1.7.1

- Embed the button in Orca's activity bar alongside exact navigation. The floating helper and its Accessibility permission are retired. Users who previously enabled only that helper can activate the embedded button in **Activity bar**.
- Check for upgrades on startup and once a minute while automatic recovery is enabled. Verify a newer compatible build before restoring the button. Save your draft and reload a window that still shows the previous interface.
- Detect native read sync from its read and unread behavior rather than a fixed build list. Installation and authorized recovery verify the read replay on an isolated copy; failures fall back to board-local reads with the reason shown in diagnostics.
- Orca 1.4.324 and 1.4.326 passed isolated read replay in both directions. Existing installations can choose **Update and check read sync**, then reload the window. Only uniquely matched local completions sync.

# v1.7.0

- Keep Previous, Next and the arrow keys available when a completed task changes or its details fail to load. Reload an updated result in place without losing your reading order.
- Keep a result read across title and timestamp changes. Return active tasks to their current column and flag new completions separately.
- Open Orca’s native model picker from the reply sidebar on compatible builds. Search models and agents, adjust reasoning and Fast mode, and keep the current draft. Stage or cancel a different agent for the next message. Require a separate confirmation for Bot Home defaults.
- Reuse the optional exact navigation integration and keep ordinary replies available in basic mode. On the same Orca version, update the integration explicitly from **Shortcut & diagnostics** and reload the window. The update preserves recovery settings and changes the renderer, which invalidates strict application signature verification.
- Follow Orca’s Bot folders and pinned order. Search and collapse folders, and distinguish Bots with identical names on the same host.
- Refresh on agent and workspace events. Poll visible panels more often, reuse recent task data and slow down when hidden or after failures. This version requests `agent:read` for status events.
- Keep cross-window navigation during bridge updates. Offer model selection on supported builds and keep ordinary replies on Orca 1.4.324.

## Included from v1.6.3

- Route Original chat to the existing Orca window when the workspace or chat tab has been opened separately. Check the host and session before switching windows.
- Select the chat by its desktop tab ID on Orca 1.4.324, including when the board is the active editor in the destination window.
- Choose **Update cross-window navigation** in **Shortcut & diagnostics** to update an existing integration without changing recovery settings. Reload the window containing the board after the update.
- Include the independent App Rail button from 1.6.1 and the recovery options from 1.6.2.
- Keep the button available when the App Rail exposes a label or a workspace toggle below the free slot. Overlapping controls still hide the button.
- Give the independent button its own macOS application name, **Mission Board Button**, and a stable accessibility identifier so assistive tools can locate it.

## Included from v1.6.2

- The primary exact navigation button now enables navigation and automatic recovery on this Mac in one step. Recovery applies to compatible Orca 1.4.x upgrades. The separate one-build option remains available.
- Save the recovery choice only after installation passes verification. Plugin installation alone leaves Orca.app unchanged. Existing one-build choices and revocations remain in effect.
- Enabling exact navigation backs up and modifies a renderer script, which invalidates strict application signature verification. Choose **Revoke and restore** before uninstalling.

# v1.6.1

- This release brings the independent Mac App Rail button and per-window chat navigation together for users upgrading from v1.5.1.
- Choose **Keep icon on left** in the board footer to keep the button below Customize across compatible Orca updates. It needs Xcode Command Line Tools and macOS Accessibility access. It leaves Orca.app unchanged.
- Use **Shortcut & diagnostics** separately for exact chat navigation. Enabling this integration changes a renderer script and invalidates strict signature verification. Automatic recovery requires a separate opt-in.
- The navigation generator and runtime checks are unchanged from the tested 1.6.0 build.

# v1.6.0

- Keep basic navigation and chat link copying available without extra permissions. Check exact navigation per window and report remote confirmation separately.
- Discover renderer bindings and verify both module graphs on an isolated signed copy. Require four release checks for each Electron and generator pair.
- Separate a single installation from opt-in automatic recovery. Preserve revocation across restarts and keep a read-only backup for each transaction.
- Add bilingual diagnostics and offline recovery. Changing the renderer breaks strict signature verification. Run `python3 -IB rail/restore.py revoke-revert` from the plugin directory before uninstalling.
- Retire the legacy startup writer. Keep native reads optional on 1.4.324 and use the built-in Markdown renderer when local resources are unavailable.

# v1.5.2

- Keep an optional macOS button just below Customize on the active App Rail across Orca upgrades. Reuse the existing board command and review count without changing the host application.
- Check the slot, permissions and owning Orca process before use. Hide the button when the rail is unavailable, the position is occupied or a legacy shortcut already exists.
- Move the older build-specific integration behind an explicit footer control.

# v1.5.1

- Open local and paired project or Bot chats in the originating Orca 1.4.326 window with the optional activity bar shortcut. Verify the host and active tab after switching. Preserve 1.4.324 native read synchronization.
- Copy the original chat link next to the detail title. Paste into Mission Board search and press Enter to reopen by host and session ID, including chats whose cards have left the board.
- Include the task file handler and artwork in local native builds.

# v1.5.0

- Start from the status bar without modifying the app or downloading build tools.
- Enable the optional activity bar shortcut with one confirmation on recognized builds. Restore it from the board. Existing installations are detected without being rewritten.
- Add the 1.4.326 activity bar entry. Project chat targeting and native read synchronization remain specific to the 1.4.324 bridge.
- Follow Orca’s language in the board. Keep task content and existing read state unchanged.
- Add bilingual documentation, an icon, a cover and a walkthrough with sample data.
