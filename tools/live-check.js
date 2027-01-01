// Runsheet live security check. Read-only: it creates, changes and emails nothing.
// Paste into the browser console (F12 > Console) on your deployed Runsheet site.
(async () => {
  const sb = window.supabase.createClient(
    'https://pketegrmjmzbfokrgdgi.supabase.co',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBrZXRlZ3Jtam16YmZva3JnZGdpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE2NTczMzEsImV4cCI6MjEwNzIzMzMzMX0.2-fZX6p4Ki6h0EoPHN4nRK9BHvwtU1SJ_O8h2Q7tMt8',
    { auth: { persistSession: false, autoRefreshToken: false, storageKey: 'runsheet-check' } }
  );
  const rows = [];
  const add = (check, pass, detail) => rows.push({ check, result: pass ? 'PASS' : 'FAIL', detail });

  // 1. Signed-out visitors must not be able to read any table.
  for (const t of ['events', 'teams', 'participants', 'judges', 'scores', 'judge_teams']) {
    const r = await sb.from(t).select('*').limit(5);
    const n = (r.data || []).length;
    add('anonymous read of ' + t, n === 0, r.error ? 'blocked: ' + r.error.message : n + ' rows visible');
  }
  // 2. Public lookups with made-up links must return nothing.
  for (const [fn, args] of [
    ['get_public_event', { p_slug: 'does-not-exist-123' }],
    ['get_pass', { p_token: '00000000-0000-4000-8000-000000000000' }],
    ['judge_get', { p_token: '00000000-0000-4000-8000-000000000000' }],
    ['get_team_results', { p_token: '00000000-0000-4000-8000-000000000000' }],
  ]) {
    const r = await sb.rpc(fn, args);
    add(fn + ' with a fake link', !r.data, r.error ? 'error: ' + r.error.message : 'returned ' + JSON.stringify(r.data));
  }
  // 3. Signed-out visitors must not be able to trigger organizer emails (Brevo).
  //    Uses a made-up event id, so even a broken check cannot email real people.
  for (const [fn, body] of [
    ['send-pass', { event_id: '00000000-0000-4000-8000-000000000000' }],
    ['send-reminders', { event_id: '00000000-0000-4000-8000-000000000000', mode: 'test' }],
  ]) {
    const r = await sb.functions.invoke(fn, { body });
    const d = r.data || {};
    add(fn + ' while signed out', !d.sent, r.error ? 'rejected: ' + (r.error.context && r.error.context.status || r.error.message) : JSON.stringify(d));
  }
  console.table(rows);
  const fails = rows.filter(r => r.result === 'FAIL').length;
  console.log(fails ? fails + ' check(s) FAILED. Copy this table and send it to Kiro.' : 'All checks passed.');
})();
