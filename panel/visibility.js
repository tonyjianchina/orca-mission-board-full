// Orca keeps the sidebar frame alive when hidden. Intersection also catches
// a collapsed iframe while the surrounding window is still visible.
export function observeVisibility(request,onShow,onHide=()=>{}) {
  let intersecting = true
  let shown
  let heartbeat
  const report = () => request('visibility',shown).catch(()=>{})
  function update() {
    const next = !document.hidden && intersecting
    if (shown===next) return
    const resumed = shown===false && next
    shown = next
    clearInterval(heartbeat)
    if (shown) heartbeat = setInterval(report,5000)
    else onHide()
    void report()
    if (resumed) onShow()
  }
  if (window.IntersectionObserver) {
    const observer = new window.IntersectionObserver(entries=>{
      intersecting = entries.at(-1).isIntersecting
      update()
    })
    observer.observe(document.documentElement)
  }
  document.addEventListener('visibilitychange',update)
  window.addEventListener('pagehide',()=>{
    shown = false
    onHide()
    clearInterval(heartbeat)
    void report()
  })
  window.addEventListener('pageshow',update)
  update()
  return ()=>shown
}
