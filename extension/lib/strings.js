'use strict'
const zh = {
  needsFolder: '先打开一个文件夹', needsFolderHint: '在 VS Code 里打开并信任一个文件夹，Podlane 会直接进入它。普通文件夹和 Git 项目都可以。', openFolder: '打开文件夹',
  signIn: '登录', signInWith: '选择要登录的 Agent', signInHint: '在终端和浏览器里完成登录后，点 Podlane 面板标题栏的“重新加载”。',
  starting: '正在启动 Podlane…', startingHint: '首次启动需要十几秒。', failed: 'Podlane 没有启动成功', retry: '重试', log: '查看日志', stoppedTitle: 'Podlane 已停止', start: '启动 Podlane',
  before: '改动前', now: '现在', all: '全部更改', none: '还没有更改', working: '工作中', changes: 'Podlane 更改', statusTip: 'Podlane 的 Agent 改动了 {0} 个文件，点击查看全部',
  e_busy: 'Agent 还在这里工作，等它完成后再操作。', e_start_failed: 'Podlane 没有启动成功：{0}', e_offline: 'Podlane 没有在运行。',
  q_undo: '把 {0} 个文件恢复到 Agent 改动之前？之后对它们的修改（包括你自己的）都会丢失。', q_undo_one: '把 {0} 恢复到 Agent 改动之前？之后对它的修改（包括你自己的）都会丢失。', q_undo_unknown: '没有记录到 Agent 改过 {0}，这可能是你自己的改动。仍要把它恢复到 Podlane 开始跟踪时的样子吗？如果是之后新建的文件，会被删除。', noUndo: '没有可撤销的 Agent 改动。', undo: '撤销',
  q_stop: '停止 Podlane？正在运行的 Agent 和终端都会结束。', stop: '停止', followOn: '实时跟随：开', followOff: '实时跟随：关',
  editing: '{0} 正在改 {1}', editingHere: '{0} 正在改', marksOn: '代码内标注：开', marksOff: '代码内标注：关',
  was: '原：{1}', wasMany: '原 {0} 行：{1}', deleted: '已删除 {0} 行：{1}', beforeEdit: '改动前的代码', deletedTitle: '已删除 {0} 行', fullDiff: '查看完整对比',
  simpleOn: 'Podlane 精简界面：开。文件、搜索和 Git 交给 VS Code。', simpleOff: 'Podlane 精简界面：关。显示 Podlane 的全部功能。',
  accept: '接受', acceptAll: '全部接受（{0} 处）', undoAll: '全部撤销（{0} 处）', e_moved: '这处改动刚刚变了，请看一下新的内容再操作。', e_unsaved: '{0} 有未保存的修改，请先保存再撤销。'
}
const en = {
  needsFolder: 'Open a folder first', needsFolderHint: 'Open and trust a folder in VS Code, and Podlane goes straight to it. It can be a Git project or any other folder.', openFolder: 'Open Folder',
  signIn: 'Sign in', signInWith: 'Agent to sign in to', signInHint: 'Finish in the terminal and your browser, then click Reload in the Podlane panel title.',
  starting: 'Starting Podlane…', startingHint: 'The first start takes a little longer.', failed: 'Podlane did not start', retry: 'Try again', log: 'Show log', stoppedTitle: 'Podlane is stopped', start: 'Start Podlane',
  before: 'before', now: 'now', all: 'All changes', none: 'No changes yet', working: 'working', changes: 'Podlane changes', statusTip: 'Podlane\'s agents changed {0} files. Click to see them all',
  e_busy: 'An agent is still working here. Try again when it is done.', e_start_failed: 'Podlane did not start: {0}', e_offline: 'Podlane is not running.',
  q_undo: 'Put {0} files back as they were before the agent\'s changes? Later edits to them, yours included, are lost.', q_undo_one: 'Put {0} back as it was before the agent\'s changes? Later edits to it, yours included, are lost.', q_undo_unknown: 'No agent is known to have changed {0}, so this may be your own work. Put it back as it was when Podlane started tracking anyway? A file created since is deleted.', noUndo: 'There are no agent changes to undo.', undo: 'Undo',
  q_stop: 'Stop Podlane? Running agents and terminals end.', stop: 'Stop', followOn: 'Live follow: on', followOff: 'Live follow: off',
  editing: '{0} is editing {1}', editingHere: '{0} is editing', marksOn: 'Marks in code: on', marksOff: 'Marks in code: off',
  was: 'was: {1}', wasMany: 'was {0} lines: {1}', deleted: '{0} deleted: {1}', beforeEdit: 'Code before the change', deletedTitle: 'Deleted lines: {0}', fullDiff: 'Open full diff',
  simpleOn: 'Simple Podlane view: on. Files, search and Git are left to VS Code.', simpleOff: 'Simple Podlane view: off. Everything in Podlane is shown.',
  accept: 'Accept', acceptAll: 'Accept all {0}', undoAll: 'Undo all {0}', e_moved: 'This change has just moved on. Look at it again first.', e_unsaved: '{0} has unsaved edits. Save it before undoing.'
}
exports.stringsFor = (language) => (/^zh/i.test(language || '') ? zh : en)
exports.format = (text, ...values) => text.replace(/\{(\d)\}/g, (_, i) => String(values[i]))
