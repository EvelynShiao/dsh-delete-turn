// dsh-delete-turn - browser half.
//
// Two entry points:
//
//   * the assistant reply action, mounted through the official
//     `conversation.chat.assistant-actions` list slot (the owner hands it the
//     durable message id);
//   * a per-session controller mounted through `conversation.input.overlay`
//     that renders the confirmation dialog and enhances the rows the host UI
//     exposes no action slot for: user messages, injected context rows, tool
//     cards, process rows and failure rows.
//
// Row targeting reads the official `useChat` standard hook (the ChatSnapshot
// keyed by the same `data-chat-flow-key` the DOM publishes) plus the official
// `data-chat-flow-*` anchors. No React fiber introspection and no CSS-module
// class hashing are involved, so a host UI refactor cannot silently detach the
// actions.
//
// The module is a classic client bundle (client-modules protocol): it
// registers a factory with window.__ModuleLoader__ and returns apply().
window.__ModuleLoader__.load({
  id: 'dsh-delete-turn',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { jsx, jsxs, Fragment } = jsxRuntime

    const NS = 'dsh-delete-turn'
    const ROUTE_PREFIX = '/dsh-delete-turn'
    /* SK 的「此轮到后续全删除」**物理**路由：suffix 模式的唯一实现。
       注意：'/dsh-turns-del/turn' 在 2026-12-04 已被停用（宿主只注册 physical 入口），
       打旧路径会直接 405 —— 这是「未收到可靠的删除结果」的真因。 */
    const TURNS_DEL_TURN_ROUTE = '/dsh-turns-del/physical/turn'
    // Minimum gap between automatic snapshot refreshes while a transcript grows.
    const REFRESH_INTERVAL_MS = 3000

    // --- preferences ----------------------------------------------------------
    //
    // One client-side preference: whether a deletion opens the confirmation
    // dialog first. It lives in localStorage - the same store the official
    // client plugins keep their view options in - so it survives reloads with no
    // host round-trip, and a subscription keeps the settings page and the delete
    // paths on one value.

    const PREFS_KEY = 'dsh-delete-turn:prefs'
    const DEFAULT_ASK = true

    function readStoredAsk() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_ASK
        const raw = window.localStorage.getItem(PREFS_KEY)
        if (raw === null) return DEFAULT_ASK
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed.ask === 'boolean' ? parsed.ask : DEFAULT_ASK
      } catch {
        // A missing or malformed entry falls back to the shipped default rather
        // than breaking the host: the dialog path is the safe behaviour.
        return DEFAULT_ASK
      }
    }

    let askBeforeDelete = readStoredAsk()
    const prefListeners = new Set()

    function getPrefs() {
      return { ask: askBeforeDelete }
    }

    function setAskBeforeDelete(value) {
      const ask = value === true
      if (askBeforeDelete === ask) return
      askBeforeDelete = ask
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(PREFS_KEY, JSON.stringify({ ask }))
        }
      } catch {
        // Storage that refuses writes (private mode) must not break the toggle.
      }
      for (const listener of prefListeners) {
        try {
          listener()
        } catch (error) {
          console.error('[dsh-delete-turn] preference subscriber threw:', error)
        }
      }
    }

    function subscribePrefs(listener) {
      prefListeners.add(listener)
      return () => {
        prefListeners.delete(listener)
      }
    }

    // --- copy -----------------------------------------------------------------

    const zh = {
      'action.tooltip.message': '删除这条消息',
      'action.tooltip.turn': '删除这一轮',
      'action.tooltip.suffix': '此轮到后续全删除',
      'action.tooltip.step': '删除这一步',
      'action.tooltip.reply': '删除这条回复',
      'dialog.title.message': '删除这条消息？',
      'dialog.title.turn': '删除这一轮？',
      'dialog.title.suffix': '此轮到后续全删除？',
      'dialog.title.step': '删除这一步？',
      'dialog.title.reply': '删除这条回复？',
      'dialog.desc.message': '只删除这条消息，不删除整轮。',
      'dialog.desc.turn': '这一轮（含你的提问、注入上下文、全部回复与工具结果）将从模型上下文中移除；它之后的轮次原样保留，在对话视图里直接接上来。正文随后物理擦除。',
      'dialog.desc.suffix': '从这一轮开始到会话末尾的全部内容（提问、注入上下文、回复与工具结果）将从模型上下文中移除，并物理擦除；它之前的轮次原样保留。',
      'dialog.desc.step': '这一步的回复与它请求的工具结果将一并从模型上下文中移除，同一回合的其它步骤保留。正文随后物理擦除。',
      'dialog.desc.reply': '这条回复连同它的思考、工具调用与注入上下文将从模型上下文中移除，你的提问会保留。正文随后物理擦除。',
      'dialog.note': '成功后，目标事件会从本机会话日志移除，不留删除占位符。',
      'dialog.busyWarning': '当前会话正在处理任务。可以保持会话打开，等任务结束再删除。',
      'dialog.close': '关闭',
      'diagnostic.reload': '请刷新页面并重开这个会话，先核对日志状态。',
      'dialog.cancel': '取消',
      'dialog.confirm': '删除',
      'dialog.confirm.message': '只删这条消息',
      'dialog.confirm.turn': '删除整轮',
      'dialog.confirm.suffix': '确认删除（不可恢复）',
      'dialog.pending': '删除中…',
      'dialog.retry': '重试',
      'dialog.title.batch': '删除选中的内容？',
      'dialog.desc.batch': '选中的消息、步骤与回复将从模型上下文中一并移除；没有被选中的内容保持原样。',
      'action.tooltip.select': '多选删除',
      'action.tooltip.selected': '已选中，再点一次取消',
      'select.count': '已选',
      'select.unit': '项',
      'select.delete': '删除选中',
      'select.cancel': '取消',
      'config.ask': '删除时询问',
      'config.hint.ask': '每次删除前都会弹出确认框。',
      'config.hint.auto': '删除会直接执行，不再询问。',
      'config.summary.ask': '删除前询问',
      'config.summary.auto': '直接删除',
      'error.invalid': '请求无效，请刷新后重试。',
      'error.session-not-active': '这个会话当前未激活，请先打开该会话再删除。',
      'error.session-not-found': '找不到该会话的日志。',
      'error.busy': '该会话正在进行中，且当前无法自动停止（可能正在压缩），请稍后重试。',
      'error.stop-failed': '删除前没能停住正在生成的那一轮（原因见详情），内容没有被删。',
      'error.internal': '删除失败：插件内部出错，可能与当前内核不兼容；内容没有被删。',
      'error.stop-timeout': '已请求停止当前生成，但该回合没有及时停下；请稍后再试。',
      'error.already-deleted': '这条内容已经从上下文中删除了。',
      'error.not-deletable': '这个位置不支持删除。',
      'error.range-not-clean': '目标区间包含其它内容，已取消删除。',
      'error.nothing-to-delete': '这个回合没有可删除的回复内容。',
      'error.stale': '会话记录已经变化，请关掉确认框后重新选中目标。',
      'error.physical-unavailable': '物理删除服务（dsh-session-kit 插件）未加载或未启用，内容没有被删。请检查该插件状态后重试。',
      'error.physical-refused': '当前选区未通过安全检查，日志没有改写。请查看下方原因并调整选区；不会改用占位符。',
      'error.physical-busy': '会话正在生成、处理队列或执行维护。等当前操作结束后再试；若记录已变化，需重新选择。',
      'error.physical-disabled': '本机关闭了物理删除。此操作没有改写日志。',
      'error.physical-no-handle': '宿主尚未取得会话日志的写入句柄。请重开会话后重新选择。',
      'error.physical-no-file': '找不到会话日志文件。请确认本机保存状态，再重开会话。',
      'error.physical-not-durable': '会话日志尚未确认写入磁盘。请等保存完成后再试。',
      'error.physical-legacy-pending': '这段历史还有待处理的旧版删除。请等待处理结束，再重开会话核对。',
      'error.physical-snapshot-mismatch': '磁盘日志与当前会话不一致，可能有尚未同步的写入或继承历史。请重开后重新选择；若仍出现，请保留日志并排查。',
      'error.physical-excise-failed': '无法生成通过校验的新日志，没有提交删除。请尝试缩小或调整选区。',
      'error.physical-rebuild-failed': '宿主无法从候选日志重建会话，没有提交删除。请重开会话后重新选择；若仍出现，请保留日志并排查。',
      'error.physical-write-unconfirmed': '日志写入失败，无法确认原日志已完整恢复。请重开会话核对，不要直接重试。',
      'diagnostic.more': '还有其他阻塞项。',
      'diagnostic.target': '选项',
      'diagnostic.seq': '事件序号',
      'blocker.snapshot': '当前历史快照或轮次边界不能安全校验。',
      'blocker.target': '目标无效、不在当前上下文，或不能单独删除。',
      'blocker.range': '选区还包含未选中的内容。',
      'blocker.compaction': '这一轮已经被压缩摘要覆盖：摘要正文里已经有了它的内容，删掉它也删不掉那段摘要。改用「删除这一轮及之后」可以把摘要一起清掉。',
      'blocker.inbox': '选区涉及输入队列记录，删除时无法安全保留其余队列状态。',
      'blocker.lineage': '其他记录依赖所选内容，无法只删除这部分。',
      'blocker.boundary': '无法确认所选记录的归属或结束边界。',
      'blocker.unknown': '当前选区触发了未知的安全检查。',
      'error.view-reload-failed': '删除已写入本地日志，但界面没能重新加载。请关闭后重开会话，不要再次删除。',
      'error.history-written-reopen': '本地日志已改写，但宿主没有完成内存切换。请重开会话核对，不要再次删除。',
      'error.commit-unknown': '未收到可靠的删除结果。请重开会话核对，不要直接重试。',
      'error.forbidden': '请求来源不被允许。',
      'error.generic': '删除失败，请重试。',
    }

    const en = {
      'action.tooltip.message': 'Delete this message',
      'action.tooltip.turn': 'Delete this turn',
      'action.tooltip.suffix': 'Delete from this turn onward',
      'action.tooltip.step': 'Delete this step',
      'action.tooltip.reply': 'Delete this reply',
      'dialog.title.message': 'Delete this message?',
      'dialog.title.turn': 'Delete this turn?',
      'dialog.title.suffix': 'Delete from this turn onward?',
      'dialog.title.step': 'Delete this step?',
      'dialog.title.reply': 'Delete this reply?',
      'dialog.desc.message': 'Delete only this message, not the whole turn.',
      'dialog.desc.turn': 'This turn (your prompt, injected context, every reply step and tool result) leaves the model context. Later turns stay exactly where they are and simply move up in the transcript. Payloads are physically erased afterwards.',
      'dialog.desc.suffix': 'This turn and every later one (prompts, injected context, replies and tool results up to the end of the session) leave the model context and are physically erased. Earlier turns stay exactly as they are.',
      'dialog.desc.step': 'This step and the tool results it requested leave the model context together; other steps in the same turn stay. Payloads are physically erased afterwards.',
      'dialog.desc.reply': 'This reply leaves the model context together with its reasoning, tool calls and injected context; your prompt stays. Payloads are physically erased afterwards.',
      'dialog.note': 'On success, the selected events are removed from the local session log without a deletion placeholder.',
      'dialog.busyWarning': 'The session is still working. Keep it open and wait for the current operation to finish.',
      'dialog.close': 'Close',
      'diagnostic.reload': 'Refresh the page and reopen this session to check the history first.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete',
      'dialog.confirm.message': 'Delete only this message',
      'dialog.confirm.turn': 'Delete whole turn',
      'dialog.confirm.suffix': 'Delete from here to the end',
      'dialog.pending': 'Deleting...',
      'dialog.retry': 'Retry',
      'dialog.title.batch': 'Delete the selected items?',
      'dialog.desc.batch': 'The selected messages, steps and replies leave the model context together; everything not selected stays exactly as it is.',
      'action.tooltip.select': 'Select for multi-delete',
      'action.tooltip.selected': 'Selected - click again to unselect',
      'select.count': 'Selected',
      'select.unit': '',
      'select.delete': 'Delete selected',
      'select.cancel': 'Cancel',
      'config.ask': 'Ask before deleting',
      'config.hint.ask': 'Show a confirmation dialog before every deletion.',
      'config.hint.auto': 'Delete right away without asking.',
      'config.summary.ask': 'Ask before deleting',
      'config.summary.auto': 'Delete without asking',
      'error.invalid': 'Invalid request; refresh and try again.',
      'error.session-not-active': 'This session is not open in DSH; open it first.',
      'error.session-not-found': 'No session log was found for this id.',
      'error.busy': 'This session is working and cannot be stopped right now (a compaction may be running); try again in a moment.',
      'error.stop-failed': 'The generating turn could not be stopped, so nothing was deleted.',
      'error.internal': 'Delete failed: internal error (possibly a kernel API change). Nothing was deleted.',
      'error.stop-timeout': 'The running turn did not stop in time; try again in a moment.',
      'error.already-deleted': 'This content is already removed from the context.',
      'error.not-deletable': 'This position cannot be deleted.',
      'error.range-not-clean': 'The target window contains unrelated content; the delete was cancelled.',
      'error.nothing-to-delete': 'This turn has no reply content to delete.',
      'error.stale': 'History changed. Close this dialog and select the target again.',
      'error.physical-unavailable': 'The physical writer (dsh-session-kit plugin) is not loaded or disabled. Nothing was deleted. Check that plugin and retry.',
      'error.physical-refused': 'The selection did not pass the safety checks. The log was not rewritten. Check the reason below and adjust the selection. No placeholder is used.',
      'error.physical-busy': 'The session is generating, processing queued input, or undergoing maintenance. Wait for it to finish. If history changed, select the target again.',
      'error.physical-disabled': 'Physical deletion is disabled on this host. The log was not rewritten.',
      'error.physical-no-handle': 'The host does not have a writable history handle. Reopen the session and select the target again.',
      'error.physical-no-file': 'The session log file was not found. Check local persistence, then reopen the session.',
      'error.physical-not-durable': 'The session log has not been confirmed on disk. Wait for it to save, then try again.',
      'error.physical-legacy-pending': 'An earlier deletion still needs processing. Wait for it to finish, then reopen the session to check.',
      'error.physical-snapshot-mismatch': 'The on-disk log does not match the live history. It may have unsaved changes or inherited history. Reopen and reselect. If it persists, keep the log for investigation.',
      'error.physical-excise-failed': 'The updated log could not be validated. No deletion was committed. Try a narrower or different selection.',
      'error.physical-rebuild-failed': 'The host could not restore the proposed history. No deletion was committed. Reopen and reselect. If it persists, keep the log for investigation.',
      'error.physical-write-unconfirmed': 'Writing the log failed, and complete restoration was not confirmed. Reopen and check before taking any further action.',
      'diagnostic.more': 'Other blockers are not shown.',
      'diagnostic.target': 'Selection item',
      'diagnostic.seq': 'Event sequence',
      'blocker.snapshot': 'The current history snapshot or turn brackets could not be validated.',
      'blocker.target': 'The target is invalid, absent from context, or cannot be deleted on its own.',
      'blocker.range': 'The range also covers unselected content.',
      'blocker.compaction': 'A compaction summary already covers this turn: the summary text quotes its content, so deleting the turn alone would leave that content in context. Use "delete from here to the end" to clear the summary with it.',
      'blocker.inbox': 'The target involves inbox records; safe replay of the remaining queue could not be established.',
      'blocker.lineage': 'Other records depend on the target, so this selection cannot be removed on its own.',
      'blocker.boundary': 'The owner or closing boundary of these events could not be established.',
      'blocker.unknown': 'This selection triggered an unknown safety check.',
      'error.view-reload-failed': 'Deletion is saved, but the view could not reload. Reopen the conversation; do not delete again.',
      'error.history-written-reopen': 'The local log was rewritten, but the host did not finish reloading it. Reopen to verify; do not delete again.',
      'error.commit-unknown': 'The deletion result could not be confirmed. Reopen to verify before taking any further action.',
      'error.forbidden': 'The request origin is not allowed.',
      'error.generic': 'Delete failed; try again.',
    }

    // --- style ----------------------------------------------------------------

    const CSS = [
      '.dshdt-action{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '.dshdt-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-state-error-primary,#d54941)}',
      '.dshdt-action:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-action:disabled{cursor:default;opacity:.4}',
      '.dshdt-action svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px))}',
      '.dshdt-action-host{display:inline-flex;align-items:center;justify-content:center}',
      '.dshdt-row{position:relative}',
      '.dshdt-floating{position:absolute;top:2px;right:6px;z-index:2;opacity:0;transition:opacity .12s}',
      '.dshdt-row:hover .dshdt-floating,.dshdt-floating:focus-within{opacity:1}',
      // While rows are being picked, every toggle has to be reachable without a hover pass over each row.
      // In the mode the hover host would only sit as an empty box over the
      // badge, so it steps out entirely instead of fading in.
      '.dshdt-select-on .dshdt-floating{display:none}',
      '[data-variant="think"]{position:relative}',
      '.dshdt-think-action{position:absolute;top:0;right:4px;opacity:0;transition:opacity .12s}',
      '[data-variant="think"]:hover .dshdt-think-action,.dshdt-think-action:focus-within{opacity:1}',
      '.dshdt-collapsing{overflow:hidden;transition:height .2s ease,opacity .14s ease,margin .2s ease,padding .2s ease}',
      '[data-dshdt-hidden="1"]{display:none!important}',
      // The second row action: delete the whole turn (prompt included). It is
      // its own class so the trash action's selector, its counts and the
      // interop contract stay exactly as they were; the row attribute turns it
      // on only where the host can plan the operation.
      '.dshdt-turn{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:none;align-items:center;justify-content:center;border:none;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '[data-dshdt-turn="1"] .dshdt-turn{display:inline-flex}',
      '.dshdt-turn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-turn:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-turn:disabled{cursor:default;opacity:.4}',
      '.dshdt-turn svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px))}',
      // The third row action: this turn AND everything after it. Same host, same
      // adoption rule, own class - and its own row attribute, because it only
      // ever appears where a turn delete is already possible.
      '.dshdt-suffix{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:none;align-items:center;justify-content:center;border:none;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '[data-dshdt-suffix="1"] .dshdt-suffix{display:inline-flex}',
      /* AI 回复的操作条里没有行属性，这颗按钮单独放开可见性（外观与行内那颗一致）。 */
      '.dshdt-suffix-slot{display:inline-flex!important}',
      '.dshdt-suffix:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-state-error-primary,#d54941)}',
      '.dshdt-suffix:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-suffix:disabled{cursor:default;opacity:.4}',
      '.dshdt-suffix svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px))}',
      '[data-dshdt-no-target="1"] .dshdt-action{display:none!important}',
      // In multi-select the toggle is a badge pinned to the row itself: the
      // action strip of a message row only exists while the pointer is on it,
      // so a toggle parked inside that strip is invisible exactly when the
      // mode needs it.
      '.dshdt-check{width:22px;height:22px;padding:0;display:none;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.14);transition:background-color .12s,color .12s}',
      '.dshdt-select-on{position:relative;opacity:1!important}',
      '.dshdt-select-on>.dshdt-check{display:inline-flex;position:absolute;top:6px;right:6px;z-index:5}',
      '.dshdt-check:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-check:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-check svg{width:13px;height:13px}',
      '.dshdt-checked .dshdt-check{color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-checked{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:-2px;border-radius:14px}',
      '.dshdt-action-host[data-dshdt-badge-only="1"] .dshdt-action,.dshdt-action-host[data-dshdt-badge-only="1"] .dshdt-turn,.dshdt-action-host[data-dshdt-badge-only="1"] .dshdt-suffix{display:none!important}',
      '.dshdt-action-host[data-dshdt-badge-only="1"]{pointer-events:none}',
      '.dshdt-action-host[data-dshdt-badge-only="1"]>.dshdt-check{pointer-events:auto}',
      '.dshdt-select-on .dshdt-action,.dshdt-select-on .dshdt-turn,.dshdt-select-on .dshdt-suffix{display:none!important}',
      // The header entry sits among the Session utilities: the same 32px pill
      // the official utilities use, icon-only to stay compact.
      '.dshdt-header-select{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:32px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));border-radius:18px;background:transparent;color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:20px;cursor:pointer;transition:background-color .12s,color .12s,border-color .12s}',
      '.dshdt-header-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dshdt-header-select:disabled{color:var(--dsw-alias-label-dimmed,#9aa0aa);cursor:wait}',
      '.dshdt-header-select svg{flex:none}',
      '.dshdt-header-select-on{color:var(--dsw-alias-button-primary-fill,#4d6bfe);border-color:var(--dsw-alias-button-primary-fill,#4d6bfe);background:var(--dsw-alias-button-primary-ghost-fill,rgba(77,107,254,.08))}',
      '.dshdt-selectbar{position:fixed;right:24px;bottom:150px;z-index:60;display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,inherit);border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));box-shadow:0 4px 14px rgba(0,0,0,.12);font-size:12px}',
      '.dshdt-selectbar-count{color:var(--dsw-alias-label-secondary,#5c6270);font-size:12px;white-space:nowrap}',
      '.dshdt-dialog-text{margin:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;line-height:22px}',
      '.dshdt-dialog-note{margin:10px 0 0;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:13px;line-height:20px}',
      '.dshdt-dialog-warn{margin:10px 0 0;color:var(--dsw-alias-state-warn-primary,#a15c00);font-size:13px;line-height:20px}',
      '.dshdt-dialog-error{margin:10px 0 0;color:var(--dsw-alias-state-error-primary,#d54941);font-size:13px;line-height:20px}',
      '.dshdt-config{display:flex;flex-direction:column;gap:8px}',
      '.dshdt-config-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:13px;line-height:20px}',
      '.dshdt-danger{background:var(--dsw-alias-state-error-primary,#d54941)!important;color:var(--dsw-alias-label-primary-foreground,#fff)!important}',
      '@media (prefers-reduced-motion:reduce){.dshdt-collapsing{transition:none}.dshdt-floating{transition:none}}',
    ].join('')

    const TAG_ID = 'dsh-delete-turn/delete-turn.css'
    if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(TAG_ID) + ']') === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = TAG_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    // --- icon -----------------------------------------------------------------

    // Hand-drawn trash glyph: lid line, trapezoid body, two ribs.
    const ICON_PATHS = [
      'M6.4 2.6h3.2',
      'M2.9 4.6h10.2',
      'M4.4 4.6l.62 7.55A1.6 1.6 0 0 0 6.61 13.6h2.78a1.6 1.6 0 0 0 1.59-1.45l.62-7.55',
      'M6.8 7.1v3.6',
      'M9.2 7.1v3.6',
    ]
    const ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    // Collapse glyph: a centre rail with one arrow above and one below, both
    // pointing at it - "the neighbours move up into this one's place".
    const TURN_ICON_PATHS = [
      'M3.2 8h9.6',
      'M8 2.4v4',
      'M6.3 4.7L8 6.4l1.7-1.7',
      'M8 13.6v-4',
      'M6.3 11.3L8 9.6l1.7 1.7',
    ]
    const TURN_ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      TURN_ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    // Suffix glyph: an arrow falling onto a baseline - "this point and
    // everything below it goes".
    const SUFFIX_ICON_PATHS = ['M3.2 13.2h9.6', 'M8 2.8v6.4', 'M5.4 6.8L8 9.4l2.6-2.6']
    const SUFFIX_ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      SUFFIX_ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    // Multi-select glyph: a checkbox square with a tick.
    const CHECK_ICON_PATHS = ['M2.7 2.7h10.6v10.6H2.7z', 'M5.3 8.15l1.95 2 3.5-4.05']
    const CHECK_ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      CHECK_ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    function TrashIcon() {
      return jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        children: ICON_PATHS.map((d, index) =>
          jsx('path', { d, stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, index),
        ),
      })
    }

    // The multi-select mark: a checkbox square with a tick, so the header entry
    // reads as "select rows" rather than "delete".
    function CheckIcon() {
      return jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        children: CHECK_ICON_PATHS.map((d, index) =>
          jsx('path', { d, stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, index),
        ),
      })
    }

    // --- host view resync (fork) ----------------------------------------------
    //
    // Physical excision reassigns seqs. Reopen the retained history stream to
    // install a fresh baseline rather than hiding rows from the old one.

    let clientSessions = null

    async function resyncHostView(sessionId) {
      const binding = clientSessions?.binding?.(sessionId)
      if (!binding) return // A detached view opens fresh on its next mount.
      const { session, eventSource } = binding
      const prior = eventSource?.getSnapshot()?.revision
      // The client projection store only accepts increasing seqs. Excision shortens
      // the log, so the stored seq stays above every later asOfSeq and freezes the
      // session's projections (model selector included). Clear and immediately
      // re-read them; only do this when a reseed path exists (2026-12-08).
      try {
        // The projection load state lives on ClientSessions.manager; refreshProjections
        // itself is forwarded by ClientSessions. Both must be reached.
        const projectionManager = clientSessions?.manager ?? clientSessions
        const projectionLoads = projectionManager?.projectionLoads
        if (typeof clientSessions?.refreshProjections === 'function' && projectionLoads && typeof projectionLoads.delete === 'function') {
          try { session.projections?.clear?.() } catch { /* projection face unavailable */ }
          try { projectionLoads.delete(sessionId) } catch { /* private face missing */ }
          try { projectionManager?.projectionInflight?.delete?.(sessionId) } catch { /* private face missing */ }
          const refreshed = clientSessions.refreshProjections(sessionId)
          if (refreshed && typeof refreshed.catch === 'function') refreshed.catch(() => { /* next open re-reads */ })
        }
      } catch { /* projection refresh failure must not block the history reopen */ }
      if (session.getSnapshot?.().openState === 'cold' && typeof session.open === 'function') await session.open()
      else if (typeof session.resync === 'function') await session.resync()
      else throw new Error('Client history reset unavailable')
      if (clientSessions.binding(sessionId)?.session !== session) return
      const current = eventSource?.getSnapshot()?.revision
      if (session.getSnapshot?.().openState !== 'open' || !(current > prior)) throw new Error('Client history did not reopen')
    }

    // --- controller -----------------------------------------------------------

    class DeletionController {
      constructor(sessionId) {
        this.sessionId = sessionId
        this.listeners = new Set()
        this.inflight = null
        this.historyEpoch = 0
        // 最近一次渲染出去的 revision；只在「空 revision 点击」时用来判断
        // 是不是点击之前就已经有一份旧快照在屏幕上。
        this.renderedRevision = undefined
        // 正在为「没有 revision 的点击」补快照；期间重复点击直接吞掉。
        this.reviving = false
        this.animateOnce = false
        this.view = Object.freeze({
          hidden: new Map(),
          // replacement seq -> the seq it was recorded as shadowing. See hiddenViaOf.
          hiddenVia: new Map(),
          surface: new Set(),
          // The seqs the host would accept a turn-delete for (advertised, not
          // guessed): the entry appears only on those rows.
          turnSeqs: new Set(),
          replyTurns: new Set(),
          edits: new Map(),
          markerTurns: new Set(),
          surfaceReady: false,
          surfaceThrough: -1,
          // The host reports a running turn (or a compaction) so the dialog can
          // say that a delete will stop the generation first.
          busy: false,
          loaded: false,
          loadError: false,
          dialog: null,
          // Multi-select: while `selecting` is on every deletable row offers a
          // checkbox, and one request lands every checked window at once.
          selecting: false,
          // selectionKey -> target, so a row keeps its mark across refreshes.
          selected: new Map(),
          pending: false,
          failure: null,
          blockers: [],
          moreBlockers: false,
          requiresReload: false,
          revision: 0,
        })
      }

      getSnapshot = () => this.view

      subscribe = (listener) => {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      }

      publish(patch) {
        this.view = Object.freeze({ ...this.view, ...patch, revision: this.view.revision + 1 })
        for (const listener of this.listeners) {
          try {
            listener()
          } catch (error) {
            console.error('[dsh-delete-turn] subscriber threw:', error)
          }
        }
      }

      consumeAnimate() {
        const value = this.animateOnce === true
        this.animateOnce = false
        return value
      }

      // Refresh the snapshot when the transcript shows events newer than the
      // last read. Throttled: a streaming turn produces many new seqs, and one
      // read per interval is enough for the ledger and the gates.
      requestRefresh() {
        if (this.inflight !== null) return
        const since = typeof this.refreshedAt === 'number' ? Date.now() - this.refreshedAt : Infinity
        if (since < REFRESH_INTERVAL_MS) return
        this.load(true)
      }

      load(force) {
        if (this.inflight !== null) return this.inflight
        if (this.view.loaded && force !== true) return Promise.resolve()
        this.refreshedAt = Date.now()
        const url = `${ROUTE_PREFIX}/state?sessionId=${encodeURIComponent(this.sessionId)}`
        const epoch = this.historyEpoch
        const pending = fetch(url, { cache: 'no-store', headers: { accept: 'application/json' } })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data.ok) throw new Error(data && data.error ? String(data.error) : `HTTP ${res.status}`)
            if (epoch !== this.historyEpoch) return
            const hidden = new Map()
            for (const item of Array.isArray(data.hidden) ? data.hidden : []) {
              if (item && typeof item.seq === 'number') hidden.set(item.seq, typeof item.mode === 'string' ? item.mode : 'message')
            }
            const hiddenVia = hiddenViaOf(data.hidden)
            const surface = new Set()
            for (const seq of Array.isArray(data.surface) ? data.surface : []) surface.add(seq)
            const turnSeqs = new Set()
            for (const seq of Array.isArray(data.turnSeqs) ? data.turnSeqs : []) turnSeqs.add(seq)
            const replyTurns = new Set()
            for (const turn of Array.isArray(data.replyTurns) ? data.replyTurns : []) replyTurns.add(turn)
            const edits = new Map()
            for (const pair of Array.isArray(data.edits) ? data.edits : []) {
              if (Array.isArray(pair) && typeof pair[0] === 'number' && typeof pair[1] === 'number') edits.set(pair[0], pair[1])
            }
            const markerTurns = new Set()
            for (const turn of Array.isArray(data.markerTurns) ? data.markerTurns : []) {
              if (typeof turn === 'number') markerTurns.add(turn)
            }
            // 消息 id → seq：snapshot 缺行时按 key 里的 id 反查（官方的复制在，
            // 我们的删除就也该在）。
            const ids = {}
            if (data.ids !== null && typeof data.ids === 'object') {
              for (const [id, seq] of Object.entries(data.ids)) {
                if (typeof seq === 'number') ids[id] = seq
              }
            }
            const surfaceThrough = typeof data.lastSeq === 'number' ? data.lastSeq : -1
            // 这份 revision 会被渲染到行按钮上；记住它，供「空 revision 点击」判定
            // 是不是「点击之前就已经渲染过一份旧快照」。
            if (typeof data.physicalRevision === 'string') this.renderedRevision = data.physicalRevision
            this.publish({ physicalRevision: data.physicalRevision, hidden, hiddenVia, surface, turnSeqs, replyTurns, edits, markerTurns, ids, busy: data.busy === true, surfaceReady: true, surfaceThrough, loaded: true, loadError: false })
          })
          .catch(() => {
            if (epoch === this.historyEpoch) this.publish({ loadError: true })
          })
          .finally(() => {
            if (this.inflight === pending) this.inflight = null
          })
        this.inflight = pending
        return pending
      }

      /**
       * 撤回一条还没落盘的排队/插队消息（宿主 pending steering 气泡）。
       *
       * 气泡不带 id，撤回目标用宿主的队列清单（GET /queue，即 agent inbox
       * 的 nextTurn/nextStep）按文本对上；对不上说明消息已经落盘转正（气泡
       * 即将消失）或根本不是排队条目——抛错让按钮走自愈消失。
       *
       * @param {string} text - 气泡文本。
       * @returns {Promise<void>} 撤回完成。
       */
      async recallPending(text) {
        const response = await fetch(`${ROUTE_PREFIX}/queue?sessionId=${encodeURIComponent(this.sessionId)}`, { headers: { accept: 'application/json' } })
        const data = await response.json().catch(() => ({}))
        if (!response.ok || !data.ok) throw new Error(data && data.error ? String(data.error) : `HTTP ${response.status}`)
        const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
        const needle = norm(text)
        const items = Array.isArray(data.queue) ? data.queue : []
        let match
        if (needle !== '') {
          match = items.find((item) => norm(item && item.text) === needle)
          if (match === undefined) {
            match = items.find((item) => {
              const hay = norm(item && item.text)
              return hay !== '' && (hay.startsWith(needle) || needle.startsWith(hay))
            })
          }
        }
        if (match === undefined) {
          const error = new Error('no queued message matches this bubble')
          error.code = 'not-queued'
          throw error
        }
        const removal = await fetch(`${ROUTE_PREFIX}/queue-remove`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.sessionId, itemId: match.itemId }),
        })
        const result = await removal.json().catch(() => ({}))
        if (!removal.ok || !result.ok) throw new Error(result && result.error ? String(result.error) : `HTTP ${removal.status}`)
      }

      // Entering/leaving multi-select. Leaving drops the selection, so a later
      // entry never starts with rows the user no longer sees as marked.
      setSelecting(on) {
        if (this.view.pending) return
        const selecting = on === true
        if (selecting === this.view.selecting) return
        this.publish({ selecting, selected: selecting ? this.view.selected : new Map(), dialog: null,
          failure: this.view.requiresReload ? this.view.failure : null, blockers: [], moreBlockers: false })
      }

      toggleSelected(key, target, revision) {
        if (this.view.pending || typeof key !== 'string' || key === '' || !target) return
        if (this.view.requiresReload) return this.open(target, revision)
        if (typeof revision !== 'string' || revision !== this.view.physicalRevision) return this.staleSelection()
        const selected = new Map(this.view.selected)
        if (selected.has(key)) selected.delete(key)
        else selected.set(key, { ...target, revision })
        this.publish({ selected })
      }

      // The batch entry: with "ask" on it opens the confirmation dialog, with it
      // off it deletes straight away and only surfaces a dialog when the attempt
      // failed (a silent failure would have nowhere to go).
      requestBatch() {
        const count = this.view.selected.size
        if (count === 0 || this.view.pending) return
        if (getPrefs().ask) {
          this.publish({ dialog: { mode: 'batch', count }, failure: this.view.requiresReload ? this.view.failure : null, blockers: [], moreBlockers: false })
          return
        }
        void this.performBatch().then((result) => {
          if (result.failure !== null) this.publish({ dialog: { mode: 'batch', count }, pending: false, failure: result.failure })
        })
      }

      // Closing a dialog or refreshing /state does not prove that the host
      // reconciled a write. Keep this latch for the life of this page.
      reloadFailure(failure) {
        this.historyEpoch += 1
        this.inflight = null
        this.publish({ pending: false, requiresReload: true, failure, blockers: [], moreBlockers: false,
          physicalRevision: undefined, selected: new Map() })
        return { failure }
      }

      reportPhysicalFailure(data) {
        const allowed = ['invalid', 'forbidden', 'session-not-active', 'physical-unavailable', 'stale',
          'physical-refused', 'physical-busy', 'physical-disabled', 'physical-no-handle', 'physical-no-file',
          'physical-not-durable', 'physical-legacy-pending', 'physical-snapshot-mismatch',
          'physical-excise-failed', 'physical-rebuild-failed', 'physical-write-unconfirmed', 'history-written-reopen']
        const failure = allowed.includes(data?.code) ? data.code : 'commit-unknown'
        if (failure === 'stale') return this.staleSelection()
        if (['history-written-reopen', 'physical-write-unconfirmed', 'commit-unknown'].includes(failure)) return this.reloadFailure(failure)
        const details = data?.details
        const groups = {
          snapshot: ['invalid-snapshot', 'invalid-surface', 'unsettled-or-invalid-brackets'],
          target: ['no-targets', 'invalid-target', 'ambiguous-message-id', 'not-deletable', 'already-deleted',
            'nothing-to-delete', 'conflicting-target-address', 'missing-message-id'],
          range: ['range-not-clean'],
          compaction: ['compaction-shadow-rewrite-required'],
          inbox: ['unsupported-inbox-history', 'message-inbox-rewrite-required', 'turn-inbox-rewrite-required'],
          lineage: ['carrier-lineage-rewrite-required', 'replacement-lineage-rewrite-required', 'message-source-lineage-rewrite-required',
            'shadowed-event-lineage-rewrite-required', 'settlement-source-lineage-rewrite-required', 'retained-settlement-lineage',
            'retained-reference-rewrite-required'],
          boundary: ['unproven-turn-boundary', 'unproven-turn-event', 'unproven-turn-control-event', 'unproven-prefix-context',
            'unsupported-turn-outcome', 'unproven-step-boundary', 'unproven-settlement-event'],
        }
        const input = failure === 'physical-refused' && Array.isArray(details?.blockers) ? details.blockers : []
        const blockers = input.slice(0, 8).map((entry) => ({
          group: Object.keys(groups).find((key) => groups[key].includes(entry?.code)) ?? 'unknown',
          seq: Number.isSafeInteger(entry?.seq) && entry.seq >= 0 ? entry.seq : undefined,
          targetIndex: Number.isSafeInteger(entry?.targetIndex) && entry.targetIndex >= 0 ? entry.targetIndex : undefined,
        }))
        if (failure === 'physical-refused' && blockers.length === 0) {
          blockers.push({ group: details?.reason === 'no-targets' ? 'target' : 'unknown' })
        }
        this.publish({ pending: false, failure, blockers, moreBlockers: failure === 'physical-refused' && (details?.moreBlockers === true || input.length > 8) })
        return { failure }
      }

      // 强制刷新一次 state，返回新的 revision（拿不到就返回 undefined）。
      async refreshRevision() {
        this.inflight = null
        this.historyEpoch += 1
        try {
          await this.load(true)
        } catch {
          return undefined
        }
        return typeof this.view.physicalRevision === 'string' ? this.view.physicalRevision : undefined
      }

      targetSurvives(target) {
        const view = this.view
        if (!view || view.surfaceReady !== true) return true
        try {
          if (target.mode === 'suffix') return typeof target.turn === 'number' && view.turnTurns.has(target.turn)
          if (target.mode === 'reply') return typeof target.turn === 'number' && view.replyTurns.has(target.turn)
          if (target.mode === 'turn') {
            if (typeof target.turn === 'number') return view.turnTurns.has(target.turn)
            return typeof target.seq === 'number' && view.turnSeqs.has(target.seq)
          }
          if (typeof target.seq === 'number') return view.surface.has(target.seq)
          return true
        } catch { return true }
      }

      staleSelection() {
        // A stale confirmation must never inherit the next revision. Invalidate
        // older GETs and drop batch marks so the user can select again.
        this.historyEpoch += 1
        this.inflight = null
        this.publish({ pending: false, failure: 'stale', blockers: [], moreBlockers: false, physicalRevision: undefined, selected: new Map() })
        void this.load(true)
        return { failure: 'stale' }
      }

      async physicalDelete(body) {
        if (this.view.requiresReload) return { failure: this.view.failure }
        /* suffix（此轮到后续全删除）走 SK 的路由：它只要 sessionId + turn + promptId，
           服务端自己校验目标还在不在。**不带 revision、也不该被 revision 拦**——
           之前这里一律按 revision 校验，视图稍一刷新就 staleSelection，
           用户看到的就是「会话记录已变化」+ 那个悬空回复怎么点都删不掉。 */
        const suffixRequest = body.mode === 'suffix'
        if (!suffixRequest && (typeof body.revision !== 'string' || body.revision !== this.view.physicalRevision)) {
          /* 2026-12-11（用户：第一次删除就报「会话记录已变化」，很不想看到）：
             旧逻辑只在「revision 缺失 + 刚删过」这一小段窗口里重试，其余一律 stale。
             而第一次点删除时，弹窗带的是**打开会话那一刻**的 revision，中间只要宿主落过
             一个事件（自动刷新 3 秒一轮、或生成刚结束），confirm 就必然不匹配。
             现在改成：任何不匹配都先刷新一次、带着新 revision 重试一次。
             目标仍然由**服务端**重新校验（seq/turn/promptId 必须还在、还必须可删），
             目标真没了会得到明确错误，而不是拿一个含糊的「记录已变化」把用户挡回去。 */
          if (body.__retried !== true) {
            const fresh = await this.refreshRevision()
            if (typeof fresh === 'string' && !this.targetSurvives(body)) return this.staleSelection()
            if (typeof fresh === 'string') return this.physicalDelete({ ...body, revision: fresh, __retried: true })
          }
          return this.staleSelection()
        }
        this.publish({ pending: true, failure: null, blockers: [], moreBlockers: false })
        // `suffix` is the only mode that never addresses events: it names the
        // turn whose start is the cut point, and the host truncates from there.
        const suffix = body.mode === 'suffix'
        try {
          /* 2026-12-11 用户定案：这一轮及之后的删除**完全交给 SK**（/dsh-turns-del/turn），
             DT 不再自己走 /delete-suffix —— 文案、逻辑、图标只留一套。 */
          const res = await fetch(suffix ? TURNS_DEL_TURN_ROUTE : `${ROUTE_PREFIX}/delete-physical`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(suffix
              ? {
                  sessionId: this.sessionId,
                  turn: body.turn,
                  physicalOnly: true,
                  /* SK 的物理截断要求稳定的 promptId：从本地快照的 turnPrompts 取。 */
                  ...(typeof this.view?.turnPrompts?.[body.turn] === 'string'
                    ? { promptId: this.view.turnPrompts[body.turn] }
                    : {}),
                }
              : { ...body, sessionId: this.sessionId }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            /* 宿主此刻没有该会话的写句柄（会话被释放 / 刚做完原地手术 / 只是从侧边栏
               点开了一个冻结视图）时，重开一次会话就能拿回句柄。这里替用户做掉这一下：
               让宿主重新打开该会话 → 重新取 revision → 带着新 revision 重试一次。
               只重试一次，拿不到句柄仍然照旧报错（绝不无限重开）。 */
            if (data?.code === 'physical-no-handle' && body.__revived !== true) {
              try { await resyncHostView(this.sessionId) } catch { /* 下面拿不到 revision 就照旧报错 */ }
              const fresh = await this.refreshRevision()
              if (typeof fresh === 'string') {
                return this.physicalDelete({ ...body, revision: fresh, __revived: true })
              }
            }
            return this.reportPhysicalFailure(data)
          }
          /* 两条路线的回执形状不同：
             - DT 自己的 /delete-physical：{ ok, physical: { ok } }
             - SK 的 /dsh-turns-del/turn：{ ok, value: { physical?: { ok } } }
             suffix 走后者，只要 ok 为真即视为提交成功；物理确认由 SK 侧负责。 */
          if (suffix) {
            if (data?.ok !== true) {
              /* SK 的错误码和 DT 的不是一套：先落一行日志（含原始 code/message），
                 再映射成 DT 认识的失败类型，别再一律显示「未收到可靠的删除结果」。 */
              const err = data?.error ?? {}
              const code = typeof err.code === 'string' ? err.code : ''
              try {
                fetch('/dsh-session-kit/subplugin-report', {
                  method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ key: 'turns-del-failed', ok: false, detail: JSON.stringify({ turn: body.turn, code, message: String(err.message ?? '').slice(0, 400) }), at: Date.now() }),
                }).catch(() => {})
              } catch { /* ignore */ }
              const mapped = code === 'AGENT_BUSY' ? 'physical-busy'
                : code === 'SESSION_NOT_QUIESCENT' ? 'physical-busy'
                : code === 'TURN_COMPACTED' ? 'physical-refused'
                : code === 'TARGET_NOT_FOUND' || code === 'TURN_NOT_CLOSED' ? 'physical-refused'
                : 'physical-refused'
              return this.reportPhysicalFailure({
                code: mapped,
                details: { reason: code || 'turns-del-refused', blockers: [], moreBlockers: false },
              })
            }
          } else if (data?.ok !== true || data.physical?.ok !== true) {
            return this.reloadFailure('commit-unknown')
          }
        } catch {
          return this.reloadFailure('commit-unknown')
        }
        this.historyEpoch += 1
        this.inflight = null
        this.publish({ dialog: null, selecting: false, selected: new Map(),
          physicalRevision: undefined, hidden: new Map(), hiddenVia: new Map(), edits: new Map(),
          surface: new Set(), turnSeqs: new Set(), replyTurns: new Set(), markerTurns: new Set(), ids: {},
          surfaceReady: false, surfaceThrough: -1, loaded: false })
        try {
          await resyncHostView(this.sessionId)
        } catch {
          this.publish({ dialog: body.targets ? { mode: 'batch' } : body })
          return this.reloadFailure('view-reload-failed')
        }
        this.publish({ pending: true })
        // 旧的在飞 GET 会因为 epoch 变化被丢弃，这里先清掉它，确保拿到删除后的新 revision。
        this.inflight = null
        this.historyEpoch += 1
        this.refreshPending = true
        try {
          await this.load(true)
        } finally {
          this.refreshPending = false
        }
        this.publish({ pending: false })
        return { failure: null }
      }

      async performBatch() {
        if (this.view.requiresReload) return { failure: this.view.failure }
        if (this.view.pending || this.view.selected.size === 0) return { failure: null }
        const targets = [...this.view.selected.values()]
        const revision = targets[0].revision
        if (targets.some((target) => target.revision !== revision)) return this.staleSelection()
        return this.physicalDelete({ revision, targets })
      }

      open(target, revision) {
        this.load()
        this.publish({ dialog: { ...target, revision }, failure: this.view.requiresReload ? this.view.failure : null, blockers: [], moreBlockers: false })
      }

      close() {
        if (this.view.pending) return
        this.publish({ dialog: null, failure: this.view.requiresReload ? this.view.failure : null, blockers: [], moreBlockers: false })
      }

      async confirm() {
        if (this.view.failure && !['physical-busy', 'physical-not-durable'].includes(this.view.failure)) return
        const target = this.view.dialog
        if (target?.mode === 'batch') await this.performBatch()
        else await this.perform(target)
      }

      // The entry every action uses. With "ask" on, it opens the confirmation
      // dialog as before. With it off, it deletes straight away - and since a
      // silent failure would have nowhere to surface, a failed attempt opens the
      // dialog carrying its error so the user can retry or cancel.
      async trigger(target, revision) {
        if (target === null || target === undefined || this.view.pending) return
        const asked = getPrefs().ask
        // 第一次点击落在 state 还没回来时，按钮上带的是 undefined。此时不能把空
        // revision 带进确认框（确认时必然 stale），先补齐快照，用「这次点击之前
        // 已经渲染出来的那个 revision」重新核对：
        //  · 已有别的 revision 渲染过 → 点击所属的记录确实变了，仍按契约拒绝；
        //  · 一直没渲染过 → 把刷新到的 revision 作为这次的核对基准。
        // 快照拿不到就保持原样（fail-closed，不借用任何后来的 revision）。
        if (typeof revision !== 'string') {
          if (this.reviving !== true) {
            this.reviving = true
            try {
              const known = this.renderedRevision
              const fresh = await this.refreshRevision()
              if (typeof fresh === 'string') {
                if (typeof known === 'string' && known !== fresh) return this.staleSelection()
                revision = fresh
              }
            } finally {
              this.reviving = false
            }
          } else {
            // 补齐中又点了一次：交给第一次那趟处理，别叠出第二个对话框。
            return
          }
        }
        if (asked) {
          this.open(target, revision)
          return
        }
        const requested = { ...target, revision }
        const result = await this.perform(requested)
        if (result.failure !== null) this.publish({ dialog: requested, pending: false, failure: result.failure })
      }

      async perform(requested) {
        if (!requested || this.view.pending) return { failure: null }
        return this.physicalDelete(requested)
      }

      dispose() {
        this.listeners.clear()
      }
    }

    // --- row targets ----------------------------------------------------------

    // What one Chat view node can be asked to delete, or null when the row has
    // no deletable target (system prompt head, running step, ...).
    function targetFor(node) {
      const data = node.data || {}
      switch (node.kind) {
        case 'user':
        case 'context':
        case 'steering': {
          const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
          return typeof seq === 'number' ? { mode: 'message', seq, label: 'message', ...(typeof data.messageId === 'string' ? { messageId: data.messageId } : {}) } : null
        }
        case 'tool-call': {
          const root = data.root
          const seq = root && typeof root.seq === 'number' ? root.seq : undefined
          return seq === undefined ? null : { mode: 'step', seq, label: 'step' }
        }
        // The process/disclosure row ("已思考", "用时 N 秒") deliberately gets no
        // entry: the same whole-reply delete already lives in the turn tail's
        // official action strip, so a second hover-only icon there would only
        // duplicate the same scope.
        case 'turn-error':
        case 'model-retry':
          return typeof data.turn === 'number' ? { mode: 'reply', turn: data.turn, label: 'reply' } : null
        case 'turn-tail': {
          const closing = data.closing
          if (closing && closing.finalNode && closing.finalNode.messageId !== undefined) return null
          return typeof data.turn === 'number' ? { mode: 'reply', turn: data.turn, label: 'reply' } : null
        }
        case 'assistant-step': {
          const final = data.finalNode
          if (final && final.messageId !== undefined) return null
          return final && typeof final.seq === 'number' ? { mode: 'step', seq: final.seq, label: 'step' } : null
        }
        default:
          return null
      }
    }

    // The second entry: delete the WHOLE turn the row belongs to - the prompt
    // included - as one range replace. Only a human prompt anchors it; an
    // injected context row or a reply row is not the turn's own question.
    function turnTargetFor(node) {
      if (node.kind !== 'user') return null
      const data = node.data || {}
      const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
      return typeof seq === 'number' ? { mode: 'turn', seq, label: 'turn', ...(typeof data.messageId === 'string' ? { messageId: data.messageId } : {}) } : null
    }

    // Stable identity of one selectable target across snapshot refreshes: a
    // message/step addresses a durable seq, a reply/turn a turn number. The key
    // is what the controller keys its selection map by, so a re-read that moves
    // a row's live seq cannot silently keep a stale mark.
    function selectionKey(target) {
      if (!target || typeof target !== 'object') return ''
      if (typeof target.seq === 'number') return target.mode + ':' + String(target.seq)
      if (typeof target.turn === 'number') return target.mode + ':t' + String(target.turn)
      if (typeof target.messageId === 'string') return target.mode + ':m' + target.messageId
      return ''
    }

    function seqsFor(node) {
      const data = node.data || {}
      const out = []
      const push = (value) => {
        if (typeof value === 'number' && !out.includes(value)) out.push(value)
      }
      switch (node.kind) {
        case 'user':
        case 'context':
        case 'steering':
          push(data.seq)
          break
        case 'assistant-step':
          push(node.anchorSeq)
          if (data.finalNode) push(data.finalNode.seq)
          break
        case 'tool-call':
          if (data.root) push(data.root.seq)
          break
        case 'turn-tail':
          push(node.anchorSeq)
          if (data.closing && data.closing.finalNode) push(data.closing.finalNode.seq)
          break
        case 'turn-process':
          // The process disclosure hides with its answer: a step deletion that
          // leaves the answer keeps the row, a reply deletion that removes the
          // answer collapses it.
          push(data.answerAnchorSeq)
          break
        default:
          push(node.anchorSeq)
      }
      return out
    }

    // Process group rows use the composite key `["process", anchorMemberKey,
    // part]` (ui-chat's ProcessState). The second element names the member node
    // the group is anchored to, which is the node the group row must follow.
    function groupAnchorKey(key) {
      if (!key.startsWith('["process"')) return undefined
      try {
        const parsed = JSON.parse(key)
        if (Array.isArray(parsed) && parsed[0] === 'process' && typeof parsed[1] === 'string') return parsed[1]
      } catch {
        // not a composite key
      }
      return undefined
    }

    // Other producers can rewrite a message in place through a replacement
    // (dsh-edit-turn does this for an edited message). The transcript row then
    // stays anchored to the original seq while the model context holds the
    // replacement, so the host exposes `edits: from -> to`. A row is live while
    // any seq of its chain is on the surface, and an action must address the
    // chain head.
    function chainSeqs(seq, edits) {
      const out = [seq]
      const seen = new Set([seq])
      let current = seq
      for (let hop = 0; hop < 64; hop += 1) {
        const next = edits.get(current)
        if (typeof next !== 'number' || seen.has(next)) break
        out.push(next)
        seen.add(next)
        current = next
      }
      return out
    }

    function expandSeqs(seqs, edits) {
      if (edits.size === 0) return seqs
      const out = []
      for (const seq of seqs) {
        for (const value of chainSeqs(seq, edits)) {
          if (!out.includes(value)) out.push(value)
        }
      }
      return out
    }

    function liveTarget(target, edits) {
      if (!target || typeof target.seq !== 'number' || edits.size === 0) return target
      const chain = chainSeqs(target.seq, edits)
      const seq = chain[chain.length - 1]
      return seq === target.seq ? target : { ...target, seq }
    }

    // Index a deletion by the REPLACEMENT it landed, not only by the seq it
    // shadowed. A deleted message leaves a carrier standing in its row, and the
    // transcript row names the live node (the carrier), so a row checked against
    // 'hidden' alone never matches: the deletion succeeds, the model context
    // loses the message, and the row is simply never hidden - an empty bubble
    // left behind. The link is already on every hidden entry ('replacement'), so
    // it is indexed here rather than derived from 'edits': that chain
    // deliberately excludes this plugin's own carriers (they rewrite context,
    // not content) and so cannot bridge the gap.
    function hiddenViaOf(items) {
      const via = new Map()
      for (const item of Array.isArray(items) ? items : []) {
        if (item && typeof item.seq === 'number' && typeof item.replacement === 'number') via.set(item.replacement, item.seq)
      }
      return via
    }

    function isRowHidden(hidden, hiddenVia, seqs) {
      for (const seq of seqs) {
        if (hidden.has(seq)) return true
        if (hiddenVia !== undefined && hiddenVia.has(seq)) return true
      }
      return false
    }

    // --- dom enhancement ------------------------------------------------------

    // Every node this plugin injects carries its own namespace attribute
    // (interop contract I3). Two lookups depend on it: an injection adopts the
    // host an earlier apply left in the row instead of stacking a second button
    // beside it, and a dispose finds its own nodes again. A WeakMap can do
    // neither job on its own - it dies with the module instance while the DOM
    // does not, and a re-apply (HMR, plugin toggle, bundle-group reload) starts
    // with fresh module state over the very same page.
    const HOST_MARK = 'data-dshdt-action-host'
    const TURN_CLASS = 'dshdt-turn'
    const SUFFIX_CLASS = 'dshdt-suffix'
    const THINK_MARK = 'data-dshdt-think-action'
    const HOST_CLASS = 'dshdt-action-host'
    const THINK_CLASS = 'dshdt-think-action'

    let rowActions = new WeakMap()
    let thinkActions = new WeakMap()

    function isThinkHost(host) {
      return host.getAttribute(THINK_MARK) === '1' || host.classList.contains(THINK_CLASS)
    }

    // Our own host inside `scope` (a message row, a reasoning card), when an
    // earlier apply left one behind. The namespace attribute is the lookup the
    // injector must run before building anything; the class is the fallback for
    // a host injected by a build that predates the attribute, so an upgrade
    // adopts that one too instead of stacking a ghost next to it. Only nodes
    // carrying this plugin's own attribute or class can ever match (I3).
    function findOwnedHost(scope, wantThink) {
      for (const host of scope.querySelectorAll('[' + HOST_MARK + '="1"]')) {
        if (isThinkHost(host) === wantThink) return host
      }
      for (const host of scope.querySelectorAll('.' + HOST_CLASS)) {
        if (isThinkHost(host) === wantThink) return host
      }
      return null
    }

    // Reuse `host` - stamping the namespace on a node an older build left, and
    // rebuilding a button it lost - or build the host this injection needs.
    function adoptHost(host, kind) {
      if (host === null) host = document.createElement('span')
      host.className = kind === 'think' ? HOST_CLASS + ' ' + THINK_CLASS : HOST_CLASS
      host.setAttribute(HOST_MARK, '1')
      if (kind === 'think') host.setAttribute(THINK_MARK, '1')
      let button = host.querySelector('button.dshdt-action')
      if (button === null) {
        button = document.createElement('button')
        button.type = 'button'
        button.className = 'dshdt-action dshdt-row-action'
        button.innerHTML = ICON_MARKUP
        host.appendChild(button)
      }
      // The row host carries this plugin's second action as well: delete the
      // whole turn. It rides in the SAME host -
      // the trash action's namespace, its selector and its one-host-per-row
      // contract are untouched - under its own class, and the reasoning host
      // never gets one (a reasoning card owns no turn).
      let turn = null
      if (kind !== 'think') {
        turn = host.querySelector('.' + TURN_CLASS)
        if (turn === null) {
          turn = document.createElement('button')
          turn.type = 'button'
          turn.className = TURN_CLASS + ' dshdt-row-action'
          turn.innerHTML = TURN_ICON_MARKUP
          host.appendChild(turn)
        }
      }
      // The third action rides in the same host under its own class: this turn
      // AND every later one. Its row attribute keeps it hidden wherever the
      // turn delete is not offered, so it can never promise a wider delete the
      // host would refuse.
      let suffix = null
      if (kind !== 'think') {
        suffix = host.querySelector('.' + SUFFIX_CLASS)
        if (suffix === null) {
          suffix = document.createElement('button')
          suffix.type = 'button'
          suffix.className = SUFFIX_CLASS + ' dshdt-row-action'
          suffix.innerHTML = SUFFIX_ICON_MARKUP
          host.appendChild(suffix)
        }
      }
      // The multi-select checkbox rides in the same host (same namespace, same
      // adoption rule); it is only ever VISIBLE while the mode is on.
      let check = null
      if (kind !== 'think') {
        check = host.querySelector('.dshdt-check')
        if (check === null) {
          check = document.createElement('button')
          check.type = 'button'
          check.className = 'dshdt-check dshdt-row-action'
          check.innerHTML = CHECK_ICON_MARKUP
          host.appendChild(check)
        }
      }
      return { host, button, turn, suffix, check }
    }

    // Drop every node this plugin injected. Matched through this plugin's own
    // namespace, never by position: the host's own buttons, a sibling plugin's
    // nodes and the React-rendered overlay are not ours to remove (I3). Nodes
    // React owns are deliberately left alone - removing one behind React's back
    // breaks its own unmount. The style tag stays too: it is deduplicated by its
    // own marker further up, and dropping it here would strip the CSS from an
    // instance that has already re-applied.
    function sweepInjectedNodes() {
      for (const host of document.querySelectorAll('[' + HOST_MARK + '="1"]')) host.remove()
      for (const host of document.querySelectorAll('.' + HOST_CLASS)) host.remove()
      // A toggle parked on a row is not inside any host, so it is swept by name.
      for (const node of document.querySelectorAll('.dshdt-check')) node.remove()
      // These entries now point at detached nodes; the next injection re-adopts
      // from the DOM instead of trusting them.
      rowActions = new WeakMap()
      thinkActions = new WeakMap()
    }

    // Hidden-row attribution (interop contract §4). A row can be hidden by more
    // than one plugin, and each owner records its own claim on the row, so a
    // restore must only ever drop the claim this plugin owns. Clearing inline
    // display while another owner still holds the row would reveal content that
    // plugin deliberately hid (edit-turn / rerun-turn rewriting a row in place).
    const HIDE_OWNERS = [
      ['dshdt', 'data-dshdt-hidden', 'dshdtHidden'],
      ['dshet', 'data-dshet-hidden', 'dshetHidden'],
      ['dsrr', 'data-dsrr-hidden', 'dsrrHidden'],
    ]

    // Does a plugin other than the owner still declare this node hidden?
    function foreignHideOn(row, own) {
      for (const [key, attr, prop] of HIDE_OWNERS) {
        if (key === own) continue
        if (row.dataset && row.dataset[prop] === '1') return true
        if (typeof row.hasAttribute === 'function' && row.hasAttribute(attr)) return true
      }
      return false
    }

    function setRowHidden(row, hide, animate) {
      if (hide) {
        if (row.dataset.dshdtHidden === '1') return
        row.dataset.dshdtHidden = '1'
        if (!animate || typeof requestAnimationFrame !== 'function') {
          row.style.display = 'none'
          return
        }
        const height = row.getBoundingClientRect().height
        row.classList.add('dshdt-collapsing')
        row.style.height = `${height}px`
        row.style.opacity = '1'
        requestAnimationFrame(() => {
          row.style.height = '0px'
          row.style.opacity = '0'
          row.style.marginTop = '0px'
          row.style.marginBottom = '0px'
          row.style.paddingTop = '0px'
          row.style.paddingBottom = '0px'
        })
        window.setTimeout(() => {
          if (row.dataset.dshdtHidden !== '1') return
          row.classList.remove('dshdt-collapsing')
          row.style.display = 'none'
        }, 240)
        return
      }
      if (row.dataset.dshdtHidden !== '1') return
      delete row.dataset.dshdtHidden
      row.classList.remove('dshdt-collapsing')
      // Another component may still hold this row hidden: drop our own claim and
      // our collapse styles, but leave display:none in force until that owner
      // lifts its hide itself. Never reveal a row we do not own.
      row.style.display = foreignHideOn(row, 'dshdt') ? 'none' : ''
      row.style.height = ''
      row.style.opacity = ''
      row.style.marginTop = ''
      row.style.marginBottom = ''
      row.style.paddingTop = ''
      row.style.paddingBottom = ''
    }

    function removeRowAction(row) {
      const entry = rowActions.get(row)
      if (!entry) return
      entry.host.remove()
      // The toggle may be on the row rather than in the host while the mode is
      // on, so the row is swept of direct children that belong to the host.
      for (const node of row.querySelectorAll('.dshdt-check')) {
        if (node.parentElement === row) node.remove()
      }
      rowActions.delete(row)
      delete row.dataset.dshdtSelect
      row.classList.remove('dshdt-select-on', 'dshdt-checked')
    }

    function injectRowAction(row, node, target, turnTarget, view, controller, t, pickTarget) {
      // A row can carry the multi-select badge without carrying a hover action:
      // a turn's answer text has no row-level scope of its own, only a reply
      // scope, and that scope already lives in the reply action strip.
      const badgeOnly = target === null
      const pick = pickTarget === undefined || pickTarget === null ? target : pickTarget
      const label = badgeOnly ? '' : t(`action.tooltip.${target.label}`)
      let entry = rowActions.get(row)
      if (!entry) {
        // Never a second host on a row that already carries one: an earlier
        // apply's node is adopted as it is (no remove + re-insert, contract §5).
        entry = adoptHost(findOwnedHost(row, false), 'row')
        rowActions.set(row, entry)
      }
      const { host, button, turn, suffix, check } = entry
      if (badgeOnly) host.dataset.dshdtBadgeOnly = '1'
      else delete host.dataset.dshdtBadgeOnly
      if (button.getAttribute('aria-label') !== label) {
        button.setAttribute('aria-label', label)
        button.setAttribute('title', label)
      }
      button.onclick = badgeOnly
        ? null
        : (event) => {
            event.preventDefault()
            event.stopPropagation()
            controller.trigger(target, view.physicalRevision)
          }
      // The second action is wired only where a turn target exists (and stays
      // hidden by the row attribute otherwise), so a row can never offer an
      // operation the host would refuse for the wrong reason.
      if (!badgeOnly && turn !== null && turn !== undefined) {
        const turnLabel = t('action.tooltip.turn')
        if (turn.getAttribute('aria-label') !== turnLabel) {
          turn.setAttribute('aria-label', turnLabel)
          turn.setAttribute('title', turnLabel)
        }
        turn.onclick =
          turnTarget === null || turnTarget === undefined
            ? null
            : (event) => {
                event.preventDefault()
                event.stopPropagation()
                controller.trigger(turnTarget, view.physicalRevision)
              }
      }
      // The wider action: this turn and everything after it. Same row, same
      // gates as the turn delete; the turn number is the only address it needs.
      if (!badgeOnly && suffix !== null && suffix !== undefined) {
        const suffixLabel = t('action.tooltip.suffix')
        if (suffix.getAttribute('aria-label') !== suffixLabel) {
          suffix.setAttribute('aria-label', suffixLabel)
          suffix.setAttribute('title', suffixLabel)
        }
        suffix.onclick =
          turnTarget === null || turnTarget === undefined || typeof turnTarget.turn !== 'number'
            ? null
            : (event) => {
                event.preventDefault()
                event.stopPropagation()
                controller.trigger({ mode: 'suffix', turn: turnTarget.turn, label: 'suffix' }, view.physicalRevision)
              }
      }
      // Multi-select: the same host carries the toggle. Outside selection mode
      // it enters the mode AND marks this row, so one click both opens the bar
      // and shows what the next click would do.
      if (check !== null && check !== undefined) {
        const key = selectionKey(pick)
        const selecting = view.selecting === true
        const selected = selecting && key !== '' && view.selected.has(key)
        if (selecting) {
          row.dataset.dshdtSelect = '1'
          row.classList.add('dshdt-select-on')
          // Physically move the node onto the row for the duration of the
          // mode; the same element and handler go back to the host after.
          if (check.parentElement !== row) row.appendChild(check)
        } else {
          delete row.dataset.dshdtSelect
          row.classList.remove('dshdt-select-on')
          if (check.parentElement !== host) host.appendChild(check)
        }
        if (selected) row.classList.add('dshdt-checked')
        else row.classList.remove('dshdt-checked')
        const checkLabel = selected ? t('action.tooltip.selected') : t('action.tooltip.select')
        if (check.getAttribute('aria-label') !== checkLabel) {
          check.setAttribute('aria-label', checkLabel)
          check.setAttribute('title', checkLabel)
        }
        check.setAttribute('aria-pressed', selected ? 'true' : 'false')
        check.onclick = (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!controller.view.selecting) controller.setSelecting(true)
          controller.toggleSelected(key, pick, view.physicalRevision)
        }
      }
      const anchor = node.kind === 'user' || node.kind === 'steering' ? row.querySelector('[class*="_actions"]') : null
      if (anchor) {
        host.classList.remove('dshdt-floating')
        row.classList.remove('dshdt-row')
        if (host.parentElement !== anchor) anchor.appendChild(host)
      } else {
        host.classList.add('dshdt-floating')
        row.classList.add('dshdt-row')
        if (host.parentElement !== row) row.appendChild(host)
      }
    }

    function removeThinkAction(think) {
      const entry = thinkActions.get(think)
      if (!entry) return
      entry.host.remove()
      thinkActions.delete(think)
    }

    // Reasoning rows live inside their assistant message: their action targets
    // the enclosing step, so a multi-step turn can drop one step's reasoning
    // and tool work without touching the other steps.
    function injectThinkAction(think, target, controller, t, revision) {
      const label = t('action.tooltip.step')
      let entry = thinkActions.get(think)
      if (!entry) {
        // A reasoning card lives inside its message row, so the row lookup above
        // must not confuse the two: each kind adopts only its own host.
        entry = adoptHost(findOwnedHost(think, true), 'think')
        thinkActions.set(think, entry)
      }
      const { host, button } = entry
      if (button.getAttribute('aria-label') !== label) {
        button.setAttribute('aria-label', label)
        button.setAttribute('title', label)
      }
      button.onclick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        controller.trigger(target, revision)
      }
      if (host.parentElement !== think) think.appendChild(host)
    }

    // A row may only offer an action while its content still exists in the
    // model context: compaction (or another producer) can remove a turn from
    // the surface while its transcript row stays visible on purpose.
    //
    // The state snapshot describes the session as of `surfaceThrough`. Rows
    // appended after that point (a message just sent in this session, before
    // the snapshot is refreshed) are NOT "missing from the surface" — they were
    // never covered by it — so they must stay actionable. The host still
    // validates every delete.
    function rowDeletable(node, seqs, view) {
      if (!view.surfaceReady) return true
      const data = node.data || {}
      const beyondSnapshot = (seq) => typeof seq === 'number' && typeof view.surfaceThrough === 'number' && seq > view.surfaceThrough
      if (seqs.length > 0 && seqs.every(beyondSnapshot)) return true
      if (node.kind === 'turn-tail' || node.kind === 'turn-process' || node.kind === 'turn-error' || node.kind === 'model-retry') {
        if (typeof data.turn === 'number') return view.replyTurns.has(data.turn)
      }
      return seqs.some((seq) => view.surface.has(seq))
    }

    function slotCoversRow(node) {
      if (node.kind !== 'turn-tail') return false
      const closing = node.data && node.data.closing
      return Boolean(closing && closing.finalNode && closing.finalNode.messageId !== undefined)
    }

    // Node kinds that carry visible conversation content, and the turn-level
    // disclosure rows that must go with them. A failure card ("处理失败"), a
    // process disclosure ("已思考", "用时 N 秒"), a retry notice or a turn tail is
    // drawn from the TURN, not from a surface node, so shadowing the nodes a
    // delete aimed at leaves it behind - a deleted failed turn keeps an orphaned
    // card. A turn is gone once none of its content rows is visible, and its
    // disclosure rows leave with it.
    const CONTENT_KINDS = new Set(['user', 'context', 'steering', 'tool-call', 'assistant-step'])
    const DISCLOSURE_KINDS = new Set(['turn-error', 'model-retry', 'turn-tail', 'turn-process'])

    /** 调试开关：`localStorage['dsh-delete-turn:debug'] = '1'` 时打印跳过原因。 */
    function debugOn() {
      try {
        return typeof localStorage !== 'undefined' && localStorage.getItem('dsh-delete-turn:debug') === '1'
      } catch {
        return false
      }
    }

    const debugSeen = new Set()

    /**
     * 打一条「这行为什么没有删除入口」的诊断；同一个 key 只打一次。
     *
     * @param {string} key - flow key。
     * @param {Element} row - 行元素。
     * @param {string} reason - 原因。
     */
    function debugSkip(key, row, reason) {
      if (!debugOn()) return
      const stamp = key + '|' + reason
      if (debugSeen.has(stamp)) return
      debugSeen.add(stamp)
      try {
        console.info('[dshdt] skip', {
          reason,
          key,
          flowKind: row.getAttribute('data-chat-flow-kind'),
          turn: row.getAttribute('data-chat-turn'),
          text: String(row.innerText ?? '').slice(0, 24),
        })
      } catch {
        // console 不可用就算了。
      }
    }

    const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
    const USERISH_FLOW_KINDS = new Set(['user', 'steering', 'context'])

    /**
     * 从行 key 里恢复一个「用户消息」节点。
     *
     * snapshot 里没有这一行，不代表它不能删：官方的复制按钮就在同一行上。
     * 宿主没有把 seq 写到 DOM 上，但 flow-key 里通常带着消息 id——用 `/state`
     * 下发的 `ids`（id → seq）反查；不能从任意数字片段猜目标。
     *
     * @param {string} key - `data-chat-flow-key`。
     * @param {object} view - 插件状态（含 ids / surface）。
     * @returns {object|null} 合成节点；恢复不出来时为 null。
     */
    function nodeFromKey(key, view) {
      if (typeof key !== 'string' || key === '') return null
      const ids = view !== null && view !== undefined && typeof view.ids === 'object' && view.ids !== null ? view.ids : {}
      for (const match of key.matchAll(UUID_PATTERN)) {
        const seq = ids[match[0]]
        if (typeof seq === 'number') return { kind: 'user', data: { seq }, anchorSeq: seq }
      }
      // Only exact known host key shapes can encode a seq.
      const match = /^(?:\["user",\s*(\d+)\]|user-(\d+))$/.exec(key)
      if (!match) return null
      const seq = Number(match[1] ?? match[2])
      return Number.isSafeInteger(seq) && view.surface?.has(seq) ? { kind: 'user', data: { seq }, anchorSeq: seq } : null
    }

    function applyDom(snapshot, view, controller, t) {
      if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.get !== 'function') return
      const animate = controller.consumeAnimate()
      const rows = document.querySelectorAll('[data-chat-flow-key]')
      let maxSeq = -1

      // Turns that still have a visible content row. Computed from the ledger
      // (not from DOM heights) so it is stable across the pass.
      const contentTurns = new Set()
      // A turn whose reply is gone keeps only its prompt; the "finished in ..."
      // disclosure must not outlive that reply.
      const replyContentTurns = new Set()
      for (const row of rows) {
        const key = row.getAttribute('data-chat-flow-key')
        if (!key) continue
        const node = snapshot.nodes.get(key)
        if (!node || !CONTENT_KINDS.has(node.kind)) continue
        const turn = row.getAttribute('data-chat-turn')
        if (turn === null || turn === '') continue
        if (row.dataset.dshdtHidden === '1' || foreignHideOn(row, 'dshdt')) continue
        const seqs = expandSeqs(seqsFor(node), view.edits)
        if (isRowHidden(view.hidden, view.hiddenVia, seqs)) continue
        contentTurns.add(turn)
        if (node.kind === 'assistant-step' || node.kind === 'tool-call') replyContentTurns.add(turn)
      }

      for (const row of rows) {
        if (!(row instanceof HTMLElement)) continue
        const key = row.getAttribute('data-chat-flow-key')
        if (!key) continue
        // A deletion opens a bookkeeping turn to host its empty carrier; the
        // host still draws a process row for it, so hide the whole turn.
        const turn = row.getAttribute('data-chat-turn')
        if (turn !== null && view.markerTurns.has(Number(turn))) {
          setRowHidden(row, true, animate)
          removeRowAction(row)
          delete row.dataset.dshdtNoTarget
          continue
        }
        let node = snapshot.nodes.get(key)
        if (!node) {
          const flowKind = row.getAttribute('data-chat-flow-kind')
          const userish = flowKind === null || flowKind === '' || USERISH_FLOW_KINDS.has(flowKind)
          if (userish) node = nodeFromKey(key, view)
        }
        if (!node) {
          // 「快照缺节点 + user-ish」曾经被当作排队条目注入撤回按钮——那是
          // 误报工厂：真正的排队/插队条目是宿主画的 pending steering 气泡，
          // 不带 data-chat-flow-key，根本进不了这个按 flow-key 扫描的循环；
          // 能走到这里的行（思考链内部合成行、落盘前后窗口里的行、spliced
          // 历史行）点击 queue-remove 必然 404，按钮只会僵尸化。撤回入口已
          // 移到本函数末尾的气泡扫描（data-pending-steering）。
          debugSkip(key, row, 'no-node')
          // Process group rows carry a composite key ("["process", memberKey,
          // part]") and wrap ordinary member nodes. Hide the group together
          // with its anchor member, so deleting a turn's content leaves no
          // process chip behind.
          const anchorKey = groupAnchorKey(key)
          const anchor = anchorKey === undefined ? undefined : snapshot.nodes.get(anchorKey)
          if (anchor !== undefined) {
            const seqs = expandSeqs(seqsFor(anchor), view.edits)
            setRowHidden(row, isRowHidden(view.hidden, view.hiddenVia, seqs), animate)
          }
          continue
        }
        const seqs = expandSeqs(seqsFor(node), view.edits)
        for (const seq of seqs) if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        // A disclosure row follows its turn: with no visible content row left,
        // it is an orphan and leaves too.
        const orphaned = turn !== null && turn !== '' && (node.kind === 'turn-tail' || node.kind === 'turn-process'
          ? !replyContentTurns.has(turn)
          : DISCLOSURE_KINDS.has(node.kind) && !contentTurns.has(turn))
        const hidden = orphaned || isRowHidden(view.hidden, view.hiddenVia, seqs)
        setRowHidden(row, hidden, animate)
        const target = hidden ? null : liveTarget(targetFor(node), view.edits)
        // A row with no scope of its own (the answer text of a turn) still earns
        // the badge when its turn's reply is deletable: ticking it deletes that
        // answer and keeps the prompt, which is the only scope the row owns.
        const turnNumber = turn === null || turn === '' ? null : Number(turn)
        const replyPick =
          !hidden && turnNumber !== null && Number.isFinite(turnNumber) && view.replyTurns.has(turnNumber)
            ? { mode: 'reply', turn: turnNumber, label: 'reply' }
            : null
        const covered = target !== null || slotCoversRow(node) || replyPick !== null
        const deletable = !hidden && covered && rowDeletable(node, seqs, view)
        // The turn-delete entry rides on the same gates as the delete entry: a
        // row whose content already left the context offers neither.
        const turnTarget =
          deletable && turnTargetFor(node) !== null && view.turnSeqs.has(target.seq) ? liveTarget(turnTargetFor(node), view.edits) : null
        const pickTarget = target !== null ? target : deletable ? replyPick : null
        if (deletable && pickTarget !== null) injectRowAction(row, node, target, turnTarget, view, controller, t, pickTarget)
        else {
          removeRowAction(row)
          debugSkip(key, row, hidden ? 'hidden' : target === null ? 'no-target' : !covered ? 'not-covered' : 'not-deletable')
        }
        if (deletable && target !== null && turnTarget !== null) row.dataset.dshdtTurn = '1'
        else delete row.dataset.dshdtTurn
        /* 2026-12-11 用户定案：user 行那颗「此轮到后续全删除」删掉 ——
           常驻的那颗（SK 的 turns-del 按钮）已经在，这个重复入口用不了了。 */
        delete row.dataset.dshdtSuffix
        if (!hidden && covered && !rowDeletable(node, seqs, view)) row.dataset.dshdtNoTarget = '1'
        else delete row.dataset.dshdtNoTarget
      }
      for (const think of document.querySelectorAll('[data-variant="think"]')) {
        const row = think.closest('[data-chat-flow-key]')
        const node = row ? snapshot.nodes.get(row.getAttribute('data-chat-flow-key')) : undefined
        const final = node && node.kind === 'assistant-step' ? node.data.finalNode : undefined
        const seq = final && typeof final.seq === 'number' ? final.seq : undefined
        if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        const beyondSnapshot = typeof seq === 'number' && view.surfaceReady && seq > view.surfaceThrough
        const allowed = seq !== undefined && !view.hidden.has(seq) && (!view.surfaceReady || view.surface.has(seq) || beyondSnapshot)
        if (!allowed) removeThinkAction(think)
        else injectThinkAction(think, { mode: 'step', seq, label: 'step' }, controller, t, view.physicalRevision)
      }
      // 排队/插队条目：宿主把它们画成 pending steering 气泡——带
      // data-pending-steering、没有 data-chat-flow-key，上面的 flow-key 扫描
      // 碰不到它们（这正是「真正的插队消息没有删除按钮」的原因）。撤回目标
      // 在点击时用 /queue 队列清单按文本匹配；对不上就不注入/自愈移除——
      // 宁可没有按钮，不要僵尸按钮。
      try {
        for (const bubble of document.querySelectorAll('[data-pending-steering]')) {
          if (!(bubble instanceof HTMLElement)) continue
          injectQueueAction(bubble, controller)
        }
      } catch {
        // 气泡扫描失败不拖累主扫描。
      }
      // The state snapshot only covers events up to `surfaceThrough`; once the
      // transcript shows newer ones (a message just sent/streamed in this
      // session), refresh it so the ledger and the gates stay current.
      if (view.surfaceReady && maxSeq > view.surfaceThrough) controller.requestRefresh()
      updateTurnNavigation()
    }

    /**
     * 给宿主的排队/插队气泡（pending steering 气泡）注入撤回入口。
     *
     * 气泡没有 seq，撤回走宿主的队列接口（recallPending，点击时按文本对上
     * inbox 条目），而不是写日志。按钮锚定官方 actions 区（复制按钮并排）。
     *
     * @param {Element} row - 气泡元素（带 data-pending-steering）。
     * @param {object} controller - 控制器。
     */
    function injectQueueAction(row, controller) {
      // 失败自愈的墓碑：点过且确认不是（或已不再是）可撤回条目的气泡，
      // 不再注入第二次——僵尸按钮就是这么来的。
      if (row.dataset.dshdtQueueGone === '1') return
      let host = row.querySelector('.dshdt-queue-host')
      if (host === null) {
        host = document.createElement('span')
        host.className = 'dshdt-action-host dshdt-queue-host'
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'dshdt-action dshdt-queue'
        button.setAttribute('aria-label', '撤回排队消息')
        button.title = '撤回排队消息'
        button.innerHTML = ICON_MARKUP
        if (typeof button.addEventListener === 'function') button.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          void controller.recallPending(row.innerText ?? '').then(
            () => {
              // 撤回成功：宿主会把气泡从输入队列撤下，这里只收掉自己的按钮。
              host.remove()
            },
            () => {
              // 撤回失败 = 这条消息不在队列里（已落盘转正或误报）：标记后
              // 自愈移除，重扫也不再注入——绝不留僵尸按钮。
              row.dataset.dshdtQueueGone = '1'
              host.remove()
            },
          )
        })
        host.appendChild(button)
        const anchor = row.querySelector('[class*="_actions"]')
        ;(anchor instanceof HTMLElement ? anchor : row).appendChild(host)
      }
    }

    /** The turn a rail mark addresses: its label carries the real turn number. */
    function turnOfRailMark(mark) {
      const label = mark.getAttribute('aria-label') || mark.getAttribute('title') || ''
      const match = /(\d+)/.exec(label)
      return match === null ? null : Number(match[1])
    }

    /**
     * Every turn with a row in the DOM, mapped to whether any row is visible. A
     * turn with no row at all is absent: not empty, just not loaded.
     */
    function turnRowVisibility() {
      const seen = new Map()
      for (const row of document.querySelectorAll('[data-chat-flow-key][data-chat-turn]')) {
        const turn = Number(row.getAttribute('data-chat-turn'))
        if (!Number.isInteger(turn)) continue
        const hidden =
          row.dataset.dshdtHidden === '1' ||
          foreignHideOn(row, 'dshdt') ||
          (row.style !== undefined && row.style !== null && row.style.display === 'none') ||
          (typeof row.getBoundingClientRect === 'function' && row.getBoundingClientRect().height === 0)
        if (seen.get(turn) !== true) seen.set(turn, hidden !== true)
      }
      return seen
    }

    /**
     * The official rail keeps one mark per turn of the session, including the
     * turns whose rows are gone, so deleting a turn left a mark pointing at
     * nothing and an empty slot. Drop the marks of turns with no visible row and
     * re-space the rest inside the host's own ladder, centred; a turn that is
     * merely not loaded keeps its mark. The container keeps the host's height:
     * that height is what the host's virtualisation measures, so shrinking it
     * unmounts the marks past the new window.
     */
    function updateTurnNavigation() {
      const rows = turnRowVisibility()
      const hiddenTurns = []
      for (const [turn, visible] of rows) if (visible !== true) hiddenTurns.push(turn)
      for (const nav of document.querySelectorAll('nav')) {
        const marks = [...nav.querySelectorAll('button[data-index]')]
        if (marks.length === 0) continue
        const container = marks[0].parentElement
        if (container === null || container === undefined) continue
        const observed = Math.round((Number.parseFloat(container.style.height) - 2) / 10)
        const total = Math.max(Number.isFinite(observed) && observed > 0 ? observed : 0, marks.length)
        const kept = total - hiddenTurns.filter((turn) => turn <= total).length
        const offset = kept > 0 && kept < total ? Math.floor((total - kept) / 2) : 0
        for (const mark of marks) {
          const turn = turnOfRailMark(mark)
          if (turn === null) continue
          if (hiddenTurns.includes(turn)) {
            mark.dataset.dshdtHidden = '1'
            continue
          }
          delete mark.dataset.dshdtHidden
          const before = hiddenTurns.filter((hidden) => hidden < turn).length
          mark.style.transform = `translate3d(0px, ${(turn - 1 - before + offset) * 10 + 1}px, 0px)`
        }
      }
    }

    // --- react entries --------------------------------------------------------

    function AssistantAction({ messageId, useChat, useDeletion, controller, t }) {
      const view = useDeletion((state) => state)
      /* 2026-12-11（用户点名）：AI 回复后面本来有**两个**垃圾桶 ——
         「删除这条回复」和「删除这条回复及之后的所有轮」。这里补回第二个。
         回复行只有 messageId，轮号从 chat 快照的节点上取（node.data.turn），
         再用服务端下发的 turnTurns 判定这个轮能不能删。 */
      const snapshot = typeof useChat === 'function' ? useChat((state) => state) : undefined
      let turn
      try {
        const nodes = snapshot?.nodes
        if (nodes && typeof nodes.values === 'function') {
          for (const node of nodes.values()) {
            const data = node && node.data ? node.data : null
            if (data === null) continue
            /* 消息 id 可能落在三处：节点自己的 messageId、最终消息 finalNode.messageId、
               轮尾 closing.finalNode.messageId —— 三处都认，轮号取该节点的 data.turn。 */
            const final = data.finalNode
            const closing = data.closing
            const ids = [data.messageId, final && final.messageId, closing && closing.finalNode && closing.finalNode.messageId]
            if (ids.includes(messageId) && Number.isSafeInteger(data.turn)) {
              turn = data.turn
              break
            }
          }
        }
      } catch { /* 快照结构不认识就不出第二个按钮 */ }
      const turnTurns = view.turnTurns
      const canSuffix = Number.isSafeInteger(turn) && turnTurns !== undefined && typeof turnTurns.has === 'function' && turnTurns.has(turn)
      const replyLabel = t('action.tooltip.reply')
      const suffixLabel = t('action.tooltip.suffix')
      const buttons = [
        canSuffix
          ? jsx('button', {
              key: 'suffix',
              type: 'button',
              /* 与 user 行那颗完全同一套外观：同一个 class、同一个图标。
                 dshdt-suffix 默认 display:none（靠行属性开启），slot 里没有那行属性，
                 所以补一个 -slot 变体强制可见。 */
              /* 与「删除这条回复」同一颗垃圾桶图标（ICON_PATHS / TrashIcon）；
                 SUFFIX_ICON_MARKUP 是「箭头落基线」，看着像下载，用户点名不要。 */
              className: 'dshdt-suffix dshdt-suffix-slot dshdt-row-action',
              /* 几何全部内联：slot 里这颗按钮不受行内 .dshdt-row-action 那套约束，
                 宿主操作条的按钮样式会把它拉成另一个尺寸（用户 2026-12-11 点名大小不一样）。
                 这里按 .dshdt-suffix 的原值逐项写死，保证和 user 行那颗一模一样。 */
              /* 与 user 行那颗**常驻**大垃圾桶（SK 的 turns-del 按钮）同一套几何与图标：
                 28×28、padding 6、圆角 28、透明底、IconTrashOutlineRegular。 */
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 28,
                height: 28,
                padding: 6,
                border: 'none',
                borderRadius: 28,
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary)',
                cursor: view.pending ? 'default' : 'pointer',
                opacity: view.pending ? 0.4 : 1,
              },
              'aria-label': suffixLabel,
              title: suffixLabel,
              disabled: view.pending,
              onClick: () => controller.trigger({ mode: 'suffix', turn, label: 'suffix' }, view.physicalRevision),
              children: primitives.IconTrashOutlineRegular
                ? jsx(primitives.IconTrashOutlineRegular, {})
                : jsx(TrashIcon, {}),
            }, 'suffix')
          : null,
        jsx('button', {
          key: 'reply',
          type: 'button',
          className: 'dshdt-action',
          'aria-label': replyLabel,
          title: replyLabel,
          disabled: view.pending,
          onClick: () => controller.trigger({ mode: 'reply', messageId }, view.physicalRevision),
          children: jsx(TrashIcon, {}),
        }, 'reply'),
      ].filter(Boolean)
      return jsx(Fragment, { children: buttons })
    }

    // The multi-select bar. Fixed placement keeps it out of the slot's layout:
    // `conversation.input.overlay` is drawn over the composer, so an in-flow bar
    // would push the input area around (and re-measure it) on every toggle.
    // Multi-select is a MODE: entering it has to be possible without hovering a
    // row first, so the entry lives in the Session header - always visible,
    // next to the other Session utilities. The per-row toggles only appear once
    // the mode is on (their rows carry `data-dshdt-select` then).
    function SelectToggle({ useDeletion, controller, t }) {
      const view = useDeletion((state) => state)
      const selecting = view.selecting === true
      const label = selecting ? t('select.cancel') : t('action.tooltip.select')
      return jsx('button', {
        type: 'button',
        className: selecting ? 'dshdt-header-select dshdt-header-select-on' : 'dshdt-header-select',
        'aria-label': label,
        'aria-pressed': selecting ? 'true' : 'false',
        title: label,
        disabled: view.pending,
        onClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          controller.setSelecting(!selecting)
        },
        children: jsx(CheckIcon, {}),
      })
    }

    function SelectionBar({ view, controller, t }) {
      if (view.selecting !== true) return null
      const count = view.selected.size
      return jsxs('div', {
        className: 'dshdt-selectbar',
        role: 'toolbar',
        children: [
          jsx('span', {
            className: 'dshdt-selectbar-count',
            children: `${t('select.count')} ${count}${t('select.unit')}`,
          }),
          jsx(primitives.Button, {
            variant: 'ghost',
            size: 'sm',
            disabled: view.pending,
            onClick: () => controller.setSelecting(false),
            children: t('select.cancel'),
          }),
          jsx(primitives.Button, {
            variant: 'primary',
            size: 'sm',
            className: 'dshdt-danger',
            disabled: view.pending || count === 0,
            onClick: () => controller.requestBatch(),
            children: view.pending ? t('dialog.pending') : t('select.delete'),
          }),
        ],
      })
    }

    function ConfirmDialog({ view, controller, t }) {
      const target = view.dialog
      const mode = target && typeof target.mode === 'string' ? target.mode : 'message'
      const failure = view.failure
      const cannotRetry = failure !== null && !['physical-busy', 'physical-not-durable'].includes(failure)
      const closeLabel = t(cannotRetry ? 'dialog.close' : 'dialog.cancel')
      const confirmLabel = mode === 'message' || mode === 'turn' || mode === 'suffix' ? `dialog.confirm.${mode}` : 'dialog.confirm'
      return jsx(primitives.Modal, {
        open: target !== null,
        title: t(`dialog.title.${mode}`),
        closeLabel,
        onClose: () => controller.close(),
        footer: jsxs(Fragment, {
          children: [
            jsx(primitives.Button, {
              variant: 'ghost',
              size: 'md',
              disabled: view.pending,
              onClick: () => controller.close(),
              children: closeLabel,
            }),
            cannotRetry ? null : jsx(primitives.Button, {
              variant: 'primary',
              size: 'md',
              className: 'dshdt-danger',
              disabled: view.pending,
              onClick: () => controller.confirm(),
              children: t(view.pending ? 'dialog.pending' : failure ? 'dialog.retry' : confirmLabel),
            }),
          ],
        }),
        children: jsxs(Fragment, {
          children: [
            jsx('p', { className: 'dshdt-dialog-text', children: t(`dialog.desc.${mode}`) }),
            jsx('p', { className: 'dshdt-dialog-note', children: t('dialog.note') }),
            !failure && view.busy ? jsx('p', { className: 'dshdt-dialog-warn', children: t('dialog.busyWarning') }) : null,
            failure === null ? null : jsx('p', { className: 'dshdt-dialog-error', role: 'status', children: t(`error.${failure}`) }),
            view.blockers.length > 0 ? jsx('ul', { className: 'dshdt-dialog-note', children: view.blockers.map((blocker, index) => {
              const coordinates = [
                Number.isSafeInteger(blocker.targetIndex) && blocker.targetIndex < Number.MAX_SAFE_INTEGER ? `${t('diagnostic.target')} ${blocker.targetIndex + 1}` : '',
                Number.isSafeInteger(blocker.seq) ? `${t('diagnostic.seq')} ${blocker.seq}` : '',
              ].filter(Boolean).join(' · ')
              return jsx('li', { children: t(`blocker.${blocker.group}`) + (coordinates ? ` (${coordinates})` : '') }, index)
            }) }) : null,
            view.moreBlockers ? jsx('p', { className: 'dshdt-dialog-note', children: t('diagnostic.more') }) : null,
            view.requiresReload ? jsx('p', { className: 'dshdt-dialog-note', children: t('diagnostic.reload') }) : null,
          ],
        }),
      })
    }

    // The plugin page entry (the component row's "configure" arrow, slot
    // `plugins.bundle.config`, key `<bundle>`). It renders the bundle page's
    // one-liner for the manager's summary slot and the toggle card for the page.
    function AskBeforeDeleteOption({ view, t }) {
      const tr = typeof t === 'function' ? t : (key) => key
      const [ask, setAsk] = react.useState(getPrefs().ask)
      react.useEffect(() => subscribePrefs(() => setAsk(getPrefs().ask)), [])
      if (view === 'summary') return tr(ask ? 'config.summary.ask' : 'config.summary.auto')
      return jsxs('div', {
        className: 'dshdt-config',
        children: [
          jsx(primitives.Checkbox, {
            checked: ask,
            label: tr('config.ask'),
            onChange: (checked) => setAskBeforeDelete(checked),
          }),
          jsx('p', { className: 'dshdt-config-hint', children: tr(ask ? 'config.hint.ask' : 'config.hint.auto') }),
        ],
      })
    }

    function OverlayEntry({ useChat, useDeletion, controller, t }) {
      const snapshot = typeof useChat === 'function' ? useChat((state) => state) : undefined
      const view = useDeletion((state) => state)

      react.useEffect(() => {
        controller.load()
      }, [controller])

      react.useEffect(() => {
        if (snapshot === undefined) return undefined
        let scheduled = false
        let disposed = false
        const run = () => {
          scheduled = false
          if (disposed) return
          applyDom(snapshot, view, controller, t)
        }
        run()
        const observer = new MutationObserver(() => {
          if (scheduled) return
          scheduled = true
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
          else window.setTimeout(run, 16)
        })
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          disposed = true
          observer.disconnect()
        }
      }, [snapshot, view, controller, t])

      return jsxs(Fragment, {
        // The slot root carries this plugin's namespace as well (I3). It is
        // React's node: the dispose sweep must not touch it.
        children: [
          jsx('span', { hidden: true, 'data-dshdt-overlay': '1' }),
          jsx(SelectionBar, { view, controller, t }),
          jsx(ConfirmDialog, { view, controller, t }),
        ],
      })
    }

    // --- plugin ---------------------------------------------------------------

    function apply(ctx) {
      clientSessions = { binding: (sessionId) => ctx.get('sessions')?.binding?.(sessionId) }
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-delete-turn: dictionaries')

      const controllers = new Map()
      const controllerFor = (sessionId) => {
        let controller = controllers.get(sessionId)
        if (controller === undefined) {
          controller = new DeletionController(sessionId)
          controllers.set(sessionId, controller)
        }
        return controller
      }
      ctx.effect(
        () => () => {
          for (const controller of controllers.values()) controller.dispose()
          controllers.clear()
        },
        'dsh-delete-turn: per-session controllers',
      )

      // A re-apply runs over the page the previous apply already decorated. The
      // old nodes are still in the rows and the new module instance cannot see
      // them through its WeakMaps, so without this sweep every apply stacks one
      // more button per row. Only nodes carrying this plugin's own namespace are
      // removed (contract I3).
      ctx.effect(
        () => () => {
          sweepInjectedNodes()
        },
        'dsh-delete-turn: injected nodes',
      )

      ctx.slots.inject('conversation.chat.assistant-actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.assistant-actions',
            id: 'delete-turn',
            order: 40,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          AssistantAction,
        ),
      )

      // The always-visible door into multi-select, beside the Session utilities.
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'delete-turn',
            order: 10,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          SelectToggle,
        ),
      )


      ctx.slots.inject('conversation.input.overlay', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.overlay',
            id: 'delete-turn',
            order: 8,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          OverlayEntry,
        ),
      )


      // 同一张卡也挂在包自己的页面上（`#/panel/plugins/dsh-delete-turn`），
      // 而不是只藏在 `…/dsh-delete-turn/dsh-delete-turn` 那一层。
      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.bundle.config',
            key: 'dsh-delete-turn',
            locale: NS,
          },
          AskBeforeDeleteOption,
        ),
      )
    }

    exports.apply = apply
    // The settings card, exported so a composing bundle (dsh-as-aistudio) can
    // render THE SAME component on its own page instead of re-implementing it:
    // one source of truth for 删除 settings.
    exports.ConfigCard = AskBeforeDeleteOption
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})
