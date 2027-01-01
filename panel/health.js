// The panel and the worker both check the task's host. Directory and sync
// failures without a host still affect the whole snapshot.
export function taskDataIssue(board,host) {
  if (!host) return 'host'
  if (board.problems.some(p=>!p.relationsOnly && !p.host)) return 'refresh'
  if (board.problems.some(p=>!p.relationsOnly && p.host===host)) return 'host'
  if (!(Date.now()-board.at<=90000)) return 'expired'
  return null
}

export function taskDataReady(board,host) {
  return !taskDataIssue(board,host)
}
