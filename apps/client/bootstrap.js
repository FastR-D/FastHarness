(async () => {
  const token = new URLSearchParams(location.hash.slice(1)).get('token')
  history.replaceState(null, '', location.pathname + location.search)
  if (token) await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
  const script = document.createElement('script'); script.type = 'module'; script.src = '/app.js'; document.body.append(script)
})()
