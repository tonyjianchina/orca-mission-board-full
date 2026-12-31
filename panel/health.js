// The panel and the worker both check the task's host. Directory and sync
// failures without a host still affect the whole snapshot.
export function taskDataReady(board, host) {
  return !!host && Date.now()-board.at<=90000 &&
    !board.problems.some(problem=>!problem.relationsOnly && (!problem.host || problem.host===host))
}
