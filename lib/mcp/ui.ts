/**
 * MCP Apps (extension io.modelcontextprotocol/ui): one small HTML app that
 * renders Modaafa tool results as cards inside Claude or ChatGPT. Tools that
 * have a card advertise _meta.ui.resourceUri; their results carry
 * structuredContent { view, data }. Hosts without MCP Apps ignore both and
 * still get the JSON text.
 *
 * The app talks to the host with JSON-RPC over postMessage: ui/initialize,
 * then tool results arrive as ui/notifications/tool-result. Buttons call our
 * own tools through tools/call (the click is the user's approval) or send a
 * chat message with ui/message. No network access, no external fonts.
 */

export const UI_RESOURCE_URI = 'ui://modaafa/card.html';
export const UI_MIME_TYPE = 'text/html;profile=mcp-app';

/** Tool name → card view. */
export const TOOL_VIEWS: Record<string, string> = {
  get_latest_audit: 'audit',
  run_audit: 'audit_run',
  plan_campaign: 'campaign',
  accounts_overview: 'accounts',
  get_keyword_ideas: 'keywords',
  weekly_report: 'week',
  list_changes: 'changes',
  get_campaign_performance: 'performance',
};

export function uiMetaFor(toolName: string) {
  return TOOL_VIEWS[toolName] ? { ui: { resourceUri: UI_RESOURCE_URI } } : undefined;
}

export function structuredFor(toolName: string, payload: unknown) {
  const view = TOOL_VIEWS[toolName];
  if (!view || !payload || typeof payload !== 'object') return undefined;
  return { view, data: payload as Record<string, unknown> };
}

export const UI_RESOURCE = {
  uri: UI_RESOURCE_URI,
  name: 'بطاقات مُضاعِف',
  description: 'Cards for audits, new campaigns, keyword research, accounts and weekly reports.',
  mimeType: UI_MIME_TYPE,
};

export function uiResourceContents() {
  return {
    contents: [
      {
        uri: UI_RESOURCE_URI,
        mimeType: UI_MIME_TYPE,
        text: CARD_HTML,
        _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } },
      },
    ],
  };
}

const CARD_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>مُضاعِف</title>
<style>
  :root{--bg:#F4F2EC;--card:#FBFAF6;--ink:#0E1426;--sub:#586174;--line:#D3D6DE;--signal:#FBBC04;--good:#1D5E43;--bad:#A32727;--warn:#7A4A05;--soft-bad:#F6E3E3;--soft-good:#E1EFE8;--soft-warn:#FBF0CF}
  html.dark{--bg:#0E1426;--card:#151C31;--ink:#F4F2EC;--sub:#A3A9B8;--line:#2D3550;--good:#6FD0A2;--bad:#F08A8A;--warn:#F2C45A;--soft-bad:#3A1E26;--soft-good:#173328;--soft-warn:#3A3117}
  *{box-sizing:border-box}
  body{margin:0;background:transparent;color:var(--ink);font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",Tahoma,"Geeza Pro",Arial,sans-serif}
  .wrap{padding:14px 16px 16px;background:var(--card);border-radius:14px}
  .brand{display:flex;align-items:center;gap:8px;color:var(--sub);font-size:12px;margin-bottom:8px}
  .lamp{width:8px;height:8px;border-radius:2px;background:var(--signal)}
  h1{font-size:18px;margin:0 0 2px;font-weight:700}
  .muted{color:var(--sub);font-size:12.5px}
  .big{font-size:34px;font-weight:800;letter-spacing:-.5px;line-height:1.1}
  .row{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}
  .stat{flex:1 1 110px;border:1px solid var(--line);border-radius:10px;padding:8px 10px}
  .stat b{display:block;font-size:17px}
  .up{color:var(--good)} .down{color:var(--bad)}
  table{width:100%;border-collapse:collapse;font-size:13px;margin-top:6px}
  th{color:var(--sub);font-weight:600;text-align:right;padding:6px 4px;border-bottom:1px solid var(--line);white-space:nowrap}
  td{padding:7px 4px;border-bottom:1px solid var(--line);vertical-align:top}
  td.n,th.n{text-align:left;direction:ltr;white-space:nowrap}
  .pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11.5px;margin:2px 0 2px 4px}
  .pill.bad{background:var(--soft-bad);color:var(--bad)} .pill.warn{background:var(--soft-warn);color:var(--warn)} .pill.good{background:var(--soft-good);color:var(--good)}
  .item{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0}
  .item h3{margin:0;font-size:14px}
  .ad{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0;background:var(--bg)}
  .ad .url{color:var(--good);font-size:12px;direction:ltr;text-align:right}
  .ad .hl{color:#1a4fd6;font-size:15px;font-weight:600}
  html.dark .ad .hl{color:#8fb0ff}
  .btns{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
  button{font:inherit;border-radius:9px;padding:7px 14px;cursor:pointer;border:1px solid var(--ink);background:var(--ink);color:var(--bg)}
  button.ghost{background:transparent;color:var(--ink);border-color:var(--line)}
  button:disabled{opacity:.5;cursor:default}
  .note{font-size:12px;color:var(--sub);margin-top:10px}
  .bar{height:6px;border-radius:9px;background:var(--line);overflow:hidden;margin-top:4px}
  .bar i{display:block;height:100%;background:var(--ink)}
  .spark{display:inline-flex;gap:1px;align-items:flex-end;height:16px;vertical-align:middle}
  .spark i{width:3px;background:var(--sub);border-radius:1px}
  .empty{color:var(--sub);padding:8px 0}
</style>
</head>
<body>
<div class="wrap" id="root"><div class="brand"><span class="lamp"></span>مُضاعِف</div><div class="empty">جاري التحميل…</div></div>
<script>
(function(){
  var nextId = 1, pending = {}, root = document.getElementById('root');
  function send(msg){ window.parent.postMessage(msg, '*'); }
  function rpc(method, params){ var id = nextId++; send({jsonrpc:'2.0', id:id, method:method, params:params||{}}); return new Promise(function(res, rej){ pending[id] = {res:res, rej:rej}; setTimeout(function(){ if(pending[id]){ delete pending[id]; rej(new Error('timeout')); } }, 120000); }); }
  function notify(method, params){ send({jsonrpc:'2.0', method:method, params:params||{}}); }
  function esc(v){ return String(v == null ? '' : v).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function num(v, d){ if (v == null || v === '' || isNaN(Number(v))) return '—'; return Number(v).toLocaleString('en-US', {maximumFractionDigits: d == null ? 0 : d}); }
  function money(v, cur){ if (v == null || isNaN(Number(v))) return '—'; return num(v, 2) + ' ' + esc(cur || 'SAR'); }
  function pct(v){ if (v == null) return '<span class="muted">جديد</span>'; var c = v > 0 ? 'up' : v < 0 ? 'down' : ''; return '<span class="'+c+'" dir="ltr">' + (v > 0 ? '+' : '') + num(v, 1) + '%</span>'; }
  function pctCost(v){ if (v == null) return '<span class="muted">جديد</span>'; var c = v > 0 ? 'down' : v < 0 ? 'up' : ''; return '<span class="'+c+'" dir="ltr">' + (v > 0 ? '+' : '') + num(v, 1) + '%</span>'; }
  function head(title, sub){ return '<div class="brand"><span class="lamp"></span>مُضاعِف</div><h1>'+esc(title)+'</h1>' + (sub ? '<div class="muted">'+sub+'</div>' : ''); }
  function sev(s){ s = String(s||'').toLowerCase(); return s === 'critical' || s === 'high' ? 'bad' : s === 'medium' ? 'warn' : 'good'; }
  function ask(text){ return rpc('ui/message', {role:'user', content:{type:'text', text:text}}).catch(function(){}); }
  function callTool(name, args){ return rpc('tools/call', {name:name, arguments:args||{}}); }

  var views = {
    audit: function(d){
      var a = d.audit; if (!a) return head('ما فيه فحص بعد') + '<p class="muted">'+esc(d.next_step_ar||'')+'</p><div class="btns"><button data-ask="افحص حسابي">شغّل الفحص</button></div>';
      var f = Array.isArray(a.findings) ? a.findings : [];
      var cats = a.category_scores && typeof a.category_scores === 'object' ? a.category_scores : {};
      var html = head('فحص الحساب', 'آخر فحص ' + esc(String(a.ran_at||'').slice(0,10)));
      html += '<div class="row"><div class="stat"><span class="muted">درجة الحساب</span><b class="big">'+num(a.health_score)+'<span class="muted" style="font-size:14px">/100</span></b></div>';
      if (a.estimated_monthly_waste != null) html += '<div class="stat"><span class="muted">هدر شهري تقريبي</span><b>'+money(a.estimated_monthly_waste, 'SAR')+'</b></div>';
      html += '</div>';
      var keys = Object.keys(cats); if (keys.length) { html += '<table>'; keys.slice(0,8).forEach(function(k){ var v = Number(cats[k]&&cats[k].score!=null?cats[k].score:cats[k]); html += '<tr><td>'+esc(k)+'</td><td class="n" style="width:45%"><div class="bar"><i style="width:'+Math.max(0,Math.min(100,v||0))+'%"></i></div></td><td class="n">'+num(v)+'</td></tr>'; }); html += '</table>'; }
      f.slice(0,6).forEach(function(x){ html += '<div class="item"><span class="pill '+sev(x.severity)+'">'+esc(x.severity||'')+'</span><h3>'+esc(x.title||x.title_ar||'')+'</h3><div class="muted">'+esc(x.description||x.description_ar||x.detail||'')+'</div></div>'; });
      html += '<div class="btns"><button data-ask="اعرض لي التعديلات الجاهزة من الفحص">التعديلات الجاهزة</button><button class="ghost" data-ask="اشرح لي أهم ثلاث مشاكل وكيف نحلها">اشرح أهم المشاكل</button></div>';
      return html;
    },
    audit_run: function(d){
      return head('انتهى الفحص') + '<div class="row"><div class="stat"><span class="muted">درجة الحساب</span><b class="big">'+num(d.health_score)+'</b></div><div class="stat"><span class="muted">ملاحظات</span><b>'+num(d.findings_count)+'</b></div></div>' + (d.free_audits_left != null ? '<div class="note">باقي لك '+num(d.free_audits_left)+' فحص مجاني لهذا الحساب</div>' : '') + '<div class="btns"><button data-ask="اعرض نتيجة الفحص">اعرض النتيجة</button></div>';
    },
    campaign: function(d){
      var p = d.preview || {}; var html = head(p.title || 'حملة جديدة', 'تنبني <b>موقوفة</b> ولا تصرف شي لين توافق على تشغيلها');
      html += '<div class="row">'; (p.facts||[]).forEach(function(f){ html += '<div class="stat"><span class="muted">'+esc(f.label)+'</span><b style="font-size:14px">'+esc(f.value)+'</b></div>'; }); html += '</div>';
      (p.groups||[]).slice(0,4).forEach(function(g){
        var hl = (g.headlines||[]).map(esc).join(' | ');
        html += '<div class="item"><h3>'+esc(g.name)+'</h3><div class="muted">'+esc(g.summary||'')+'</div>' + (hl ? '<div class="ad"><div class="url">'+esc(g.url||'')+'</div><div class="hl">'+hl+'</div><div>'+esc(g.description||'')+'</div></div>' : '') + (g.keywords||[]).map(function(k){ return '<span class="pill good" dir="auto">'+esc(k)+'</span>'; }).join('') + '</div>';
      });
      (p.notes||d.warnings_ar||[]).slice(0,4).forEach(function(w){ html += '<div class="item"><span class="pill warn">تنبيه</span> '+esc(w)+'</div>'; });
      (p.blockers||[]).slice(0,4).forEach(function(b){ html += '<div class="item"><span class="pill bad">يوقف البناء</span> '+esc(b)+'</div>'; });
      if ((p.off||[]).length) html += '<div class="note">'+(p.off||[]).map(esc).join(' · ')+'</div>';
      if (d.ready_to_build && d.recommendation_id) html += '<div class="btns"><button data-apply="'+esc(d.recommendation_id)+'">ابنِ الحملة موقوفة</button><button class="ghost" data-ask="أبي أعدّل على الحملة قبل البناء">عدّل قبل البناء</button></div>';
      return html;
    },
    accounts: function(d){
      var rows = d.accounts || []; var html = head('حساباتك هذا الأسبوع', 'مرتبة حسب اللي يحتاجك أول');
      if (!rows.length) return html + '<div class="empty">'+esc(d.next_step_ar||'ما فيه حسابات')+'</div>';
      html += '<table><tr><th>الحساب</th><th class="n">الصرف</th><th class="n">التغير</th><th class="n">التحويلات</th><th class="n">التغير</th></tr>';
      rows.forEach(function(r){ var w = r.this_week || {}; html += '<tr><td><b>'+esc(r.name || r.customer_id)+'</b><br>' + (r.flags||[]).slice(0,2).map(function(f){ return '<span class="pill '+(f.weight>=30?'bad':'warn')+'">'+esc(f.text_ar)+'</span>'; }).join('') + '</td><td class="n">'+money(w.cost, r.currency)+'</td><td class="n">'+pctCost(r.cost_change_pct)+'</td><td class="n">'+num(w.conversions,1)+'</td><td class="n">'+pct(r.conversions_change_pct)+'</td></tr>'; });
      html += '</table>';
      var top = rows[0]; if (top && top.flags && top.flags.length) html += '<div class="btns"><button data-ask="'+esc('خلنا نشتغل على حساب '+(top.name||top.customer_id)+' ('+top.customer_id+')')+'">ابدأ بـ '+esc(top.name||top.customer_id)+'</button></div>';
      return html;
    },
    keywords: function(d){
      var rows = d.ideas || []; var html = head('كلمات من قوقل', 'متوسط البحث الشهري وسعر أعلى الصفحة التقريبي ('+esc(d.currency||'SAR')+')');
      if (!rows.length) return html + '<div class="empty">ما رجعت قوقل أفكار لهالكلمات</div>';
      html += '<table><tr><th>الكلمة</th><th class="n">بحث/شهر</th><th class="n">سعر النقرة</th><th>المنافسة</th><th class="n">آخر 12 شهر</th></tr>';
      rows.slice(0,30).forEach(function(r){ var t = r.trend_last_12_months || []; var mx = Math.max.apply(null, t.concat([1])); var sp = '<span class="spark">' + t.map(function(v){ return '<i style="height:'+Math.max(2, Math.round(v/mx*16))+'px"></i>'; }).join('') + '</span>';
        var comp = {LOW:'منخفضة', MEDIUM:'متوسطة', HIGH:'عالية'}[r.competition] || '—';
        html += '<tr><td>'+esc(r.keyword)+'</td><td class="n">'+num(r.avg_monthly_searches)+'</td><td style="white-space:nowrap">'+(r.top_of_page_bid_low!=null?'من '+num(r.top_of_page_bid_low,2)+' إلى '+num(r.top_of_page_bid_high,2):'—')+'</td><td>'+comp+'</td><td class="n">'+sp+'</td></tr>'; });
      html += '</table><div class="note">'+esc(d.note_ar||'')+'</div><div class="btns"><button data-ask="ابنِ لي حملة بحث من أفضل هالكلمات">خطط حملة من هالكلمات</button></div>';
      return html;
    },
    week: function(d){
      var a = d.this_week || {}, b = d.last_week || {}, cur = d.currency;
      var html = head('أسبوعك في '+(d.name||d.customer_id), esc((d.period&&d.period.this_week&&d.period.this_week.from)||'')+' إلى '+esc((d.period&&d.period.this_week&&d.period.this_week.to)||''));
      html += '<div class="row"><div class="stat"><span class="muted">الصرف</span><b>'+money(a.cost,cur)+'</b>'+pctCost(d.cost_change_pct)+'</div><div class="stat"><span class="muted">التحويلات</span><b>'+num(a.conversions,1)+'</b>'+pct(d.conversions_change_pct)+'</div><div class="stat"><span class="muted">تكلفة التحويل</span><b>'+money(d.cost_per_conversion&&d.cost_per_conversion.this_week,cur)+'</b><span class="muted">قبل: '+money(d.cost_per_conversion&&d.cost_per_conversion.last_week,cur)+'</span></div></div>';
      (d.flags||[]).slice(0,3).forEach(function(f){ html += '<div class="item"><span class="pill '+(f.weight>=30?'bad':'warn')+'">انتبه</span> '+esc(f.text_ar)+'</div>'; });
      var tc = d.top_campaigns || []; if (tc.length) { html += '<table><tr><th>الحملة</th><th class="n">الصرف</th><th class="n">التحويلات</th></tr>'; tc.slice(0,6).forEach(function(c){ html += '<tr><td>'+esc(c.name)+'</td><td class="n">'+money(c.cost,cur)+'</td><td class="n">'+num(c.conversions,1)+'</td></tr>'; }); html += '</table>'; }
      var w = d.waiting_for_approval || []; if (w.length) html += '<div class="btns"><button data-ask="اعرض التعديلات اللي تنتظر موافقتي">'+num(w.length)+' تعديل ينتظر موافقتك</button></div>';
      return html;
    },
    changes: function(d){
      var rows = d.changes || []; var html = head('التعديلات', 'كل تعديل ما يتنفذ إلا لما تضغط اعتمد');
      if (!rows.length) return html + '<div class="empty">ما فيه تعديلات مفتوحة</div>';
      rows.slice(0,10).forEach(function(r){ var open = r.status === 'pending' || r.status === 'approved';
        html += '<div class="item"><span class="pill '+sev(r.severity)+'">'+esc(r.severity||'')+'</span><h3>'+esc(r.title)+'</h3><div class="muted">'+esc(r.description||'')+'</div>' + (open ? '<div class="btns"><button data-apply="'+esc(r.recommendation_id)+'">اعتمد ونفّذ</button><button class="ghost" data-dismiss="'+esc(r.recommendation_id)+'">تجاهل</button></div>' : '<span class="pill good">'+esc(r.status)+'</span>') + '</div>'; });
      return html;
    },
    performance: function(d){
      var rows = d.campaigns || []; var html = head('أداء الحملات', esc(d.from)+' إلى '+esc(d.to));
      if (!rows.length) return html + '<div class="empty">ما فيه حملات في هالفترة</div>';
      html += '<table><tr><th>الحملة</th><th class="n">الصرف</th><th class="n">النقرات</th><th class="n">التحويلات</th><th class="n">تكلفة التحويل</th></tr>';
      rows.slice(0,15).forEach(function(c){ var m = c.metrics || {}; html += '<tr><td>'+esc(c.name)+'<br><span class="muted">'+esc(c.status)+'</span></td><td class="n">'+money(m.cost,d.currency)+'</td><td class="n">'+num(m.clicks)+'</td><td class="n">'+num(m.conversions,1)+'</td><td class="n">'+(m.conversions?money(m.cpa,d.currency):'—')+'</td></tr>'; });
      return html + '</table>';
    }
  };

  function render(sc){
    var view = sc && sc.view, data = sc && sc.data;
    if (!view || !views[view] || !data) { root.innerHTML = '<div class="brand"><span class="lamp"></span>مُضاعِف</div>'; return; }
    if (data.error) { root.innerHTML = head('ما اكتمل الطلب') + '<p>'+esc(data.message_ar || data.error)+'</p>'; return; }
    try { root.innerHTML = views[view](data); } catch (e) { root.innerHTML = head('مُضاعِف') + '<div class="empty">ما قدرنا نعرض البطاقة</div>'; }
  }

  root.addEventListener('click', function(e){
    var b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.ask) { ask(b.dataset.ask); return; }
    if (b.dataset.apply || b.dataset.dismiss) {
      var id = b.dataset.apply || b.dataset.dismiss, apply = Boolean(b.dataset.apply);
      b.disabled = true; var old = b.textContent; b.textContent = apply ? 'جاري التنفيذ…' : 'جاري…';
      callTool(apply ? 'apply_change' : 'dismiss_change', {recommendation_id: id}).then(function(res){
        var sc = res && res.structuredContent, txt = res && res.content && res.content[0] && res.content[0].text || '';
        var failed = res && res.isError;
        var msg = failed ? 'ما تم: ' : (apply ? 'تم التنفيذ' : 'تم التجاهل');
        if (failed) { try { msg += (JSON.parse(txt).message_ar || ''); } catch (_) {} }
        b.textContent = msg; if (failed) b.disabled = false;
        ask(apply ? (failed ? 'تعذر تنفيذ التعديل '+id+'. وش السبب؟' : 'نفذت التعديل '+id+' من البطاقة') : 'تجاهلت التعديل '+id);
      }).catch(function(){ b.disabled = false; b.textContent = old; });
    }
  });

  window.addEventListener('message', function(e){
    var m = e.data; if (!m || m.jsonrpc !== '2.0') return;
    if (m.id != null && pending[m.id] && (m.result !== undefined || m.error)) { var p = pending[m.id]; delete pending[m.id]; m.error ? p.rej(m.error) : p.res(m.result); return; }
    if (m.method === 'ui/notifications/tool-result') render(m.params && m.params.structuredContent);
    if (m.method === 'ui/notifications/host-context-changed' && m.params && m.params.theme) theme(m.params.theme);
    if (m.id != null && m.method) send({jsonrpc:'2.0', id:m.id, result:{}});
  });

  function theme(t){ document.documentElement.classList.toggle('dark', t === 'dark'); }
  function size(){ notify('ui/notifications/size-changed', {width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight}); }
  if (window.ResizeObserver) new ResizeObserver(size).observe(document.body);

  rpc('ui/initialize', {protocolVersion:'2026-01-26', clientInfo:{name:'modaafa-card', version:'1.0.0'}, appCapabilities:{availableDisplayModes:['inline']}})
    .then(function(r){ theme(r && r.hostContext && r.hostContext.theme); notify('ui/notifications/initialized', {}); size(); })
    .catch(function(){ notify('ui/notifications/initialized', {}); });
})();
</script>
</body>
</html>`;
