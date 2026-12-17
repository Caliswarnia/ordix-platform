// Browser app: sign-in, workspace choice, and the agency/client screens.
// No inline styles or scripts (the server's Content-Security-Policy forbids them); colors are set through the DOM.
(function () {
  'use strict';
  var root = document.getElementById('root');
  var BRAND = (document.querySelector('meta[name="brand"]') || {}).content || 'Ordix';  // product name, set by the server (BRAND_NAME)
  // Light or dark: dark unless this browser chose light with the top bar switch.
  var THEME_KEY = 'ordix-theme';
  function theme() { try { return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'; } catch (e) { return 'dark'; } }
  function applyTheme(t) { if (t === 'light') document.documentElement.setAttribute('data-theme', 'light'); else document.documentElement.removeAttribute('data-theme'); }
  applyTheme(theme());
  var S = null;           // /api/session
  var clients = [];
  var route = { page: 'overview', client: null, tab: 'seo' };
  var LEVELS = ['none', 'view', 'edit', 'approve'];
  var AREAS = [['seo', 'SEO'], ['ai', 'AI search'], ['competitors', 'Competitors'], ['backlinks', 'Backlinks'], ['site', 'Site health'], ['ads', 'Paid media'], ['social', 'Social'], ['reports', 'Reports'], ['accounts', 'Connected accounts'],
               ['margins', 'Margins'], ['team', 'Team'], ['branding', 'Branding']];
  var CLIENT_AREAS = AREAS.slice(0, 9);
  var AGENCY_ONLY = ['margins', 'team', 'branding'];

  // ---------- helpers ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(method, path, body) {
    return fetch(path, { method: method, credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d }; }); });
  }
  var toastTimer;
  function toast(msg) { var t = document.getElementById('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3000); }
  function can(area, level) { return S && LEVELS.indexOf(S.access[area]) >= LEVELS.indexOf(level); }
  function $(id) { return document.getElementById(id); }
  function setBrand(color) { document.documentElement.style.setProperty('--accent', color || '#0A7A6A'); }
  function when(iso) {
    var d = new Date(iso), now = new Date();
    var t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? 'Today ' + t : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + t;
  }

  // ---------- sign-in flow ----------
  function card(inner) { root.innerHTML = '<main class="signin"><div class="signin-card">' + inner + '</div></main>'; }

  function showSignIn(msg) {
    document.title = 'Sign in';
    card('<h1>Sign in</h1><form id="f" class="field" novalidate>' +
      '<div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="username" required></div>' +
      '<div class="field"><label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" required></div>' +
      '<p class="err" id="err">' + esc(msg || '') + '</p><button class="btn btn-p" type="submit">Continue</button></form>');
    $('email').focus();
    $('f').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/auth/sign-in', { email: $('email').value, password: $('pw').value }).then(function (r) {
        if (r.status !== 200) { $('err').textContent = r.data.error || 'Sign-in failed'; return; }
        if (r.data.next === 'enroll') showEnroll(r.data); else showCode(r.data.challenge);
      });
    });
  }

  function showEnroll(d) {
    var groups = d.secret.match(/.{1,4}/g).join(' ');
    card('<h1>Set up two-step sign-in</h1><ol class="steps">' +
      '<li>Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password).</li>' +
      '<li>Add an account and enter this key, or <a href="' + esc(d.otpauth) + '">open it in the app</a> on this device.</li></ol>' +
      '<p class="secret" aria-label="Setup key">' + esc(groups) + '</p>' + codeForm('Enter the 6-digit code it shows'));
    wireCode(d.challenge);
  }
  function showCode(challenge) { card('<h1>Enter your code</h1><p class="muted">Open your authenticator app and enter the 6-digit code.</p>' + codeForm('Code')); wireCode(challenge); }
  function codeForm(label) {
    return '<form id="f" novalidate class="field"><div class="field"><label for="code">' + esc(label) + '</label>' +
      '<input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="[0-9 ]*" required></div>' +
      '<p class="err" id="err"></p><button class="btn btn-p" type="submit">Verify</button></form>';
  }
  function wireCode(challenge) {
    $('code').focus();
    $('f').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/auth/verify', { challenge: challenge, code: $('code').value }).then(function (r) {
        if (r.status === 200) return afterSignIn(r.data);
        if (/took too long|Sign in again/.test(r.data.error || '')) return showSignIn(r.data.error);
        $('err').textContent = r.data.error || 'That code didn’t work';
      });
    });
  }

  function afterSignIn(me) {
    if (me.mustChangePassword) return showChangePassword();
    if (!me.workspace) return showWorkspaces(me.workspaces);
    loadApp();
  }

  function showChangePassword() {
    card('<h1>Choose your password</h1><p class="muted">Replace your temporary password. Use at least 12 characters.</p>' +
      '<form id="f" novalidate class="field">' +
      '<div class="field"><label for="cur">Temporary password</label><input id="cur" type="password" autocomplete="current-password"></div>' +
      '<div class="field"><label for="nw">New password</label><input id="nw" type="password" autocomplete="new-password" minlength="12"></div>' +
      '<p class="err" id="err"></p><button class="btn btn-p" type="submit">Save password</button></form>');
    $('cur').focus();
    // A first password set by an owner may be kept as it is.
    api('POST', '/auth/password/choice', {}).then(function (c) {
      if (c.status !== 200 || !c.data.mayKeep || !$('f')) return;
      root.querySelector('h1').textContent = 'Keep or change your password';
      root.querySelector('h1').nextElementSibling.textContent = 'Your password was set for you. Keep it, or choose your own (at least 12 characters).';
      $('cur').previousElementSibling.textContent = 'Current password';
      var k = document.createElement('button'); k.type = 'button'; k.className = 'btn'; k.id = 'keep'; k.textContent = 'Keep this password';
      $('f').appendChild(k);
      k.addEventListener('click', function () {
        api('POST', '/auth/password/keep', {}).then(function (r) {
          if (r.status !== 200) { $('err').textContent = r.data.error; return; }
          api('GET', '/auth/me').then(function (m) { afterSignIn(Object.assign({}, m.data, { mustChangePassword: false })); });
        });
      });
      $('f').querySelector('button[type=submit]').textContent = 'Change password';
    });
    $('f').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/auth/password', { current: $('cur').value, next: $('nw').value }).then(function (r) {
        if (r.status !== 200) { $('err').textContent = r.data.error; return; }
        api('GET', '/auth/me').then(function (m) { afterSignIn(Object.assign({}, m.data, { mustChangePassword: false })); });
      });
    });
  }

  function showWorkspaces(list) {
    card('<h1>Choose a workspace</h1><p class="muted">You work with more than one agency. You can switch at any time.</p><div class="ws-list">' +
      list.map(function (w) {
        return '<button class="ws-btn" data-ws="' + esc(w.membershipId) + '"><b>' + esc(w.agency) + '</b><span class="muted small">' +
          esc(w.title) + (w.client ? ' · ' + esc(w.client) : '') + '</span></button>';
      }).join('') + '</div>');
    root.querySelectorAll('[data-ws]').forEach(function (b) {
      b.addEventListener('click', function () { chooseWorkspace(b.dataset.ws); });
    });
  }
  function chooseWorkspace(id) {
    api('POST', '/auth/workspace', { membershipId: id }).then(function (r) {
      if (r.status !== 200) return toast(r.data.error || 'That workspace isn’t available');
      route = { page: 'overview', client: null, tab: 'seo' };
      loadApp();
    });
  }

  // ---------- app ----------
  function loadApp() {
    Promise.all([api('GET', '/api/session'), api('GET', '/api/clients')]).then(function (rs) {
      var s = rs[0], c = rs[1];
      if (s.status === 401) return showSignIn();
      if (s.status === 409) return api('GET', '/auth/me').then(function (m) { showWorkspaces(m.data.workspaces); });
      if (s.status === 403) return showChangePassword();
      S = s.data; clients = c.data || [];
      setBrand(S.agency.brandColor);
      document.title = S.agency.name;
      if (S.workspace.clientId) { route.page = 'client'; route.client = S.workspace.clientId; }
      var back = new URLSearchParams(location.search);
      if (back.get('billing') && S.billing && S.workspace.isOwner) {
        route = { page: 'billing' }; history.replaceState(null, '', '/');
        if (back.get('billing') === 'done') setTimeout(function () { toast('Thanks. Your subscription is being set up; this page updates in a moment.'); }, 200);
      }
      if ((back.get('tab') === 'alerts' || back.get('tab') === 'social') && clients.some(function (x) { return x.id === back.get('client'); })) {
        route = { page: 'client', client: back.get('client'), tab: back.get('tab') }; history.replaceState(null, '', '/');
      }
      if (back.get('connected') && back.get('client')) {
        route = { page: 'client', client: back.get('client'), tab: 'accounts' };
        history.replaceState(null, '', '/');
        var who = back.get('connected') === 'pinterest' ? 'Pinterest connected. Choose the board for this client\u2019s Pins.' : back.get('connected') === 'threads' ? 'Threads connected. Posts from the Social tab can now go to Threads.' : back.get('connected') === 'tiktok_social' ? 'TikTok connected. Video posts from the Social tab can now go to TikTok.' : back.get('connected') === 'x' ? 'X connected. Posts from the Social tab can now go to X.' : back.get('connected') === 'linkedin' ? 'LinkedIn connected. Choose the company page to post as.' : back.get('connected') === 'meta' ?'Meta connected. Choose the ad account for this client\u2019s dashboards.' : 'Google connected. Choose the site and property for this client\u2019s dashboards.';
        setTimeout(function () { toast(who); }, 200);
      }
      render();
    });
  }

  function shell(inner) {
    var w = S.workspace, isClient = !!w.clientId;
    var nav = '';
    if (!isClient) {
      nav += '<h4>Agency</h4>' + navBtn('overview', 'Dashboard') + navBtn('clients', 'Clients');
      nav += '<h4>Clients</h4>' + clients.map(function (c) { return navBtn('client', c.name, c.id); }).join('');
      nav += '<h4>Admin</h4>';
      if (can('team', 'view')) nav += navBtn('team', 'Team and access');
      if (can('branding', 'edit')) nav += navBtn('branding', 'Branding');
      if (can('team', 'view')) nav += navBtn('activity', 'Activity log');
      if (w.isOwner && S.billing) nav += navBtn('billing', 'Billing');
      nav += navBtn('apikeys', 'API and MCP');
    } else {
      nav += '<h4>' + esc(w.client) + '</h4>' + navBtn('client', 'Workspace', w.clientId);
    }
    if (S.staff) nav += '<h4>' + BRAND + '</h4>' + navBtn('ops', 'Ops');
    // Account menu (top right): who you are, workspace switch, admin links and sign out, behind one icon.
    var menu = '<div class="acct-h"><b>' + esc(S.person.fullName) + '</b><span class="muted small">' + esc(S.person.email) + '</span>' +
      '<span class="muted small">' + esc(w.title) + ' · ' + esc(S.agency.name) + '</span></div>';
    if (S.workspaces.length > 1) menu += '<div class="acct-sec"><span class="acct-k">Switch workspace</span>' + S.workspaces.map(function (x) {
      return '<button class="acct-i" role="menuitem" data-ws="' + esc(x.membershipId) + '"' + (x.membershipId === w.membershipId ? ' aria-current="true"' : '') + '>' +
        esc(x.agency) + (x.client ? ' · ' + esc(x.client) : '') + '</button>'; }).join('') + '</div>';
    var links = '';
    if (!isClient && can('branding', 'edit')) links += '<button class="acct-i" role="menuitem" data-go="branding">Branding</button>';
    if (!isClient && can('team', 'view')) links += '<button class="acct-i" role="menuitem" data-go="team">Team and access</button>';
    if (!isClient && w.isOwner && S.billing) links += '<button class="acct-i" role="menuitem" data-go="billing">Billing</button>';
    links += '<button class="acct-i" role="menuitem" data-go="apikeys">API and MCP</button>';
    if (S.staff) links += '<button class="acct-i" role="menuitem" data-go="ops">' + BRAND + ' ops</button>';
    if (links) menu += '<div class="acct-sec">' + links + '</div>';
    menu += '<div class="acct-sec"><button class="acct-i" role="menuitem" id="signout">Sign out</button></div>';
    // Top-left: the product name for the agency's own team; client logins see the agency's name (white label).
    var topName = isClient ? (S.agency.name || 'A') : BRAND;
    var initials = (S.person.fullName || S.person.email || '?').trim().split(/\s+/).map(function (p) { return p.charAt(0); }).slice(0, 2).join('').toUpperCase();
    root.innerHTML = '<header class="topbar"><div class="topbar-in"><div class="brand"><span class="brand-mark">' + esc(topName.trim().charAt(0).toUpperCase()) +
      '</span><span>' + esc(topName) + '</span></div><span class="spacer"></span>' +
      '<button class="theme-btn" id="theme" aria-label="' + (theme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode') + '" title="' + (theme() === 'dark' ? 'Light mode' : 'Dark mode') + '">' + (theme() === 'dark' ? '\u2600' : '\u263E') + '</button>' +
      '<button class="ask-btn" id="ask-open" aria-haspopup="dialog" aria-controls="ask"><span class="ask-spark" aria-hidden="true">\u2726</span>Ask ' + BRAND + '</button>' +
      (isClient ? '' : '<button class="btn btn-s" data-page="overview">Dashboard</button>') +
      '<div class="acct"><button class="acct-btn" id="acct" aria-haspopup="menu" aria-expanded="false" aria-label="Account menu">' + esc(initials) + '</button>' +
      '<div class="acct-menu" id="acct-menu" role="menu" hidden>' + menu + '</div></div></div></header>' +
      '<div class="shell"><nav class="rail" aria-label="Sections">' + nav + '</nav><main class="main" id="main">' + billingNotice() + inner + '</main></div>';
    $('ask-open').addEventListener('click', function () { openAsk(); });
    $('theme').addEventListener('click', function () {
      var next = theme() === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* private mode: this page only */ }
      applyTheme(next);
      this.textContent = next === 'dark' ? '\u2600' : '\u263E';
      this.setAttribute('aria-label', next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      this.title = next === 'dark' ? 'Light mode' : 'Dark mode';
    });
    var acct = $('acct'), acctMenu = $('acct-menu');
    function closeMenu() { acctMenu.hidden = true; acct.setAttribute('aria-expanded', 'false'); }
    acct.addEventListener('click', function (e) { e.stopPropagation(); acctMenu.hidden = !acctMenu.hidden; acct.setAttribute('aria-expanded', String(!acctMenu.hidden)); });
    acctMenu.addEventListener('click', function (e) { e.stopPropagation(); });
    document.onclick = closeMenu;
    document.onkeydown = function (e) { if (e.key === 'Escape') closeMenu(); };
    $('signout').addEventListener('click', function () { api('POST', '/auth/sign-out', {}).then(function () { S = null; setBrand(); showSignIn(); }); });
    acctMenu.querySelectorAll('[data-ws]').forEach(function (b) { b.addEventListener('click', function () { closeMenu(); chooseWorkspace(b.dataset.ws); }); });
    acctMenu.querySelectorAll('[data-go]').forEach(function (b) { b.addEventListener('click', function () { closeMenu(); route.page = b.dataset.go; route.client = null; render(); window.scrollTo(0, 0); }); });
    root.querySelectorAll('[data-page]').forEach(function (b) {
      b.addEventListener('click', function () { route.page = b.dataset.page; route.client = b.dataset.client || null; route.tab = 'seo'; render(); window.scrollTo(0, 0); });
    });
  }
  function navBtn(page, label, clientId) {
    var cur = route.page === page && (!clientId || route.client === clientId);
    return '<button class="nav" data-page="' + page + '"' + (clientId ? ' data-client="' + esc(clientId) + '"' : '') + (cur ? ' aria-current="page"' : '') + '>' + esc(label) + '</button>';
  }

  function render() {
    var p = route.page;
    if (p === 'overview') { shell(viewOverview()); return loadWeek(); }
    if (p === 'clients') { shell(viewClients()); return wireClients(); }
    if (p === 'client') { shell(viewClient()); return wireClient(); }
    if (p === 'team') return loadTeam();
    if (p === 'branding') { shell(viewBranding()); return wireBranding(); }
    if (p === 'activity') return loadActivity();
    if (p === 'billing') return loadBilling();
    if (p === 'apikeys') return loadApiKeys();
    if (p === 'ops' && S.staff) return loadOps();
  }

  // Ordix ops (staff only): clients Ordix operates, credentials, reads, proposals, approvals.
  function loadOps() {
    api('GET', '/api/ops').then(function (r) {
      if (r.status !== 200) return shell('<div class="empty"><b>' + esc((r.data || {}).error) + '</b></div>');
      var d = r.data, opt = function (v, l, sel) { return '<option value="' + esc(v) + '"' + (sel ? ' selected' : '') + '>' + esc(l || v) + '</option>'; };
      var clientOpts = d.clients.map(function (c) { return opt(c.id, c.name); }).join('');
      var flat = function (m) { return Object.keys(m).reduce(function (a, k) { return a.concat(m[k].map(function (x) { return [k, x]; })); }, []); };
      var open = d.actions.filter(function (a) { return a.status === 'proposed' || (a.status === 'approved' && a.destructive); });
      var html = '<div class="page-head"><div><h1>' + BRAND + ' ops</h1><p>Hosting, DNS and code for clients ' + BRAND + ' operates under a written agreement. Agencies never see this page.</p></div></div>';
      html += '<div class="card"><div class="card-h"><h3>Waiting for you</h3></div>' + (open.length ? open.map(function (a) {
        var act = a.status === 'proposed'
          ? '<form class="row" data-appr="' + a.id + '"><input class="inline" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Authenticator code" aria-label="Authenticator code"><button class="btn btn-s btn-p">Approve' + (a.destructive ? '' : ' and run') + '</button><button type="button" class="btn btn-s" data-rej="' + a.id + '">Reject</button></form>'
          : '<form class="row" data-conf="' + a.id + '"><input class="inline grow" placeholder="Type ' + esc(a.target) + ' to confirm" aria-label="Type the target to confirm"><button class="btn btn-s btn-p">Confirm and run</button><button type="button" class="btn btn-s" data-rej="' + a.id + '">Reject</button></form>';
        return '<div class="card-b"><b>' + esc(a.summary) + '</b> ' + (a.destructive ? '<span class="pill p-bad">needs a second confirmation</span>' : '') +
          '<div class="small muted">' + esc(a.client) + ' · ' + esc(a.provider) + ' ' + esc(a.action) + ' · proposed by ' + esc(a.proposedBy) + '</div><pre class="draft"></pre>' + act + '</div>';
      }).join('') : '<div class="empty"><span>Nothing to approve.</span></div>') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Recent actions</h3></div>' + (d.actions.length ? '<div class="tw"><table><thead><tr><th>Action</th><th>Client</th><th>Status</th><th>Result</th></tr></thead><tbody>' +
        d.actions.map(function (a) { return '<tr><td>' + esc(a.summary) + '<div class="small muted">' + esc(a.proposedBy) + (a.approvedBy ? ' · approved by ' + esc(a.approvedBy) : '') + '</div></td><td>' + esc(a.client) +
          '</td><td><span class="pill ' + ({ done: 'p-good', failed: 'p-bad', rejected: '', proposed: 'p-warn', approved: 'p-info' }[a.status] || '') + '">' + esc(a.status) + '</span></td><td class="small mono">' + esc(a.result ? JSON.stringify(a.result) : '') + '</td></tr>'; }).join('') +
        '</tbody></table></div>' : '<div class="empty"><span>No actions yet.</span></div>') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Look something up</h3></div><form id="ops-read" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="or-c">Client</label><select id="or-c">' + clientOpts + '</select></div>' +
        '<div class="field"><label for="or-w">What</label><select id="or-w">' + flat(d.reads).map(function (x) { return opt(x[0] + '|' + x[1], x[1]); }).join('') + '</select></div>' +
        '<div class="field"><label for="or-t">Target</label><input id="or-t" placeholder="zone, Pages project or owner/repo"></div>' +
        '<div class="field"><label for="or-p">Options (JSON)</label><input id="or-p" placeholder=\'{"path":"build.py"}\'></div></div><button class="btn btn-s">Look up</button><pre class="draft" id="or-out" hidden></pre></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Propose a change</h3><span class="small muted">You see the diff before anything happens</span></div><form id="ops-prop" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="op-c">Client</label><select id="op-c">' + clientOpts + '</select></div>' +
        '<div class="field"><label for="op-a">Action</label><select id="op-a">' + flat(d.actionsAvailable).map(function (x) { return opt(x[0] + '|' + x[1], x[1]); }).join('') + '</select></div>' +
        '<div class="field"><label for="op-t">Target</label><input id="op-t" placeholder="zone, Pages project, owner/repo or instance"></div>' +
        '<div class="field"><label for="op-p">Details (JSON)</label><input id="op-p" placeholder=\'{"type":"TXT","name":"@","content":"…"}\'></div></div><button class="btn btn-s">Propose</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Clients</h3></div>' + d.clients.map(function (c) {
        return '<div class="card-b"><b>' + esc(c.name) + '</b> <span class="pill">' + (c.scope === 'full' ? 'Hosting, DNS and code' : 'Marketing site and DNS only') + '</span>' +
          '<div class="small muted">' + esc(c.agreement) + '</div><div class="small">Zones: ' + esc(c.cloudflareZones.join(', ') || '—') + ' · Pages: ' + esc(c.pagesProjects.join(', ') || '—') +
          ' · Repos: ' + esc(c.githubRepos.join(', ') || '—') + (c.awsAccount ? ' · AWS ' + esc(c.awsAccount) + ' ' + esc(c.awsRegion) + ' (' + esc(c.awsServices.join(', ')) + ')' : '') + '</div>' +
          '<div class="small">Credentials: ' + (c.credentials.length ? c.credentials.map(function (k) { return esc(k.provider) + (k.note ? ' (' + esc(k.note) + ')' : '') + ' <button class="btn btn-s" data-rev="' + k.id + '">Revoke</button>'; }).join(' · ') : 'none') + '</div>' +
          '<form class="row" data-cred="' + c.id + '"><select class="inline" aria-label="Provider">' + opt('cloudflare', 'Cloudflare API token') + opt('github', 'GitHub fine-grained token') + (c.scope === 'full' ? opt('aws', 'AWS access key (JSON)') : '') + '</select>' +
          '<input class="inline grow" type="password" autocomplete="off" placeholder="Paste the token" aria-label="Token"><input class="inline" placeholder="What it can do" aria-label="Note"><button class="btn btn-s">Save credential</button></form></div>';
      }).join('') + '<form id="ops-client" class="card-b" novalidate><h4>Add a client</h4><div class="form-grid">' +
        '<div class="field"><label for="oc-n">Name</label><input id="oc-n"></div><div class="field"><label for="oc-ag">Written agreement</label><input id="oc-ag" placeholder="Name and date of the signed agreement"></div>' +
        '<div class="field"><label for="oc-s">Scope</label><select id="oc-s">' + opt('full', 'Hosting, DNS and code') + opt('marketing_dns', 'Marketing site and DNS only') + '</select></div>' +
        '<div class="field"><label for="oc-z">Cloudflare zones</label><input id="oc-z" placeholder="example.com"></div><div class="field"><label for="oc-pp">Pages projects</label><input id="oc-pp"></div>' +
        '<div class="field"><label for="oc-g">GitHub repos</label><input id="oc-g" placeholder="owner/repo"></div><div class="field"><label for="oc-aa">AWS account</label><input id="oc-aa" placeholder="12 digits (full scope only)"></div>' +
        '<div class="field"><label for="oc-ar">AWS region</label><input id="oc-ar" value="us-east-2"></div><div class="field"><label for="oc-as">AWS services</label><input id="oc-as" placeholder="lightsail, s3, ses"></div></div><button class="btn btn-s">Add client</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Agent tokens</h3><span class="small muted">An agent can look things up and propose; only staff approve</span></div><div class="card-b">' +
        (d.tokens.map(function (t) { return '<div class="row">' + esc(t.name) + ' <span class="small muted">by ' + esc(t.createdBy) + '</span> <button class="btn btn-s" data-tok="' + t.id + '">Revoke</button></div>'; }).join('') || '<span class="muted">None</span>') +
        '<form id="ops-tok" class="row"><input class="inline" placeholder="Name, e.g. Claude" aria-label="Token name"><button class="btn btn-s">Create token</button></form><div id="ops-tok-out"></div></div>' +
        '<div class="card-b small muted">Never touched: ' + (d.forbidden.map(function (f) { return 'AWS ' + esc(f.account) + ' (' + esc(f.reason) + ')'; }).join(', ') || 'no AWS accounts listed yet') + '</div></div>';
      shell(html);
      var after = function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); if (x.data && x.data.status === 'failed') toast('Failed: ' + x.data.error); else if (x.data && x.data.status) toast(x.data.status === 'approved' ? 'Approved; confirm to run it' : 'Done'); loadOps(); };
      var pres = root.querySelectorAll('pre.draft'); open.forEach(function (a, i) { pres[i].textContent = a.diff; });
      root.querySelectorAll('[data-appr]').forEach(function (f) { f.addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/ops/actions/' + f.dataset.appr + '/approve', { code: f.querySelector('input').value }).then(after); }); });
      root.querySelectorAll('[data-conf]').forEach(function (f) { f.addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/ops/actions/' + f.dataset.conf + '/confirm', { target: f.querySelector('input').value }).then(after); }); });
      root.querySelectorAll('[data-rej]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/ops/actions/' + b.dataset.rej + '/reject', {}).then(after); }); });
      root.querySelectorAll('[data-rev]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/ops/credentials/' + b.dataset.rev + '/revoke', {}).then(after); }); });
      root.querySelectorAll('[data-tok]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/ops/tokens/' + b.dataset.tok + '/revoke', {}).then(after); }); });
      root.querySelectorAll('[data-cred]').forEach(function (f) { f.addEventListener('submit', function (e) { e.preventDefault(); var i = f.querySelectorAll('select, input');
        api('POST', '/api/ops/clients/' + f.dataset.cred + '/credentials', { provider: i[0].value, secret: i[1].value, note: i[2].value }).then(after); }); });
      var json = function (v) { try { return v.trim() ? JSON.parse(v) : {}; } catch (e) { toast('Options must be JSON'); return null; } };
      $('ops-read').addEventListener('submit', function (e) { e.preventDefault(); var w = $('or-w').value.split('|'), p = json($('or-p').value); if (!p) return;
        api('POST', '/api/ops/read', { clientId: $('or-c').value, provider: w[0], what: w[1], target: $('or-t').value, params: p }).then(function (x) {
          $('or-out').textContent = x.status === 200 ? (typeof x.data.text === 'string' ? x.data.text : JSON.stringify(x.data, null, 2)) : x.data.error; $('or-out').hidden = false; }); });
      $('ops-prop').addEventListener('submit', function (e) { e.preventDefault(); var a = $('op-a').value.split('|'), p = json($('op-p').value); if (!p) return;
        api('POST', '/api/ops/actions', { clientId: $('op-c').value, provider: a[0], action: a[1], target: $('op-t').value, params: p }).then(after); });
      $('ops-client').addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/ops/clients', { name: $('oc-n').value, agreement: $('oc-ag').value, scope: $('oc-s').value, cloudflareZones: $('oc-z').value, pagesProjects: $('oc-pp').value,
          githubRepos: $('oc-g').value, awsAccount: $('oc-aa').value, awsRegion: $('oc-ar').value, awsServices: $('oc-as').value }).then(after); });
      $('ops-tok').addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/ops/tokens', { name: e.target.querySelector('input').value }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error);
          $('ops-tok-out').innerHTML = '<p class="small">Copy it now; it isn’t shown again.</p><div class="secret"></div>'; $('ops-tok-out').querySelector('.secret').textContent = x.data.token; }); });
    });
  }

  // Overview
  function viewOverview() {
    var connected = clients.reduce(function (n, c) { return n + (c.connected || 0); }, 0);
    return '<div class="page-head"><div><h1>Dashboard</h1></div>' +
      '<div class="tiles tiles-sm"><div class="card tile"><span class="k">Clients</span><span class="v">' + clients.length + '</span></div>' +
      '<div class="card tile"><span class="k">Connected accounts</span><span class="v">' + connected + '</span></div>' +
      '<div class="card tile"><span class="k">Your access</span><span class="v small">' + esc(S.workspace.isOwner ? 'Owner, full access' : S.workspace.title) + '</span></div></div></div>' +
      (clients.length ? '<div class="card"><div class="card-h"><h3>Clients</h3></div><div class="tw"><table><thead><tr><th>Client</th><th>Website</th><th>Site platform</th><th>Data</th></tr></thead><tbody>' +
        clients.map(function (c) { return '<tr class="row-link" data-open="' + esc(c.id) + '" tabindex="0"><td><b>' + esc(c.name) + '</b></td><td class="mono">' + esc(c.domain || '—') +
          '</td><td>' + esc(cmsLabel(c.cms)) + '</td><td>' + (c.connected ? '<span class="pill p-good">' + c.connected + ' connected</span>' : '<span class="pill p-warn">No accounts connected</span>') + '</td></tr>'; }).join('') + '</tbody></table></div></div>'
        : emptyClients()) + '<div id="wk"></div>';
  }
  // The week across clients: who has nothing scheduled, posts waiting approval, failures, leads waiting.
  function loadWeek() {
    if (!clients.length) return;
    api('GET', '/api/week').then(function (r) {
      var box = $('wk'); if (!box || route.page !== 'overview' || r.status !== 200 || !r.data.length) return;
      var rows = r.data, empty = rows.filter(function (x) { return x.social && !x.next7; }).length;
      var cell = function (n, cls, word) { return n ? '<span class="pill ' + cls + '">' + num(n) + ' ' + word + '</span>' : '<span class="muted">—</span>'; };
      box.innerHTML = '<div class="card"><div class="card-h"><h3>This week across clients</h3><span class="small muted">' + (empty ? empty + (empty === 1 ? ' client has' : ' clients have') + ' nothing scheduled in the next 7 days' : 'Every client has posts scheduled') + '</span></div>' +
        '<div class="tw"><table><thead><tr><th>Client</th><th>Next post</th><th>Next 7 days</th><th>Waiting approval</th><th>Failed, last 7 days</th><th>Comments to answer</th><th>Leads</th></tr></thead><tbody>' + rows.map(function (x) {
          var tab = x.social && (!x.next7 || x.waiting || x.failed || x.comments || x.jobsToPost || x.jobAdsDone || !(x.leadsWaiting || x.followUps)) ? 'social' : 'media';
          return '<tr class="row-link" data-open="' + esc(x.id) + '" data-open-tab="' + tab + '" tabindex="0"><td><b>' + esc(x.name) + '</b></td>' +
            (x.social ? '<td class="small">' + (x.next ? esc(when(x.next)) : '<span class="pill p-warn">Nothing scheduled</span>') +
              (x.jobsToPost ? ' <span class="pill p-warn" title="Open jobs with nothing scheduled and not posted in 14 days">' + num(x.jobsToPost) + (x.jobsToPost === 1 ? ' job' : ' jobs') + ' to post</span>' : '') + '</td><td>' + num(x.next7) + '</td><td>' + cell(x.waiting, 'p-info', 'waiting') + '</td><td>' + cell(x.failed, 'p-bad', 'failed') + '</td><td>' + cell(x.comments, 'p-info', 'open') + '</td>'
              : '<td colspan="5" class="small muted">No social access</td>') +
            '<td>' + (x.ads && x.jobAdsDone ? '<span class="pill p-warn" title="Running job ads for jobs marked filled or closed (Social tab, Job openings)">' + num(x.jobAdsDone) + ' job ad' + (x.jobAdsDone === 1 ? '' : 's') + ' on filled jobs</span> ' : '') + (x.ads ? (x.leadsWaiting || x.followUps ? (x.leadsWaiting ? '<span class="pill p-warn" title="New leads waiting over a day">' + num(x.leadsWaiting) + ' waiting</span> ' : '') +
              (x.followUps ? '<span class="pill p-info" title="Follow-ups due today or overdue">' + num(x.followUps) + ' to follow up</span>' : '') : '<span class="muted">—</span>') + goalPill(x.goal) : '<span class="small muted">No ads access</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div><div class="card-b" id="wk-cal"></div></div>';
      loadCalFeed();
    });
  }
  // The person's calendar feed: a private .ics link with posts coming up and recently published, for their own calendar app.
  var calFeedUrl = '';
  function loadCalFeed() {
    api('GET', '/api/calendar-feed').then(function (r) {
      var box = $('wk-cal'); if (!box || r.status !== 200) return;
      var f = r.data.feed;
      box.innerHTML = '<details class="small"' + (calFeedUrl ? ' open' : '') + '><summary>See posts and lead follow-ups in your calendar (Google, Outlook, Apple)</summary>' +
        '<p class="muted">A private link with posts scheduled for the next 60 days and published in the last 14, for every client you can see, plus follow-up dates for leads assigned to you or to no one (first names only). Add it in your calendar app as a calendar “from URL” (Google: Other calendars, +, From URL). Calendar apps refresh it every few hours. Anyone with the link sees these posts, so keep it to yourself.</p>' +
        (calFeedUrl ? '<div class="row"><input id="cal-url" readonly value="' + esc(calFeedUrl) + '" aria-label="Calendar link"><button class="btn btn-s" id="cal-copy">Copy</button></div><p class="muted">Copy it now; it isn’t shown again. Making a new link stops this one.</p>' : '') +
        '<div class="row">' + (f ? '<span class="muted">Link made ' + esc(when(f.createdAt)) + (f.lastUsedAt ? ', last read ' + esc(when(f.lastUsedAt)) : ', not read yet') + '.</span>' : '') +
        '<button class="btn btn-s" id="cal-new">' + (f ? 'Make a new link' : 'Make my calendar link') + '</button>' + (f ? '<button class="btn btn-s" id="cal-stop">Stop the link</button>' : '') + '</div></details>';
      $('cal-new').addEventListener('click', function () {
        if (f && !this.dataset.sure) { this.dataset.sure = '1'; this.textContent = 'Click again: the old link stops'; return; }
        api('POST', '/api/calendar-feed', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); calFeedUrl = x.data.url; loadCalFeed(); });
      });
      if ($('cal-stop')) $('cal-stop').addEventListener('click', function () { api('POST', '/api/calendar-feed/stop', {}).then(function () { calFeedUrl = ''; toast('Calendar link stopped'); loadCalFeed(); }); });
      if ($('cal-copy')) $('cal-copy').addEventListener('click', function () { $('cal-url').select(); (navigator.clipboard ? navigator.clipboard.writeText(calFeedUrl) : Promise.reject()).then(function () { toast('Link copied'); }, function () { document.execCommand('copy'); toast('Link copied'); }); });
    });
  }
  function emptyClients() {
    return '<div class="card"><div class="empty"><b>No clients yet</b><span>' + (can('team', 'edit') ? 'Add your first client to create their workspace.' : 'Your agency hasn’t added clients yet.') + '</span>' +
      (can('team', 'edit') ? '<button class="btn btn-p" data-page="clients">Add a client</button>' : '') + '</div></div>';
  }
  function cmsLabel(c) { return { wordpress: 'WordPress', webflow: 'Webflow', other: 'Other (recommend only)' }[c] || c; }

  // Clients
  function viewClients() {
    var form = can('team', 'edit') ? '<div class="card"><div class="card-h"><h3>Add a client</h3></div><form id="cf" class="card-b" novalidate><div class="form-grid">' +
      '<div class="field"><label for="c-name">Client name</label><input id="c-name" required></div>' +
      '<div class="field"><label for="c-domain">Website</label><input id="c-domain" placeholder="example.com" inputmode="url"></div>' +
      '<div class="field"><label for="c-cms">Site platform</label><select id="c-cms"><option value="wordpress">WordPress</option><option value="webflow">Webflow</option><option value="other">Other (recommend only)</option></select></div>' +
      '</div><p class="err" id="c-err"></p><div><button class="btn btn-p" type="submit">Add client</button></div></form></div>' : '';
    return '<div class="page-head"><div><h1>Clients</h1><p>' + clients.length + ' active</p></div></div>' + form +
      (clients.length ? '<div class="card"><div class="tw"><table><thead><tr><th>Client</th><th>Website</th><th>Site platform</th></tr></thead><tbody>' +
        clients.map(function (c) { return '<tr class="row-link" data-open="' + esc(c.id) + '" tabindex="0"><td><b>' + esc(c.name) + '</b></td><td class="mono">' + esc(c.domain || '—') + '</td><td>' + esc(cmsLabel(c.cms)) + '</td></tr>'; }).join('') +
        '</tbody></table></div></div>' : '');
  }
  function wireClients() {
    if (!$('cf')) return;
    $('cf').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/api/clients', { name: $('c-name').value, domain: $('c-domain').value, cms: $('c-cms').value }).then(function (r) {
        if (r.status !== 200) { $('c-err').textContent = r.data.error; return; }
        toast('Client added');
        api('GET', '/api/clients').then(function (c) { clients = c.data; render(); });
      });
    });
  }

  // One client
  function viewClient() {
    var c = clients.find(function (x) { return x.id === route.client; });
    if (!c) return '<div class="empty"><b>Client not found</b></div>';
    // Paid media lives inside SEO (paid search) and Social (paid social), so it has no tab of its own;
    // either tab shows when the person can see its organic side or paid media.
    var tabs = CLIENT_AREAS.filter(function (a) {
      if (a[0] === 'ads') return false;
      if (a[0] === 'seo' || a[0] === 'social') return can(a[0], 'view') || can('ads', 'view');
      return can(a[0], 'view');
    });
    // Keywords (research and rank tracking) sits right after SEO.
    if (can('seo', 'view')) { var kat = tabs.findIndex(function (t) { return t[0] === 'seo'; }); tabs.splice(kat + 1, 0, ['keywords', 'Keywords'], ['clusters', 'Keyword clusters'], ['writing', 'Writing'], ['local', 'Local'], ['gsc', 'Search Console'], ['sources', 'Traffic sources'], ['webstats', 'Web analytics'], ['inventory', 'Content inventory']); }
    // The AI studio sits after Social: pages need Site health access, posts need Social access.
    if (can('site', 'view') || can('social', 'view')) {
      var at = tabs.findIndex(function (t) { return t[0] === 'reports' || t[0] === 'accounts'; });
      tabs.splice(at < 0 ? tabs.length : at, 0, ['studio', 'AI studio']);
    }
    // Media buying (spend guardrails, the AI media buyer, paid keyword analysis and the campaigns) sits right after Social.
    if (can('ads', 'view')) { var mat = tabs.findIndex(function (t) { return t[0] === 'social'; }); tabs.splice(mat < 0 ? tabs.length : mat + 1, 0, ['media', 'Media buying']); }
    if (can('social', 'view') || can('ads', 'view')) {
      var vat = tabs.findIndex(function (t) { return t[0] === 'reports' || t[0] === 'accounts'; });
      tabs.splice(vat < 0 ? tabs.length : vat, 0, ['video', 'Video']);
    }
    if (can('competitors', 'view')) { var cat = tabs.findIndex(function (t) { return t[0] === 'competitors'; }); if (cat >= 0) tabs.splice(cat + 1, 0, ['adresearch', 'Ad research'], ['batch', 'Batch analysis'], ['portfolios', 'Portfolios']); }
    if (can('backlinks', 'view')) { var bat = tabs.findIndex(function (t) { return t[0] === 'backlinks'; }); if (bat >= 0) tabs.splice(bat + 1, 0, ['mentions', 'Mentions']); }
    if (S.workspace.isOwner) tabs.push(['infra', 'Infrastructure']);   // agency owner only
    if (can('seo', 'view') || can('site', 'view') || can('backlinks', 'view')) tabs.push(['alerts', 'Alerts']);
    // Most recently used tabs first (per browser); the rest keep their usual order.
    var recent = recentTabs();
    tabs = tabs.map(function (t, i) { return { t: t, r: recent.indexOf(t[0]), i: i }; })
      .sort(function (a, b) { return (a.r < 0 ? 1e6 + a.i : a.r) - (b.r < 0 ? 1e6 + b.i : b.r); }).map(function (x) { return x.t; });
    if (route.tab === 'ads') { route.tab = 'social'; route.sub = 'paid'; }
    if (!tabs.some(function (t) { return t[0] === route.tab; })) route.tab = tabs.length ? tabs[0][0] : '';
    var bodies = {
      seo: ['Search rankings and traffic', 'Connect Google Search Console and Google Analytics to see clicks, rankings and leads.'],
      site: ['Site health isn’t built yet', 'The site audit (titles, descriptions, schema, sitemap, speed and broken links) with a fix queue is a coming module. ' +
        (c.cms === 'other' ? 'On this site platform, fixes will be sent as tasks.' : 'Fixes will go through the ' + cmsLabel(c.cms) + ' connector after approval.')],
      ads: ['Ad spend and results', 'Connect Meta to track spend, leads and return.'],
      social: ['Content calendar', 'Connect Facebook, Instagram or Google Business Profile to plan and approve posts.'],
      reports: ['Monthly reports', 'Reports build from connected data and carry ' + S.agency.name + '’s brand.'],
      accounts: ['Connected accounts', 'Connecting Google, Meta and the website is the next build step. The client signs in to each service directly; no passwords are shared.']
    };
    var b = bodies[route.tab] || ['', ''];
    return '<div class="page-head"><div><h1>' + esc(c.name) + '</h1><p class="mono">' + esc(c.domain || 'No website set') + ' · ' + esc(cmsLabel(c.cms)) + '</p></div></div>' +
      (tabs.length ? '<div class="tabs-pin"><div class="tabs" role="tablist">' + tabs.map(function (t) { return '<button class="tab" role="tab" data-tab="' + t[0] + '" aria-selected="' + (route.tab === t[0]) + '">' + t[1] + '</button>'; }).join('') + '</div>' +
        subTabs() + '</div>' +
        (['media', 'seo', 'keywords', 'writing', 'local', 'gsc', 'alerts', 'reports', 'accounts', 'ads', 'social', 'ai', 'competitors', 'backlinks', 'mentions', 'adresearch', 'batch', 'portfolios', 'clusters', 'inventory', 'sources', 'webstats', 'site', 'studio', 'video', 'infra'].indexOf(route.tab) >= 0 ? '<div id="panel"><div class="card"><div class="empty"><span>Loading\u2026</span></div></div></div><div id="posts"></div><div id="paid"></div>'
          : '<div class="card"><div class="empty"><b>' + esc(b[0]) + '</b><span>' + esc(b[1]) + '</span>' + (route.tab === 'site' ? '<span class="pill p-info">Coming module</span>' : '<span class="pill p-warn">Waiting for connected accounts</span>') + '</div></div>')
        : '<div class="card"><div class="empty"><b>No areas available</b><span>Ask your agency for access.</span></div></div>');
  }
  /** Organic | Paid under SEO and Social (paid needs Paid media access; organic needs the tab's own). */
  // The client tabs stay pinned under the top bar while scrolling; the top bar's height changes when it wraps.
  function pinTabs() { var t = document.querySelector('.topbar'); if (t) document.documentElement.style.setProperty('--topbar-h', t.offsetHeight + 'px'); }
  window.addEventListener('resize', pinTabs);
  setInterval(pinTabs, 1000);
  function subTabs() {
    if (route.tab !== 'seo' && route.tab !== 'social') return '';
    var organic = can(route.tab, 'view'), paid = can('ads', 'view');
    if (!paid) { route.sub = 'organic'; return ''; }
    if (!organic) { route.sub = 'paid'; return ''; }
    if (route.sub !== 'paid') route.sub = 'organic';
    var names = route.tab === 'seo' ? ['Organic search', 'Paid search (Google, Microsoft)'] : ['Organic social', 'Paid social (Meta, TikTok, LinkedIn, Pinterest)'];
    return '<div class="subtabs" role="tablist">' + [['organic', names[0]], ['paid', names[1]]].map(function (s) {
      return '<button class="subtab" role="tab" data-sub="' + s[0] + '" aria-selected="' + (route.sub === s[0]) + '">' + s[1] + '</button>'; }).join('') + '</div>';
  }
  // Small counts on the client's tabs for what needs a person: Social (posts waiting approval, failed posts, comments to
  // answer, open jobs not posted in 14 days) and Media buying (leads waiting over a day). From /api/week, refreshed at most once a minute.
  var weekCache = { at: 0, rows: null };
  function tabBadges(clientId) {
    var put = function (rows) {
      var x = (rows || []).find(function (r) { return r.id === clientId; }); if (!x || route.client !== clientId) return;
      var set = function (tab, n, label) {
        var b = root.querySelector('.tabs [data-tab="' + tab + '"]'); if (!b || !n) return;
        var old = b.querySelector('.tab-badge'); if (old) old.remove();
        var s = document.createElement('span'); s.className = 'tab-badge'; s.textContent = n > 99 ? '99+' : String(n); s.title = label; b.appendChild(s);
        b.setAttribute('aria-label', b.firstChild.textContent + ', ' + label);
      };
      var social = (x.waiting || 0) + (x.failed || 0) + (x.comments || 0) + (x.jobsToPost || 0);
      set('social', social, [x.waiting ? x.waiting + ' waiting approval' : '', x.failed ? x.failed + ' failed' : '', x.comments ? x.comments + ' comments to answer' : '', x.jobsToPost ? x.jobsToPost + (x.jobsToPost === 1 ? ' job' : ' jobs') + ' to post' : ''].filter(Boolean).join(', '));
      set('media', (x.leadsWaiting || 0) + (x.jobAdsDone || 0), [x.leadsWaiting ? x.leadsWaiting + (x.leadsWaiting === 1 ? ' lead' : ' leads') + ' waiting over a day' : '', x.jobAdsDone ? x.jobAdsDone + (x.jobAdsDone === 1 ? ' job ad' : ' job ads') + ' still running on filled or closed jobs' : ''].filter(Boolean).join(', '));
    };
    if (weekCache.rows && Date.now() - weekCache.at < 60000) return put(weekCache.rows);
    api('GET', '/api/week').then(function (r) { if (r.status !== 200) return; weekCache = { at: Date.now(), rows: r.data }; put(r.data); });
  }
  var RECENT_KEY = 'ordix-recent-tabs';
  function recentTabs() { try { var v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function useTab(key) {
    var list = recentTabs().filter(function (k) { return k !== key; }); list.unshift(key);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 40))); } catch (e) { /* private mode: order not kept */ }
  }
  function wireClient() {
    tabBadges(route.client);
    root.querySelectorAll('[data-tab]').forEach(function (b) { b.addEventListener('click', function () { useTab(b.dataset.tab); route.tab = b.dataset.tab; route.sub = 'organic'; render(); }); });
    root.querySelectorAll('[data-sub]').forEach(function (b) { b.addEventListener('click', function () { route.sub = b.dataset.sub; render(); }); });
    var paid = route.sub === 'paid' && can('ads', 'view');
    if (route.tab === 'accounts') loadAccounts();
    if (route.tab === 'media') { loadMedia(); loadPaid(); }
    if (route.tab === 'site') loadSite();
    if (route.tab === 'seo') { if (paid) loadGoogleAds(); else loadSeo(); }
    if (route.tab === 'social') { if (paid) { loadAds(); loadPaid(); } else { loadSocial(); if (can('social', 'view')) loadPosts(); } }
    if (route.tab === 'ai') loadAi();
    if (route.tab === 'competitors') loadCompetitors();
    if (route.tab === 'backlinks') loadBacklinks();
    if (route.tab === 'mentions') loadMentions();
    if (route.tab === 'batch') loadBatch();
    if (route.tab === 'adresearch') loadAdResearch();
    if (route.tab === 'portfolios') loadPortfolios();
    if (route.tab === 'clusters') loadClusters();
    if (route.tab === 'inventory') loadInventory();
    if (route.tab === 'sources') loadSources();
    if (route.tab === 'webstats') loadWeb();
    if (route.tab === 'studio') loadStudio();
    if (route.tab === 'video') loadVideo();
    if (route.tab === 'infra') loadInfra();
    if (route.tab === 'keywords') loadKeywords();
    if (route.tab === 'writing') loadWriting();
    if (route.tab === 'local') loadLocal();
    if (route.tab === 'alerts') loadAlerts();
    if (route.tab === 'reports') loadReports();
    if (route.tab === 'gsc') loadGsc();
  }

  // Search Console insights: every query and page, what's close to page one, low click-through, falling queries, pages competing.
  function loadGsc() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/search-console').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200 || d.error) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error || 'That didn’t load') + '</b>' + (d.reconnect ? '<span>Reconnect Google in Connected accounts.</span>' : '') + '</div></div>'; return; }
      if (!d.connected) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>Connect Search Console first</b><span>Connect Google in Connected accounts and choose this client’s Search Console site.</span></div></div>'; return; }
      var t = d.totals, n = function (x) { return x == null ? '—' : num(x); };
      var delta = function (c, p, lowerBetter) { if (p == null || c == null) return ''; var dd = Math.round((c - p) * 10) / 10; if (!dd) return ''; var good = lowerBetter ? dd < 0 : dd > 0;
        return ' <span class="' + (good ? 'up' : 'down') + ' small">' + (dd > 0 ? '+' : '') + (lowerBetter ? dd : num(dd)) + '</span>'; };
      var canTrack = can('seo', 'edit');
      var qrow = function (x, i, list) { return [(canTrack ? '<input type="checkbox" data-gq="' + list + ':' + i + '" aria-label="Select ' + esc(x.key) + '"> ' : '') + esc(x.key), n(x.clicks) + delta(x.clicks, x.clicksPrev), n(x.impressions), x.ctr + '%', (x.position == null ? '—' : x.position) + delta(x.position, x.positionPrev, true)]; };
      var lists = { striking: d.striking, lowCtr: d.lowCtr, falling: d.falling, queries: d.queries };
      var html = '<div class="tiles"><div class="card tile"><span class="k">Clicks (28 days)</span><span class="v">' + num(t.clicks) + delta(t.clicks, t.clicksPrev) + '</span></div>' +
        '<div class="card tile"><span class="k">Impressions</span><span class="v">' + num(t.impressions) + delta(t.impressions, t.impressionsPrev) + '</span></div>' +
        '<div class="card tile"><span class="k">Avg. position</span><span class="v">' + t.position + delta(t.position, t.positionPrev, true) + '</span></div>' +
        '<div class="card tile"><span class="k">Anonymous queries</span><span class="v small">' + t.anonymousShare + '% of clicks</span></div></div>' +
        '<p class="small muted">' + esc(d.site) + ' · ' + esc(d.from) + ' to ' + esc(d.through) + ' vs the 28 days before · ' + num(t.queries) + ' queries, ' + num(t.pages) + ' pages</p>';
      var cols = ['Query', 'Clicks', 'Impressions', 'CTR', 'Position'];
      if (d.striking.length) html += table('Close to page one (positions 4–20 with impressions)', cols, d.striking.map(function (x, i) { return qrow(x, i, 'striking'); }));
      if (d.lowCtr.length) html += table('Top 5 but few clicks (rewrite the title and description)', cols, d.lowCtr.map(function (x, i) { return qrow(x, i, 'lowCtr'); }));
      if (d.falling.length) html += table('Falling queries', cols, d.falling.map(function (x, i) { return qrow(x, i, 'falling'); }));
      if (d.cannibal.length) html += table('Queries where several pages compete', ['Query', 'Impressions', 'Pages'], d.cannibal.map(function (x) {
        return [esc(x.query), n(x.impressions), x.pages.map(function (p) { return '<div class="small">' + esc(p.page.replace(/^https?:\/\/(www\.)?/, '')) + ' · ' + num(p.impressions) + ' impr. · pos. ' + p.position + '</div>'; }).join('')]; }));
      html += table('All queries (top 300 by clicks)', cols, d.queries.map(function (x, i) { return qrow(x, i, 'queries'); }));
      html += table('Pages (top 200 by clicks)', ['Page', 'Clicks', 'Impressions', 'CTR', 'Position'], d.pages.map(function (x) { return ['<a href="' + esc(x.key) + '" target="_blank" rel="noopener noreferrer">' + esc(x.key.replace(/^https?:\/\/(www\.)?/, '').slice(0, 80)) + '</a>', n(x.clicks) + delta(x.clicks, x.clicksPrev), n(x.impressions), x.ctr + '%', x.position + delta(x.position, x.positionPrev, true)]; }));
      if (d.devices.length) html += table('Devices', ['Device', 'Clicks', 'Impressions'], d.devices.map(function (x) { return [esc(x.device.toLowerCase()), n(x.clicks), n(x.impressions)]; }));
      if (d.countries.length) html += table('Countries', ['Country', 'Clicks', 'Impressions'], d.countries.map(function (x) { return [esc(x.country.toUpperCase()), n(x.clicks), n(x.impressions)]; }));
      if (canTrack) html += '<div class="row"><button class="btn btn-p" id="gq-track">Track selected in Keywords</button></div>';
      $('panel').innerHTML = html;
      if ($('gq-track')) $('gq-track').addEventListener('click', function () {
        var pick = []; root.querySelectorAll('[data-gq]:checked').forEach(function (c) { var v = c.dataset.gq.split(':'); var x = lists[v[0]][Number(v[1])]; if (x && pick.indexOf(x.key) < 0) pick.push(x.key); });
        if (!pick.length) return toast('Select queries first');
        api('POST', '/api/clients/' + clientId + '/keywords/track', { keywords: pick, location: 'United States', device: 'desktop' })
          .then(function (x) { toast(x.status === 200 ? x.data.added + ' keyword(s) tracked in Keywords.' : x.data.error); });
      });
    });
  }

  // Alerts: changes Ordix found for this client, and which ones this person gets by email.
  function loadAlerts() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/alerts').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, p = d.prefs || { kinds: [], email: true };
      var LBL = { rank: 'Keyword rankings (moves of 3+ places, top 10 and top 3)', ai: 'AI Overview citations gained or lost', local: 'Map-pack rankings', site: 'New high-priority site health issues', links: 'New and lost backlinks (weekly, uses DataForSEO)', mention: 'New brand mentions on the web (when the weekly look is on in Mentions)' };
      var html = '<div class="card"><div class="card-h"><h3>My alerts for this client</h3><span class="small muted">' + (d.mail ? 'Sent as one email digest each hour there’s something new' : 'Email isn’t set up on this server yet; alerts still show below') + '</span></div>' +
        '<form id="al-p" class="card-b" novalidate><ul class="checks">' + d.kinds.map(function (k) {
          return '<li><label><input type="checkbox" data-ak="' + k + '"' + (p.kinds.indexOf(k) >= 0 ? ' checked' : '') + '> ' + esc(LBL[k]) + '</label></li>'; }).join('') +
        '</ul><p><label><input type="checkbox" id="al-e"' + (p.email ? ' checked' : '') + '> Email me</label></p><button class="btn btn-p">Save</button></form></div>';
      html += d.alerts.length ? '<div class="card"><div class="card-h"><h3>Recent alerts</h3></div><div class="card-b"><ul class="checks">' + d.alerts.map(function (a) {
        return '<li><span class="pill ' + (a.good === true ? 'p-good' : a.good === false ? 'p-bad' : 'p-info') + '">' + (a.good === true ? '▲' : a.good === false ? '▼' : '•') + '</span> ' + esc(a.title) + ' <span class="small muted">' + esc(when(a.at)) + '</span></li>'; }).join('') + '</ul></div></div>'
        : '<div class="card"><div class="empty"><b>No alerts yet</b><span>' + BRAND + ' checks rankings, map grids, site health and backlinks and lists changes here.</span></div></div>';
      $('panel').innerHTML = html;
      $('al-p').addEventListener('submit', function (e) { e.preventDefault(); var ks = [];
        root.querySelectorAll('[data-ak]:checked').forEach(function (c) { ks.push(c.dataset.ak); });
        api('POST', '/api/clients/' + clientId + '/alerts/prefs', { kinds: ks, email: $('al-e').checked }).then(function (x) { toast(x.status === 200 ? 'Saved' : x.data.error); }); });
    });
  }

  // Traffic sources (Traffic Explorer): the client's own GA4 — channels, referring sites, AI assistants, landing pages.
  function loadSources() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/traffic-sources').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200 || d.error) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error || 'That didn’t load') + '</b>' + (d.reconnect ? '<span>Reconnect Google in Connected accounts.</span>' : '') + '</div></div>'; return; }
      if (!d.connected) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>Connect Google Analytics first</b><span>Connect Google in Connected accounts and choose this client’s GA4 property.</span></div></div>'; return; }
      var t = d.totals;
      function chg(c, p) { if (!p) return c ? ' <span class="small">new</span>' : ''; var x = Math.round((c - p) / p * 100); return x ? ' <span class="small ' + (x > 0 ? 'up' : 'down') + '">' + (x > 0 ? '+' : '') + x + '%</span>' : ''; }
      function rows(list, cols) { return list.length ? '<table><thead><tr>' + cols.map(function (c) { return '<th>' + c[1] + '</th>'; }).join('') + '</tr></thead><tbody>' + list.map(function (x) {
        return '<tr>' + cols.map(function (c) { return '<td>' + (typeof c[0] === 'function' ? c[0](x) : esc(x[c[0]])) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>' : '<p class="muted">None in the last 28 days.</p>'; }
      var html = '<p class="small muted">' + esc(d.property) + ' · ' + esc(d.from) + ' to ' + esc(d.through) + ', against the 28 days before</p>' +
        '<div class="tiles">' + [['Sessions', num(t.sessions) + chg(t.sessions, t.sessionsPrev)], ['Not from search', num(t.nonSearch) + (t.sessions ? ' <span class="small muted">' + Math.round(t.nonSearch / t.sessions * 100) + '%</span>' : '')],
          ['From AI assistants', num(t.ai) + chg(t.ai, t.aiPrev)]].map(function (k) { return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
      var mx = Math.max.apply(null, d.weeks.map(function (w) { return w.total; }).concat([1]));
      html += '<div class="card"><div class="card-h"><h3>Sessions by week</h3></div><div class="card-b"><svg class="spark wide" viewBox="0 0 ' + d.weeks.length * 10 + ' 40" aria-label="Sessions by week">' + d.weeks.map(function (w, i) {
        var h = Math.max(1, Math.round(w.total / mx * 40)); return '<rect x="' + i * 10 + '" y="' + (40 - h) + '" width="8" height="' + h + '"><title>' + esc(w.week) + ': ' + w.total + '</title></rect>'; }).join('') + '</svg></div></div>';
      html += '<div class="card"><div class="card-h"><h3>Channels</h3></div><div class="card-b">' + rows(d.channels, [['channel', 'Channel'], [function (x) { return num(x.sessions) + chg(x.sessions, x.sessionsPrev); }, 'Sessions'],
        [function (x) { return x.share + '%'; }, 'Share'], [function (x) { return x.sessions ? Math.round(x.engaged / x.sessions * 100) + '%' : '—'; }, 'Engaged'], [function (x) { return num(x.keyEvents); }, 'Key events']]) + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>AI assistants</h3><span class="small muted">ChatGPT, Perplexity, Gemini, Copilot, Claude and others sending visitors</span></div><div class="card-b">' +
        rows(d.ai, [['source', 'Assistant'], [function (x) { return num(x.sessions) + chg(x.sessions, x.sessionsPrev); }, 'Sessions'], [function (x) { return num(x.keyEvents); }, 'Key events']]) + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>Referring sites</h3></div><div class="card-b">' + rows(d.referrers, [['source', 'Site'], [function (x) { return num(x.sessions) + chg(x.sessions, x.sessionsPrev); }, 'Sessions'],
        [function (x) { return x.sessions ? Math.round(x.engaged / x.sessions * 100) + '%' : '—'; }, 'Engaged'], [function (x) { return num(x.keyEvents); }, 'Key events']]) + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>Landing pages</h3></div><div class="card-b">' + rows(d.landing.slice(0, 30), [['page', 'Page'], [function (x) { return num(x.sessions); }, 'Sessions'],
        [function (x) { var top = Object.keys(x.channels).sort(function (a, b) { return x.channels[b] - x.channels[a]; })[0]; return esc(top || '—'); }, 'Mostly from'], [function (x) { return num(x.keyEvents); }, 'Key events']]) + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>All sources</h3></div><div class="card-b">' + rows(d.sources.slice(0, 50), [[function (x) { return esc(x.source) + ' / ' + esc(x.medium); }, 'Source / medium'],
        [function (x) { return num(x.sessions) + chg(x.sessions, x.sessionsPrev); }, 'Sessions'], [function (x) { return num(x.keyEvents); }, 'Key events']]) + '</div></div>';
      $('panel').innerHTML = html;
    });
  }

  // Web analytics: Ordix's own privacy-first page-view script (no cookies) and what it counted.
  function loadWeb() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/web-analytics').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error || 'That didn’t load') + '</b></div></div>'; return; }
      function chg(c, p) { if (!p) return c ? ' <span class="small">new</span>' : ''; var x = Math.round((c - p) / p * 100); return x ? ' <span class="small ' + (x > 0 ? 'up' : 'down') + '">' + (x > 0 ? '+' : '') + x + '%</span>' : ''; }
      function rows(list, cols) { return list && list.length ? '<table><thead><tr>' + cols.map(function (c) { return '<th>' + c[1] + '</th>'; }).join('') + '</tr></thead><tbody>' + list.map(function (x) {
        return '<tr>' + cols.map(function (c) { return '<td>' + (typeof c[0] === 'function' ? c[0](x) : esc(x[c[0]])) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>' : '<p class="muted">None in the last 30 days.</p>'; }
      var s = d.site, tag = s ? '<script defer src="' + location.origin + '/a.js" data-site="' + s.key + '"></script>' : '';
      var btns = d.manage ? (!s ? '<button class="btn btn-p" data-wa="enable">Turn on</button>' : s.active ? '<button class="btn btn-s" data-wa="rotate">New key</button> <button class="btn btn-s" data-wa="disable">Turn off</button>' : '<button class="btn btn-p" data-wa="enable">Turn back on</button>') : '';
      var html = '<div class="card"><div class="card-h"><h3>Tracking script</h3><div class="row">' + btns + '</div></div><div class="card-b">' +
        (!d.domain ? '<p class="small">Add this client’s website address first; only pages on that domain are counted.</p>' : '') +
        (!s ? '<p class="small muted">Off. ' + (d.manage ? 'Turn it on to get a one-line script for ' + esc(d.domain || 'the site') + '.' : 'Someone who can edit Site health can turn it on.') + '</p>'
          : '<p class="small">' + (s.active ? 'On.' : 'Off: events are ignored until it’s turned back on.') + ' Paste this before &lt;/head&gt; on every page of ' + esc(d.domain || 'the site') + ':</p><pre class="code">' + esc(tag) + '</pre>' +
            '<p class="small muted">No cookies or stored IDs. A visitor is counted once a day from a hash that changes daily, so nobody can be followed across days or sites. Bots are left out.</p>') + '</div></div>';
      if (s) {
        html += '<div class="tiles">' + [['Visitors (30 days)', num(d.visitors) + chg(d.visitors, d.visitorsPrev)], ['Page views', num(d.pageviews) + chg(d.pageviews, d.pageviewsPrev)],
          ['On the site now', num(d.live)], ['From AI assistants', num((d.channels.filter(function (c) { return c.channel === 'ai'; })[0] || {}).visitors || 0)]].map(function (k) { return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
        if (!d.firstAt) html += '<div class="card"><div class="card-b"><p class="small muted">Nothing counted yet. Once the script is on the site, visits show here within a few seconds.</p></div></div>';
        else {
          var mx = Math.max.apply(null, d.days.map(function (x) { return x.visitors; }).concat([1]));
          html += '<div class="card"><div class="card-h"><h3>Visitors by day</h3></div><div class="card-b"><svg class="spark wide" viewBox="0 0 ' + Math.max(1, d.days.length) * 10 + ' 40" aria-label="Visitors by day">' + d.days.map(function (x, i) {
            var h = Math.max(1, Math.round(x.visitors / mx * 40)); return '<rect x="' + i * 10 + '" y="' + (40 - h) + '" width="8" height="' + h + '"><title>' + esc(x.day) + ': ' + x.visitors + ' visitors, ' + x.pageviews + ' views</title></rect>'; }).join('') + '</svg></div></div>';
          var dv = d.devices || {}, dt = (dv.mobile || 0) + (dv.tablet || 0) + (dv.desktop || 0) || 1;
          html += '<div class="card"><div class="card-h"><h3>Channels</h3><span class="small muted">' + ['desktop', 'mobile', 'tablet'].map(function (k) { return k + ' ' + Math.round((dv[k] || 0) / dt * 100) + '%'; }).join(' · ') + '</span></div><div class="card-b">' +
            rows(d.channels, [['channel', 'Channel'], [function (x) { return num(x.visitors) + chg(x.visitors, x.visitorsPrev); }, 'Visitors']]) + '</div></div>';
          html += '<div class="card"><div class="card-h"><h3>Sources</h3></div><div class="card-b">' + rows(d.sources, [['source', 'Source'], ['channel', 'Channel'], [function (x) { return num(x.visitors); }, 'Visitors']]) + '</div></div>';
          html += '<div class="card"><div class="card-h"><h3>Top pages</h3></div><div class="card-b">' + rows(d.pages, [['path', 'Page'], [function (x) { return num(x.pageviews); }, 'Views'], [function (x) { return num(x.visitors); }, 'Visitors']]) + '</div></div>';
          if (d.campaigns.length) html += '<div class="card"><div class="card-h"><h3>Campaigns</h3></div><div class="card-b">' + rows(d.campaigns, [['campaign', 'Campaign'], ['source', 'Source'], [function (x) { return num(x.visitors); }, 'Visitors']]) + '</div></div>';
        }
      }
      $('panel').innerHTML = html;
      Array.prototype.forEach.call($('panel').querySelectorAll('[data-wa]'), function (b) {
        b.addEventListener('click', function () {
          var a = b.getAttribute('data-wa');
          if (a === 'rotate' && !confirm('Give this site a new key? The old script stops counting until the site uses the new one.')) return;
          b.disabled = true;
          api('POST', '/api/clients/' + clientId + '/web-analytics/' + a).then(function (x) { if (x.status !== 200) toast((x.data || {}).error || 'That didn’t work'); loadWeb(); });
        });
      });
    });
  }

  // Content inventory: every page with its search clicks, what's wrong, a suggested action and the team's decision.
  function loadInventory(filter) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/inventory').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, n = d.counts; filter = filter || 'work';
      var FL = { broken: ['Broken', 'p-bad'], declining: ['Declining', 'p-bad'], no_traffic: ['No search traffic', 'p-warn'], outdated: ['Out of date', 'p-warn'], thin: ['Thin', 'p-warn'], noindex: ['Noindex', 'p-info'], canonical: ['Canonical elsewhere', 'p-info'] };
      var ACT = ['keep', 'update', 'expand', 'merge', 'redirect', 'remove'];
      var notes = [];
      if (!d.crawledAt) notes.push('No site audit yet: run one in Site health so every page is listed (until then only pages Search Console knows appear).');
      if (!d.search.connected) notes.push('Search Console isn’t connected, so clicks and “no search traffic” can’t be judged. Connect it in Connected accounts.');
      else if (d.search.error) notes.push('Search Console: ' + d.search.error);
      var html = (notes.length ? '<div class="card"><div class="card-b">' + notes.map(function (x) { return '<p class="small">' + esc(x) + '</p>'; }).join('') + '</div></div>' : '') +
        '<div class="tiles">' + [['Pages', n.pages], ['Need work', n.needsWork], ['Declining', n.declining], ['No search traffic', n.noTraffic], ['Out of date', n.outdated], ['Thin', n.thin], ['Broken', n.broken]].map(function (k) {
          return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
      var F = [['work', 'Need work'], ['all', 'All'], ['declining', 'Declining'], ['no_traffic', 'No traffic'], ['outdated', 'Out of date'], ['thin', 'Thin'], ['broken', 'Broken'], ['decided', 'Decided']];
      var list = d.pages.filter(function (p) { return filter === 'all' ? true : filter === 'work' ? p.suggest !== 'keep' : filter === 'decided' ? !!p.decision : p.flags.indexOf(filter) >= 0; });
      function num(v) { return v == null ? '—' : Number(v).toLocaleString(); }
      html += '<div class="card"><div class="card-h"><h3>Pages</h3><div class="row">' + F.map(function (b) { return '<button class="btn btn-s' + (filter === b[0] ? ' btn-p' : '') + '" data-if="' + b[0] + '">' + b[1] + '</button>'; }).join('') + '</div></div><div class="card-b">' +
        '<p class="small muted">' + (d.crawledAt ? 'Pages from the site audit of ' + esc(when(d.crawledAt)) : '') + (d.search.through ? ' · Search Console clicks: last 28 days (vs the 28 before) through ' + esc(d.search.through) : '') + '</p>' +
        (list.length ? '<table><thead><tr><th>Page</th><th>Clicks 28d</th><th>Before</th><th>90 days</th><th>Words</th><th>Updated</th><th>Suggested</th><th>Decision</th></tr></thead><tbody>' + list.slice(0, 500).map(function (p) {
          return '<tr><td><a href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">' + esc(p.title || p.key) + '</a><div class="small muted">' + esc(p.key) + (p.crawled ? '' : ' · not in the audit') + '</div>' +
            '<div>' + p.flags.map(function (f) { return '<span class="pill ' + FL[f][1] + '">' + FL[f][0] + '</span>'; }).join(' ') + '</div></td>' +
            '<td>' + num(p.clicks) + '</td><td>' + num(p.clicksPrev) + '</td><td>' + num(p.clicks90) + '</td><td>' + num(p.words) + '</td><td>' + esc(p.lastmod ? p.lastmod.slice(0, 10) : '—') + '</td>' +
            '<td><b>' + esc(p.suggest) + '</b>' + (p.why ? '<div class="small muted">' + esc(p.why) + '</div>' : '') + '</td><td>' +
            (d.edit ? '<select data-iu="' + esc(p.url) + '" aria-label="Decision for ' + esc(p.key) + '"><option value="">—</option>' + ACT.map(function (a) { return '<option' + (p.decision && p.decision.action === a ? ' selected' : '') + '>' + a + '</option>'; }).join('') + '</select>'
              : esc(p.decision ? p.decision.action : '—')) + (p.decision ? '<div class="small muted">' + esc(p.decision.by) + '</div>' : '') + '</td></tr>'; }).join('') + '</tbody></table>' +
          (list.length > 500 ? '<p class="small muted">Showing the first 500 of ' + list.length + '.</p>' : '')
          : '<p class="muted">Nothing in this view.</p>') + '</div></div>';
      $('panel').innerHTML = html;
      root.querySelectorAll('[data-if]').forEach(function (b) { b.addEventListener('click', function () { loadInventory(b.dataset.if); }); });
      root.querySelectorAll('[data-iu]').forEach(function (s) { s.addEventListener('change', function () { if (!s.value) return;
        api('POST', '/api/clients/' + clientId + '/inventory/decide', { url: s.dataset.iu, action: s.value, note: '' }).then(function (x) { toast(x.status === 200 ? 'Saved' : x.data.error); }); }); });
    });
  }

  // Keyword clusters: a keyword list grouped into topics one page can target (by wording, or by shared Google results).
  function loadClusters(openId) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/clusters').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, L = d.limits, html = '';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Group keywords into topics</h3><span class="small muted">Each topic is a page to write or improve</span></div>' +
        '<form id="cl-f" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="cl-m">Group by</label><select id="cl-m"><option value="words">Wording (free, up to ' + L.words.max.toLocaleString() + ')</option>' +
          '<option value="serp"' + (d.connected ? '' : ' disabled') + '>Google results (DataForSEO, up to ' + L.serp.max + ', about $0.002 each)</option></select></div>' +
        '<div class="field"><label for="cl-s">Keywords</label><select id="cl-s"><option value="text">Pasted below</option><option value="tracked"' + (d.tracked >= 2 ? '' : ' disabled') + '>Tracked keywords (' + d.tracked + ')</option></select></div>' +
        '<div class="field full"><label for="cl-n">Name (optional)</label><input id="cl-n" maxlength="120"></div>' +
        '<div class="field full"><label for="cl-t">Keywords, one per line</label><textarea id="cl-t" rows="8" placeholder="temp agency phoenix\ntemporary staffing agency phoenix\nforklift jobs"></textarea></div></div>' +
        '<p class="small muted">Google results: keywords whose top 10 share at least 3 pages go together, so one page can rank for all of them. ' + (d.connected ? '' : 'Needs the agency’s DataForSEO login (Competitors tab, owner).') + '</p>' +
        '<button class="btn btn-p">Group</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Past groupings</h3></div><div class="card-b">' + (d.runs.length ? '<table><thead><tr><th>Name</th><th>By</th><th>Keywords</th><th>Topics</th><th>Cost</th><th>Run</th><th></th></tr></thead><tbody>' + d.runs.map(function (x) {
        return '<tr><td>' + esc(x.name) + '</td><td>' + (x.method === 'serp' ? 'Google results' : 'Wording') + '</td><td>' + x.keywords + '</td><td>' + x.clusters + '</td><td>$' + Number(x.cost).toFixed(2) + '</td><td>' + esc(when(x.at)) + '</td><td><button class="btn btn-s" data-co="' + x.id + '">Open</button></td></tr>'; }).join('') + '</tbody></table>'
        : '<p class="muted">No groupings yet.</p>') + '</div></div><div id="cl-out"></div>';
      $('panel').innerHTML = html;
      var cf = $('cl-f');
      if (cf) {
        $('cl-s').addEventListener('change', function () { $('cl-t').disabled = $('cl-s').value === 'tracked'; });
        cf.addEventListener('submit', function (e) { e.preventDefault(); var btn = cf.querySelector('button'); btn.disabled = true; btn.textContent = 'Grouping…';
          api('POST', '/api/clients/' + clientId + '/clusters', { name: $('cl-n').value, method: $('cl-m').value, source: $('cl-s').value, text: $('cl-t').value }).then(function (x) {
            if (x.status !== 200) { btn.disabled = false; btn.textContent = 'Group'; toast(x.data.error); return; }
            toast(x.data.keywords + ' keywords in ' + x.data.clusters + ' topics' + (x.data.cost ? ' ($' + Number(x.data.cost).toFixed(2) + ')' : '')); loadClusters(x.data.id); }); });
      }
      root.querySelectorAll('[data-co]').forEach(function (b) { b.addEventListener('click', function () { showClusters(b.dataset.co); }); });
      if (openId) showClusters(openId);
    });
  }
  function showClusters(id) {
    api('GET', '/api/clusters/' + id).then(function (r) {
      if (!$('cl-out')) return;
      if (r.status !== 200) { toast(r.data.error); return; }
      var g = r.data, multi = g.clusters.filter(function (c) { return c.keywords.length > 1; }), single = g.clusters.filter(function (c) { return c.keywords.length === 1; });
      function vol(v) { return v == null ? '—' : Number(v).toLocaleString(); }
      $('cl-out').innerHTML = '<div class="card"><div class="card-h"><h3>' + esc(g.name) + '</h3><span class="small muted">' + g.clusters.length + ' topics from ' + g.keywords + ' keywords · ' + (g.method === 'serp' ? 'by Google results' : 'by wording') + '</span></div><div class="card-b">' +
        multi.map(function (c) {
          return '<details class="cluster"><summary><b>' + esc(c.name) + '</b> <span class="small muted">' + c.keywords.length + ' keywords · ' + vol(c.volume) + ' searches/mo' + (c.intent ? ' · ' + esc(c.intent) : '') + '</span></summary>' +
            (c.pages.length ? '<p class="small muted">Pages ranking for these now: ' + c.pages.map(esc).join(', ') + '</p>' : '') +
            '<table><thead><tr><th>Keyword</th><th>Searches/mo</th><th>Difficulty</th><th>Intent</th></tr></thead><tbody>' + c.keywords.map(function (k) {
              return '<tr><td>' + esc(k.keyword) + '</td><td>' + vol(k.volume) + '</td><td>' + (k.difficulty == null ? '—' : k.difficulty) + '</td><td>' + esc(k.intent || '—') + '</td></tr>'; }).join('') + '</tbody></table></details>'; }).join('') +
        (single.length ? '<h4>On their own (' + single.length + ')</h4><p class="small">' + single.map(function (c) { return esc(c.name); }).join(' · ') + '</p>' : '') +
        (multi.length ? '' : '<p class="muted">No keywords grouped together.</p>') + '</div></div>';
    });
  }

  // Portfolios: named groups of sites tracked together over time (snapshots of the batch metrics, weekly or by hand).
  function loadPortfolios(openId) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/portfolios').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, html = '';
      function n(v) { return v == null ? '—' : Number(v).toLocaleString(); }
      function ch(c, p) { if (c == null || p == null || c === p) return ''; var up = c > p; return ' <span class="small ' + (up ? 'up' : 'down') + '">' + (up ? '▲' : '▼') + ' ' + Number(Math.abs(c - p)).toLocaleString() + '</span>'; }
      html += '<div class="card"><div class="card-h"><h3>Portfolios</h3><span class="small muted">Groups of up to ' + d.maxSites + ' sites tracked together · ' + d.portfolios.length + ' of ' + d.max +
        (d.connected ? '' : ' · refreshing needs the agency’s DataForSEO login (Competitors tab, owner)') + '</span></div><div class="card-b">' +
        (d.portfolios.length ? '<table><thead><tr><th>Portfolio</th><th>Sites</th><th>Organic traffic / mo</th><th>Keywords</th><th>Referring domains</th><th>Avg authority</th><th>Updated</th><th></th></tr></thead><tbody>' + d.portfolios.map(function (p) {
          var t = p.last ? p.last.totals : null, v = p.prev || {};
          return '<tr><td><b>' + esc(p.name) + '</b>' + (p.weekly ? '<div class="small muted">weekly</div>' : '') + '</td><td>' + p.count + '</td>' +
            (t ? '<td>' + n(t.traffic) + ch(t.traffic, v.traffic) + '</td><td>' + n(t.keywords) + ch(t.keywords, v.keywords) + '</td><td>' + n(t.refDomains) + ch(t.refDomains, v.refDomains) + '</td><td>' + n(t.avgRank) + ch(t.avgRank, v.avgRank) + '</td><td>' + esc(when(p.last.at)) + '</td>'
              : '<td colspan="5" class="muted">Not refreshed yet</td>') + '<td><button class="btn btn-s" data-po="' + p.id + '">Open</button></td></tr>'; }).join('') + '</tbody></table>'
          : '<p class="muted">No portfolios yet. Group the client’s own sites, its competitors, or any list of domains to watch them together.</p>') + '</div></div>';
      if (d.edit && d.portfolios.length < d.max) html += '<div class="card"><div class="card-h"><h3>New portfolio</h3><div class="row">' +
          (d.domain ? '<button class="btn btn-s" data-pq="own">Our sites</button>' : '') + (d.rivals.length ? ' <button class="btn btn-s" data-pq="rivals">Client and competitors</button>' : '') + '</div></div>' +
        '<form id="pf-f" class="card-b" novalidate><div class="form-grid"><div class="field full"><label for="pf-n">Name</label><input id="pf-n" maxlength="120" placeholder="Phoenix staffing competitors"></div>' +
        '<div class="field full"><label for="pf-t">Domains or page addresses, one per line</label><textarea id="pf-t" rows="6" placeholder="example.com"></textarea></div>' +
        '<div class="field full"><label><input type="checkbox" id="pf-w" checked> Refresh weekly after the first refresh (charged to DataForSEO, about $0.10 per 1,000 sites)</label></div></div><button class="btn btn-p">Create</button></form></div>';
      html += '<div id="pf-out"></div>';
      $('panel').innerHTML = html;
      root.querySelectorAll('[data-pq]').forEach(function (b) { b.addEventListener('click', function () {
        if (b.dataset.pq === 'own') { $('pf-n').value = 'Our sites'; $('pf-t').value = d.domain; } else { $('pf-n').value = 'Competitors'; $('pf-t').value = [d.domain].concat(d.rivals).filter(Boolean).join('\n'); }
      }); });
      var f = $('pf-f');
      if (f) f.addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/portfolios', { name: $('pf-n').value, text: $('pf-t').value, weekly: $('pf-w').checked }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error);
          toast('Created with ' + x.data.sites + ' site' + (x.data.sites === 1 ? '' : 's') + (x.data.invalid.length ? ' · skipped: ' + x.data.invalid.slice(0, 3).join(', ') : ''));
          loadPortfolios(x.data.id); }); });
      root.querySelectorAll('[data-po]').forEach(function (b) { b.addEventListener('click', function () { showPortfolio(b.dataset.po); }); });
      if (openId) showPortfolio(openId);
    });
  }
  function showPortfolio(id) {
    api('GET', '/api/portfolios/' + id).then(function (r) {
      var box = $('pf-out'); if (!box) return;
      if (r.status !== 200) { box.innerHTML = '<div class="card"><div class="card-b err">' + esc((r.data || {}).error) + '</div></div>'; return; }
      var p = r.data, snaps = p.snapshots, last = snaps.length ? snaps[snaps.length - 1] : null;
      function n(v) { return v == null ? '—' : Number(v).toLocaleString(); }
      function ch(c, v) { if (c == null || v == null || c === v) return ''; var up = c > v; return ' <span class="small ' + (up ? 'up' : 'down') + '">' + (up ? '▲' : '▼') + Number(Math.abs(c - v)).toLocaleString() + '</span>'; }
      var html = '<div class="card"><div class="card-h"><h3>' + esc(p.name) + '</h3><div class="row">' + (p.edit ? '<button class="btn btn-s btn-p" id="pf-r"' + (p.today || !p.connected ? ' disabled' : '') + '>' + (p.today ? 'Refreshed today' : 'Refresh now') + '</button>' +
        ' <button class="btn btn-s" id="pf-wk">' + (p.weekly ? 'Stop weekly' : 'Refresh weekly') + '</button> <button class="btn btn-s" id="pf-e">Edit sites</button> <button class="btn btn-s" id="pf-a">Archive</button>' : '') + '</div></div>';
      if (last) {
        var t = last.totals;
        html += '<div class="tiles">' + [['Sites', n(t.sites)], ['Organic traffic / mo', n(t.traffic)], ['Organic keywords', n(t.keywords)], ['Paid traffic / mo', n(t.paidTraffic)], ['Referring domains', n(t.refDomains)], ['Avg authority', n(t.avgRank)]]
          .map(function (k) { return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
        if (snaps.length > 1) { var mx = Math.max.apply(null, snaps.map(function (s) { return s.totals.traffic || 0; }).concat([1]));
          html += '<div class="card-b"><p class="small muted">Combined organic traffic per refresh</p><svg class="spark wide" viewBox="0 0 ' + snaps.length * 10 + ' 40" aria-label="Combined organic traffic per refresh">' + snaps.map(function (s, i) {
            var h = Math.max(1, Math.round((s.totals.traffic || 0) / mx * 40)); return '<rect x="' + i * 10 + '" y="' + (40 - h) + '" width="8" height="' + h + '"><title>' + esc(s.at.slice(0, 10)) + ': ' + n(s.totals.traffic) + '</title></rect>'; }).join('') + '</svg></div>'; }
        html += '<div class="card-b"><p class="small muted">Last refresh ' + esc(when(last.at)) + ' by ' + esc(last.by) + ' · $' + Number(last.cost).toFixed(2) + ' · changes are against the refresh before</p><div class="tw"><table><thead><tr><th>Site</th><th>Authority</th><th>Backlinks</th><th>Referring domains</th><th>Spam</th><th>Organic traffic</th><th>Keywords</th><th>Paid traffic</th></tr></thead><tbody>' +
          p.rows.map(function (x) { var v = x.prev || {}; return '<tr><td>' + esc(x.target) + '</td><td>' + n(x.rank) + ch(x.rank, v.rank) + '</td><td>' + n(x.backlinks) + '</td><td>' + n(x.refDomains) + ch(x.refDomains, v.refDomains) + '</td><td>' + n(x.spam) + '</td><td>' + n(x.traffic) + ch(x.traffic, v.traffic) + '</td><td>' + n(x.keywords) + '</td><td>' + n(x.paidTraffic) + '</td></tr>'; }).join('') +
          '</tbody></table></div></div>';
      } else html += '<div class="card-b"><p class="muted">' + p.targets.length + ' sites, not refreshed yet.' + (p.connected ? '' : ' Refreshing needs the agency’s DataForSEO login.') + '</p></div>';
      html += '<div class="card-b" id="pf-ed" hidden><div class="field"><label for="pf-et">Sites, one per line</label><textarea id="pf-et" rows="6">' + esc(p.targets.map(function (x) { return x.target; }).join('\n')) + '</textarea></div><button class="btn btn-s btn-p" id="pf-es">Save sites</button></div></div>';
      box.innerHTML = html;
      var post = function (body) { return api('POST', '/api/portfolios/' + id, body).then(function (x) { if (x.status !== 200) toast(x.data.error); else loadPortfolios(body.archive ? null : id); }); };
      if ($('pf-r')) $('pf-r').addEventListener('click', function () { this.disabled = true; this.textContent = 'Refreshing…';
        api('POST', '/api/portfolios/' + id + '/refresh').then(function (x) { if (x.status !== 200) toast(x.data.error); else toast('Refreshed ($' + Number(x.data.cost).toFixed(2) + ')'); loadPortfolios(id); }); });
      if ($('pf-wk')) $('pf-wk').addEventListener('click', function () { post({ weekly: !p.weekly }); });
      if ($('pf-e')) $('pf-e').addEventListener('click', function () { $('pf-ed').hidden = !$('pf-ed').hidden; });
      if ($('pf-es')) $('pf-es').addEventListener('click', function () { post({ text: $('pf-et').value }); });
      if ($('pf-a')) $('pf-a').addEventListener('click', function () { if (confirm('Archive “' + p.name + '”? Its history is kept.')) post({ archive: true }); });
    });
  }

  // Ad research: who runs Google text ads and Shopping ads for the client's keywords, with the ad text (043).
  function loadAdResearch(openId) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/ad-research').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, html = '';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Research ads</h3><span class="small muted">' + (d.connected ? 'Up to ' + d.max + ' keywords · ' + d.today + ' of ' + d.perDay + ' runs today · about $0.002 per keyword' : 'Needs the agency’s DataForSEO login (Competitors tab, owner)') + '</span></div>' +
        '<form id="ar-f" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="ar-s">Keywords</label><select id="ar-s"><option value="list">Paste a list</option>' + (d.trackedCount ? '<option value="tracked">Tracked keywords (top ' + Math.min(d.trackedCount, d.max) + ' by volume)</option>' : '') + '</select></div>' +
        '<div class="field"><label for="ar-l">Location</label><input id="ar-l" value="United States" placeholder="Phoenix,Arizona,United States"></div>' +
        '<div class="field full" id="ar-tw"><label for="ar-t">Keywords, one per line</label><textarea id="ar-t" rows="5" placeholder="emergency plumber\nwater heater repair"></textarea></div></div>' +
        '<button class="btn btn-p"' + (d.connected ? '' : ' disabled') + '>Find ads</button> <span class="small muted">Google desktop results. Ads change with the time of day and the searcher, so a run is a snapshot.</span></form></div>';
      html += '<div id="ar-out"></div>';
      if (d.runs.length) html += '<div class="card"><div class="card-h"><h3>Past runs</h3></div><div class="card-b"><table><thead><tr><th>Run</th><th>Location</th><th class="num">Keywords</th><th class="num">Advertisers</th><th class="num">Cost</th><th></th></tr></thead><tbody>' +
        d.runs.map(function (x) { return '<tr><td>' + esc(when(x.at)) + ' · ' + esc(x.by) + '</td><td>' + esc(x.location || '') + '</td><td class="num">' + (x.error ? '<span class="err">' + esc(x.error) + '</span>' : x.keywords) + '</td><td class="num">' + (x.error ? '' : x.advertisers) +
          '</td><td class="num">$' + Number(x.cost).toFixed(3) + '</td><td>' + (x.error ? '' : '<button class="btn btn-s" data-ar="' + x.id + '">Open</button>') + '</td></tr>'; }).join('') + '</tbody></table></div></div>';
      $('panel').innerHTML = html;
      var sel = $('ar-s');
      if (sel) sel.addEventListener('change', function () { $('ar-tw').hidden = sel.value === 'tracked'; });
      var fm = $('ar-f');
      if (fm) fm.addEventListener('submit', function (e) { e.preventDefault(); var btn = fm.querySelector('button'); btn.disabled = true; btn.textContent = 'Searching…';
        api('POST', '/api/clients/' + clientId + '/ad-research', { source: sel.value, text: $('ar-t').value, location: $('ar-l').value }).then(function (x) {
          if (x.status !== 200) { btn.disabled = false; btn.textContent = 'Find ads'; toast(x.data.error); return; }
          toast(x.data.advertisers.length + ' advertisers on ' + x.data.withAds + ' of ' + x.data.keywords.length + ' keywords ($' + Number(x.data.cost).toFixed(3) + ')');
          loadAdResearch(x.data.id); }); });
      $('panel').querySelectorAll('[data-ar]').forEach(function (b) { b.addEventListener('click', function () { showAdRun(b.dataset.ar); }); });
      if (openId) showAdRun(openId); else if (d.latest) drawAdRun(d.latest);
    });
  }
  function showAdRun(id) { api('GET', '/api/ad-research/' + id).then(function (r) { if (r.status !== 200) { toast(r.data.error); return; } drawAdRun(r.data); }); }
  function drawAdRun(x) {
    var box = $('ar-out'); if (!box) return;
    var tag = function (a) { return (a.client ? ' <span class="pill p-info">client</span>' : '') + (a.competitor ? ' <span class="pill p-warn">competitor</span>' : '') + (a.new ? ' <span class="pill p-good">new</span>' : ''); };
    var html = '<div class="card"><div class="card-h"><h3>Advertisers</h3><span class="small muted">' + esc(x.location) + ' · ' + esc(when(x.at)) + ' · ads on ' + x.withAds + ' of ' + x.keywords.length + ' keywords, Shopping on ' + x.withShopping + '</span></div><div class="card-b">' +
      (x.advertisers.length ? '<div class="tw"><table><thead><tr><th>Advertiser</th><th class="num">Keywords</th><th class="num">Share</th><th class="num">At the top</th><th class="num">Avg ad position</th><th>Example ad</th></tr></thead><tbody>' +
        x.advertisers.map(function (a) { return '<tr><td>' + esc(a.domain) + tag(a) + '</td><td class="num">' + a.keywords + '</td><td class="num">' + a.share + '%</td><td class="num">' + a.top + '</td><td class="num">' + a.avgRank +
          '</td><td class="small"><b>' + esc(a.title) + '</b><br><span class="muted">' + esc(a.description) + '</span></td></tr>'; }).join('') + '</tbody></table></div>'
        : '<p class="muted">No text ads showed for these keywords in this location.</p>') + '</div></div>';
    if (x.sellers.length) html += '<div class="card"><div class="card-h"><h3>Shopping sellers</h3></div><div class="card-b"><table><thead><tr><th>Seller</th><th class="num">Keywords</th><th class="num">Products</th><th>Prices seen</th></tr></thead><tbody>' +
      x.sellers.map(function (s) { return '<tr><td>' + esc(s.seller) + '</td><td class="num">' + s.keywords + '</td><td class="num">' + s.products + '</td><td class="small">' + esc(s.prices.join(', ')) + '</td></tr>'; }).join('') + '</tbody></table></div></div>';
    html += '<div class="card"><div class="card-h"><h3>By keyword</h3></div><div class="card-b">' + x.keywords.map(function (k) {
      return '<details class="small"><summary><b>' + esc(k.keyword) + '</b> · ' + k.ads.length + ' ad' + (k.ads.length === 1 ? '' : 's') + (k.shopping.length ? ' · ' + k.shopping.length + ' products' : '') + '</summary>' +
        k.ads.map(function (a) { return '<div class="fix"><span class="pill">' + (a.where === 'top' ? 'Top' : 'Bottom') + ' ' + a.rank + '</span> <b>' + esc(a.title) + '</b> <span class="mono muted">' + esc(a.domain) + '</span><p>' + esc(a.description) + '</p></div>'; }).join('') +
        (k.shopping.length ? '<ul>' + k.shopping.map(function (p) { return '<li>' + esc(p.title) + ' · ' + esc(p.seller) + (p.price ? ' · ' + esc(p.price) : '') + '</li>'; }).join('') + '</ul>' : '') +
        (k.ads.length || k.shopping.length ? '' : '<p class="muted">No ads.</p>') + '</details>'; }).join('') + '</div></div>';
    box.innerHTML = html;
  }
  // Batch analysis: metrics for up to 2,000 domains or page URLs at once, kept per client, downloadable as CSV.
  function loadBatch(openId) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/batch').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, html = '';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Analyse a list</h3><span class="small muted">' + (d.connected ? 'Up to ' + d.max.toLocaleString() + ' domains or page addresses · ' + d.today + ' of ' + d.perDay + ' batches today · about $0.10 per 1,000' : 'Needs the agency’s DataForSEO login (Competitors tab, owner)') + '</span></div>' +
        '<form id="bt-f" class="card-b" novalidate><div class="form-grid"><div class="field full"><label for="bt-n">Name (optional)</label><input id="bt-n" maxlength="120" placeholder="Link prospects, December"></div>' +
        '<div class="field full"><label for="bt-t">Domains or page addresses, one per line</label><textarea id="bt-t" rows="8" placeholder="example.com\nhttps://news.example/article"></textarea></div></div>' +
        '<button class="btn btn-p"' + (d.connected ? '' : ' disabled') + '>Analyse</button> <span class="small muted" id="bt-c"></span></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Past batches</h3></div><div class="card-b">' + (d.batches.length ? '<table><thead><tr><th>Name</th><th>Targets</th><th>Cost</th><th>Run</th><th></th></tr></thead><tbody>' + d.batches.map(function (b) {
        return '<tr><td>' + esc(b.name) + '</td><td>' + b.targets + '</td><td>$' + Number(b.cost).toFixed(2) + '</td><td>' + esc(when(b.at)) + ' · ' + esc(b.by) + '</td><td class="row"><button class="btn btn-s" data-bo="' + b.id + '">Open</button><a class="btn btn-s" href="/api/batches/' + b.id + '/csv">CSV</a></td></tr>'; }).join('') + '</tbody></table>'
        : '<p class="muted">No batches yet.</p>') + '</div></div><div id="bt-out"></div>';
      $('panel').innerHTML = html;
      var t = $('bt-t');
      if (t) t.addEventListener('input', function () { var c = t.value.split(/[\s,;]+/).filter(Boolean).length; $('bt-c').textContent = c ? c.toLocaleString() + ' entered' : ''; });
      var bf = $('bt-f');
      if (bf) bf.addEventListener('submit', function (e) { e.preventDefault(); var btn = bf.querySelector('button'); btn.disabled = true; btn.textContent = 'Analysing…';
        api('POST', '/api/clients/' + clientId + '/batch', { name: $('bt-n').value, text: t.value }).then(function (x) {
          if (x.status !== 200) { btn.disabled = false; btn.textContent = 'Analyse'; toast(x.data.error); return; }
          toast(x.data.targets + ' analysed ($' + Number(x.data.cost).toFixed(2) + ')' + (x.data.invalidCount ? ' · ' + x.data.invalidCount + ' skipped: ' + x.data.invalid.slice(0, 3).join(', ') : ''));
          loadBatch(x.data.id); }); });
      root.querySelectorAll('[data-bo]').forEach(function (b) { b.addEventListener('click', function () { showBatch(b.dataset.bo); }); });
      if (openId) showBatch(openId);
    });
  }
  function showBatch(id, sortKey) {
    api('GET', '/api/batches/' + id).then(function (r) {
      if (!$('bt-out')) return;
      if (r.status !== 200) { toast(r.data.error); return; }
      var b = r.data, key = sortKey || 'rank';
      var cols = [['target', 'Target'], ['rank', 'Authority'], ['refDomains', 'Ref. domains'], ['backlinks', 'Backlinks'], ['spam', 'Spam'], ['traffic', 'Organic traffic/mo'], ['keywords', 'Keywords'], ['paidTraffic', 'Paid traffic/mo']];
      var rows = b.rows.slice().sort(function (x, y) { return key === 'target' ? String(x.target).localeCompare(y.target) : (y[key] == null ? -1 : y[key]) - (x[key] == null ? -1 : x[key]); });
      function fmt(v) { return v == null ? '—' : Number(v).toLocaleString(); }
      $('bt-out').innerHTML = '<div class="card"><div class="card-h"><h3>' + esc(b.name) + '</h3><a class="btn btn-s" href="/api/batches/' + b.id + '/csv">Download CSV</a></div><div class="card-b">' +
        '<p class="small muted">Authority is DataForSEO’s rank (0-1000); spam score 0-100 (higher is worse); traffic is an estimate from Google US rankings. Click a column to sort.</p>' +
        '<table><thead><tr>' + cols.map(function (c) { return '<th><button class="linkish" data-bs="' + c[0] + '">' + c[1] + (key === c[0] ? ' ▾' : '') + '</button></th>'; }).join('') + '</tr></thead><tbody>' +
        rows.slice(0, 2000).map(function (x) { return '<tr><td>' + (x.type === 'page' ? '<a href="' + esc(x.target) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(x.target) + '</a>' : esc(x.target)) + '</td>' +
          cols.slice(1).map(function (c) { return '<td>' + (c[0] === 'spam' && x.spam >= 60 ? '<span class="pill p-bad">' + x.spam + '</span>' : fmt(x[c[0]])) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div></div>';
      $('bt-out').querySelectorAll('[data-bs]').forEach(function (h) { h.addEventListener('click', function () { showBatch(id, h.dataset.bs); }); });
    });
  }

  // Mentions (Content Explorer): pages that name the brand, whether they link to the site, and link prospects.
  function loadMentions(filter) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/mentions').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, w = d.watch, n = d.counts, ro = d.edit ? '' : ' disabled';
      filter = filter || 'all';
      var html = '<div class="card"><div class="card-h"><h3>What to look for</h3><span class="small muted">' + (d.connected ? 'DataForSEO · $' + Number(d.spentThisMonth).toFixed(2) + ' this month' + (d.searchedAt ? ' · last searched ' + esc(when(d.searchedAt)) : '') : 'Searching needs the agency’s DataForSEO login (Competitors tab, owner)') + '</span></div>' +
        '<form id="mn-w" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field full"><label for="mn-t">Names to look for (up to 5, one per line; searched as exact phrases)</label><textarea id="mn-t" rows="3"' + ro + '>' + esc(w.terms.join('\n')) + '</textarea></div>' +
        '<div class="field full"><label for="mn-x">Sites to leave out (the client’s own site is always left out)</label><input id="mn-x" placeholder="facebook.com, yelp.com" value="' + esc(w.exclude.join(', ')) + '"' + ro + '></div></div>' +
        '<p><label><input type="checkbox" id="mn-wk"' + (w.weekly ? ' checked' : '') + ro + '> Look again every week and alert on new mentions</label></p>' +
        (d.edit ? '<div class="row"><button class="btn btn-s">Save</button><button type="button" class="btn btn-s btn-p" id="mn-s"' + (d.connected ? '' : ' disabled') + '>Search now</button>' +
          '<button type="button" class="btn btn-s" id="mn-c"' + (n.unchecked && d.domain ? '' : ' disabled') + '>Check links (' + n.unchecked + ' to check)</button></div>' : '') + '</form></div>';
      html += '<div class="tiles">' + [['Mentions', n.all], ['Link to the site', n.linked], ['Link prospects', n.prospects], ['Positive', n.positive], ['Negative', n.negative]].map(function (k) {
        return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
      var list = d.mentions.filter(function (x) { return filter === 'prospects' ? x.links === false : filter === 'negative' ? x.sentiment === 'negative' : filter === 'linked' ? x.links === true : true; });
      html += '<div class="card"><div class="card-h"><h3>Pages that mention the brand</h3><div class="row">' + [['all', 'All'], ['prospects', 'Link prospects'], ['linked', 'Linking'], ['negative', 'Negative']].map(function (b) {
        return '<button class="btn btn-s' + (filter === b[0] ? ' btn-p' : '') + '" data-mf="' + b[0] + '">' + b[1] + '</button>'; }).join('') + '</div></div><div class="card-b">' +
        (list.length ? '<table><thead><tr><th>Page</th><th>Published</th><th>Tone</th><th>Link</th><th></th></tr></thead><tbody>' + list.map(function (x) {
          var link = x.links === true ? '<span class="pill p-good">Links to you</span>' : x.links === false ? '<span class="pill p-warn">No link</span>' : x.checked ? '<span class="pill p-info" title="' + esc(x.error || '') + '">Couldn’t read</span>' : '<span class="muted small">Not checked</span>';
          var tone = x.sentiment === 'positive' ? '<span class="pill p-good">Positive</span>' : x.sentiment === 'negative' ? '<span class="pill p-bad">Negative</span>' : '<span class="muted small">Neutral</span>';
          return '<tr><td><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(x.title || x.url) + '</a><div class="small muted">' + esc(x.domain) + (x.rank != null ? ' · rank ' + x.rank : '') + ' · “' + esc(x.term) + '”</div>' +
            (x.snippet ? '<div class="small">' + esc(x.snippet) + '</div>' : '') + '</td><td>' + esc(x.published ? when(x.published) : '—') + '</td><td>' + tone + '</td><td>' + link + '</td><td>' +
            (d.edit && x.links === false ? (x.outreach ? '<span class="small muted">In outreach</span>' : '<button class="btn btn-s" data-mo="' + x.id + '">Add to outreach</button>') : '') + '</td></tr>'; }).join('') + '</tbody></table>'
          : '<p class="muted">' + (n.all ? 'Nothing in this view.' : 'No mentions yet. Save the names to look for, then Search now.') + '</p>') + '</div></div>';
      $('panel').innerHTML = html;
      function lines(v) { return v.split(/\n|,/).map(function (x) { return x.trim(); }).filter(Boolean); }
      var wf = $('mn-w');
      wf.addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/mentions/watch', { terms: $('mn-t').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean), exclude: lines($('mn-x').value), weekly: $('mn-wk').checked }).then(function (x) {
          toast(x.status === 200 ? 'Saved' : x.data.error); if (x.status === 200) loadMentions(filter); }); });
      function busy(id, label, path) { var b = $(id); if (!b) return; b.addEventListener('click', function () { b.disabled = true; b.textContent = label;
        api('POST', '/api/clients/' + clientId + '/mentions/' + path).then(function (x) {
          if (x.status !== 200) { toast(x.data.error); loadMentions(filter); return; }
          toast(path === 'search' ? x.data.added + ' new of ' + x.data.found + ' found ($' + Number(x.data.cost).toFixed(2) + ')' : x.data.checked + ' checked, ' + x.data.linked + ' link to the site'); loadMentions(filter); }); }); }
      busy('mn-s', 'Searching…', 'search'); busy('mn-c', 'Checking…', 'check');
      root.querySelectorAll('[data-mf]').forEach(function (b) { b.addEventListener('click', function () { loadMentions(b.dataset.mf); }); });
      root.querySelectorAll('[data-mo]').forEach(function (b) { b.addEventListener('click', function () { b.disabled = true;
        api('POST', '/api/mentions/' + b.dataset.mo + '/outreach').then(function (x) { toast(x.status === 200 ? (x.data.added ? 'Added to Backlinks outreach' : 'Already in outreach') : x.data.error); loadMentions(filter); }); }); });
    });
  }

  // Reports: white-label PDFs made now or on a schedule, emailed with the agency's name.
  function loadReports() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/reports').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, ro = d.edit ? '' : ' disabled';
      function boxes(pre, chosen) { return '<ul class="checks">' + d.sections.map(function (x) {
        return '<li><label><input type="checkbox" data-' + pre + '="' + x.key + '"' + (!chosen || chosen.indexOf(x.key) >= 0 ? ' checked' : '') + ro + '> ' + esc(x.name) + '</label></li>'; }).join('') + '</ul>'; }
      function picked(pre) { var a = []; root.querySelectorAll('[data-' + pre + ']:checked').forEach(function (c) { a.push(c.getAttribute('data-' + pre)); }); return a; }
      function emails(v) { return v.split(/[\s,;]+/).filter(Boolean); }
      var mailNote = d.mail ? '' : '<p class="small muted">Email isn’t set up on this server yet, so reports can be downloaded but not sent.</p>';
      var html = '';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Make a report now</h3><span class="small muted">A PDF with ' + esc(S.agency.name) + '’s name and colour</span></div>' +
        '<form id="rp-m" class="card-b" novalidate>' + boxes('rs', null) +
        '<div class="form-grid"><div class="field"><label for="rp-per">Period</label><select id="rp-per"><option value="last_month">Last month</option><option value="last_30">Last 30 days</option><option value="last_7">Last 7 days</option></select></div>' +
        '<div class="field"><label for="rp-to">Email to (optional)</label><input id="rp-to" placeholder="client@example.com, boss@example.com"' + (d.mail ? '' : ' disabled') + '></div>' +
        '<div class="field full"><label for="rp-n">Note at the top (optional)</label><textarea id="rp-n" maxlength="2000" rows="3"></textarea></div></div>' + mailNote +
        '<button class="btn btn-p">Make PDF</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Scheduled reports</h3><span class="small muted">Weekly ones go out Mondays; monthly ones on the 1st</span></div><div class="card-b">' +
        (d.schedules.length ? '<table><thead><tr><th>Name</th><th>How often</th><th>To</th><th>Next</th><th></th></tr></thead><tbody>' + d.schedules.map(function (s) {
          return '<tr><td>' + esc(s.name) + '</td><td>' + (s.frequency === 'weekly' ? 'Weekly' : 'Monthly') + '</td><td>' + esc(s.recipients.join(', ') || '—') + '</td><td>' + (s.active ? esc(when(s.nextRunAt)) : '<span class="pill p-warn">Off</span>') + '</td><td>' +
            (d.edit ? '<button class="btn btn-s" data-rsw="' + s.id + '">' + (s.active ? 'Turn off' : 'Turn on') + '</button>' : '') + '</td></tr>'; }).join('') + '</tbody></table>' : '<p class="muted">No schedules yet.</p>') +
        (d.edit ? '<form id="rp-s" novalidate><h4>New schedule</h4>' + boxes('ss', ['search', 'keywords', 'ai', 'site']) +
          '<div class="form-grid"><div class="field"><label for="rs-n">Name</label><input id="rs-n" maxlength="120" placeholder="Monthly report"></div>' +
          '<div class="field"><label for="rs-f">How often</label><select id="rs-f"><option value="monthly">Monthly</option><option value="weekly">Weekly</option></select></div>' +
          '<div class="field full"><label for="rs-to">Email to</label><input id="rs-to" placeholder="client@example.com"></div>' +
          '<div class="field full"><label for="rs-note">Note (optional)</label><textarea id="rs-note" maxlength="2000" rows="2"></textarea></div></div>' + mailNote +
          '<button class="btn btn-s btn-p">Add schedule</button></form>' : '') + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>Reports made</h3></div><div class="card-b">' + (d.reports.length ? '<table><thead><tr><th>Report</th><th>Made</th><th>Sent to</th><th></th></tr></thead><tbody>' + d.reports.map(function (x) {
        return '<tr><td>' + esc(x.title) + '</td><td>' + esc(when(x.at)) + '</td><td>' + (x.sends.length ? x.sends.map(function (y) { return esc(y.to) + (y.status === 'sent' ? '' : ' <span class="pill p-bad">' + esc(y.status) + '</span>'); }).join(', ') : '—') + '</td><td class="row">' +
          '<a class="btn btn-s" href="/api/reports/' + x.id + '/pdf">Download</a>' + (d.edit && d.mail ? '<button class="btn btn-s" data-rsend="' + x.id + '">Email</button>' : '') + '</td></tr>'; }).join('') + '</tbody></table>'
        : '<p class="muted">No reports yet.</p>') + '</div></div>';
      $('panel').innerHTML = html;
      var mk = $('rp-m');
      if (mk) mk.addEventListener('submit', function (e) { e.preventDefault(); var btn = mk.querySelector('button'); btn.disabled = true; btn.textContent = 'Making…';
        api('POST', '/api/clients/' + clientId + '/reports', { sections: picked('rs'), period: $('rp-per').value, note: $('rp-n').value, recipients: d.mail ? emails($('rp-to').value) : [] }).then(function (x) {
          if (x.status !== 200) { btn.disabled = false; btn.textContent = 'Make PDF'; toast(x.data.error); return; }
          toast(x.data.sent ? 'Made and emailed to ' + x.data.sent : x.data.failed ? 'Made, but the email didn’t send' : 'Report made'); loadReports(); }); });
      var sf = $('rp-s');
      if (sf) sf.addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/reports/schedules', { name: $('rs-n').value, sections: picked('ss'), frequency: $('rs-f').value, recipients: emails($('rs-to').value), note: $('rs-note').value, active: true }).then(function (x) {
          toast(x.status === 200 ? 'Schedule added' : x.data.error); if (x.status === 200) loadReports(); }); });
      root.querySelectorAll('[data-rsw]').forEach(function (b) { b.addEventListener('click', function () {
        var s = d.schedules.filter(function (y) { return y.id === b.dataset.rsw; })[0];
        api('POST', '/api/clients/' + clientId + '/reports/schedules', { id: s.id, name: s.name, sections: s.sections, frequency: s.frequency, recipients: s.recipients, note: s.note, active: !s.active }).then(function (x) {
          toast(x.status === 200 ? (s.active ? 'Turned off' : 'Turned on') : x.data.error); loadReports(); }); }); });
      root.querySelectorAll('[data-rsend]').forEach(function (b) { b.addEventListener('click', function () {
        var to = prompt('Email this report to (separate addresses with commas):'); if (!to) return;
        api('POST', '/api/reports/' + b.dataset.rsend + '/send', { recipients: emails(to), note: '' }).then(function (x) {
          toast(x.status === 200 ? (x.data.sent ? 'Sent to ' + x.data.sent : 'It didn’t send') : x.data.error); loadReports(); }); }); });
    });
  }

  // Local SEO: the official business details, the Google Business Profile, a listings check, and map-pack rank grids.
  function mapGrid(s) {
    var n = s.grid, rows = '';
    for (var r = 0; r < n; r++) { rows += '<tr>'; for (var c = 0; c < n; c++) { var p = s.points[r * n + c] || {}, k = p.rank;
      var cls = k == null ? 'g-none' : k <= 3 ? 'g-top' : k <= 10 ? 'g-mid' : 'g-low';
      rows += '<td class="' + cls + (r === (n - 1) / 2 && c === (n - 1) / 2 ? ' g-centre' : '') + '" title="' + esc(k == null ? 'Not in the top 20' + (p.first ? ' · #1: ' + p.first : '') : '#' + k + (p.first ? ' · #1: ' + p.first : '')) + '">' + (k == null ? '20+' : k) + '</td>'; }
      rows += '</tr>'; }
    return '<table class="mapgrid" aria-label="Map-pack position at each grid point">' + rows + '</table>';
  }
  // Google Business Profile, under Local: reviews with replies, and posts, for the location chosen in Connected accounts.
  function loadGbp(clientId) {
    api('GET', '/api/clients/' + clientId + '/gbp').then(function (r) {
      var box = $('gbp'); if (!box || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { box.innerHTML = ''; return; }
      var head = '<div class="card"><div class="card-h"><h3>Google Business Profile</h3>' + (d.location ? '<span class="small muted">' + esc(d.location) + '</span>' : '') + '</div><div class="card-b">';
      if (!d.connected) { box.innerHTML = head + '<p class="small">' + (d.google ? 'Choose this client’s Business Profile location in Connected accounts. If none is listed, reconnect Google there so ' + BRAND + ' can manage the profile.'
        : 'Connect the client’s Google account in Connected accounts (with a login that owns or manages the Business Profile), then choose the location.') + '</p></div></div>'; return; }
      if (d.error) { box.innerHTML = head + '<p class="small down">' + esc(d.error) + '</p></div></div>'; return; }
      var CTA = { LEARN_MORE: 'Learn more', BOOK: 'Book', ORDER: 'Order online', SHOP: 'Buy', SIGN_UP: 'Sign up', CALL: 'Call now' };
      var html = head + (d.edit && !d.publish ? '<p class="small muted">Replies and posts are public; your agency asks someone with SEO approve access to publish them.</p>' : '') + '</div></div>' +
        '<div class="tiles">' + [['Rating', d.rating == null ? '—' : Number(d.rating).toFixed(1) + ' ★'], ['Reviews', num(d.total || 0)], ['Without a reply', num(d.unanswered)]].map(function (k) {
          return '<div class="card tile"><span class="k">' + k[0] + '</span><span class="v">' + k[1] + '</span></div>'; }).join('') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Reviews</h3><span class="small muted">Newest 50</span></div><div class="card-b">' + (d.reviews.length ? d.reviews.map(function (v, i) {
        return '<div class="fix"><p><b>' + (v.rating ? '★★★★★'.slice(0, v.rating) + '☆☆☆☆☆'.slice(0, 5 - v.rating) : '') + '</b> ' + esc(v.reviewer) + ' <span class="small muted">' + esc(v.at ? when(v.at) : '') + '</span></p>' +
          (v.comment ? '<p>' + esc(v.comment) + '</p>' : '<p class="small muted">No text, rating only.</p>') +
          (v.reply ? '<p class="small"><b>Reply:</b> ' + esc(v.reply.comment) + '</p>' : '') +
          (d.publish ? '<div class="row"><textarea data-gr-t="' + i + '" rows="2" maxlength="4096" aria-label="Reply to ' + esc(v.reviewer) + '" placeholder="' + (v.reply ? 'Change the reply' : 'Write a reply') + '"></textarea> <button class="btn btn-s btn-p" data-gr="' + i + '">' + (v.reply ? 'Update reply' : 'Reply') + '</button>' +
            (v.reply ? ' <button class="btn btn-s" data-grd="' + i + '">Remove reply</button>' : '') + '</div>' : '') + '</div>'; }).join('') : '<p class="muted">No reviews yet.</p>') + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>Posts</h3></div><div class="card-b">' +
        (d.publish ? '<form id="gp-f" novalidate><div class="field full"><label for="gp-s">New post (up to 1,500 characters)</label><textarea id="gp-s" rows="4" maxlength="1500"></textarea></div>' +
          '<div class="row"><select id="gp-c" aria-label="Button"><option value="">No button</option>' + d.ctas.map(function (c) { return '<option value="' + c + '">' + CTA[c] + '</option>'; }).join('') + '</select> ' +
          '<input id="gp-u" maxlength="500" placeholder="https://… (where the button goes)" aria-label="Button address"> <button class="btn btn-p" type="submit">Publish on Google</button></div></form>' : '') +
        (d.posts.length ? '<table><thead><tr><th>Post</th><th>Button</th><th>When</th><th></th></tr></thead><tbody>' + d.posts.map(function (p, i) {
          return '<tr><td>' + esc(p.summary.length > 200 ? p.summary.slice(0, 200) + '…' : p.summary) + (p.by ? '<div class="small muted">by ' + esc(p.by) + '</div>' : '') + '</td><td>' + esc(p.cta ? CTA[p.cta] || p.cta : '—') + '</td><td>' +
            esc(p.at ? when(p.at) : '') + (p.state && p.state !== 'LIVE' ? ' <span class="pill p-warn">' + esc(p.state.toLowerCase()) + '</span>' : '') + '</td><td>' + (p.url ? '<a href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">View</a> ' : '') +
            (d.publish ? '<button class="btn btn-s" data-gpd="' + i + '">Delete</button>' : '') + '</td></tr>'; }).join('') + '</tbody></table>' : '<p class="muted">No posts in the last while.</p>') + '</div></div>';
      box.innerHTML = html;
      var done = function (x, ok) { toast(x.status === 200 ? ok : (x.data || {}).error || 'That didn’t work'); loadGbp(clientId); };
      box.querySelectorAll('[data-gr]').forEach(function (b) { b.addEventListener('click', function () {
        var v = d.reviews[b.dataset.gr], t = box.querySelector('[data-gr-t="' + b.dataset.gr + '"]').value.trim();
        if (!t) return toast('Write the reply first');
        b.disabled = true; api('POST', '/api/clients/' + clientId + '/gbp/reviews/' + encodeURIComponent(v.id) + '/reply', { text: t }).then(function (x) { done(x, 'Reply published'); });
      }); });
      box.querySelectorAll('[data-grd]').forEach(function (b) { b.addEventListener('click', function () {
        if (!confirm('Remove this reply from Google?')) return;
        b.disabled = true; api('POST', '/api/clients/' + clientId + '/gbp/reviews/' + encodeURIComponent(d.reviews[b.dataset.grd].id) + '/reply/delete', {}).then(function (x) { done(x, 'Reply removed'); });
      }); });
      box.querySelectorAll('[data-gpd]').forEach(function (b) { b.addEventListener('click', function () {
        if (!confirm('Delete this post from Google?')) return;
        b.disabled = true; api('POST', '/api/clients/' + clientId + '/gbp/posts/delete', { name: d.posts[b.dataset.gpd].name }).then(function (x) { done(x, 'Post deleted'); });
      }); });
      if ($('gp-f')) $('gp-f').addEventListener('submit', function (e) { e.preventDefault();
        if (!confirm('Publish this post on the client’s Google Business Profile?')) return;
        api('POST', '/api/clients/' + clientId + '/gbp/posts', { summary: $('gp-s').value, ctaType: $('gp-c').value, ctaUrl: $('gp-u').value }).then(function (x) { done(x, 'Published on Google'); });
      });
    });
  }
  function loadLocal(show) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/local').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, p = d.profile || { name: '', address: '', phone: '', website: '' }, g = p.gbp, ro = d.edit ? '' : ' disabled';
      var html = '<div class="card"><div class="card-h"><h3>Business details</h3><span class="small muted">' + (d.connected ? 'DataForSEO · $' + Number(d.spentThisMonth).toFixed(2) + ' this month' : 'Finding on Google needs the agency’s DataForSEO login (Competitors tab)') + '</span></div>' +
        '<form id="lc-p" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="lp-n">Business name (as on Google)</label><input id="lp-n" maxlength="200" value="' + esc(p.name) + '"' + ro + '></div>' +
        '<div class="field"><label for="lp-ph">Phone</label><input id="lp-ph" maxlength="40" value="' + esc(p.phone) + '"' + ro + '></div>' +
        '<div class="field full"><label for="lp-a">Address</label><input id="lp-a" maxlength="300" placeholder="123 Main St, Phoenix, AZ 85004" value="' + esc(p.address) + '"' + ro + '></div>' +
        '<div class="field full"><label for="lp-w">Website</label><input id="lp-w" maxlength="300" placeholder="https://example.com" value="' + esc(p.website) + '"' + ro + '></div></div>' +
        (d.edit ? '<div class="row"><button class="btn btn-p">Save</button>' + (d.connected && p.name ? '<button type="button" id="lc-f" class="btn btn-s">Find on Google</button>' : '') + (p.name ? '<button type="button" id="lc-a" class="btn btn-s">Check listings</button>' : '') + '</div>' : '') +
        '</form>';
      if (g) html += '<div class="card-b"><p><b>' + esc(g.title) + '</b> <span class="pill ' + (g.claimed ? 'p-good' : 'p-warn') + '">' + (g.claimed ? 'Claimed' : 'Not claimed') + '</span>' +
        (g.rating ? ' <span class="small">' + g.rating + '★ · ' + num(g.reviews) + ' reviews</span>' : '') + '</p><p class="small muted">' + esc(g.category || '') + (g.extraCategories && g.extraCategories.length ? ' · ' + g.extraCategories.map(esc).join(', ') : '') +
        '<br>' + esc(g.address || '(no address)') + ' · ' + esc(g.phone || '(no phone)') + (g.url ? ' · <a href="' + esc(g.url) + '" target="_blank" rel="noopener noreferrer">' + esc(g.domain || g.url) + '</a>' : '') +
        '<br>Found ' + esc(when(p.gbpAt)) + '</p></div>';
      if (d.lastError && d.lastError.error) html += '<p class="card-b small err">Last lookup failed: ' + esc(d.lastError.error) + '</p>';
      html += '<div id="lc-ares"></div></div>';
      var kws = d.keywords, k = kws.find(function (x) { return x.id === show; }) || kws.find(function (x) { return x.latest; }) || kws[0];
      html += '<div class="card"><div class="card-h"><h3>Map-pack rankings</h3><span class="small muted">Google Maps top 20 at each point · scanned weekly</span></div>' +
        (d.edit ? '<form id="lc-k" class="card-b row" novalidate><input id="lk-k" class="inline" placeholder="Keyword, e.g. plumber" aria-label="Local keyword"><select id="lk-g" aria-label="Grid size"><option value="3">3×3 (9 points)</option><option value="5" selected>5×5 (25 points)</option><option value="7">7×7 (49 points)</option></select>' +
          '<select id="lk-s" aria-label="Spacing"><option value="0.5">0.5 km apart</option><option value="1" selected>1 km apart</option><option value="2">2 km apart</option><option value="5">5 km apart</option></select><button class="btn btn-p">Track</button></form>' : '') +
        (p.lat == null ? '<p class="card-b small muted">Use “Find on Google” first, so ' + BRAND + ' knows where the business is.</p>' : '');
      if (kws.length) html += '<div class="tw"><table><thead><tr><th>Keyword</th><th>Grid</th><th class="num">Avg. position</th><th class="num">Top 3</th><th class="num">Found</th><th>Trend</th><th>Scanned</th><th></th></tr></thead><tbody>' + kws.map(function (x) {
        var l = x.latest, h = x.history.filter(function (y) { return y.avg != null; }), mx = 20;
        var spark = h.length > 1 ? '<svg class="spark" viewBox="0 0 ' + h.length * 4 + ' 20" aria-hidden="true">' + h.map(function (y, i) { var v = Math.max(1, 20 - Number(y.avg)); return '<rect x="' + i * 4 + '" y="' + (20 - v) + '" width="3" height="' + v + '"></rect>'; }).join('') + '</svg>' : '';
        return '<tr' + (x.active ? '' : ' class="muted"') + '><td><button class="linkish" data-lk="' + x.id + '">' + esc(x.keyword) + '</button></td><td>' + x.grid + '×' + x.grid + ' · ' + Number(x.spacing) + ' km</td>' +
          '<td class="num">' + (l && l.avg != null ? l.avg : '—') + '</td><td class="num">' + (l ? l.top3 + ' / ' + l.points.length : '—') + '</td><td class="num">' + (l ? l.found + ' / ' + l.points.length : '—') + '</td>' +
          '<td>' + spark + '</td><td class="small">' + (l ? esc(when(l.at)) : 'Not yet') + '</td><td class="row">' + (d.edit ? (x.active && d.connected && p.lat != null ? '<button class="btn btn-s" data-ls="' + x.id + '">Scan now</button>' : '') +
          '<button class="btn btn-s" data-la="' + x.id + '|' + (x.active ? 'pause' : 'resume') + '">' + (x.active ? 'Pause' : 'Resume') + '</button>' : '') + '</td></tr>'; }).join('') + '</tbody></table></div>';
      if (k && k.latest) html += '<div class="card-b"><p class="small"><b>“' + esc(k.keyword) + '”</b> · ' + esc(when(k.latest.at)) + ' · the centre cell is the business; north is up</p>' + mapGrid(k.latest) +
        '<p class="small muted"><span class="pill g-top">1–3 map pack</span> <span class="pill g-mid">4–10</span> <span class="pill g-low">11–20</span> <span class="pill g-none">not in top 20</span></p></div>';
      else if (!kws.length) html += '<div class="empty"><span>No local keywords yet. Track the searches customers make nearby, like “plumber” or “dentist near me”.</span></div>';
      html += '</div>';
      $('panel').innerHTML = html + '<div id="gbp"></div>';
      loadGbp(clientId);
      var post = function (path, body) { return api('POST', path, body || {}); };
      $('lc-p').addEventListener('submit', function (e) { e.preventDefault(); if (!d.edit) return;
        post('/api/clients/' + clientId + '/local/profile', { name: $('lp-n').value, address: $('lp-a').value, phone: $('lp-ph').value, website: $('lp-w').value })
          .then(function (x) { toast(x.status === 200 ? 'Saved' : x.data.error); if (x.status === 200) loadLocal(show); }); });
      if ($('lc-f')) $('lc-f').addEventListener('click', function () { this.disabled = true; this.textContent = 'Looking…';
        post('/api/clients/' + clientId + '/local/find').then(function (x) { if (x.status !== 200) toast(x.data.error); loadLocal(show); }); });
      if ($('lc-a')) $('lc-a').addEventListener('click', function () { $('lc-ares').innerHTML = '<p class="card-b muted">Checking…</p>';
        post('/api/clients/' + clientId + '/local/audit').then(function (x) {
          $('lc-ares').innerHTML = x.status !== 200 ? '<p class="card-b err">' + esc(x.data.error) + '</p>' : '<div class="card-b"><p><span class="pill ' + (x.data.score >= 80 ? 'p-good' : x.data.score >= 50 ? 'p-warn' : 'p-bad') + '">Listings ' + x.data.score + ' / 100</span></p><ul class="checks">' +
            x.data.checks.map(function (c) { return '<li><span class="pill ' + (c.ok === true ? 'p-good' : c.ok === false ? 'p-warn' : '') + '">' + (c.ok === true ? 'Good' : c.ok === false ? 'Fix' : 'n/a') + '</span> <b>' + esc(c.label) + '</b> <span class="small muted">' + esc(c.detail) + '</span></li>'; }).join('') +
            '</ul><p class="small"><b>Check these listings by hand:</b> ' + x.data.links.map(function (l) { return '<a href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer">' + esc(l.name) + '</a>'; }).join(' · ') + '</p></div>'; }); });
      if ($('lc-k')) $('lc-k').addEventListener('submit', function (e) { e.preventDefault();
        post('/api/clients/' + clientId + '/local/keywords', { keyword: $('lk-k').value, grid: Number($('lk-g').value), spacing: Number($('lk-s').value) })
          .then(function (x) { if (x.status !== 200) toast(x.data.error); loadLocal(x.status === 200 ? x.data.id : show); }); });
      root.querySelectorAll('[data-lk]').forEach(function (b) { b.addEventListener('click', function () { loadLocal(b.dataset.lk); }); });
      root.querySelectorAll('[data-ls]').forEach(function (b) { b.addEventListener('click', function () { b.disabled = true; b.textContent = 'Scanning…';
        post('/api/local-keywords/' + b.dataset.ls + '/scan').then(function (x) { if (x.status !== 200) toast(x.data.error); loadLocal(b.dataset.ls); }); }); });
      root.querySelectorAll('[data-la]').forEach(function (b) { b.addEventListener('click', function () { var v = b.dataset.la.split('|');
        post('/api/local-keywords/' + v[0] + '/' + v[1]).then(function (x) { if (x.status !== 200) toast(x.data.error); loadLocal(v[0]); }); }); });
    });
  }

  // Writing help: topic research (Google's top 10), a writing assistant for drafts, and a check of live pages.
  function writingResult(x) {
    var cls = x.score >= 80 ? 'p-good' : x.score >= 50 ? 'p-warn' : 'p-bad';
    return '<div class="card-b"><p><span class="pill ' + cls + '">Score ' + x.score + ' / 100</span> <span class="small muted">' + num(x.words) + ' words · readability ' + x.readability.flesch +
      (x.research ? '' : ' · no topic research used (connect DataForSEO or research the keyword for related terms)') + '</span></p><ul class="checks">' + x.checks.map(function (c) {
        return '<li><span class="pill ' + (c.ok ? 'p-good' : 'p-warn') + '">' + (c.ok ? 'Good' : 'Fix') + '</span> <b>' + esc(c.label) + '</b> <span class="small muted">' + esc(c.detail) + '</span></li>'; }).join('') + '</ul>' +
      (x.terms.length ? '<p class="small"><b>Related terms</b> (used ones in green): ' + x.terms.map(function (t) { return '<span class="pill ' + (t.used ? 'p-good' : '') + '">' + esc(t.term) + '</span>'; }).join(' ') + '</p>' : '') + '</div>';
  }
  function loadWriting(show) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/writing').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, b = d.briefs.find(function (x) { return x.keyword + '|' + x.location === show; }) || d.briefs[0];
      var html = '<div class="card"><div class="card-h"><h3>Topic research</h3><span class="small muted">' + (d.connected ? 'Google top 10 via DataForSEO · $' + Number(d.spentThisMonth).toFixed(2) + ' this month' : 'Needs the agency\u2019s DataForSEO login (Competitors tab)') + '</span></div>' +
        (d.edit && d.connected ? '<form id="wr-r" class="card-b row" novalidate><input id="wr-k" class="inline" placeholder="Keyword, e.g. temp staffing phoenix" aria-label="Keyword"><input id="wr-l" class="inline" value="United States" aria-label="Location"><button class="btn btn-p">Research</button></form>' : '') +
        (d.briefs.length > 1 ? '<div class="card-b row small">' + d.briefs.map(function (x) { return '<button class="btn btn-s" data-wb="' + esc(x.keyword + '|' + x.location) + '"' + (x === b ? ' aria-pressed="true"' : '') + '>' + esc(x.keyword) + '</button>'; }).join('') + '</div>' : '');
      if (b) html += '<div class="card-b"><p class="small muted">\u201C' + esc(b.keyword) + '\u201D · ' + esc(b.location) + ' · ' + esc(when(b.at)) + '</p>' +
        (b.terms.length ? '<p class="small"><b>Terms the top results use:</b> ' + b.terms.map(function (t) { return '<span class="pill">' + esc(t) + '</span>'; }).join(' ') + '</p>' : '') +
        (b.questions.length ? '<p class="small"><b>Questions people ask</b></p><ul class="small">' + b.questions.map(function (q) { return '<li>' + esc(q) + '</li>'; }).join('') + '</ul>' : '') +
        (b.related.length ? '<p class="small"><b>Related searches:</b> ' + b.related.map(esc).join(' · ') + '</p>' : '') + '</div>' +
        '<div class="tw"><table><thead><tr><th class="num">#</th><th>Top result</th></tr></thead><tbody>' + b.results.map(function (x) {
          return '<tr><td class="num">' + x.rank + '</td><td><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc(x.title) + '</a><div class="small muted">' + esc(x.domain) + ' · ' + esc(x.description) + '</div></td></tr>'; }).join('') + '</tbody></table></div>';
      html += '</div>';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Writing assistant</h3><span class="small muted">Drafts are checked, not saved</span></div><form id="wr-c" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="wc-k">Keyword</label><input id="wc-k" value="' + esc(b ? b.keyword : '') + '"></div><div class="field"><label for="wc-l">Location</label><input id="wc-l" value="' + esc(b ? b.location : 'United States') + '"></div>' +
        '<div class="field full"><label for="wc-t">Title</label><input id="wc-t" maxlength="300"></div><div class="field full"><label for="wc-d">Meta description</label><input id="wc-d" maxlength="500"></div>' +
        '<div class="field full"><label for="wc-x">Text</label><textarea id="wc-x" rows="10" placeholder="Paste or write the page text"></textarea></div></div><button class="btn btn-p">Check</button></form><div id="wr-cres"></div></div>' +
        '<div class="card"><div class="card-h"><h3>Check a live page</h3></div><form id="wr-p" class="card-b row" novalidate><input id="wp-u" class="grow" placeholder="https://' + esc((clients.find(function (c) { return c.id === clientId; }) || {}).domain || 'example.com') + '/page" aria-label="Page address">' +
        '<input id="wp-k" class="inline" placeholder="Keyword" aria-label="Keyword" value="' + esc(b ? b.keyword : '') + '"><button class="btn btn-p">Check page</button></form><div id="wr-pres"></div></div>';
      $('panel').innerHTML = html;
      root.querySelectorAll('[data-wb]').forEach(function (x) { x.addEventListener('click', function () { loadWriting(x.dataset.wb); }); });
      if ($('wr-r')) $('wr-r').addEventListener('submit', function (e) { e.preventDefault(); var btn = this.querySelector('button'); btn.disabled = true; btn.textContent = 'Working\u2026';
        api('POST', '/api/clients/' + clientId + '/writing/research', { keyword: $('wr-k').value, location: $('wr-l').value }).then(function (x) { if (x.status !== 200) toast(x.data.error); loadWriting(x.status === 200 ? x.data.keyword + '|' + x.data.location : null); }); });
      if ($('wr-c')) $('wr-c').addEventListener('submit', function (e) { e.preventDefault(); $('wr-cres').innerHTML = '<p class="card-b muted">Checking\u2026</p>';
        api('POST', '/api/clients/' + clientId + '/writing/check', { keyword: $('wc-k').value, location: $('wc-l').value, title: $('wc-t').value, description: $('wc-d').value, text: $('wc-x').value })
          .then(function (x) { $('wr-cres').innerHTML = x.status === 200 ? writingResult(x.data) : '<p class="card-b err">' + esc(x.data.error) + '</p>'; }); });
      if ($('wr-p')) $('wr-p').addEventListener('submit', function (e) { e.preventDefault(); $('wr-pres').innerHTML = '<p class="card-b muted">Reading the page\u2026</p>';
        api('POST', '/api/clients/' + clientId + '/writing/page', { url: $('wp-u').value, keyword: $('wp-k').value, location: b ? b.location : 'United States' })
          .then(function (x) { $('wr-pres').innerHTML = x.status === 200 ? '<div class="card-b small muted">' + esc(x.data.url) + '<br><b>Title:</b> ' + esc(x.data.title || '(none)') + '<br><b>H1:</b> ' + esc(x.data.h1 || '(none)') + '</div>' + writingResult(x.data)
            : '<p class="card-b err">' + esc(x.data.error) + '</p>'; }); });
    });
  }

  // Keywords: research (ideas, questions), what the site ranks for now, and daily rank tracking (DataForSEO).
  // Google results volatility for the tracked keywords (044): from the daily rank checks, no extra cost.
  var VOL_PILL = { low: 'p-good', normal: 'p-info', high: 'p-warn', 'very high': 'p-bad' };
  function volBars(series, label) {
    return '<svg class="spark wide" viewBox="0 0 ' + Math.max(1, series.length) * 10 + ' 40" aria-label="' + esc(label) + '">' + series.map(function (x, i) {
      var h = Math.max(1, Math.round(x.score * 4)); return '<rect x="' + i * 10 + '" y="' + (40 - h) + '" width="8" height="' + h + '"><title>' + esc(x.day) + ': ' + x.score + ' (' + x.band + ', ' + x.keywords + ' keywords)</title></rect>'; }).join('') + '</svg>';
  }
  function loadVolatility(clientId) {
    api('GET', '/api/clients/' + clientId + '/volatility').then(function (r) {
      var box = $('kw-vol'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, l = d.latest;
      var html = '<div class="card"><div class="card-h"><h3>Google volatility</h3>' + (l ? '<span><span class="pill ' + VOL_PILL[l.band] + '">' + l.score + ' · ' + esc(l.band) + '</span> <span class="small muted">' + esc(l.day) + '</span></span>' : '') + '</div><div class="card-b">' +
        '<p class="small muted">How much Google’s top 10 changed from one day to the next for this client’s tracked keywords: 0 is no change, 10 a completely different top 10 (under 2 low, under 5 normal, under 8 high). A high day across many keywords usually means a Google update, not something on the site.</p>';
      if (!d.series.length) html += '<p class="small">Appears after two days of rank checks.</p>';
      else {
        html += '<p class="small"><b>This client, last 30 days</b> · average ' + d.average + '</p>' + volBars(d.series, 'Volatility by day for this client');
        if (d.agency && d.agency.series.length) html += '<p class="small"><b>All the agency’s tracked keywords</b>' + (d.agency.latest ? ' · latest <span class="pill ' + VOL_PILL[d.agency.latest.band] + '">' + d.agency.latest.score + '</span>' : '') + '</p>' + volBars(d.agency.series, 'Volatility by day across the agency');
        if (d.moved.length) html += '<p class="small"><b>Moved most on ' + esc(l.day) + '</b></p><div class="tw"><table><thead><tr><th>Keyword</th><th class="num">Change</th><th class="num">Client position</th><th>New in the top 10</th><th>Dropped out</th></tr></thead><tbody>' +
          d.moved.map(function (k) { return '<tr><td>' + esc(k.keyword) + '</td><td class="num">' + k.score + '</td><td class="num">' + (k.was || '—') + ' → ' + (k.position || '—') + '</td><td class="small">' + k.entered.map(esc).join('<br>') + '</td><td class="small muted">' + k.left.map(esc).join('<br>') + '</td></tr>'; }).join('') + '</tbody></table></div>';
      }
      box.innerHTML = html + '</div></div>';
    });
  }
  function loadKeywords(note) {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/keywords').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var d = r.data, edit = d.edit && d.connected, n = function (x) { return x == null ? '\u2014' : num(x); };
      var kd = function (x) { return x == null ? '\u2014' : '<span class="pill ' + (x < 30 ? 'p-good' : x < 60 ? 'p-warn' : 'p-bad') + '">' + x + '</span>'; };
      var cpc = function (x) { return x == null ? '\u2014' : '$' + Number(x).toFixed(2); };
      var html = '';
      if (!d.connected) html += '<div class="card"><div class="empty"><b>Connect DataForSEO first</b><span>The agency owner adds the agency\u2019s DataForSEO API login under Competitors \u2192 Market data. Research and rank checks are billed to that account.</span></div></div>';
      var s = d.summary;
      html += '<div class="tiles"><div class="card tile"><span class="k">Tracked keywords</span><span class="v">' + s.tracked + '</span></div>' +
        '<div class="card tile"><span class="k">Top 3</span><span class="v">' + s.top3 + '</span></div><div class="card tile"><span class="k">Top 10</span><span class="v">' + s.top10 + '</span></div>' +
        '<div class="card tile"><span class="k">DataForSEO this month</span><span class="v small">$' + d.spentThisMonth.toFixed(2) + '</span></div></div>';
      if (note) html += '<p class="muted small">' + esc(note) + '</p>';
      // Tracked keywords
      var tr = d.tracked;
      html += tr.length ? table('Rank tracking (Google top 100, checked daily)', ['Keyword', 'Position', '7 days', 'Best', 'Volume', 'Difficulty', 'Page', 'AI Mode', ''], tr.map(function (t) {
        var ch = t.position && t.weekAgo ? t.weekAgo - t.position : null;
        return [esc(t.keyword) + '<div class="muted small">' + esc(t.location) + ' · ' + esc(t.device) + (t.active ? '' : ' · paused') + '</div>',
          t.checkedOn ? (t.position ? '<b>' + t.position + '</b>' : '<span class="muted">100+</span>') : '<span class="muted">Not checked yet</span>',
          ch == null ? '\u2014' : '<span class="' + (ch > 0 ? 'up' : ch < 0 ? 'down' : '') + '">' + (ch > 0 ? '\u25B2' + ch : ch < 0 ? '\u25BC' + (-ch) : '0') + '</span>',
          t.best || '\u2014', n(t.volume), kd(t.difficulty), t.url ? '<a class="small" href="' + esc(t.url) + '" target="_blank" rel="noopener noreferrer">' + esc(t.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 50)) + '</a>' : '',
          (t.aiMode ? (t.aiModeCited === true ? '<span class="pill p-good">Cited</span>' : t.aiModeCited === false ? '<span class="pill p-warn">Not cited</span>' : '<span class="muted small">Next check</span>') : '<span class="muted small">Off</span>') +
            (edit ? ' <button class="btn btn-s" data-kwai="' + t.id + '" data-on="' + (t.aiMode ? '' : '1') + '">' + (t.aiMode ? 'Stop' : 'Check') + '</button>' : ''),
          d.edit ? '<button class="btn btn-s" data-kw="' + t.id + '" data-act="' + (t.active ? 'pause' : 'resume') + '">' + (t.active ? 'Pause' : 'Resume') + '</button>' : ''];
      })) : '<div class="card"><div class="empty"><b>No tracked keywords yet</b><span>Research keywords below and track the ones that matter, or add them by hand.</span></div></div>';
      if (edit) html += '<div class="card"><div class="card-h"><h3>Track keywords</h3>' + (tr.length ? '<button class="btn btn-s" id="kw-check">Check positions now</button>' : '') + '</div><form id="kw-add" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="kw-list">Keywords (one per line)</label><textarea id="kw-list" rows="3" placeholder="staffing agency phoenix"></textarea></div>' +
        '<div class="field"><label for="kw-loc">Location</label><input id="kw-loc" value="United States" placeholder="Phoenix,Arizona,United States"></div>' +
        '<div class="field"><label for="kw-dev">Device</label><select id="kw-dev"><option value="desktop">Desktop</option><option value="mobile">Mobile</option></select></div></div>' +
        '<button class="btn btn-p">Track</button></form></div>';
      // Share of Voice and AI Overviews (from the daily rank checks)
      if (d.shareOfVoice.length) html += '<div class="card"><div class="card-h"><h3>Share of Voice</h3><span class="small muted">Estimated share of clicks across tracked keywords, by volume and position' +
        (d.ai.checked ? ' · AI Overview on ' + d.ai.overviews + ' of ' + d.ai.checked + ' keywords, citing the site on ' + d.ai.cited : '') + '</span></div><div class="card-b"><ul class="checks">' +
        d.shareOfVoice.map(function (v) { var w = Math.max(1, Math.round(v.share * 2)); return '<li><svg class="spark wide" viewBox="0 0 200 10" aria-hidden="true"><rect x="0" y="0" width="' + w + '" height="10"></rect></svg> <b>' + v.share + '%</b> ' + (v.client ? '<b>' + esc(v.domain) + '</b>' : esc(v.domain)) + '</li>'; }).join('') +
        '</ul>' + (d.competitors.length ? '' : '<p class="small muted">Confirm competitors in the Competitors tab to compare with them.</p>') + '</div></div>';
      // Google AI Mode (opted-in keywords, checked with the daily rank check)
      var am = d.aiMode;
      if (am && am.checked) html += '<div class="card"><div class="card-h"><h3>Google AI Mode</h3><span class="small muted">Latest check of ' + am.checked + ' keyword' + (am.checked === 1 ? '' : 's') + ' · the site is cited on ' + am.cited + '</span></div><div class="card-b">' +
        (am.rivals.length ? '<p class="small">Competitors cited: ' + am.rivals.map(function (r) { return esc(r.domain) + ' (' + r.count + ')'; }).join(', ') + '</p>' : '') +
        (am.sources.length ? '<p class="small muted">Most cited sources: ' + am.sources.map(function (r) { return esc(r.domain) + ' (' + r.count + ')'; }).join(', ') + '</p>' : '') + '</div></div>';
      else if (tr.length && edit) html += '<p class="small muted">Turn on AI Mode for a tracked keyword to see whether Google AI Mode cites the site (one extra results page per keyword a day, about $0.004).</p>';
      // Content Gap
      var gp = d.gap && d.gap.result;
      if (edit) html += '<div class="card"><div class="card-h"><h3>Content Gap</h3><span class="small muted">Keywords competitors rank for and this site doesn\u2019t</span></div><form id="kw-gap" class="card-b row" novalidate>' +
        '<input id="kw-gapd" class="grow" aria-label="Competitor domains" placeholder="' + esc(d.competitors.length ? 'Confirmed competitors: ' + d.competitors.slice(0, 3).join(', ') + ' (or enter up to 3 domains)' : 'Up to 3 competitor domains, comma separated') + '"><button class="btn btn-p">Find gaps</button></form></div>';
      if (gp && gp.items.length) {
        html += table('Content Gap vs ' + gp.domains.join(', ') + ' (' + num(gp.total) + ' keywords, ' + when(d.gap.at) + ')', [edit ? '<input type="checkbox" id="kg-all" aria-label="Select all">' : '', 'Keyword', 'Competitors', 'Volume', 'Difficulty', 'CPC'].concat(gp.domains.map(esc)), gp.items.slice(0, 200).map(function (k, i) {
          return [edit ? '<input type="checkbox" data-kg="' + i + '" aria-label="Select ' + esc(k.keyword) + '">' : '', esc(k.keyword), k.shared + ' / ' + gp.domains.length, n(k.volume), kd(k.difficulty), cpc(k.cpc)]
            .concat(gp.domains.map(function (dm) { return k.rivals[dm] || '\u2014'; }));
        }));
        if (edit) html += '<div class="row"><button class="btn btn-p" id="kg-track">Track selected</button></div>';
      }
      // Research
      var rs = d.research && d.research.result;
      if (edit) html += '<div class="card"><div class="card-h"><h3>Keyword research</h3></div><form id="kw-r" class="card-b row" novalidate>' +
        '<input id="kw-seed" class="inline" placeholder="A keyword, e.g. temp staffing" aria-label="Keyword to research" value="' + esc(rs ? rs.seed : '') + '">' +
        '<input id="kw-rloc" class="inline" aria-label="Location" value="' + esc(rs ? rs.location : 'United States') + '"><button class="btn btn-p">Research</button></form></div>';
      if (rs && rs.items.length) {
        html += table('Ideas for \u201C' + rs.seed + '\u201D (' + rs.location + ')', [edit ? '<input type="checkbox" id="kw-all" aria-label="Select all">' : '', 'Keyword', 'Volume', 'Difficulty', 'CPC', 'Intent', 'Trend'], rs.items.map(function (k, i) {
          var mx = Math.max.apply(null, k.trend.concat([1]));
          return [edit ? '<input type="checkbox" data-ki="' + i + '" aria-label="Select ' + esc(k.keyword) + '">' : '', esc(k.keyword), n(k.volume), kd(k.difficulty), cpc(k.cpc), esc(k.intent || ''),
            '<svg class="spark" viewBox="0 0 60 16" aria-hidden="true">' + k.trend.map(function (v, j) { var h = Math.max(1, Math.round(v / mx * 16)); return '<rect x="' + j * 5 + '" y="' + (16 - h) + '" width="3" height="' + h + '"></rect>'; }).join('') + '</svg>'];
        }));
        if (edit) html += '<div class="row"><button class="btn btn-p" id="kw-track-sel">Track selected</button></div>';
        if (rs.questions.length) html += '<div class="card"><div class="card-h"><h3>Questions people ask</h3></div><div class="card-b"><ul>' + rs.questions.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div></div>';
      }
      // Ranking now
      var rk = d.ranking && d.ranking.result;
      html += '<div class="card"><div class="card-h"><h3>What the site ranks for now (Google, US)</h3>' + (edit ? '<button class="btn btn-s" id="kw-rank">' + (rk ? 'Refresh' : 'Find them') + '</button>' : '') + '</div>' +
        (rk ? '<div class="card-b"><p class="muted small">' + num(rk.total) + ' keywords' + (rk.traffic != null ? ', about ' + num(rk.traffic) + ' visits a month from Google' : '') + ' · ' + esc(when(d.ranking.at)) + '</p></div>' : '<div class="card-b"><p class="muted">Not pulled yet.</p></div>') + '</div>';
      if (rk && rk.items.length) html += table('Top ranking keywords', ['Keyword', 'Position', 'Volume', 'Est. visits', 'Page'], rk.items.slice(0, 100).map(function (k) {
        return [esc(k.keyword), k.position || '\u2014', n(k.volume), n(k.traffic), k.url ? esc(k.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 50)) : ''];
      }));
      if (d.lastError && d.lastError.error) html += '<p class="err">Last DataForSEO error: ' + esc(d.lastError.error) + '</p>';
      $('panel').innerHTML = html + '<div id="kw-vol"></div>';
      loadVolatility(clientId);
      var done = function (x, msg) { if (x.status !== 200) return toast(x.data.error || 'That didn\u2019t work'); loadKeywords(msg); };
      var busy = function (b) { if (b) { b.disabled = true; b.textContent = 'Working\u2026'; } };
      root.querySelectorAll('[data-kwai]').forEach(function (b) { b.addEventListener('click', function () { busy(b); api('POST', '/api/keywords/' + b.dataset.kwai + '/ai-mode', { on: !!b.dataset.on }).then(function (x) { done(x, b.dataset.on ? 'AI Mode turns on with the next daily check.' : ''); }); }); });
      root.querySelectorAll('[data-kw]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/keywords/' + b.dataset.kw + '/' + b.dataset.act, {}).then(function (x) { done(x); }); }); });
      if ($('kw-add')) $('kw-add').addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/keywords/track', { keywords: $('kw-list').value.split('\n').filter(function (x) { return x.trim(); }), location: $('kw-loc').value, device: $('kw-dev').value })
          .then(function (x) { done(x, x.status === 200 ? x.data.added + ' keyword(s) tracked. Positions are checked once a day.' : ''); });
      });
      if ($('kw-check')) $('kw-check').addEventListener('click', function () { busy(this); api('POST', '/api/clients/' + clientId + '/keywords/check', {}).then(function (x) { done(x, x.status === 200 ? x.data.checked + ' keyword(s) checked.' : ''); }); });
      if ($('kw-r')) $('kw-r').addEventListener('submit', function (e) { e.preventDefault(); busy(this.querySelector('button')); api('POST', '/api/clients/' + clientId + '/keywords/research', { seed: $('kw-seed').value, location: $('kw-rloc').value }).then(function (x) { done(x); }); });
      if ($('kw-rank')) $('kw-rank').addEventListener('click', function () { busy(this); api('POST', '/api/clients/' + clientId + '/keywords/ranking', {}).then(function (x) { done(x); }); });
      if ($('kw-gap')) $('kw-gap').addEventListener('submit', function (e) { e.preventDefault(); busy(this.querySelector('button'));
        api('POST', '/api/clients/' + clientId + '/keywords/gap', { domains: $('kw-gapd').value.split(/[\s,]+/).filter(Boolean) }).then(function (x) { done(x); }); });
      if ($('kg-all')) $('kg-all').addEventListener('change', function () { var on = this.checked; root.querySelectorAll('[data-kg]').forEach(function (c) { c.checked = on; }); });
      if ($('kg-track')) $('kg-track').addEventListener('click', function () {
        var pick = []; root.querySelectorAll('[data-kg]:checked').forEach(function (c) { var k = gp.items[Number(c.dataset.kg)]; pick.push({ keyword: k.keyword, volume: k.volume, difficulty: k.difficulty, cpc: k.cpc }); });
        if (!pick.length) return toast('Select keywords first');
        api('POST', '/api/clients/' + clientId + '/keywords/track', { keywords: pick, location: 'United States', device: 'desktop' })
          .then(function (x) { done(x, x.status === 200 ? x.data.added + ' keyword(s) tracked. Positions are checked once a day.' : ''); });
      });
      if ($('kw-all')) $('kw-all').addEventListener('change', function () { var on = this.checked; root.querySelectorAll('[data-ki]').forEach(function (c) { c.checked = on; }); });
      if ($('kw-track-sel')) $('kw-track-sel').addEventListener('click', function () {
        var pick = []; root.querySelectorAll('[data-ki]:checked').forEach(function (c) { var k = rs.items[Number(c.dataset.ki)]; pick.push({ keyword: k.keyword, volume: k.volume, difficulty: k.difficulty, cpc: k.cpc }); });
        if (!pick.length) return toast('Select keywords first');
        api('POST', '/api/clients/' + clientId + '/keywords/track', { keywords: pick, location: rs.location, device: 'desktop' })
          .then(function (x) { done(x, x.status === 200 ? x.data.added + ' keyword(s) tracked. Positions are checked once a day.' : ''); });
      });
    });
  }

  // Connected accounts tab
  var KIND = { search_console_site: 'Search Console site', ga4_property: 'Analytics property', gbp_location: 'Business Profile location', google_ads_account: 'Google Ads account', microsoft_ads_account: 'Microsoft Advertising account', tiktok_ad_account: 'TikTok ad account', tiktok_account: 'TikTok account', youtube_channel: 'YouTube channel', threads_account: 'Threads profile', bluesky_account: 'Bluesky account', pinterest_ad_account: 'Pinterest ad account', pinterest_board: 'Board for Pins', linkedin_ad_account: 'LinkedIn ad account', meta_ad_account: 'Meta ad account', meta_page: 'Facebook page', linkedin_page: 'LinkedIn page to post as' };
  function connect(provider) {
    if (provider === 'bluesky') return blueskyForm();
    api('POST', '/api/clients/' + route.client + '/connections/' + provider, {}).then(function (r) {
      if (r.status !== 200) return toast(r.data.error);
      location.assign(r.data.url);
    });
  }
  /** Bluesky has no sign-in redirect: the handle and an app password are entered here. */
  function blueskyForm() {
    var box = $('bs-form'); if (!box) return;
    box.hidden = false;
    box.innerHTML = '<form id="bs-f" class="card" novalidate><div class="card-b"><h3>Connect Bluesky</h3>' +
      '<p class="small muted">In Bluesky, open Settings, Privacy and security, App passwords, and add one for ' + esc(BRAND) + '. Enter it here with the account’s handle. Don’t use the account’s main password. To cut ' + esc(BRAND) + ' off later, delete the app password in Bluesky.</p>' +
      '<div class="field"><label for="bs-h">Handle</label><input id="bs-h" placeholder="name.bsky.social" autocomplete="off"></div>' +
      '<div class="field"><label for="bs-p">App password</label><input id="bs-p" type="password" placeholder="xxxx-xxxx-xxxx-xxxx" autocomplete="off"></div>' +
      '<p class="err" id="bs-err"></p><div class="row"><button type="button" class="btn" id="bs-cancel">Cancel</button><button class="btn btn-p" type="submit" id="bs-go">Connect</button></div></div></form>';
    $('bs-h').focus();
    $('bs-cancel').addEventListener('click', function () { box.hidden = true; box.innerHTML = ''; });
    $('bs-f').addEventListener('submit', function (e) {
      e.preventDefault(); $('bs-go').disabled = true; $('bs-err').textContent = '';
      api('POST', '/api/clients/' + route.client + '/connections/bluesky', { handle: $('bs-h').value, app_password: $('bs-p').value }).then(function (r) {
        if (r.status !== 200) { $('bs-go').disabled = false; $('bs-err').textContent = r.data.error; return; }
        toast('Bluesky connected. Posts from the Social tab can now go to Bluesky.'); loadAccounts();
      });
    });
  }
  function loadAccounts() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/connections').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var edit = can('accounts', 'edit');
      var list = r.status === 200 ? r.data : [];
      var head = '<div class="notice"><b>Connect this client\u2019s accounts</b><span class="muted">The account owner signs in to Google, Meta and the social networks directly, so no passwords are shared. GitHub, WordPress, Webflow and Bluesky use a token or app password made just for ' + BRAND + ', which can be deleted at any time. ' + BRAND + ' reads the data for the dashboards and only makes changes someone starts in ' + BRAND + ', such as launching a campaign or publishing a post; every change is in the activity log.</span>' +
        (edit ? '<div class="row"><button class="btn btn-p" data-site="github">Connect GitHub</button><button class="btn btn-p" data-site="wordpress">Connect WordPress</button><button class="btn btn-p" data-site="webflow">Connect Webflow</button><button class="btn btn-p" data-connect="google">Connect Google</button><button class="btn btn-p" data-connect="meta">Connect Meta (Facebook, Instagram)</button><button class="btn btn-p" data-connect="x">Connect X</button><button class="btn btn-p" data-connect="linkedin">Connect LinkedIn</button><button class="btn btn-p" data-connect="microsoft">Connect Microsoft Advertising</button><button class="btn btn-p" data-connect="tiktok">Connect TikTok Ads</button><button class="btn btn-p" data-connect="tiktok_social">Connect TikTok (posting)</button><button class="btn btn-p" data-connect="threads">Connect Threads</button><button class="btn btn-p" data-connect="bluesky">Connect Bluesky</button><button class="btn btn-p" data-connect="pinterest">Connect Pinterest</button></div><div id="bs-form" hidden></div>' : '<span class="muted small">Ask someone with edit access to Connected accounts to connect them.</span>') + '</div>';
      var cards = list.map(function (c) {
        var daysLeft = c.expiresAt ? Math.floor((Date.parse(c.expiresAt) - Date.now()) / 864e5) : null;
        var st = c.status !== 'connected' ? '<span class="pill p-warn">Sign-in expired</span>'
          : daysLeft !== null && daysLeft < 7 ? '<span class="pill p-warn">Expires in ' + Math.max(daysLeft, 0) + (daysLeft === 1 ? ' day' : ' days') + '</span>' : '<span class="pill p-good">Connected</span>';
        var groups = {};
        c.properties.forEach(function (p) { (groups[p.kind] = groups[p.kind] || []).push(p); });
        var props = Object.keys(groups).map(function (k) {
          return '<div class="field"><span class="small"><b>' + esc(KIND[k] || k) + '</b> <span class="muted">(feeds the dashboards)</span></span>' + groups[k].map(function (p) {
            return '<label class="row small"><input type="radio" name="' + esc(c.id + k) + '" data-prop="' + esc(p.id) + '"' + (p.selected ? ' checked' : '') + (edit ? '' : ' disabled') + '> ' + esc(p.label) + '</label>';
          }).join('') + '</div>';
        }).join('') || (c.provider === 'meta' ? '<p class="muted small">This Meta account has no ad accounts or pages. Connect the account that manages them.</p>'
          : c.provider === 'x' || c.provider === 'tiktok_social' || c.provider === 'threads' || c.provider === 'bluesky' ? '' : c.provider === 'linkedin' ? '<p class="muted small">This LinkedIn login isn’t an admin of any company page.</p>' : c.provider === 'tiktok' ? '<p class="muted small">No TikTok ad accounts were authorized. Connect again and tick the client’s ad account.</p>' : c.provider === 'microsoft' ? '<p class="muted small">This Microsoft login can’t manage any Microsoft Advertising accounts. Connect the login that runs the ads.</p>' : '<p class="muted small">This Google account has no Search Console sites or Analytics properties. Connect the account that manages them.</p>');
        if (c.provider === 'x') props = '<p class="muted small">Posts from the Social tab can go to this X account. X charges the app’s API credits for each post.</p>';
        if (c.provider === 'pinterest' && props) props = '<p class="muted small">Image posts from the Social tab can go to the chosen board as Pins. The post’s first line is the Pin’s title and its link is the Pin’s link.</p>' + props;
        if (c.provider === 'bluesky') props = '<p class="muted small">Posts from the Social tab can go to this Bluesky account. It stays connected until its app password is deleted in Bluesky.</p>';
        if (c.provider === 'threads') props = '<p class="muted small">Posts from the Social tab can go to this Threads profile (up to 250 a day). The sign-in lasts 60 days and renews itself while the profile is used.</p>';
        var reconnect = edit && (c.status !== 'connected' || (daysLeft !== null && daysLeft < 7));
        return '<div class="card"><div class="card-h"><h3>' + ({ meta: 'Meta', x: 'X', google: 'Google', linkedin: 'LinkedIn', microsoft: 'Microsoft Advertising', tiktok: 'TikTok Ads', tiktok_social: 'TikTok (posting)', threads: 'Threads', bluesky: 'Bluesky', pinterest: 'Pinterest' }[c.provider] || c.provider) + (c.account ? ' \u00b7 ' + esc(c.account) : '') + '</h3><div class="row">' + st +
          (reconnect ? '<button class="btn btn-s btn-p" data-connect="' + esc(c.provider) + '">Reconnect</button>' : '') +
          (edit ? '<button class="btn btn-s" data-disc="' + esc(c.id) + '">Disconnect</button>' : '') + '</div></div><div class="card-b">' + props +
          '<p class="muted small">Connected by ' + esc(c.connectedBy) + ' \u00b7 ' + esc(when(c.connectedAt)) + (c.agencyApp ? ' \u00b7 using your agency\u2019s own app' : '') +
          (c.expiresAt ? ' \u00b7 ' + (c.provider === 'linkedin' ? 'LinkedIn' : 'Meta') + ' asks for a fresh sign-in every 60 days; this one lasts until ' + esc(new Date(c.expiresAt).toLocaleDateString([], { month: 'short', day: 'numeric' })) : '') + '</p></div></div>';
      }).join('');
      // The website's own connections (GitHub repository, WordPress or Webflow) come first, then the sign-in accounts.
      $('panel').innerHTML = head + '<div id="repo-card"></div><div id="cms-card"></div>' + cards;
      loadCms(clientId, edit);
      loadRepo(clientId, edit);
      root.querySelectorAll('[data-connect]').forEach(function (b) { b.addEventListener('click', function () { connect(b.dataset.connect); }); });
      root.querySelectorAll('[data-site]').forEach(function (b) { b.addEventListener('click', function () { openSiteForm(b.dataset.site); }); });
      root.querySelectorAll('[data-prop]').forEach(function (i) {
        i.addEventListener('change', function () { api('POST', '/api/properties/' + i.dataset.prop + '/select', {}).then(function (r) { toast(r.status === 200 ? 'Dashboards will use this one' : r.data.error); }); });
      });
      root.querySelectorAll('[data-disc]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm disconnect'; b.classList.add('btn-p'); return; }
          api('POST', '/api/connections/' + b.dataset.disc + '/disconnect', {}).then(function (r) { toast(r.status === 200 ? 'Disconnected. ' + BRAND + '\u2019s access was removed.' : r.data.error); loadAccounts(); });
        });
      });
    });
  }

  /** The GitHub, WordPress and Webflow buttons: show that card's form (WordPress and Webflow share one card). */
  function openSiteForm(kind) {
    var card = $(kind === 'github' ? 'repo-card' : 'cms-card'); if (!card) return;
    if (kind !== 'github') {
      var radio = card.querySelector('[name="cms-p"][value="' + kind + '"]');
      if (radio && !radio.checked) { radio.checked = true; radio.dispatchEvent(new Event('change')); }
    }
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    var first = card.querySelector(kind === 'github' ? '#repo-r' : kind === 'webflow' ? '#cms-t' : '#cms-n');
    if (first) first.focus({ preventScroll: true });
    else toast(kind === 'github' ? 'A repository is already connected; disconnect it first to change it' : 'A website platform is already connected; disconnect it first to change it');
  }

  // The website's GitHub repository: approved site fixes go there as pull requests (never merged by Ordix).
  function loadRepo(clientId, edit) {
    api('GET', '/api/clients/' + clientId + '/repo').then(function (r) {
      var el = $('repo-card'); if (!el || route.client !== clientId) return;
      var repo = (r.data || {}).repo;
      var html = '<div class="card"><div class="card-h"><h3>Website repository (GitHub)</h3>' + (repo && edit ? '<button class="btn btn-s" id="repo-off">Disconnect</button>' : '') + '</div><div class="card-b">';
      if (repo) html += '<p><b class="mono">' + esc(repo.repo) + '</b> <span class="muted small">branch ' + esc(repo.branch) + (repo.root ? ' · site files in ' + esc(repo.root) : '') + '</span></p>' +
        '<p class="muted small">Approved site health fixes can go here as a pull request. ' + BRAND + ' works on a new branch; merging (from Site health or in GitHub) publishes them. Connected by ' + esc(repo.addedBy) + ' · ' + esc(when(repo.addedAt)) + '</p>';
      else if (edit) html += '<p class="muted small">Connect the repository the website is built from, so approved site fixes arrive as a pull request that ' + BRAND + ' can also merge for you (“Fix and publish”). ' + BRAND + ' never pushes to the main branch directly.</p>' +
        '<ol class="steps small"><li>In GitHub, open Settings → Developer settings → Fine-grained tokens → Generate new token.</li>' +
        '<li>Repository access: <b>Only select repositories</b> → this site’s repository.</li><li>Permissions: <b>Contents</b> read and write, <b>Pull requests</b> read and write. Nothing else.</li><li>Paste the token below.</li></ol>' +
        '<form id="repo-f" class="form-grid"><div class="field"><label for="repo-r">Repository</label><input id="repo-r" placeholder="owner/name"></div>' +
        '<div class="field"><label for="repo-b">Branch the site deploys from</label><input id="repo-b" value="main"></div>' +
        '<div class="field"><label for="repo-root">Site folder (optional)</label><input id="repo-root" placeholder="e.g. public/ (blank if HTML is at the top or the site is generated)"></div>' +
        '<div class="field"><label for="repo-t">Token</label><input id="repo-t" type="password" autocomplete="off" placeholder="github_pat_…"></div>' +
        '<div class="full"><p class="err" id="repo-err"></p><button class="btn btn-p" type="submit">Connect repository</button></div></form>';
      else html += '<p class="muted small">No repository connected. Someone with Connected accounts edit access can connect it.</p>';
      el.innerHTML = html + '</div></div>';
      if ($('repo-f')) $('repo-f').addEventListener('submit', function (e) {
        e.preventDefault(); $('repo-err').textContent = 'Checking with GitHub…';
        api('POST', '/api/clients/' + clientId + '/repo', { repo: $('repo-r').value, branch: $('repo-b').value, root: $('repo-root').value, token: $('repo-t').value }).then(function (x) {
          if (x.status !== 200) { $('repo-err').textContent = x.data.error; return; }
          toast('Repository connected'); loadRepo(clientId, edit);
        });
      });
      if ($('repo-off')) $('repo-off').addEventListener('click', function () {
        var b = this; if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm disconnect'; b.classList.add('btn-p'); return; }
        api('POST', '/api/clients/' + clientId + '/repo/disconnect', {}).then(function (x) { toast(x.status === 200 ? 'Repository disconnected; its token was deleted' : x.data.error); loadRepo(clientId, edit); });
      });
    });
  }

  // The client's WordPress or Webflow site: approved title and description fixes are applied there directly.
  function loadCms(clientId, edit) {
    api('GET', '/api/clients/' + clientId + '/cms').then(function (r) {
      var el = $('cms-card'); if (!el || route.client !== clientId) return;
      var s = (r.data || {}).cms, c = clients.find(function (x) { return x.id === clientId; }) || {};
      var plat = (s && s.platform) || (c.cms === 'webflow' ? 'webflow' : 'wordpress');
      var html = '<div class="card"><div class="card-h"><h3>Website platform (WordPress or Webflow)</h3>' + (s && edit ? '<button class="btn btn-s" id="cms-off">Disconnect</button>' : '') + '</div><div class="card-b">';
      if (s) {
        html += '<p><b>' + (s.platform === 'webflow' ? 'Webflow' : 'WordPress') + '</b> · ' + esc(s.siteName || s.siteUrl || s.siteId) + (s.siteUrl ? ' <span class="mono small muted">' + esc(s.siteUrl) + '</span>' : '') +
          (s.username ? ' <span class="muted small">as ' + esc(s.username) + '</span>' : '') + '</p>' +
          '<p class="muted small">Approved too-long titles and meta descriptions are applied to the page directly from Site health. ' +
          (s.platform === 'webflow' ? BRAND + ' publishes the site afterwards, or leaves the change staged for you to publish in Webflow. Publishing also publishes any other unpublished Webflow changes.'
            : s.pluginName ? BRAND + ' writes them to ' + esc(s.pluginName) + '’s fields; saving in WordPress is live at once.' : 'No SEO plugin was found (Yoast, Rank Math or SEOPress), so titles come from the theme and ' + BRAND + ' can’t set them.') +
          ' Connected by ' + esc(s.addedBy) + ' · ' + esc(when(s.addedAt)) + '</p>';
        if (s.snippet) html += '<details class="small"><summary>If Site health says the SEO fields aren’t open to the WordPress API</summary><p class="muted">' + esc(s.pluginName) +
          ' keeps its fields private to the WordPress API by default. Ask whoever runs the site to save this as <span class="mono">wp-content/mu-plugins/ordix-seo-fields.php</span>. It lets signed-in editors (and ' + BRAND + ', signed in as one) set those two fields, nothing else.</p><pre class="code">' + esc(s.snippet) + '</pre></details>';
      } else if (edit) {
        html += '<p class="muted small">Connect the site so approved title and description fixes are applied for you instead of becoming tasks.</p>' +
          '<div class="row"><label class="row small"><input type="radio" name="cms-p" value="wordpress"' + (plat === 'wordpress' ? ' checked' : '') + '> WordPress</label><label class="row small"><input type="radio" name="cms-p" value="webflow"' + (plat === 'webflow' ? ' checked' : '') + '> Webflow</label></div>' +
          '<div id="cms-form"></div>';
      } else html += '<p class="muted small">No site platform connected. Someone with Connected accounts edit access can connect it.</p>';
      el.innerHTML = html + '</div></div>';
      var form = function (p) {
        $('cms-form').innerHTML = p === 'webflow'
          ? '<ol class="steps small"><li>In Webflow, open the site’s Site settings → Apps &amp; integrations → API access → Generate API token.</li><li>Permissions: <b>Pages</b> read and write, <b>Sites</b> read and write. Nothing else.</li><li>Paste the token below.</li></ol>' +
            '<form id="cms-f" class="form-grid"><div class="field"><label for="cms-t">Site API token</label><input id="cms-t" type="password" autocomplete="off"></div>' +
            '<div class="field"><label for="cms-sid">Site ID (only if ' + BRAND + ' asks)</label><input id="cms-sid"></div>' +
            '<div class="full"><p class="err" id="cms-err"></p><button class="btn btn-p" type="submit">Connect Webflow</button></div></form>'
          : '<ol class="steps small"><li>In WordPress, sign in as an Editor or Administrator and open Users → Profile.</li><li>Under <b>Application Passwords</b>, name it “' + BRAND + '” and click Add. Copy the password it shows (once).</li><li>Enter the site address, that username and the password below.</li></ol>' +
            '<form id="cms-f" class="form-grid"><div class="field"><label for="cms-u">Site address</label><input id="cms-u" value="' + esc(c.domain ? 'https://' + c.domain : '') + '" placeholder="https://example.com"></div>' +
            '<div class="field"><label for="cms-n">WordPress username</label><input id="cms-n" autocomplete="off"></div>' +
            '<div class="field"><label for="cms-pw">Application password</label><input id="cms-pw" type="password" autocomplete="off" placeholder="xxxx xxxx xxxx xxxx xxxx xxxx"></div>' +
            '<div class="full"><p class="err" id="cms-err"></p><button class="btn btn-p" type="submit">Connect WordPress</button></div></form>';
        $('cms-f').addEventListener('submit', function (e) {
          e.preventDefault(); $('cms-err').textContent = 'Checking with ' + (p === 'webflow' ? 'Webflow' : 'WordPress') + '…';
          var b = p === 'webflow' ? { platform: p, token: $('cms-t').value, siteId: $('cms-sid').value } : { platform: p, siteUrl: $('cms-u').value, username: $('cms-n').value, password: $('cms-pw').value };
          api('POST', '/api/clients/' + clientId + '/cms', b).then(function (x) {
            if (x.status !== 200) { $('cms-err').textContent = x.data.error; return; }
            toast((p === 'webflow' ? 'Webflow' : 'WordPress') + ' connected'); loadCms(clientId, edit);
          });
        });
      };
      if ($('cms-form')) { form(plat); el.querySelectorAll('[name="cms-p"]').forEach(function (i) { i.addEventListener('change', function () { form(i.value); }); }); }
      if ($('cms-off')) $('cms-off').addEventListener('click', function () {
        var b = this; if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm disconnect'; b.classList.add('btn-p'); return; }
        api('POST', '/api/clients/' + clientId + '/cms/disconnect', {}).then(function (x) { toast(x.status === 200 ? 'Site disconnected; its password or token was deleted from ' + BRAND : x.data.error); loadCms(clientId, edit); });
      });
    });
  }

  // SEO tab
  function num(n) { return Math.round(n).toLocaleString(); }
  function loadSeo() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/seo').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      if (!d.connected) {
        $('panel').innerHTML = '<div class="card"><div class="empty"><b>Search rankings and traffic</b><span>Connect Google Search Console and Analytics to see clicks, rankings and leads.</span>' +
          (can('accounts', 'view') ? '<button class="btn btn-p" data-tab-go="accounts">Go to Connected accounts</button>' : '') + '</div></div>';
        var g = root.querySelector('[data-tab-go]'); if (g) g.addEventListener('click', function () { route.tab = 'accounts'; render(); });
        return;
      }
      if (d.error) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b>' + (d.reconnect ? '<span>Reconnect the Google account in Connected accounts.</span>' : '') + '</div></div>'; return; }
      var t = d.totals, a = d.analytics, html = '<div class="tiles">';
      if (t) {
        var ch = t.clicksPrev ? Math.round((t.clicks - t.clicksPrev) / t.clicksPrev * 100) : null;
        html += '<div class="card tile"><span class="k">Clicks from Google, last 28 days</span><span class="v">' + num(t.clicks) + '</span><span class="small ' + (ch === null ? 'muted' : ch >= 0 ? 'up' : 'down') + '">' +
          (ch === null ? 'No earlier period yet' : (ch >= 0 ? '\u25b2 ' : '\u25bc ') + Math.abs(ch) + '% vs prior 28 days') + '</span></div>' +
          '<div class="card tile"><span class="k">Times shown in Google</span><span class="v">' + num(t.impressions) + '</span><span class="small muted">impressions, last 28 days</span></div>' +
          '<div class="card tile"><span class="k">Average position</span><span class="v">' + (t.position ? t.position.toFixed(1) : '\u2014') + '</span><span class="small muted">lower is better</span></div>';
      }
      if (a) html += '<div class="card tile"><span class="k">Website sessions, last 28 days</span><span class="v">' + num(a.sessions) + '</span><span class="small muted">' + num(a.keyEvents) + ' key events (leads, calls, forms)</span></div>';
      html += '</div>';
      if (d.weeks) html += '<div class="card"><div class="card-h"><h3>Clicks from Google by week</h3><span class="muted small">' + esc(d.site) + ' \u00b7 through ' + esc(new Date(d.through + 'T12:00').toLocaleDateString([], { month: 'short', day: 'numeric' })) + '</span></div><div class="card-b">' + lineChart(d.weeks) + '</div></div>';
      if (d.queries && d.queries.length) html += table('Top searches, last 28 days', ['Search', 'Clicks', 'Shown', 'Position'], d.queries.map(function (x) { return [esc(x.query), num(x.clicks), num(x.impressions), x.position.toFixed(1)]; }));
      if (d.pages && d.pages.length) html += table('Top pages, last 28 days', ['Page', 'Clicks', 'Shown', 'Position'], d.pages.map(function (x) { return ['<span class="mono small">' + esc(x.page.replace(/^https?:\/\/[^/]+/, '') || '/') + '</span>', num(x.clicks), num(x.impressions), x.position.toFixed(1)]; }));
      if (a && !d.weeks) html += '<p class="muted small">Pick a Search Console site in Connected accounts to see searches and rankings.</p>';
      $('panel').innerHTML = html;
      wireChart();
    });
  }
  function money(n, cur) {
    try { return new Intl.NumberFormat([], { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }).format(n); } catch (e) { return '$' + num(n); }
  }
  /** Media buying: spend guardrails and pacing, the AI media buyer's proposals, and the paid keyword analysis. */
  var MP_STATUS = { proposed: ['Proposed', 'p-info'], applied: ['Applied', 'p-good'], waiting_approval: ['Sent for approval', 'p-warn'], dismissed: ['Dismissed', ''], expired: ['Expired', ''], failed: ['Failed', 'p-bad'] };
  var MP_KIND = { pause: 'Pause', resume: 'Resume', budget: 'Budget', keywords: 'Keywords', negatives: 'Block searches', note: 'Note' };
  var ccLast = null;   // what the last Move it changed, shown once after the redraw
  function loadMedia() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/media-buying').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      var g = d.guardrails, p = d.pacing, cur = p.currency || 'USD';
      var two = function (n) { try { return new Intl.NumberFormat([], { style: 'currency', currency: cur }).format(n); } catch (e) { return '$' + Number(n).toFixed(2); } };
      var use = function (v) { return v == null ? '' : '<span class="pill ' + (g && v >= g.alertPct ? 'p-warn' : 'p-good') + '">' + v + '% of cap</span>'; };
      var html = (d.alert ? '<div class="card"><div class="card-b"><b>Spend is near this client’s cap.</b> <span class="muted small">At or above the ' + g.alertPct + '% alert level. Launches and raises that would go over a cap are refused.</span></div></div>' : '') +
        '<div class="tiles">' +
        '<div class="card tile"><span class="k">Running daily budgets</span><span class="v">' + two(p.dailyBudgets) + '</span><span class="small muted">' + (g && g.dailyCap ? 'Daily cap ' + two(g.dailyCap) + ' ' + use(p.dailyCapUse) : 'No daily cap') + '</span></div>' +
        '<div class="card tile"><span class="k">Monthly run rate</span><span class="v">' + two(p.monthlyRunRate) + '</span><span class="small muted">' + (g && g.monthlyCap ? 'Monthly cap ' + two(g.monthlyCap) + ' ' + use(p.monthlyCapUse) : 'No monthly cap') + '</span></div>' +
        '<div class="card tile"><span class="k">Google Ads spend, last 30 days</span><span class="v">' + (p.googleSpend30 == null ? '—' : two(p.googleSpend30)) + '</span><span class="small muted">' + (p.googleSpend30 == null ? 'Connect a Google Ads account to see spend' : 'Actual spend from Google Ads') + '</span></div>' +
        (p.pinterestSpend30 != null ? '<div class="card tile"><span class="k">Pinterest spend, last 30 days</span><span class="v">' + two(p.pinterestSpend30) + '</span><span class="small muted">Actual spend from Pinterest Ads</span></div>' : '') +
        (p.linkedinSpend30 != null ? '<div class="card tile"><span class="k">LinkedIn spend, last 30 days</span><span class="v">' + two(p.linkedinSpend30) + '</span><span class="small muted">Actual spend from LinkedIn Ads</span></div>' : '') +
        (p.tiktokSpend30 != null ? '<div class="card tile"><span class="k">TikTok spend, last 30 days</span><span class="v">' + two(p.tiktokSpend30) + '</span><span class="small muted">Actual spend from TikTok Ads</span></div>' : '') +
        (p.microsoftSpend30 != null ? '<div class="card tile"><span class="k">Microsoft Advertising spend, last 30 days</span><span class="v">' + two(p.microsoftSpend30) + '</span><span class="small muted">Actual spend from Microsoft Advertising</span></div>' : '') +
        '<div class="card tile"><span class="k">Meta spend, last 28 days</span><span class="v">' + (p.spend28 == null ? '—' : two(p.spend28)) + '</span><span class="small muted">' + (p.spend28 == null ? 'Connect a Meta ad account to see spend' : (g && g.monthlyCap ? use(p.spend28CapUse) : 'Actual spend from Meta')) + '</span></div></div>';

      // All channels side by side
      var ch = d.channels, moved = ccLast; ccLast = null;
      if (ch && ch.rows.length) {
        var cell = function (v, f) { return v == null ? '<span class="muted">—</span>' : f(v); };
        html += '<div class="card"><div class="card-h"><h3>All channels</h3><span class="small muted">' + two(ch.totalPerDay) + ' a day across ' + ch.rows.filter(function (x) { return !x.error; }).length + ' channels</span></div>' +
          (ch.suggestion ? '<div class="card-b"><p><b>Suggestion: move about ' + two(ch.suggestion.amount) + ' a day from ' + esc(ch.rows.find(function (x) { return x.channel === ch.suggestion.from; }).name) + ' to ' +
            esc(ch.rows.find(function (x) { return x.channel === ch.suggestion.to; }).name) + '.</b> <span class="small muted">' + esc(ch.suggestion.reason) + '</span>' + (ch.suggestion.waitUntil ? ' <span class="small muted">Budget was last moved ' + esc(new Date(ch.lastMove.at).toLocaleDateString()) + ' (' + two(ch.lastMove.amount) + ' a day); the next move can be made after ' + esc(new Date(ch.suggestion.waitUntil).toLocaleDateString()) + ', once the new budgets have had time to show results.</span>' : d.edit && ch.suggestion.canApply ? ' <button class="btn btn-s btn-p" id="cc-move">Move it</button>' : ' <span class="small muted">' + (ch.suggestion.canApply ? '' : 'Launch a campaign on ' + esc(ch.rows.find(function (x) { return x.channel === ch.suggestion.to; }).name) + ' to move budget to it. ') + 'Budget changes keep the guardrails and approvals.</span>') + '</p><div id="cc-out" class="small"></div></div>' : '') +
          (moved ? '<div class="card-b small"><b>Budget moved:</b>' + moved + '</div>' : '') +
          '<div class="tw"><table><thead><tr><th>Channel</th><th>Spend</th><th>Per day</th><th>Share</th><th>Clicks</th><th>Click rate</th><th>Cost per click</th><th>Conversions</th><th>Cost per conversion</th><th>Running budgets</th></tr></thead><tbody>' +
          ch.rows.map(function (x) {
            if (x.error) return '<tr><td><b>' + esc(x.name) + '</b></td><td colspan="9" class="small err">' + esc(x.error) + '</td></tr>';
            return '<tr><td><b>' + esc(x.name) + '</b>' + (ch.best === x.channel ? ' <span class="pill p-good">Cheapest conversions</span>' : '') + '<div class="small muted">' + esc(x.account || '') + ' · ' + x.days + ' days</div></td>' +
              '<td>' + two(x.spend) + '</td><td>' + two(x.perDay) + '</td><td>' + cell(x.share, function (v) { return v + '%'; }) + '</td><td>' + num(x.clicks) + '</td>' +
              '<td>' + cell(x.ctr, function (v) { return v + '%'; }) + '</td><td>' + cell(x.cpc, two) + '</td><td>' + num(x.conversions) + '</td><td>' + cell(x.cpa, two) + '</td><td>' + (x.runningDaily ? two(x.runningDaily) + ' a day' : '<span class="muted">—</span>') + '</td></tr>';
          }).join('') + '</tbody></table></div><div class="card-b"><p class="muted small">' + esc(ch.note) + ' Amounts are in the account currency.</p></div></div>';
      }

      // Guardrails
      html += '<div class="card"><div class="card-h"><h3>Spend guardrails</h3><span class="small muted">' + (g ? 'Set by ' + esc(g.updatedBy) + ' · ' + esc(new Date(g.updatedAt).toLocaleDateString()) : 'None set: only each campaign’s own budget limits apply') + '</span></div><div class="card-b">' +
        '<p class="muted small">Hard limits checked before any launch, resume or budget raise reaches the ad platform, and again when an approval runs it. Nobody can go over them, approvers included. Lowering a budget and pausing are always allowed.</p>' +
        (d.setGuardrails ? '<div class="form-grid">' +
          '<div class="field"><label for="mg-d">Daily cap (all running campaigns)</label><input id="mg-d" type="number" min="1" step="1" placeholder="No cap" value="' + (g && g.dailyCap != null ? g.dailyCap : '') + '"></div>' +
          '<div class="field"><label for="mg-m">Monthly cap (run rate, daily × 30.4)</label><input id="mg-m" type="number" min="1" step="1" placeholder="No cap" value="' + (g && g.monthlyCap != null ? g.monthlyCap : '') + '"></div>' +
          '<div class="field"><label for="mg-i">Most one change can raise a budget (%)</label><input id="mg-i" type="number" min="1" max="1000" step="1" value="' + (g ? g.maxIncreasePct : 50) + '"></div>' +
          '<div class="field"><label for="mg-a">Warn at (% of a cap)</label><input id="mg-a" type="number" min="10" max="100" step="1" value="' + (g ? g.alertPct : 80) + '"></div>' +
          '<div class="full row"><button class="btn btn-p" id="mg-save">Save guardrails</button><span class="err" id="mg-err"></span></div></div>'
          : (g ? '<p>Daily cap ' + (g.dailyCap != null ? two(g.dailyCap) : 'none') + ' · monthly cap ' + (g.monthlyCap != null ? two(g.monthlyCap) : 'none') + ' · one change can raise a budget by up to ' + g.maxIncreasePct + '%</p>' : '') +
            '<p class="muted small">Someone with Paid media approve access sets these.</p>') + '</div></div>';

      // AI media buyer
      var open = d.proposals.filter(function (x) { return x.status === 'proposed' || x.status === 'failed'; });
      html += '<div class="card"><div class="card-h"><h3>AI media buyer</h3><div class="row">' +
        (d.edit && d.aiReady ? '<button class="btn btn-s btn-p" id="mb-run">Review this account</button>' : '') + '</div></div><div class="card-b">' +
        '<p class="muted small">Claude reviews the campaigns, results, guardrails and keyword numbers and proposes actions with its reasons. Nothing changes until someone applies a proposal, and applying goes through the same approvals and guardrails as doing it by hand. Proposals expire after 72 hours. You can also ask for changes in the Ask panel.</p>' +
        (!d.aiReady ? '<p class="small">The media buyer uses the agency’s Anthropic key. The agency owner adds it in the Ask panel.</p>' : '') +
        (d.runs.length ? '<p><b>Latest review</b> <span class="small muted">' + esc(d.runs[0].runBy) + ' · ' + esc(new Date(d.runs[0].at).toLocaleString()) + '</span><br>' + esc(d.runs[0].summary) + '</p>' : '') +
        '<span class="err" id="mb-err"></span></div>';
      if (!d.proposals.length) html += '<div class="empty"><b>No proposals yet</b><span>Run a review to get the media buyer’s suggestions.</span></div>';
      else html += '<div class="tw"><table><thead><tr><th>Proposal</th><th>Why</th><th>Status</th><th></th></tr></thead><tbody>' + d.proposals.map(function (x) {
        var s = MP_STATUS[x.status] || [x.status, ''];
        var detail = x.kind === 'budget' ? two(x.currentBudget) + ' → ' + two(x.budget) + ' a day' : x.kind === 'keywords' ? x.keywords.map(esc).join(', ') : x.kind === 'negatives' ? esc(x.campaign) + ': ' + x.keywords.map(esc).join(', ') : x.campaign ? esc(x.campaign) : '';
        var acts = d.edit && (x.status === 'proposed' || x.status === 'failed') ? (x.kind !== 'note' ? '<button class="btn btn-s btn-p" data-mp="apply" data-id="' + x.id + '">Apply</button>' : '') + '<button class="btn btn-s" data-mp="dismiss" data-id="' + x.id + '">Dismiss</button>' : '';
        return '<tr><td><span class="pill">' + MP_KIND[x.kind] + '</span> <b>' + esc(x.title) + '</b><div class="small muted">' + detail + '</div><div class="small muted">' + (x.source === 'assistant' ? 'From Ask' : 'From the media buyer') + ' · ' + esc(x.createdBy) + '</div></td>' +
          '<td class="small">' + esc(x.rationale) + (x.impact ? '<div class="muted">Expected: ' + esc(x.impact) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + s[0] + '</span>' + (x.error ? '<div class="small err">' + esc(x.error) + '</div>' : '') + (x.decidedBy && x.status !== 'expired' ? '<div class="small muted">' + esc(x.decidedBy) + '</div>' : '') + '</td><td><div class="row">' + acts + '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
      html += '</div>';

      // Google results with search terms (Block adds a negative keyword to the Ordix campaign that showed the ad)
      var mine = {};
      var msMine = {};
      d.campaigns.forEach(function (c) { if (c.channel !== 'meta' && c.extCampaign && (c.status === 'active' || c.status === 'paused') && d.edit) (c.channel === 'microsoft' ? msMine : mine)[c.extCampaign] = c; });
      html += googleResults(d.google ? Object.assign({ connected: true, currency: p.currency }, d.google) : null, mine);
      if (d.microsoft) html += googleResults(Object.assign({ connected: true, currency: p.currency }, d.microsoft), msMine, true);
      if (d.tiktok) html += tiktokResults(Object.assign({ currency: p.currency }, d.tiktok));
      if (d.linkedin) html += tiktokResults(Object.assign({ currency: p.currency, title: 'LinkedIn Ads' }, d.linkedin));
      if (d.pinterest) html += tiktokResults(Object.assign({ currency: p.currency, title: 'Pinterest Ads' }, d.pinterest));

      html += '<div id="mr"></div><div id="mfat"></div><div id="mlead"></div>';

      // Paid keyword analysis
      var k = d.keywords, verdict = { 'paid opportunity': 'p-good', 'support organic': 'p-info', 'ranks organically': '', 'no data': '' };
      html += '<div class="card"><div class="card-h"><h3>Paid keyword analysis</h3><span class="small muted">From the client’s tracked keywords</span></div><div class="card-b"><p class="muted small">Estimates assume ' + Math.round(k.ctr * 100) + '% of a keyword’s monthly searches click a top ad, at its average cost per click. Keywords where the client already ranks in the top 3 organically are lower priority for paid.' +
        (k.plan.keywords.length ? ' <b>' + (k.plan.budget ? 'Within the ' + two(k.plan.budget) + ' monthly cap' : 'Without a monthly cap') + ', ' + k.plan.keywords.length + ' keywords fit: about ' + num(k.plan.clicks) + ' clicks for ' + two(k.plan.cost) + ' a month.</b>' : '') + '</p></div>';
      if (!k.keywords.length) html += '<div class="empty"><b>No tracked keywords</b><span>Track keywords in the Keywords tab (with searches and cost per click) to analyze them for paid search.</span></div>';
      else html += '<div class="tw"><table><thead><tr><th>Keyword</th><th>Searches / mo</th><th>Cost per click</th><th>Est. clicks / mo</th><th>Est. cost / mo</th><th>Organic rank</th><th></th></tr></thead><tbody>' + k.keywords.map(function (x) {
        return '<tr><td>' + esc(x.keyword) + (k.plan.keywords.indexOf(x.keyword) >= 0 ? ' <span class="pill p-good">In plan</span>' : '') + '</td><td>' + (x.volume == null ? '—' : num(x.volume)) + '</td><td>' + (x.cpc == null ? '—' : two(x.cpc)) + '</td><td>' + num(x.clicks) + '</td><td>' + (x.cost == null ? '—' : two(x.cost)) + '</td><td>' + (x.position == null ? '—' : '#' + x.position) + '</td><td><span class="pill ' + verdict[x.verdict] + '">' + esc(x.verdict) + '</span></td></tr>';
      }).join('') + '</tbody></table></div>';
      html += '</div>';
      $('panel').innerHTML = html;
      loadRules(clientId, two);
      loadLeads(clientId);
      loadFatigue(clientId, cur);

      if ($('cc-move')) $('cc-move').addEventListener('click', function () {
        var sg = d.channels.suggestion, btn = this;
        if (!confirm('Move about ' + two(sg.amount) + ' a day? Running campaigns on one channel get lower budgets and those on the other get the same amount more.')) return;
        btn.disabled = true;
        api('POST', '/api/clients/' + clientId + '/media-buying/move', { from: sg.from, to: sg.to, amount: sg.amount }).then(function (x) {
          if (x.status !== 200) { $('cc-out').innerHTML = '<span class="err">' + esc(x.data.error) + '</span>'; btn.disabled = false; return; }
          var word = { done: 'changed', waiting: 'sent for approval', refused: 'not changed' };
          $('cc-out').innerHTML = x.data.changes.map(function (c) { return '<div>' + esc(c.campaign) + ': ' + two(c.from) + ' → ' + two(c.to) + ' a day, ' + word[c.outcome] + (c.error ? ' <span class="err">(' + esc(c.error) + ')</span>' : '') + '</div>'; }).join('');
          if (x.data.capped) $('cc-out').innerHTML += '<div class="muted">' + esc(x.data.capped) + '</div>';
          toast('Moved ' + two(x.data.moved) + ' a day');
          ccLast = $('cc-out').innerHTML; loadMedia();   // redraw with the new running budgets, keeping what changed
        });
      });
      if ($('mg-save')) $('mg-save').addEventListener('click', function () {
        api('POST', '/api/clients/' + clientId + '/guardrails', { dailyCap: $('mg-d').value, monthlyCap: $('mg-m').value, maxIncreasePct: Number($('mg-i').value), alertPct: Number($('mg-a').value) }).then(function (x) {
          if (x.status !== 200) { $('mg-err').textContent = x.data.error; return; }
          toast('Guardrails saved'); loadMedia();
        });
      });
      if ($('mb-run')) $('mb-run').addEventListener('click', function () {
        var b = this; b.disabled = true; b.textContent = 'Reviewing…';
        api('POST', '/api/clients/' + clientId + '/media-agent', {}).then(function (x) {
          if (x.status !== 200) { b.disabled = false; b.textContent = 'Review this account'; $('mb-err').textContent = x.data.error; return; }
          toast(x.data.proposals + ' proposal' + (x.data.proposals === 1 ? '' : 's') + (x.data.dropped.length ? ' (' + x.data.dropped.length + ' left out: outside the guardrails or not possible)' : ''));
          loadMedia();
        });
      });
      $('panel').querySelectorAll('[data-block]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true;
        api('POST', '/api/paid/' + b.dataset.block + '/negatives', { keywords: [b.dataset.term] }).then(function (x) { toast(x.status === 200 ? 'Blocked “' + b.dataset.term + '”' : x.data.error); loadMedia(); loadPaid(); });
      }); });
      $('panel').querySelectorAll('[data-mp]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true;
        api('POST', '/api/proposals/' + b.dataset.id + '/' + b.dataset.mp, {}).then(function (x) {
          toast(x.status === 200 ? (x.data.message || 'Dismissed') : x.data.error);
          loadMedia(); loadPaid();
        });
      }); });
    });
  }
  // Rules (061): conditions checked once a day that act (set by approvers) or propose; what they did.
  var RULE_ACT = { pause: 'Pause the campaign', lower_budget: 'Lower its daily budget', raise_budget: 'Raise its daily budget', block_terms: 'Block those search terms', flag: 'Flag it for a person' };
  var RULE_OUT = { done: ['Done', 'p-good'], proposed: ['Proposed', 'p-info'], waiting_approval: ['Waiting for approval', 'p-warn'], blocked: ['Stopped by guardrails', 'p-warn'], failed: ['Failed', 'p-bad'] };
  var ruleForm = null;
  // Lead ads: people who filled in the client's Facebook or Instagram lead forms, with follow-up status and notes.
  var NOT_FIT = { location: 'Wrong location', experience: 'Not enough experience', availability: 'Schedule or availability', pay: 'Pay didn’t suit', unreachable: 'Couldn’t reach them', duplicate: 'Duplicate', spam: 'Spam or fake', other: 'Other' };
  var LEAD_STATUS = { 'new': ['New', 'p-info'], contacted: ['Contacted', ''], qualified: ['Qualified', 'p-good'], won: ['Won', 'p-good'], not_fit: ['Not a fit', 'p-warn'] };
  var leadFilter = '', leadData = null;
  // Tired Meta ads: seen often this week with a falling click rate. Shown only when there is something to say.
  function loadFatigue(clientId, cur) {
    api('GET', '/api/clients/' + clientId + '/ads/fatigue').then(function (r) {
      var box = $('mfat'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data;
      if (!d.connected || d.error || !d.ads) return;
      box.innerHTML = '<div class="card"><div class="card-h"><h3>Meta ads that look tired</h3><span class="small muted">' + esc(d.since) + ' to ' + esc(d.until) + '</span></div><div class="card-b">' +
        (!d.ads.length ? '<p class="small muted">No ad shows fatigue this week: none is seen 5+ times per person, or 3+ times with clicks down a quarter or more.</p>' :
        '<p class="small">These ads have been seen many times by the same people and their click rate is falling. Swap in a new image, video or headline (or widen the audience) before cost per lead climbs.</p>' +
        '<div class="tw"><table><thead><tr><th>Ad</th><th>Spend</th><th>Views per person</th><th>Click rate</th><th>Why</th></tr></thead><tbody>' + d.ads.map(function (a) {
          return '<tr><td>' + esc(a.name) + '<div class="small muted">' + esc(a.campaign) + '</div></td><td>' + money(a.spend, cur) + '</td><td>' + a.frequency.toFixed(1) + '</td><td>' + a.ctr.toFixed(2) + '%' +
            (a.ctrPrev != null ? ' <span class="small muted">(was ' + a.ctrPrev.toFixed(2) + '%)</span>' : '') + '</td><td><span class="pill p-warn">' + esc(a.reason) + '</span></td></tr>';
        }).join('') + '</tbody></table></div>') + '</div></div>';
    });
  }
  function loadLeads(clientId, fresh) {
    if (!leadData || leadData.clientId !== clientId) leadSearch = '';
    (fresh ? Promise.resolve(fresh) : api('GET', '/api/clients/' + clientId + '/leads')).then(function (r) {
      if (!$('mlead') || route.client !== clientId || r.status !== 200) return;
      leadData = r.data; leadData.clientId = clientId; renderLeads(clientId);
    });
  }
  // Cost per lead and per qualified lead by Meta campaign: which campaigns bring leads that turn into real candidates.
  // Answers to the forms' own questions, with the share of each answer's leads that were qualified.
  var ansOpen = false;
  // When leads come in: weekday by 4-hour block in the viewer's own time zone, shaded by count, to plan who answers the
  // phone when, and when ads should run.
  var timeOpen = false;
  function loadLeadTeam(clientId) {
    api('GET', '/api/clients/' + clientId + '/leads/team').then(function (r) {
      var box = $('ml-team'); if (!box || route.client !== clientId || r.status !== 200 || !r.data.assigned) return;
      var wins = r.data.rows.some(function (x) { return x.won; });
      var dur = function (m) { return m == null ? '—' : m < 60 ? Math.round(m) + ' min' : m < 1440 ? Math.round(m / 60 * 10) / 10 + ' h' : Math.round(m / 1440 * 10) / 10 + ' days'; };
      box.innerHTML = '<h4>Who’s working the leads (last 30 days)</h4><div class="tw"><table><thead><tr><th>Person</th><th>Leads</th><th>Reached</th><th>Qualified</th>' + (wins ? '<th>Won</th>' : '') + '<th>Still new</th><th>Median time to contact</th></tr></thead><tbody>' +
        r.data.rows.map(function (x) {
          return '<tr><td>' + (x.email ? esc(x.name) : '<span class="muted">Unassigned</span>') + '</td><td>' + num(x.leads) + '</td><td>' + num(x.reached) + (x.leads ? ' <span class="small muted">(' + Math.round(x.reached / x.leads * 100) + '%)</span>' : '') +
            '</td><td>' + num(x.qualified) + '</td>' + (wins ? '<td>' + num(x.won) + '</td>' : '') + '<td>' + (x.waiting ? '<span class="pill p-warn">' + num(x.waiting) + '</span>' : '0') + '</td><td>' + dur(x.medianMinutes) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    });
  }
  // Where leads come from, last 90 days: Facebook, Instagram and each website source, with how many turn into qualified
  // leads and wins, so budget and effort go to the sources that bring real candidates. Shown with 2+ sources.
  function loadLeadSources(clientId) {
    api('GET', '/api/clients/' + clientId + '/leads/sources').then(function (r) {
      var box = $('ml-src'); if (!box || route.client !== clientId || r.status !== 200 || r.data.rows.length < 2) return;
      var rows = r.data.rows, wins = rows.some(function (x) { return x.won; });
      var name = function (x) { return x.source === 'import' ? 'Imported' + (x.platform ? ' (' + esc(x.platform) + ')' : '') : x.source === 'web' ? 'Website' + (x.platform ? ' (' + esc(x.platform) + ')' : ' (direct)') : x.platform === 'instagram' ? 'Instagram lead form' : 'Facebook lead form'; };
      var pct = function (a, b) { return b ? ' <span class="small muted">(' + Math.round(a / b * 100) + '%)</span>' : ''; };
      var best = rows.filter(function (x) { return x.leads >= 5; }).sort(function (a, b) { return b.qualified / b.leads - a.qualified / a.leads; })[0];
      box.innerHTML = '<h4>Where leads come from (last 90 days)</h4><div class="tw"><table><thead><tr><th>Source</th><th>Leads</th><th>Reached</th><th>Qualified</th>' + (wins ? '<th>Won</th>' : '') + '</tr></thead><tbody>' +
        rows.map(function (x) {
          return '<tr><td>' + name(x) + (best === x && x.qualified ? ' <span class="pill p-good">Best qualified share</span>' : '') + '</td><td>' + num(x.leads) + '</td><td>' + num(x.reached) + pct(x.reached, x.leads) + '</td><td>' + num(x.qualified) + pct(x.qualified, x.leads) + '</td>' +
            (wins ? '<td>' + num(x.won) + pct(x.won, x.leads) + '</td>' : '') + '</tr>';
        }).join('') + '</tbody></table></div><p class="small muted">Website sources come from utm_source on the page with the form. Best qualified share needs at least 5 leads.</p>';
    });
  }
  // Lead message templates: saved first messages per client, filled in a lead's Message panel with {first_name},
  // {name}, {form} and {client}. Ads view sees them; Ads edit adds and removes them.
  var leadTpl = {}, tplOpen = false;
  function loadLeadTemplates(clientId) {
    api('GET', '/api/clients/' + clientId + '/lead-templates').then(function (r) {
      var box = $('ml-tpl'); if (!box || route.client !== clientId || r.status !== 200) return;
      var t = leadTpl[clientId] = r.data;
      if (!t.items.length && !t.edit) { box.innerHTML = ''; return; }
      box.innerHTML = '<details id="ml-tpl-d"' + (tplOpen ? ' open' : '') + '><summary><b>Message templates</b> <span class="small muted">' + (t.items.length ? t.items.length + ' for this client' : 'none yet') + '</span></summary>' +
        '<p class="small muted">First messages to send leads from your own email or phone. Use Message on a lead to start from one; <code>{first_name}</code>, <code>{name}</code>, <code>{form}</code> and <code>{client}</code> are filled in.</p>' +
        t.items.map(function (x) { return '<div class="sv-item"><b class="small">' + esc(x.label) + '</b><div class="small">' + esc(x.body) + '</div>' + (t.edit ? '<button class="btn btn-s" data-mltr="' + x.id + '">Remove</button>' : '') + '</div>'; }).join('') +
        (t.edit ? '<form id="mlt-f" class="form-grid"><div class="field"><label for="mlt-l">Name</label><input id="mlt-l" maxlength="60" placeholder="Thanks for applying"></div>' +
          '<div class="field full"><label for="mlt-b">Message</label><textarea id="mlt-b" maxlength="1250" rows="3" placeholder="Hi {first_name}, thanks for applying to {client}. When is a good time to call?"></textarea></div><div class="full"><button class="btn btn-s btn-p" type="submit">Save template</button></div></form>' : '') + '</details>';
      $('ml-tpl-d').addEventListener('toggle', function () { tplOpen = this.open; });
      if ($('mlt-f')) $('mlt-f').addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/lead-templates', { label: $('mlt-l').value, body: $('mlt-b').value }).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Template saved'); tplOpen = true; loadLeadTemplates(clientId); }); });
      box.querySelectorAll('[data-mltr]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/lead-templates/' + b.dataset.mltr + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Removed'); loadLeadTemplates(clientId); }); }); });
    });
  }
  function loadLeadTiming(clientId) {
    var tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    api('GET', '/api/clients/' + clientId + '/leads/timing?tz=' + encodeURIComponent(tz)).then(function (r) {
      var box = $('ml-time'); if (!box || route.client !== clientId || r.status !== 200 || r.data.total < 5) return;
      var d = r.data, DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], BLOCKS = ['12–4am', '4–8am', '8am–12pm', '12–4pm', '4–8pm', '8pm–12am'];
      var max = 0; d.grid.forEach(function (row) { row.forEach(function (c) { if (c.leads > max) max = c.leads; }); });
      var shade = function (n) { return n ? 'hm-' + Math.max(1, Math.ceil(n / max * 4)) : 'hm-0'; };
      var bestDay = d.days.map(function (x, i) { return { i: i, share: x.leads >= 3 ? x.qualified / x.leads : -1 }; }).sort(function (a, b) { return b.share - a.share; })[0];
      var notes = [];
      if (d.busiest) notes.push('Busiest: <b>' + DAYS[d.busiest.day] + ' ' + BLOCKS[d.busiest.block] + '</b>.');
      notes.push('<b>' + d.afterHours + '%</b> come in after hours (weekends, or before 8am and after 6pm)' + (d.afterHours >= 40 ? ', so plan a quick reply then: an instant reply email, or someone on call.' : '.'));
      if (bestDay && bestDay.share > 0 && d.qualified >= 3) notes.push('Highest qualified share: <b>' + DAYS[bestDay.i] + '</b> (' + Math.round(bestDay.share * 100) + '%).');
      box.innerHTML = '<details id="ml-time-d"' + (timeOpen ? ' open' : '') + '><summary><b>When leads come in</b> <span class="small muted">last 90 days, ' + esc(d.zone.replace(/_/g, ' ')) + ' time</span></summary>' +
        '<p class="small muted">' + notes.join(' ') + '</p>' +
        '<div class="tw"><table class="heat"><thead><tr><th></th>' + BLOCKS.map(function (b) { return '<th>' + b + '</th>'; }).join('') + '<th>Leads</th><th>Qualified</th></tr></thead><tbody>' +
        d.grid.map(function (row, i) {
          return '<tr><th>' + DAYS[i] + '</th>' + row.map(function (c, b) {
            return '<td class="' + shade(c.leads) + '" title="' + DAYS[i] + ' ' + BLOCKS[b] + ': ' + c.leads + ' leads, ' + c.qualified + ' qualified">' + (c.leads || '') + '</td>';
          }).join('') + '<td>' + num(d.days[i].leads) + '</td><td>' + num(d.days[i].qualified) + '</td></tr>';
        }).join('') + '</tbody></table></div></details>';
      $('ml-time-d').addEventListener('toggle', function () { timeOpen = this.open; });
    });
  }
  function loadLeadAnswers(clientId) {
    api('GET', '/api/clients/' + clientId + '/leads/answers').then(function (r) {
      var box = $('ml-ans'); if (!box || route.client !== clientId || r.status !== 200 || !r.data.questions.length) return;
      var qs = r.data.questions, forms = qs.map(function (q) { return q.form; }).filter(function (f, i, a) { return a.indexOf(f) === i; });
      box.innerHTML = '<details id="ml-ans-d"' + (ansOpen ? ' open' : '') + '><summary><b>Answers to the form questions</b> <span class="small muted">last 90 days</span></summary>' +
        '<p class="small muted">How leads answered each multiple-choice question, and how many of them were marked Qualified. An answer with a much higher qualified share is worth asking about up front, or targeting.</p>' +
        qs.map(function (q) {
          var shares = q.answers.map(function (a) { return a.qualifiedShare; }), best = Math.max.apply(null, shares);
          if (shares.filter(function (x) { return x === best; }).length > 1) best = 0;
          return '<h4>' + esc(q.question) + (forms.length > 1 ? ' <span class="small muted">' + esc(q.form) + '</span>' : '') + '</h4><div class="tw"><table><thead><tr><th>Answer</th><th>Leads</th><th>Qualified</th><th>Not a fit</th></tr></thead><tbody>' +
            q.answers.map(function (a) {
              return '<tr><td>' + esc(a.value) + '</td><td>' + num(a.leads) + '</td><td>' + num(a.qualified) + ' <span class="small muted">(' + a.qualifiedShare + '%)</span>' +
                (best > 0 && a.qualifiedShare === best && q.answers.length > 1 ? ' <span class="pill p-good">Best</span>' : '') + '</td><td>' + num(a.notFit) + '</td></tr>';
            }).join('') + '</tbody></table></div>';
        }).join('') + '</details>';
      $('ml-ans-d').addEventListener('toggle', function () { ansOpen = this.open; });
    });
  }
  // Why leads weren't a fit, last 90 days: per reason, and per campaign with its most common reason.
  function loadLeadNotFit(clientId) {
    api('GET', '/api/clients/' + clientId + '/leads/not-fit').then(function (r) {
      var box = $('ml-nf'); if (!box || route.client !== clientId || r.status !== 200 || !r.data.total) return;
      var d = r.data, name = function (k) { return k ? NOT_FIT[k] || k : 'No reason given'; };
      box.innerHTML = '<h4>Why leads weren’t a fit, last 90 days</h4><p class="small">' + num(d.total) + (d.total === 1 ? ' lead' : ' leads') + ' marked Not a fit: ' +
        d.reasons.map(function (x) { return esc(name(x.reason)) + ' <b>' + num(x.n) + '</b>'; }).join(' · ') + '</p>' +
        (d.campaigns.length ? '<div class="tw"><table class="lp-t"><thead><tr><th>Campaign</th><th class="num">Leads</th><th class="num">Not a fit</th><th>Most common reason</th></tr></thead><tbody>' + d.campaigns.map(function (x) {
          return '<tr><td>' + esc(x.campaign) + '</td><td class="num">' + num(x.leads) + '</td><td class="num">' + num(x.notFit) + ' <span class="small muted">(' + Math.round(x.notFit / x.leads * 100) + '%)</span></td><td>' + (x.top ? esc(name(x.top)) : '<span class="muted">—</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' : '') +
        '<p class="small muted">Pick a reason when you mark a lead Not a fit. A campaign where many leads are in the wrong place or lack experience usually needs tighter targeting or clearer ad text.</p>';
    });
  }
  function loadLeadCampaigns(clientId) {
    api('GET', '/api/clients/' + clientId + '/leads/campaigns').then(function (r) {
      var box = $('ml-camp'); if (!box || route.client !== clientId || r.status !== 200 || !r.data.rows.length) return;
      var d = r.data, money = function (n) { if (n == null) return '—'; try { return new Intl.NumberFormat([], { style: 'currency', currency: d.currency || 'USD' }).format(n); } catch (e) { return n.toFixed(2); } };
      var best = d.rows.filter(function (x) { return x.costPerQualified != null; }).sort(function (a, b) { return a.costPerQualified - b.costPerQualified; })[0];
      var dd = function (x) { return new Date(x + 'T12:00:00Z').toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' }); };
      var wins = d.rows.some(function (x) { return x.won; });
      box.innerHTML = '<h4>By campaign, ' + esc(dd(d.from)) + ' to ' + esc(dd(d.through)) + '</h4>' +
        '<p class="small muted">' + (d.connected ? (d.error ? '<span class="err">Meta spend couldn’t be read: ' + esc(d.error) + '</span> ' : 'Spend is from Meta (its top 10 campaigns by spend); leads and their steps are from here. ') : 'Connect the client’s Meta ad account to see spend and cost per lead. ') +
        'Qualified share counts leads marked Qualified or Won; mark leads as you follow up for this to mean something.' + (best ? ' Cheapest qualified lead: <b>' + esc(best.campaign) + '</b> at ' + money(best.costPerQualified) + '.' : '') + '</p>' +
        '<div class="tw"><table><thead><tr><th>Campaign</th><th>Spend</th><th>Leads</th><th>Cost per lead</th><th>Reached</th><th>Qualified</th><th>Cost per qualified</th>' + (wins ? '<th>Won</th><th>Cost per win</th>' : '') + '</tr></thead><tbody>' + d.rows.map(function (x) {
          return '<tr><td>' + esc(x.campaign) + (x.metaLeads != null && x.metaLeads !== x.leads ? '<div class="small muted">Meta counts ' + num(x.metaLeads) + ' leads</div>' : '') + '</td><td>' + money(x.spend) + '</td><td>' + num(x.leads) + '</td><td>' + money(x.costPerLead) + '</td>' +
            '<td>' + num(x.reached) + '</td><td>' + num(x.qualified) + (x.qualifiedShare != null ? ' <span class="small muted">(' + x.qualifiedShare + '%)</span>' : '') + '</td><td>' + money(x.costPerQualified) + '</td>' + (wins ? '<td>' + num(x.won) + '</td><td>' + money(x.costPerWin) + '</td>' : '') + '</tr>';
        }).join('') + '</tbody></table></div>' +
        (d.weeks && d.weeks.length ? '<h4>By week</h4><p class="small muted">Meta spend each week beside the leads that came in that week. A rising cost per qualified lead is the early sign to refresh ads or tighten targeting.</p>' +
          '<div class="tw"><table><thead><tr><th>Week</th><th>Spend</th><th>Leads</th><th>Cost per lead</th><th>Qualified</th><th>Cost per qualified</th>' + (wins ? '<th>Won</th><th>Cost per win</th>' : '') + '</tr></thead><tbody>' + d.weeks.map(function (w) {
            return '<tr><td class="small">' + esc(dd(w.weekStart)) + ' to ' + esc(dd(w.weekEnding)) + '</td><td>' + money(w.spend) + '</td><td>' + num(w.leads) + '</td><td>' + money(w.costPerLead) + '</td><td>' + num(w.qualified) + '</td><td>' + money(w.costPerQualified) + '</td>' + (wins ? '<td>' + num(w.won) + '</td><td>' + money(w.costPerWin) + '</td>' : '') + '</tr>';
          }).join('') + '</tbody></table></div>' : '') +
        (d.ads && d.ads.length ? '<h4>By ad</h4><p class="small muted">Which creative brings leads that qualify. Leads that didn’t say which ad they came from are left out.</p>' +
          '<div class="tw"><table><thead><tr><th>Ad</th><th>Campaign</th><th>Leads</th><th>Reached</th><th>Qualified</th><th>Not a fit</th></tr></thead><tbody>' + d.ads.map(function (x) {
            return '<tr><td>' + esc(x.ad) + '</td><td class="small">' + esc(x.campaign || '—') + '</td><td>' + num(x.leads) + '</td><td>' + num(x.reached) + '</td><td>' + num(x.qualified) +
              ' <span class="small muted">(' + x.qualifiedShare + '%)</span></td><td>' + num(x.notFit) + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '');
    });
  }
  // Automatic reply to new leads: the client's message, emailed to each new lead with an email address.
  var leadReplyOpen = false;
  function loadLeadReply(clientId, edit) {
    api('GET', '/api/clients/' + clientId + '/lead-reply').then(function (r) {
      var box = $('ml-reply'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, rp = d.reply || { enabled: false, replyTo: '', subject: d.defaults.subject, body: d.defaults.body };
      if (!edit && !d.reply) return;
      box.innerHTML = '<details class="field"' + (leadReplyOpen ? ' open' : '') + '><summary><b>Automatic reply</b> ' + (d.reply && d.reply.enabled ? '<span class="pill p-good">On</span> <span class="small muted">' + num(d.sent30) + ' sent in 30 days</span>' : '<span class="pill">Off</span>') + '</summary>' +
        '<p class="small muted">Emails each new lead with an email address within minutes, from the client’s name, with replies going to the address below. Leads older than 2 days never get it. {first_name}, {name}, {form} and {client} are filled in.</p>' +
        (d.mailReady ? '' : '<p class="small err">Email isn’t set up on this server yet, so replies can’t be sent.</p>') +
        '<label class="row small"><input type="checkbox" id="mr-on"' + (rp.enabled ? ' checked' : '') + (edit ? '' : ' disabled') + '> Send the automatic reply</label>' +
        '<div class="field"><label for="mr-to">Replies go to</label><input id="mr-to" type="email" maxlength="200" value="' + esc(rp.replyTo) + '" placeholder="jobs@client.com"' + (edit ? '' : ' disabled') + '></div>' +
        '<div class="field"><label for="mr-subj">Subject</label><input id="mr-subj" maxlength="150" value="' + esc(rp.subject) + '"' + (edit ? '' : ' disabled') + '></div>' +
        '<div class="field"><label for="mr-body">Message</label><textarea id="mr-body" rows="6" maxlength="3000"' + (edit ? '' : ' disabled') + '>' + esc(rp.body) + '</textarea></div>' +
        (edit ? '<p class="err" id="mr-err"></p><div class="row"><button class="btn btn-s btn-p" id="mr-save">Save</button><button class="btn btn-s" id="mr-test">Save and email me a test</button></div>' : '') + '</details>';
      box.querySelector('details').addEventListener('toggle', function () { leadReplyOpen = this.open; });
      function go(test) {
        $('mr-err').textContent = '';
        api('POST', '/api/clients/' + clientId + '/lead-reply', { enabled: $('mr-on').checked, replyTo: $('mr-to').value, subject: $('mr-subj').value, body: $('mr-body').value, test: test }).then(function (x) {
          if (x.status !== 200) { $('mr-err').textContent = x.data.error; return; }
          toast(x.data.tested ? 'Saved; a test is on its way to you' : x.data.reply.enabled ? 'Automatic reply is on' : 'Saved; the automatic reply is off'); loadLeadReply(clientId, edit);
        });
      }
      if ($('mr-save')) { $('mr-save').addEventListener('click', function () { go(false); }); $('mr-test').addEventListener('click', function () { go(true); }); }
    });
  }
  // Lead quality to Meta: contacted and qualified steps go to the client's Meta dataset so campaigns find better leads.
  var leadQualityOpen = false;
  // The Dashboard's lead goal pill: the worse of the two goals this month (UTC), against a straight-line pace.
  function goalPill(g) {
    if (!g) return '';
    var n = new Date(), s = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1), e = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1), share = Math.max(0.01, (n - s) / (e - s));
    var rank = function (got, goal) { return !goal ? 3 : got >= goal || got / share >= goal ? 2 : got >= goal * share * 0.8 ? 1 : 0; };
    var r = Math.min(rank(g.gotLeads, g.leads), rank(g.gotQualified, g.qualified));
    var t = [g.leads ? num(g.gotLeads) + ' of ' + num(g.leads) + ' leads' : '', g.qualified ? num(g.gotQualified) + ' of ' + num(g.qualified) + ' qualified' : ''].filter(Boolean).join(', ') + ' this month';
    return ' <span class="pill ' + (r >= 2 ? 'p-good' : r === 1 ? '' : 'p-warn') + '" title="' + esc(t) + '">Goal: ' + (r >= 2 ? 'on pace' : r === 1 ? 'a little behind' : 'behind') + '</span>';
  }
  // Monthly lead goal: this month's leads and qualified leads against the goal, with where the month is heading.
  var leadGoalEdit = false;
  function loadLeadGoal(clientId, edit) {
    api('GET', '/api/clients/' + clientId + '/lead-goal').then(function (r) {
      var box = $('ml-goal'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, g = d.goal || {}, has = g.leads || g.qualified;
      if (!has && !edit) { box.innerHTML = ''; return; }
      var line = function (name, got, goal, proj) {
        if (!goal) return '';
        var pace = goal * d.share, cls = got >= goal ? 'p-good' : proj >= goal ? 'p-good' : got >= pace * 0.8 ? '' : 'p-warn';
        var word = got >= goal ? 'Goal reached' : proj >= goal ? 'On pace' : got >= pace * 0.8 ? 'A little behind' : 'Behind';
        return '<div class="lg-row"><span>' + name + ': <b>' + num(got) + '</b> of ' + num(goal) + '</span><meter min="0" max="' + goal + '" value="' + Math.min(got, goal) + '" aria-label="' + name + '"></meter>' +
          '<span class="pill ' + cls + '">' + word + '</span><span class="small muted">heading for about ' + num(proj) + '</span></div>';
      };
      var month = new Date(d.month + '-15T12:00:00Z').toLocaleDateString([], { month: 'long', timeZone: 'UTC' });
      box.innerHTML = '<div class="lead-goal"><div class="row"><b>' + esc(month) + ' goal</b><span class="small muted">day ' + d.dayOf + ' of ' + d.days + '</span>' + (edit ? '<button class="btn btn-s" id="lg-edit">' + (has ? 'Change' : 'Set a monthly goal') + '</button>' : '') + '</div>' +
        (has ? line('Leads', d.leads, g.leads, d.projectedLeads) + line('Qualified', d.qualified, g.qualified, d.projectedQualified) : '<p class="small muted">Set how many leads and qualified leads this client should get each month to see whether the month is on pace.</p>') +
        (edit && leadGoalEdit ? '<form class="row" id="lg-f"><div class="field field-narrow"><label for="lg-l" class="small">Leads a month</label><input id="lg-l" type="number" min="1" max="100000" value="' + esc(g.leads || '') + '"></div>' +
          '<div class="field field-narrow"><label for="lg-q" class="small">Qualified a month</label><input id="lg-q" type="number" min="1" max="100000" value="' + esc(g.qualified || '') + '"></div><button class="btn btn-s btn-p">Save</button></form><p class="small muted">Leave a box empty for no goal. Qualified counts leads marked Qualified or Won. Months run by UTC date.</p>' : '') + '</div>';
      if ($('lg-edit')) $('lg-edit').addEventListener('click', function () { leadGoalEdit = !leadGoalEdit; loadLeadGoal(clientId, edit); });
      if ($('lg-f')) $('lg-f').addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/lead-goal', { leads: $('lg-l').value, qualified: $('lg-q').value }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
          leadGoalEdit = false; toast('Goal saved'); loadLeadGoal(clientId, edit);
        });
      });
    });
  }
  function loadLeadQuality(clientId, edit) {
    api('GET', '/api/clients/' + clientId + '/lead-quality').then(function (r) {
      var box = $('ml-quality'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, qd = d.quality || { enabled: false, datasetId: '' };
      if (!edit && !d.quality) return;
      box.innerHTML = '<details class="field"' + (leadQualityOpen ? ' open' : '') + '><summary><b>Send lead quality to Meta</b> ' + (qd.enabled ? '<span class="pill p-good">On</span> <span class="small muted">' + num(d.sent30) + ' leads sent in 30 days</span>' : '<span class="pill">Off</span>') + '</summary>' +
        '<p class="small muted">When a lead is marked Contacted or Qualified, that step is sent to the client’s Meta dataset (Conversions API for CRM), using only Meta’s lead id. Meta can then optimize lead campaigns for people who become real candidates. Use the dataset (pixel) id from Meta Events Manager; the connected Meta login needs access to it.</p>' +
        '<label class="row small"><input type="checkbox" id="mq-on"' + (qd.enabled ? ' checked' : '') + (edit ? '' : ' disabled') + '> Send contacted and qualified leads to Meta</label>' +
        '<div class="field"><label for="mq-ds">Dataset (pixel) id</label><input id="mq-ds" inputmode="numeric" maxlength="25" value="' + esc(qd.datasetId) + '" placeholder="123456789012345"' + (edit ? '' : ' disabled') + '></div>' +
        (edit ? '<p class="err" id="mq-err"></p><button class="btn btn-s btn-p" id="mq-save">Save</button>' : '') + '</details>';
      box.querySelector('details').addEventListener('toggle', function () { leadQualityOpen = this.open; });
      if ($('mq-save')) $('mq-save').addEventListener('click', function () {
        $('mq-err').textContent = '';
        api('POST', '/api/clients/' + clientId + '/lead-quality', { enabled: $('mq-on').checked, datasetId: $('mq-ds').value }).then(function (x) {
          if (x.status !== 200) { $('mq-err').textContent = x.data.error; return; }
          toast(x.data.quality.enabled ? 'Lead quality will be sent to Meta' : 'Saved; nothing is sent to Meta'); loadLeadQuality(clientId, edit);
        });
      });
    });
  }
  var leadWebOpen = false;
  function loadLeadWeb(clientId) {
    api('GET', '/api/clients/' + clientId + '/lead-web-form').then(function (r) {
      var box = $('ml-web'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, f = d.form;
      if (!d.edit && !f) return;
      var code = f ? '<form action="' + f.url + '" method="post">\n  <input name="name" placeholder="Full name" required>\n  <input name="email" type="email" placeholder="Email">\n  <input name="phone" type="tel" placeholder="Phone">\n' +
        '  <input name="website" tabindex="-1" autocomplete="off" hidden>\n  <button>Send</button>\n</form>' : '';
      box.innerHTML = '<details class="field"' + (leadWebOpen ? ' open' : '') + '><summary><b>Leads from the client’s website</b> ' + (f && f.enabled ? '<span class="pill p-good">On</span> <span class="small muted">' + num(d.leads30) + ' in 30 days</span>' : '<span class="pill">Off</span>') + '</summary>' +
        '<p class="small muted">Point the contact or apply form on the client’s own website here and each submission comes in as a lead, with the same team emails, rotation and automatic reply. Fields named name, email and phone fill the contact; any other field is kept as an answer; utm_campaign and utm_content (hidden fields) become the campaign and ad. Keep the hidden “website” field: bots fill it and get dropped.</p>' +
        (f ? '<div class="field"><label class="small">Form address</label><div class="copy-box"><pre id="mw-url">' + esc(f.url) + '</pre><button class="btn btn-s copy-btn" type="button" data-mwc="url">\u2398 Copy</button></div></div>' +
          '<div class="field"><label class="small">Example form for the website</label><div class="copy-box"><pre id="mw-code">' + esc(code) + '</pre><button class="btn btn-s copy-btn" type="button" data-mwc="code">\u2398 Copy</button></div></div>' : '') +
        (d.edit ? '<label class="row small"><input type="checkbox" id="mw-on"' + (!f || f.enabled ? ' checked' : '') + '> Accept leads from the website form</label>' +
          '<div class="field"><label for="mw-thx" class="small">After sending, go to (optional, https)</label><input id="mw-thx" type="url" maxlength="508" placeholder="https://client.example/thank-you" value="' + esc(f ? f.thanksUrl : '') + '"></div>' +
          '<div class="row"><button class="btn btn-s btn-p" id="mw-save">' + (f ? 'Save' : 'Create the form address') + '</button>' + (f ? '<button class="btn btn-s" id="mw-new">New address</button>' : '') + '</div>' : '') + '</details>';
      box.querySelector('details').addEventListener('toggle', function () { leadWebOpen = this.open; });
      box.querySelectorAll('[data-mwc]').forEach(function (b) { b.addEventListener('click', function () {
        var t = b.dataset.mwc === 'url' ? f.url : code;
        (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { toast('Copied'); }, function () { toast('Select it and copy'); });
      }); });
      var save = function (fresh) {
        api('POST', '/api/clients/' + clientId + '/lead-web-form', { enabled: $('mw-on').checked, thanksUrl: $('mw-thx').value, newAddress: fresh }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error);
          toast(fresh ? 'New address made; update the website form' : 'Saved'); leadWebOpen = true; loadLeadWeb(clientId);
        });
      };
      if ($('mw-save')) $('mw-save').addEventListener('click', function () { save(false); });
      if ($('mw-new')) $('mw-new').addEventListener('click', function () {
        if (this.dataset.sure !== '1') { this.dataset.sure = '1'; this.textContent = 'The old address will stop working. Confirm'; return; }
        save(true);
      });
    });
  }
  var leadRotOpen = false;
  function loadLeadRotation(clientId) {
    api('GET', '/api/clients/' + clientId + '/lead-rotation').then(function (r) {
      var box = $('ml-rot'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, rot = d.rotation || { enabled: false, members: [] };
      if (!d.edit && !d.rotation) return;
      var names = rot.members.map(function (e) { var t = d.team.filter(function (x) { return x.email === e; })[0]; return t ? t.name : e; });
      box.innerHTML = '<details class="field"' + (leadRotOpen ? ' open' : '') + '><summary><b>Assign new leads automatically</b> ' + (rot.enabled ? '<span class="pill p-good">On</span> <span class="small muted">in turn to ' + esc(names.join(', ')) + '</span>' : '<span class="pill">Off</span>') + '</summary>' +
        '<p class="small muted">Each new lead goes to the next person in the rotation, who is emailed a link to call and update it. Anyone who loses access to this client’s leads is skipped.</p>' +
        '<label class="row small"><input type="checkbox" id="mro-on"' + (rot.enabled ? ' checked' : '') + (d.edit ? '' : ' disabled') + '> Assign new leads in turn</label>' +
        '<div class="rot-list">' + d.team.map(function (t, i) { return '<label class="row small"><input type="checkbox" data-mrm="' + esc(t.email) + '"' + (rot.members.indexOf(t.email) >= 0 ? ' checked' : '') + (d.edit ? '' : ' disabled') + '> ' + esc(t.name) + ' <span class="muted">' + esc(t.email) + '</span></label>'; }).join('') + '</div>' +
        (d.edit ? '<p class="err" id="mro-err"></p><button class="btn btn-s btn-p" id="mro-save">Save</button>' : '') + '</details>';
      box.querySelector('details').addEventListener('toggle', function () { leadRotOpen = this.open; });
      if ($('mro-save')) $('mro-save').addEventListener('click', function () {
        $('mro-err').textContent = '';
        var members = [].slice.call(box.querySelectorAll('[data-mrm]')).filter(function (c) { return c.checked; }).map(function (c) { return c.dataset.mrm; });
        api('POST', '/api/clients/' + clientId + '/lead-rotation', { enabled: $('mro-on').checked, members: members }).then(function (x) {
          if (x.status !== 200) { $('mro-err').textContent = x.data.error; return; }
          toast(x.data.rotation.enabled ? 'New leads will be assigned in turn' : 'Saved; new leads aren’t assigned automatically'); loadLeadRotation(clientId);
        });
      });
    });
  }
  var leadSearch = '', leadMine = false, leadDue = false, leadQuiet = false, leadSort = 'new';
  // Today in the viewer's own time zone as YYYY-MM-DD, to compare with follow-up dates.
  function localDay(t) { var x = t ? new Date(t) : new Date(); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); }
  function renderLeads(clientId) {
    var box = $('mlead'), d = leadData; if (!box || !d) return;
    var total = Object.keys(d.counts).reduce(function (s, k) { return s + d.counts[k]; }, 0);
    var html = '<div class="card"><div class="card-h"><h3>Leads from lead forms</h3><div class="row">' + (d.edit && d.pages.length ? '<button class="btn btn-s" id="ml-sync">Get new leads</button>' : '') +
      (total ? '<a class="btn btn-s" href="/api/clients/' + clientId + '/leads/csv" download>Download CSV</a>' : '') + '</div></div><div class="card-b">';
    if (!d.pages.length) html += '<p class="small muted">Connect the client’s Meta account with its Facebook Page (Connected accounts) to bring in people who fill in its Facebook and Instagram lead forms. New leads arrive about every 15 minutes and the team is emailed.</p>';
    else html += '<p class="small muted">' + d.pages.map(function (pg) {
      return esc(pg.label) + ': ' + (pg.error ? '<span class="err">' + esc(pg.error) + '</span>' : pg.checkedAt ? num(pg.forms) + ' lead form' + (pg.forms === 1 ? '' : 's') + ', checked ' + esc(when(pg.checkedAt)) : 'not checked yet');
    }).join(' · ') + '. New leads arrive about every 15 minutes; the team with Ads edit access is emailed.</p>';
    var dur = function (m) { m = Math.round(m); return m < 60 ? Math.round(m) + ' min' : m < 1440 ? Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + Math.round(m % 60) + ' min' : '') : Math.floor(m / 1440) + (m < 2880 ? ' day' : ' days') + (Math.floor((m % 1440) / 60) ? ' ' + Math.floor((m % 1440) / 60) + ' h' : ''); };
    var dups = (d.leads || []).filter(function (l) { return l.duplicateOf; }).length;
    if (dups) html += '<p class="small muted">' + num(dups) + (dups === 1 ? ' lead is a repeat' : ' leads are repeats') + ' (same email or phone as an earlier lead): contact them once, then use Merge on the repeat so its answers and notes join the earlier lead and it doesn’t count twice.</p>';
    html += '<div id="ml-goal"></div>';
    if (total && d.speed) html += '<p class="small">' + (d.speed.medianMinutes != null ? 'Median time to first contact, last 30 days: <b>' + dur(d.speed.medianMinutes) + '</b> (' + num(d.speed.reached) + ' reached). ' : 'Mark leads Contacted as you reach them to see how fast the team follows up. ') +
      (d.speed.waiting ? '<span class="pill p-warn">' + num(d.speed.waiting) + ' new lead' + (d.speed.waiting === 1 ? '' : 's') + ' waiting over a day</span> <span class="small muted">The team gets a reminder email each morning while leads wait.</span>' : '') + '</p>';
    var mineN = (d.leads || []).filter(function (l) { return !l.erased && l.assignedTo && l.assignedTo === d.me; }).length;
    var who = function (e) { var t = (d.team || []).filter(function (x) { return x.email === e; })[0]; return t ? t.name : e; };
    var today = localDay(), isDue = function (l) { return !l.erased && l.followUpOn && l.followUpOn <= today && l.status !== 'won' && l.status !== 'not_fit'; };
    var dueN = (d.leads || []).filter(isDue).length;
    // Gone quiet: contacted or qualified, nothing changed on it for 14 days, and no follow-up date ahead.
    var quietDays = function (l) { var t = Date.parse(l.updatedAt || l.contactedAt || l.submittedAt); return Math.floor((Date.now() - t) / 864e5); };
    var isQuiet = function (l) { return !l.erased && (l.status === 'contacted' || l.status === 'qualified') && quietDays(l) >= 14 && !(l.followUpOn && l.followUpOn >= today); };
    var quietN = (d.leads || []).filter(isQuiet).length;
    var fuText = function (l) { return l.followUpOn < today ? 'Follow-up was due ' + new Date(l.followUpOn + 'T12:00:00').toLocaleDateString([], { month: 'short', day: 'numeric' }) : 'Follow up today'; };
    if (total) html += '<div class="row" role="group" aria-label="Show leads">' + [['', 'All (' + total + ')']].concat(Object.keys(LEAD_STATUS).map(function (k) { return [k, LEAD_STATUS[k][0] + ' (' + (d.counts[k] || 0) + ')']; })).map(function (f) {
      return '<button class="btn btn-s' + (leadFilter === f[0] ? ' btn-p' : '') + '" data-mlf="' + f[0] + '" aria-pressed="' + (leadFilter === f[0]) + '">' + esc(f[1]) + '</button>'; }).join('') +
      (mineN || leadMine ? '<button class="btn btn-s' + (leadMine ? ' btn-p' : '') + '" id="ml-mine" aria-pressed="' + leadMine + '">Assigned to me (' + mineN + ')</button>' : '') +
      (dueN || leadDue ? '<button class="btn btn-s' + (leadDue ? ' btn-p' : '') + '" id="ml-due" aria-pressed="' + leadDue + '">Follow-ups due (' + dueN + ')</button>' : '') +
      (quietN || leadQuiet ? '<button class="btn btn-s' + (leadQuiet ? ' btn-p' : '') + '" id="ml-quiet" aria-pressed="' + leadQuiet + '" title="Contacted or qualified, no change in 14 days, no follow-up date ahead">Gone quiet (' + quietN + ')</button>' : '') + '</div>';
    if (total) html += '<div class="row"><div class="field field-narrow"><label for="ml-q" class="small">Find a lead</label><input id="ml-q" type="search" placeholder="Name, email, phone, note or answer" value="' + esc(leadSearch) + '"></div>' +
      '<div class="field"><label for="ml-sort" class="small">Sort</label><select id="ml-sort">' + [['new', 'Newest first'], ['old', 'Oldest first'], ['wait', 'Waiting longest (New first)'], ['follow', 'Follow-up date'], ['changed', 'Least recently updated']].map(function (o) {
        return '<option value="' + o[0] + '"' + (leadSort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></div></div>';
    var qtext = leadSearch.trim().toLowerCase(), qdigits = qtext.replace(/[^0-9]/g, '');
    var matches = function (l) {
      if (!qtext) return true;
      if (l.erased) return false;
      var hay = [l.name, l.email, l.note, l.formName, l.campaign, l.ad].concat((l.answers || []).map(function (a) { return a.value; })).join(' ').toLowerCase();
      return hay.indexOf(qtext) >= 0 || (qdigits.length >= 4 && (l.phone || '').replace(/[^0-9]/g, '').indexOf(qdigits) >= 0);
    };
    var list = d.leads.filter(function (l) { return (!leadFilter || (l.status === leadFilter && !l.erased)) && (!leadMine || (l.assignedTo === d.me && !l.erased)) && (!leadDue || isDue(l)) && (!leadQuiet || isQuiet(l)) && matches(l); });
    var at = function (l) { return Date.parse(l.submittedAt) || 0; }, BIG = '9999-12-31';
    var sorters = {
      old: function (a, b) { return at(a) - at(b); },
      wait: function (a, b) { return ((a.status === 'new' && !a.erased) ? 0 : 1) - ((b.status === 'new' && !b.erased) ? 0 : 1) || at(a) - at(b); },
      follow: function (a, b) { var x = (!a.erased && a.followUpOn) || BIG, y = (!b.erased && b.followUpOn) || BIG; return x < y ? -1 : x > y ? 1 : at(b) - at(a); },
      changed: function (a, b) { return (Date.parse(a.updatedAt || a.submittedAt) || 0) - (Date.parse(b.updatedAt || b.submittedAt) || 0); },
    };
    if (sorters[leadSort]) list = list.slice().sort(sorters[leadSort]);
    // Bulk: tick several leads, then set a status and/or an assignee for all of them (one update per lead, in turn).
    var bulk = d.edit && list.filter(function (l) { return !l.erased; }).length > 1;
    if (list.length && bulk) html += '<div class="row" id="mlb-bar" role="group" aria-label="Selected leads"><span class="small muted" id="mlb-n">Tick leads to update several at once</span>' +
      '<select class="inline small" id="mlb-st" aria-label="Status for the selected leads"><option value="">Status…</option>' + Object.keys(LEAD_STATUS).map(function (k) { return '<option value="' + k + '">' + LEAD_STATUS[k][0] + '</option>'; }).join('') + '</select>' +
      (d.team && d.team.length ? '<select class="inline small" id="mlb-as" aria-label="Assign the selected leads"><option value="-">Assign to…</option><option value="">Unassigned</option>' + d.team.map(function (t) { return '<option value="' + esc(t.email) + '">' + esc(t.name) + (t.email === d.me ? ' (me)' : '') + '</option>'; }).join('') + '</select>' : '') +
      '<button class="btn btn-s btn-p" id="mlb-go" disabled>Apply</button></div>';
    if (list.length) html += '<div class="tw"><table><thead><tr>' + (bulk ? '<th><input type="checkbox" id="mlb-all" aria-label="Select all leads shown"></th>' : '') + '<th>Lead</th><th>Form</th><th>Submitted</th><th>Status</th><th></th></tr></thead><tbody>' + list.map(function (l) {
      var tick = bulk ? '<td>' + (l.erased ? '' : '<input type="checkbox" data-mlk="' + l.id + '" aria-label="Select ' + esc(l.name || 'this lead') + '">') + '</td>' : '';
      if (l.erased) return '<tr>' + tick + '<td class="muted">Erased</td><td class="small">' + esc(l.formName) + '</td><td class="small">' + esc(when(l.submittedAt)) + '</td><td></td><td></td></tr>';
      var st = LEAD_STATUS[l.status] || ['', ''];
      return '<tr>' + tick + '<td><b>' + esc(l.name || 'No name given') + '</b>' + (l.email ? '<div class="small"><a href="mailto:' + esc(l.email) + '">' + esc(l.email) + '</a></div>' : '') +
        (l.phone ? '<div class="small"><a href="tel:' + esc(l.phone) + '">' + esc(l.phone) + '</a></div>' : '') +
        (l.answers.length ? '<details class="small"><summary>Answers</summary>' + l.answers.map(function (a) { return '<div><span class="muted">' + esc(a.name.replace(/_/g, ' ')) + ':</span> ' + esc(a.value) + '</div>'; }).join('') + '</details>' : '') +
        (l.note ? '<div class="small muted">Note: ' + esc(l.note) + (l.notes && l.notes[0] && l.notes[0].body === l.note ? ' <span class="muted">· ' + esc(who(l.notes[0].by)) + ', ' + esc(when(l.notes[0].at)) + '</span>' : '') + '</div>' : '') +
        (l.notes && l.notes.length > 1 ? '<details class="small"><summary>Earlier notes (' + (l.notes.length - 1) + ')</summary>' + l.notes.slice(1).map(function (n) {
          return '<div class="muted">' + esc(when(n.at)) + ' · ' + esc(who(n.by)) + ': ' + esc(n.body) + '</div>'; }).join('') + '</details>' : '') + (l.repliedAt ? '<div><span class="pill p-good">Auto-reply sent</span></div>' : l.replyError ? '<div class="small err">' + esc(l.replyError) + '</div>' : '') +
        (l.qualitySent && l.qualitySent.length ? '<div class="small muted">Sent to Meta: ' + esc(l.qualitySent.join(', ')) + '</div>' : '') + (l.qualityError ? '<div class="small err">Meta: ' + esc(l.qualityError) + '</div>' : '') + '</td>' +
        '<td class="small">' + esc(l.formName) + (l.campaign ? '<div class="muted">' + esc(l.campaign) + (l.ad ? ', ' + esc(l.ad) : '') + '</div>' : '') + (l.source === 'import' ? '' : l.source === 'web' ? '<div class="muted">Website' + (l.platform ? ' (' + esc(l.platform) + ')' : '') + '</div>' : l.platform ? '<div class="muted">' + (l.platform === 'ig' ? 'Instagram' : 'Facebook') + '</div>' : '') + '</td>' +
        '<td class="small">' + esc(when(l.submittedAt)) + (l.duplicateOf ? ' <span class="pill" title="Same email or phone as ' + esc(l.duplicateOf.name || 'an earlier lead') + ', ' + esc(when(l.duplicateOf.submittedAt)) + '">Repeat of ' + esc((l.duplicateOf.name || 'earlier lead').split(' ')[0]) + '’s earlier form</span>' : '') + (l.status === 'new' && Date.parse(l.submittedAt) < Date.now() - 864e5 ? ' <span class="pill p-warn">Waiting</span>' : '') + (l.contactedAt ? '<div class="muted">Reached after ' + dur((Date.parse(l.contactedAt) - Date.parse(l.submittedAt)) / 60000) + '</div>' : '') + '</td><td>' + (d.edit ? '<select data-mls="' + l.id + '" aria-label="Status for ' + esc(l.name || 'lead') + '">' + Object.keys(LEAD_STATUS).map(function (k) {
          return '<option value="' + k + '"' + (k === l.status ? ' selected' : '') + '>' + LEAD_STATUS[k][0] + '</option>'; }).join('') + '</select>' : '<span class="pill ' + st[1] + '">' + st[0] + '</span>') +
        (l.status === 'not_fit' ? (d.edit ? '<div><select class="inline small" data-mlnf="' + l.id + '" aria-label="Why ' + esc(l.name || 'this lead') + ' isn’t a fit"><option value="">Why? (pick a reason)</option>' +
          Object.keys(NOT_FIT).map(function (k) { return '<option value="' + k + '"' + (k === l.notFitReason ? ' selected' : '') + '>' + NOT_FIT[k] + '</option>'; }).join('') + '</select></div>'
          : l.notFitReason ? '<div class="small muted">' + esc(NOT_FIT[l.notFitReason] || l.notFitReason) + '</div>' : '') : '') +
        (d.edit && d.team && d.team.length ? '<div><select class="inline small" data-mla="' + l.id + '" aria-label="Assign ' + esc(l.name || 'this lead') + '"><option value="">Unassigned</option>' +
          d.team.map(function (t) { return '<option value="' + esc(t.email) + '"' + (t.email === l.assignedTo ? ' selected' : '') + '>' + esc(t.name) + (t.email === d.me ? ' (me)' : '') + '</option>'; }).join('') +
          (l.assignedTo && !d.team.some(function (t) { return t.email === l.assignedTo; }) ? '<option value="' + esc(l.assignedTo) + '" selected>' + esc(l.assignedTo) + '</option>' : '') + '</select></div>'
          : l.assignedTo ? '<div class="small muted">Assigned to ' + esc(who(l.assignedTo)) + '</div>' : '') +
        (isDue(l) ? '<div><span class="pill p-warn">' + esc(fuText(l)) + '</span></div>' : '') +
        (isQuiet(l) ? '<div><span class="pill" title="Nothing changed on this lead since then; set a follow-up date or move it on">Quiet ' + quietDays(l) + ' days</span></div>' : '') +
        (d.edit ? '<div class="small"><label class="muted">Follow up <input type="date" class="inline small" data-mlu="' + l.id + '" value="' + esc(l.followUpOn || '') + '" min="' + today + '" aria-label="Follow-up date for ' + esc(l.name || 'this lead') + '"></label></div>'
          : l.followUpOn && !isDue(l) ? '<div class="small muted">Follow up ' + esc(new Date(l.followUpOn + 'T12:00:00').toLocaleDateString([], { month: 'short', day: 'numeric' })) + '</div>' : '') + '</td>' +
        '<td>' + (d.edit ? '<div class="row">' + (l.email || l.phone ? '<button class="btn btn-s" data-mlm="' + l.id + '">Message</button>' : '') + '<button class="btn btn-s" data-mln="' + l.id + '">Note</button>' + (l.duplicateOf ? '<button class="btn btn-s" data-mlmg="' + l.id + '" title="Fold this form into ' + esc(l.duplicateOf.name || 'the earlier lead') + '’s earlier lead: notes and answers are kept there, this row is removed">Merge</button>' : '') + '<button class="btn btn-s" data-mle="' + l.id + '">Erase</button></div><div id="mlm-' + l.id + '" class="small mlm-panel" hidden></div>' : '') + '</td></tr>';
    }).join('') + '</tbody></table></div>';
    else if (total) html += '<p class="small muted">' + (qtext ? 'No leads match “' + esc(leadSearch.trim()) + '”' + (leadFilter ? ' with this status' : '') + '. Only the latest 300 leads are searched; the CSV has them all.' : 'No leads with this status.') + '</p>';
    else if (d.pages.length) html += '<p class="small muted">No leads yet.</p>';
    box.innerHTML = html + '<div id="ml-team"></div><div id="ml-src"></div><div id="ml-camp"></div><div id="ml-nf"></div><div id="ml-time"></div><div id="ml-ans"></div><div id="ml-imp"></div><div id="ml-tpl"></div><div id="ml-reply"></div><div id="ml-web"></div><div id="ml-rot"></div><div id="ml-quality"></div></div></div>';
    if (total) { loadLeadTeam(clientId); loadLeadSources(clientId); loadLeadCampaigns(clientId); loadLeadNotFit(clientId); loadLeadTiming(clientId); loadLeadAnswers(clientId); }
    loadLeadTemplates(clientId);
    if (d.edit && $('ml-imp')) {
      $('ml-imp').innerHTML = '<details id="ml-imp-d"><summary><b>Import leads from a CSV</b> <span class="small muted">job boards, event sign-ups, another CRM</span></summary>' +
        '<p class="small muted">Columns are matched by name: name (or first and last name), email, phone and a date such as applied or created; other columns are kept as answers. Importing the same file again skips leads already in. No emails or automatic replies go out for imported leads.</p>' +
        '<form id="mli-f" class="row" novalidate><input id="mli-s" class="inline" maxlength="20" placeholder="Where from, e.g. Indeed" aria-label="Where these leads came from"><input id="mli-file" type="file" accept=".csv,.txt" aria-label="CSV file"><button class="btn btn-s btn-p">Import</button></form></details>';
      $('mli-f').addEventListener('submit', function (e) {
        e.preventDefault(); var f = $('mli-file').files[0];
        if (!$('mli-s').value.trim()) return toast('Say where these leads came from');
        if (!f) return toast('Choose a CSV file'); if (f.size > 1900000) return toast('That file is too large; keep it under 2 MB');
        f.text().then(function (csv) { api('POST', '/api/clients/' + clientId + '/leads/import', { csv: csv, source: $('mli-s').value }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
          toast(x.data.added + (x.data.added === 1 ? ' lead' : ' leads') + ' imported' + (x.data.already ? '; ' + x.data.already + ' already in' : '') + (x.data.skipped ? '; ' + x.data.skipped + ' rows without a name, email or phone' : ''));
          loadLeads(clientId);
        }); });
      });
    }
    loadLeadReply(clientId, d.edit);
    loadLeadQuality(clientId, d.edit);
    loadLeadGoal(clientId, d.edit);
    loadLeadRotation(clientId);
    loadLeadWeb(clientId);
    if ($('ml-sync')) $('ml-sync').addEventListener('click', function () {
      var b = this; b.disabled = true; b.textContent = 'Checking…';
      api('POST', '/api/clients/' + clientId + '/leads/sync', {}).then(function (x) {
        if (x.status !== 200) { b.disabled = false; b.textContent = 'Get new leads'; return toast(x.data.error); }
        toast(x.data.added ? (x.data.added === 1 ? '1 new lead' : x.data.added + ' new leads') : 'No new leads'); loadLeads(clientId, x);
      });
    });
    box.querySelectorAll('[data-mlf]').forEach(function (b) { b.addEventListener('click', function () { leadFilter = b.dataset.mlf; renderLeads(clientId); }); });
    if ($('ml-mine')) $('ml-mine').addEventListener('click', function () { leadMine = !leadMine; renderLeads(clientId); });
    if ($('ml-due')) $('ml-due').addEventListener('click', function () { leadDue = !leadDue; renderLeads(clientId); });
    if ($('ml-quiet')) $('ml-quiet').addEventListener('click', function () { leadQuiet = !leadQuiet; renderLeads(clientId); });
    box.querySelectorAll('[data-mlnf]').forEach(function (sel) { sel.addEventListener('change', function () {
      api('POST', '/api/leads/' + sel.dataset.mlnf, { notFitReason: sel.value }).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Reason saved'); loadLeads(clientId); });
    }); });
    if ($('ml-sort')) $('ml-sort').addEventListener('change', function () { leadSort = this.value; renderLeads(clientId); });
    box.querySelectorAll('[data-mlm]').forEach(function (b) { b.addEventListener('click', function () {
      var l = d.leads.filter(function (x) { return x.id === b.dataset.mlm; })[0], panel = $('mlm-' + l.id);
      if (!panel.hidden) { panel.hidden = true; return; }
      var tpls = (leadTpl[clientId] || { items: [] }).items, cname = (clients.find(function (c) { return c.id === clientId; }) || {}).name || '';
      var fill = function (t) { var first = String(l.name || '').trim().split(/\s+/)[0] || 'there';
        return t.replace(/\{first_name\}/g, first).replace(/\{name\}/g, l.name || 'there').replace(/\{form\}/g, l.formName || '').replace(/\{client\}/g, cname); };
      panel.innerHTML = (tpls.length ? '<select class="inline small" data-mlmt aria-label="Template"><option value="">Template…</option>' + tpls.map(function (t, i) { return '<option value="' + i + '">' + esc(t.label) + '</option>'; }).join('') + '</select>'
          : '<p class="muted">Save message templates below to start from one.</p>') +
        ' <button class="btn btn-s" data-mlmai title="Three messages written by this client’s AI from the lead’s answers; you choose and edit">Write with AI</button><div class="mlm-ideas"></div>' +
        '<textarea rows="4" maxlength="1250" data-mlmb aria-label="Message to ' + esc(l.name || 'this lead') + '"></textarea><div class="row">' +
        '<button class="btn btn-s" data-mlmc>Copy</button>' + (l.email ? '<a class="btn btn-s" data-mlme href="#">Email</a>' : '') + (l.phone ? '<a class="btn btn-s" data-mlms href="#">Text</a>' : '') +
        '<button class="btn btn-s btn-p" data-mlmd hidden>' + (l.status === 'new' ? 'Mark contacted' : 'Add to notes') + '</button></div>' +
        '<span class="muted">Opens your own email or messages app; ' + BRAND + ' doesn’t send it.</span>';
      panel.hidden = false;
      var ta = panel.querySelector('[data-mlmb]'), sel = panel.querySelector('[data-mlmt]');
      var links = function () { var t = ta.value, em = panel.querySelector('[data-mlme]'), sm = panel.querySelector('[data-mlms]');
        if (em) em.href = 'mailto:' + String(l.email).replace(/[^A-Za-z0-9.!#$%&'*+\/=^_`{|}~@-]/g, '') + '?subject=' + encodeURIComponent(cname || 'Your application') + '&body=' + encodeURIComponent(t);
        if (sm) sm.href = 'sms:' + String(l.phone).replace(/[^0-9+]/g, '') + '?&body=' + encodeURIComponent(t); };
      if (sel) sel.addEventListener('change', function () { if (sel.value !== '') { ta.value = fill(tpls[Number(sel.value)].body); links(); } });
      panel.querySelector('[data-mlmai]').addEventListener('click', function () {
        var b2 = this, box2 = panel.querySelector('.mlm-ideas'); b2.disabled = true; b2.textContent = 'Writing…';
        api('POST', '/api/leads/' + l.id + '/message-ideas', { channel: l.email ? 'email' : 'text' }).then(function (x) {
          b2.disabled = false; b2.textContent = 'Write with AI';
          if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
          box2.innerHTML = '<span class="muted">Pick one to edit:</span>' + x.data.options.map(function (t, i) { return '<button class="btn btn-s sc-idea" data-i="' + i + '">' + esc(t) + '</button>'; }).join('');
          box2.querySelectorAll('.sc-idea').forEach(function (o) { o.addEventListener('click', function () { ta.value = fill(x.data.options[+o.dataset.i]); if (sel) sel.value = ''; links(); ta.focus(); }); });
        });
      });
      // After copying, emailing or texting: one click marks a new lead Contacted and notes what was sent and how.
      var how = '', done = panel.querySelector('[data-mlmd]');
      var sent = function (w) { how = w; done.hidden = false; };
      if (panel.querySelector('[data-mlme]')) panel.querySelector('[data-mlme]').addEventListener('click', function () { sent('email'); });
      if (panel.querySelector('[data-mlms]')) panel.querySelector('[data-mlms]').addEventListener('click', function () { sent('text'); });
      done.addEventListener('click', function () {
        var tpl = sel && sel.value !== '' ? tpls[Number(sel.value)].label : '', body = { note: 'Messaged by ' + (how || 'message') + (tpl ? ': ' + tpl : '') };
        if (l.status === 'new') body.status = 'contacted';
        done.disabled = true;
        api('POST', '/api/leads/' + l.id, body).then(function (x) { if (x.status !== 200) { done.disabled = false; return toast(x.data.error); } toast(body.status ? 'Marked contacted' : 'Added to notes'); loadLeads(clientId); });
      });
      ta.addEventListener('input', links); links();
      panel.querySelector('[data-mlmc]').addEventListener('click', function () { var t = ta.value;
        (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { toast('Copied'); }, function () { ta.select(); toast('Select it and copy'); }); sent(how || 'message'); });
    }); });
    if ($('mlb-bar')) {
      var ticked = function () { return [].slice.call(box.querySelectorAll('[data-mlk]:checked')).map(function (c) { return c.dataset.mlk; }); };
      var bar = function () { var n = ticked().length; $('mlb-n').textContent = n ? n + ' selected' : 'Tick leads to update several at once';
        $('mlb-go').disabled = !n || (!$('mlb-st').value && (!$('mlb-as') || $('mlb-as').value === '-')); };
      box.querySelectorAll('[data-mlk]').forEach(function (c) { c.addEventListener('change', bar); });
      $('mlb-st').addEventListener('change', bar); if ($('mlb-as')) $('mlb-as').addEventListener('change', bar);
      $('mlb-all').addEventListener('change', function () { var on = this.checked; box.querySelectorAll('[data-mlk]').forEach(function (c) { c.checked = on; }); bar(); });
      $('mlb-go').addEventListener('click', function () {
        var ids = ticked(), body = {};
        if ($('mlb-st').value) body.status = $('mlb-st').value;
        if ($('mlb-as') && $('mlb-as').value !== '-') body.assignedTo = $('mlb-as').value;
        if (!ids.length || !Object.keys(body).length) return;
        if (ids.length > 5 && !confirm('Update ' + ids.length + ' leads?')) return;
        this.disabled = true; this.textContent = 'Working…';
        body.ids = ids;
        api('POST', '/api/clients/' + clientId + '/leads/bulk', body).then(function (x) {
          if (x.status !== 200) { toast(x.data.error || 'That didn’t work'); return loadLeads(clientId); }
          toast((x.data.done ? x.data.done + (x.data.done === 1 ? ' lead updated' : ' leads updated') : 'Nothing changed') + (x.data.failed ? '; ' + x.data.failed + ' didn’t work: ' + x.data.error : ''));
          loadLeads(clientId);
        });
      });
    }
    box.querySelectorAll('[data-mlu]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        api('POST', '/api/leads/' + inp.dataset.mlu, { followUpOn: inp.value }).then(function (x) {
          if (x.status !== 200) { toast(x.data.error); return loadLeads(clientId); }
          toast(inp.value ? 'Follow-up set; it’s in the morning reminder when due' : 'Follow-up cleared'); loadLeads(clientId);
        });
      });
    });
    box.querySelectorAll('[data-mla]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        api('POST', '/api/leads/' + sel.dataset.mla, { assignedTo: sel.value }).then(function (x) {
          if (x.status !== 200) { toast(x.data.error); return loadLeads(clientId); }
          toast(sel.value ? 'Assigned to ' + who(sel.value) + (sel.value === d.me ? '' : '; they’ve been emailed') : 'Unassigned'); loadLeads(clientId);
        });
      });
    });
    if ($('ml-q')) $('ml-q').addEventListener('input', function () {
      leadSearch = this.value; var pos = this.selectionStart; renderLeads(clientId);
      var q = $('ml-q'); if (q) { q.focus(); try { q.setSelectionRange(pos, pos); } catch (e) {} }
    });
    box.querySelectorAll('[data-mls]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        api('POST', '/api/leads/' + sel.dataset.mls, { status: sel.value }).then(function (x) { if (x.status !== 200) return toast(x.data.error); var fu = x.data.followUpSet ? ' Follow-up set for ' + new Date(x.data.followUpSet + 'T12:00:00').toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + '; change it in the row.' : ''; if (x.data.quality === 'sent') toast('Marked and sent to Meta.' + fu); else if (x.data.quality === 'failed') toast('Marked, but sending to Meta didn’t work.' + fu); else if (fu) toast(fu.trim()); loadLeads(clientId); });
      });
    });
    box.querySelectorAll('[data-mln]').forEach(function (b) {
      b.addEventListener('click', function () {
        var l = d.leads.filter(function (x) { return x.id === b.dataset.mln; })[0];
        var note = prompt('Note for ' + (l.name || 'this lead') + ' (earlier notes are kept)', l.note || ''); if (note === null) return;
        api('POST', '/api/leads/' + l.id, { note: note }).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Note saved'); loadLeads(clientId); });
      });
    });
    box.querySelectorAll('[data-mlmg]').forEach(function (b) { b.addEventListener('click', function () {
      var l = (leadData.leads || []).find(function (x) { return x.id === b.dataset.mlmg; }); if (!l || !l.duplicateOf) return;
      if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm merge'; b.classList.add('btn-p'); return; }
      b.disabled = true;
      api('POST', '/api/leads/' + l.id + '/merge', {}).then(function (x) { if (x.status !== 200) { b.disabled = false; return toast(x.data.error || 'That didn’t work'); } toast('Merged into the earlier lead'); loadLeads(clientId); });
    }); });
    box.querySelectorAll('[data-mle]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm erase'; b.classList.add('btn-p'); return; }
        api('POST', '/api/leads/' + b.dataset.mle + '/erase', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Lead erased'); loadLeads(clientId); });
      });
    });
  }
  function loadRules(clientId, two) {
    api('GET', '/api/clients/' + clientId + '/media-rules').then(function (r) {
      if (!$('mr') || route.client !== clientId || r.status !== 200) return;
      var d = r.data;
      if (ruleForm && ruleForm.clientId !== clientId) ruleForm = null;
      var what = function (x) {
        return esc(d.metrics[x.metric]) + ': <b>' + two(x.threshold) + '</b> → ' + esc(RULE_ACT[x.action]) + (x.change_pct ? ' by ' + x.change_pct + '%' : '') +
          ' <span class="small muted">(' + (x.channel === 'any' ? 'all campaigns' : x.channel === 'meta' ? 'Meta campaigns' : x.channel === 'microsoft' ? 'Microsoft campaigns' : x.channel === 'tiktok' ? 'TikTok campaigns' : x.channel === 'linkedin' ? 'LinkedIn campaigns' : x.channel === 'pinterest' ? 'Pinterest campaigns' : 'Google campaigns') + ', at most once every ' + x.cooldown_days + ' days per campaign)</span>';
      };
      var html = '<div class="card"><div class="card-h"><h3>Rules</h3><div class="row">' +
        (d.edit && d.rules.length ? '<button class="btn btn-s" id="mr-run">Run now</button>' : '') + (d.edit ? '<button class="btn btn-s btn-p" id="mr-new">New rule</button>' : '') + '</div></div>' +
        '<div class="card-b"><p class="muted small">Rules check running campaigns once a day against the last 30 days of Google Ads, Microsoft Advertising, TikTok, LinkedIn and Pinterest and 28 days of Meta numbers (conversions on Meta are leads). A rule that acts makes the change itself and is set by someone with Paid media approve access; a rule that proposes adds it to the media buyer’s proposals. Both stay inside the spend guardrails.</p></div>';
      if (ruleForm) html += ruleFormHtml(d);
      if (!d.rules.length && !ruleForm) html += '<div class="empty"><b>No rules yet</b><span>For example: pause a campaign that spent 300 with no conversions, or block Google search terms that spent 50 without converting.</span></div>';
      else if (d.rules.length) html += '<div class="tw"><table><thead><tr><th>Rule</th><th>When and what</th><th>Mode</th><th></th></tr></thead><tbody>' + d.rules.map(function (x) {
        return '<tr><td><b>' + esc(x.name) + '</b><div class="small muted">' + (x.last_run_at ? 'Checked ' + esc(new Date(x.last_run_at).toLocaleString()) : 'Not checked yet') + '</div></td><td>' + what(x) + '</td>' +
          '<td><span class="pill ' + (x.mode === 'act' ? 'p-warn' : 'p-info') + '">' + (x.mode === 'act' ? 'Acts' : 'Proposes') + '</span>' + (x.enabled ? '' : ' <span class="pill">Off</span>') + '</td><td><div class="row">' +
          (d.edit ? '<button class="btn btn-s" data-mr="' + (x.enabled ? 'off' : 'on') + '" data-id="' + x.id + '">' + (x.enabled ? 'Turn off' : 'Turn on') + '</button>' +
            (x.mode !== 'act' || d.approve ? '<button class="btn btn-s" data-mr-edit="' + x.id + '">Edit</button>' : '') +
            '<button class="btn btn-s" data-mr="remove" data-id="' + x.id + '">Remove</button>' : '') + '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
      if (d.runs.length) html += '<div class="card-b"><h4>What rules did</h4><ul class="log">' + d.runs.map(function (x) {
        var o = RULE_OUT[x.outcome] || [x.outcome, ''];
        return '<li><span class="small muted">' + esc(new Date(x.at).toLocaleString()) + '</span><span><span class="pill ' + o[1] + '">' + o[0] + '</span> <b>' + esc(x.rule) + '</b>' + (x.campaign ? ' · ' + esc(x.campaign) : '') +
          '<br><span class="small">' + esc(x.detail) + '</span>' + (x.terms.length ? '<br><span class="small muted">' + x.terms.map(esc).join(', ') + '</span>' : '') + '</span></li>';
      }).join('') + '</ul></div>';
      $('mr').innerHTML = html + '</div>';

      if ($('mr-new')) $('mr-new').addEventListener('click', function () {
        ruleForm = { clientId: clientId, name: '', channel: 'any', metric: 'spend_no_conversions', threshold: 300, action: 'pause', change_pct: 20, mode: 'propose', cooldown_days: 7 };
        loadRules(clientId, two);
      });
      if ($('mr-run')) $('mr-run').addEventListener('click', function () {
        var b = this; b.disabled = true; b.textContent = 'Checking…';
        api('POST', '/api/clients/' + clientId + '/media-rules/run', {}).then(function (x) {
          toast(x.status === 200 ? (x.data.hits ? x.data.hits + ' thing' + (x.data.hits === 1 ? '' : 's') + ' found; see What rules did' : 'Checked ' + x.data.rules + ' rules; nothing to do') : x.data.error);
          loadMedia(); loadPaid();
        });
      });
      $('mr').querySelectorAll('[data-mr]').forEach(function (b) { b.addEventListener('click', function () {
        if (b.dataset.mr === 'remove' && !confirm('Remove this rule? Its history stays.')) return;
        api('POST', '/api/media-rules/' + b.dataset.id + '/' + b.dataset.mr, {}).then(function (x) { if (x.status !== 200) toast(x.data.error); loadRules(clientId, two); });
      }); });
      $('mr').querySelectorAll('[data-mr-edit]').forEach(function (b) { b.addEventListener('click', function () {
        var x = d.rules.find(function (y) { return y.id === b.dataset.mrEdit; });
        ruleForm = Object.assign({}, x, { clientId: clientId, change_pct: x.change_pct || 20 });
        loadRules(clientId, two);
      }); });
      if (ruleForm) wireRuleForm(clientId, two, d);
    });
  }
  function ruleFormHtml(d) {
    var f = ruleForm;
    var sel = function (id, list, cur) { return '<select id="mrf-' + id + '">' + list.map(function (o) { return '<option value="' + o[0] + '"' + (String(cur) === String(o[0]) ? ' selected' : '') + (o[2] ? ' disabled' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>'; };
    var fld = function (id, label, html) { return '<div class="field"><label for="mrf-' + id + '">' + esc(label) + '</label>' + html + '</div>'; };
    return '<form id="mrf" class="card-b" novalidate><div class="form-grid">' +
      fld('name', 'Rule name', '<input id="mrf-name" maxlength="120" value="' + esc(f.name) + '">') +
      fld('channel', 'Campaigns', sel('channel', [['any', 'All running campaigns'], ['meta', 'Meta campaigns'], ['google', 'Google campaigns'], ['microsoft', 'Microsoft campaigns'], ['tiktok', 'TikTok campaigns'], ['linkedin', 'LinkedIn campaigns'], ['pinterest', 'Pinterest campaigns']], f.channel)) +
      fld('metric', 'When', sel('metric', Object.keys(d.metrics).map(function (k) { return [k, d.metrics[k]]; }), f.metric)) +
      fld('threshold', 'Amount (account currency)', '<input id="mrf-threshold" type="number" min="0.01" step="0.01" value="' + esc(f.threshold) + '">') +
      fld('action', 'Then', sel('action', Object.keys(RULE_ACT).map(function (k) { return [k, RULE_ACT[k]]; }), f.action)) +
      fld('change_pct', 'Budget change (%)', '<input id="mrf-change_pct" type="number" min="1" max="100" value="' + esc(f.change_pct) + '">') +
      fld('mode', 'How', sel('mode', [['propose', 'Propose it for a person to apply'], ['act', 'Do it right away' + (d.approve ? '' : ' (needs approve access)'), !d.approve]], f.mode)) +
      fld('cooldown_days', 'Wait between actions on a campaign (days)', '<input id="mrf-cooldown_days" type="number" min="1" max="90" value="' + esc(f.cooldown_days) + '">') +
      '</div><p class="err" id="mrf-err"></p><div class="row"><button type="button" class="btn" id="mrf-cancel">Cancel</button><button class="btn btn-p" type="submit">' + (f.id ? 'Save rule' : 'Add rule') + '</button></div></form>';
  }
  function wireRuleForm(clientId, two, d) {
    var sync = function () {
      var m = $('mrf-metric').value, a = $('mrf-action');
      if (m === 'search_term_no_conversions') { a.value = 'block_terms'; if (['google', 'microsoft'].indexOf($('mrf-channel').value) < 0) $('mrf-channel').value = 'google'; }
      else if (a.value === 'block_terms') a.value = m === 'cost_per_conversion_below' ? 'raise_budget' : 'pause';
      if (m === 'cost_per_conversion_below' && ['pause', 'lower_budget'].indexOf(a.value) >= 0) a.value = 'raise_budget';
      if (m !== 'cost_per_conversion_below' && a.value === 'raise_budget') a.value = 'pause';
      $('mrf-change_pct').disabled = ['lower_budget', 'raise_budget'].indexOf(a.value) < 0;
    };
    $('mrf-metric').addEventListener('change', sync); $('mrf-action').addEventListener('change', sync); sync();
    $('mrf-name').focus();
    $('mrf-cancel').addEventListener('click', function () { ruleForm = null; loadRules(clientId, two); });
    $('mrf').addEventListener('submit', function (e) {
      e.preventDefault();
      var b = { id: ruleForm.id };
      ['name', 'channel', 'metric', 'threshold', 'action', 'change_pct', 'mode', 'cooldown_days'].forEach(function (k) { b[k] = $('mrf-' + k).value; });
      b.threshold = Number(b.threshold); b.cooldown_days = Number(b.cooldown_days);
      b.change_pct = ['lower_budget', 'raise_budget'].indexOf(b.action) >= 0 ? Number(b.change_pct) : null;
      api('POST', '/api/clients/' + clientId + '/media-rules', b).then(function (x) {
        if (x.status !== 200) { $('mrf-err').textContent = x.data.error; return; }
        toast('Rule saved'); ruleForm = null; loadRules(clientId, two);
      });
    });
  }

  function loadAds() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/ads').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      if (!d.connected) {
        $('panel').innerHTML = '<div class="card"><div class="empty"><b>Ad spend and results</b><span>Connect the client\u2019s Meta account to see spend, leads and return on ad spend. TikTok results are in Media buying; Google and Microsoft are under SEO, Paid search.</span>' +
          (can('accounts', 'view') ? '<button class="btn btn-p" data-tab-go="accounts">Go to Connected accounts</button>' : '') + '</div></div>';
        var g = root.querySelector('[data-tab-go]'); if (g) g.addEventListener('click', function () { route.tab = 'accounts'; render(); });
        return;
      }
      if (d.error) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b>' + (d.reconnect ? '<span>Reconnect the Meta account in Connected accounts.</span>' : '') + '</div></div>'; return; }
      var t = d.totals, cur = d.currency;
      var ch = t.spendPrev ? Math.round((t.spend - t.spendPrev) / t.spendPrev * 100) : null;
      var html = '<div class="tiles">' +
        '<div class="card tile"><span class="k">Meta ad spend, last 28 days</span><span class="v">' + money(t.spend, cur) + '</span><span class="small muted">' +
          (ch === null ? 'No earlier period yet' : (ch >= 0 ? '\u25b2 ' : '\u25bc ') + Math.abs(ch) + '% vs prior 28 days') + '</span></div>' +
        '<div class="card tile"><span class="k">Leads</span><span class="v">' + num(t.leads) + '</span><span class="small muted">' + (t.leads ? money(t.spend / t.leads, cur) + ' per lead' : 'No lead events recorded') + '</span></div>' +
        '<div class="card tile"><span class="k">Clicks</span><span class="v">' + num(t.clicks) + '</span><span class="small muted">' + (t.impressions ? (t.clicks / t.impressions * 100).toFixed(2) + '% of ' + num(t.impressions) + ' views' : '') + '</span></div>' +
        '<div class="card tile"><span class="k">Return on ad spend</span><span class="v">' + (t.roas ? t.roas.toFixed(1) + '\u00d7' : '\u2014') + '</span><span class="small muted">' + (t.roas ? money(t.purchaseValue, cur) + ' in tracked purchases' : 'Needs purchase tracking on the site') + '</span></div></div>';
      if (d.weeks && d.weeks.length > 1) html += '<div class="card"><div class="card-h"><h3>Meta ad spend by week</h3><span class="muted small">' + esc(d.account) + '</span></div><div class="card-b">' +
        lineChart(d.weeks.map(function (w) { return { weekEnding: w.weekEnding, clicks: w.spend }; }), { unit: 'spend', fmt: function (v) { return money(v, cur); } }) + '</div></div>';
      if (d.campaigns && d.campaigns.length) html += table('Campaigns, last 28 days', ['Campaign', 'Spend', 'Clicks', 'Leads'], d.campaigns.map(function (c) { return [esc(c.name), money(c.spend, cur), num(c.clicks), num(c.leads)]; }));
      html += '<p class="muted small">Results from Meta for the last 28 days. Build and run campaigns below.</p>';
      $('panel').innerHTML = html;
      wireChart();
    });
  }
  // The assistant: a panel on every page that answers questions from the data this person can see.
  // It lives outside #root so it survives re-renders; the conversation stays until the page reloads.
  var ask = { open: false, msgs: [], busy: false, status: null };
  var TAB_NAMES = { media: 'Media buying', seo: 'SEO', keywords: 'Keywords', writing: 'Writing', ai: 'AI search', competitors: 'Competitors', backlinks: 'Backlinks', site: 'Site health', social: 'Social', studio: 'AI studio', video: 'Video', infra: 'Infrastructure', reports: 'Reports', accounts: 'Connected accounts' };
  function askContext() {
    return route.page === 'client' && route.client ? { clientId: route.client, page: (TAB_NAMES[route.tab] || route.tab) + (route.sub === 'paid' ? ' (paid)' : '') }
      : { page: { overview: 'Dashboard', clients: 'Clients', team: 'Team and access', branding: 'Branding', activity: 'Activity log', billing: 'Billing', ops: BRAND + ' ops' }[route.page] || route.page };
  }
  function md(t) {   // a little formatting for answers: bold, bullet lists and line breaks (text is escaped first)
    return esc(t).split(/\n{2,}/).map(function (para) {
      var lines = para.split('\n');
      if (lines.every(function (l) { return /^\s*([-*•]|\d+\.)\s+/.test(l); }))
        return '<ul>' + lines.map(function (l) { return '<li>' + l.replace(/^\s*([-*•]|\d+\.)\s+/, '') + '</li>'; }).join('') + '</ul>';
      return '<p>' + lines.join('<br>') + '</p>';
    }).join('').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  }
  function askEl() {
    var el = $('ask');
    if (el) return el;
    el = document.createElement('aside');
    el.id = 'ask'; el.className = 'ask'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Ask ' + BRAND); el.hidden = true;
    document.body.appendChild(el);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && ask.open) closeAsk(); });
    return el;
  }
  function openAsk() {
    ask.open = true; askEl().hidden = false; document.body.classList.add('ask-on');
    if (!ask.status) api('GET', '/api/assistant').then(function (r) { ask.status = r.data || {}; renderAsk(); });
    renderAsk();
  }
  function closeAsk() { ask.open = false; askEl().hidden = true; document.body.classList.remove('ask-on'); var b = $('ask-open'); if (b) b.focus(); }
  function renderAsk() {
    var el = askEl(), st = ask.status, ctx = askContext();
    var c = ctx.clientId ? (clients.find(function (x) { return x.id === ctx.clientId; }) || {}).name : '';
    var sugg = c ? ['How is ' + c + '’s search traffic trending?', 'What site fixes are waiting for ' + c + '?', 'Which ' + c + ' posts are scheduled?']
                 : ['Which client needs attention this week?', 'Summarize paid media across my clients', 'Where are competitors beating us in AI search?'];
    var body;
    if (!st) body = '<div class="ask-empty muted">Loading…</div>';
    else if (!st.ready) body = st.owner
      ? '<div class="ask-empty"><b>Turn on the assistant</b><p class="small muted">It uses Claude with your agency’s own Anthropic API key, kept in the secret store. Create a key at console.anthropic.com (API keys), then paste it here. Usage is billed to your Anthropic account.</p>' +
        '<form id="ask-key" class="field"><input id="ask-key-v" type="password" autocomplete="off" placeholder="sk-ant-…" aria-label="Anthropic API key"><p class="err" id="ask-key-err"></p><button class="btn btn-p" type="submit">Save key</button></form></div>'
      : '<div class="ask-empty"><b>Not turned on yet</b><p class="small muted">Ask your agency owner to add an Anthropic API key in this panel.</p></div>';
    else body = '<div class="ask-log" id="ask-log" aria-live="polite">' + (ask.msgs.length ? ask.msgs.map(function (m) {
        return '<div class="ask-m ask-' + m.role + (m.error ? ' ask-err' : '') + '">' + (m.role === 'assistant' ? md(m.text) : '<p>' + esc(m.text) + '</p>') + '</div>'; }).join('')
        : '<div class="ask-hello"><span class="ask-spark big" aria-hidden="true">✦</span><b>Ask anything about your clients</b><p class="small muted">Traffic, ads, posts, site health, AI search, competitors and backlinks, from the data you can see. It reads only; it won’t change anything.</p>' +
          '<div class="ask-sugg">' + sugg.map(function (q) { return '<button class="ask-chip" data-q="' + esc(q) + '">' + esc(q) + '</button>'; }).join('') + '</div></div>') +
        (ask.busy ? '<div class="ask-m ask-assistant ask-typing"><span></span><span></span><span></span></div>' : '') + '</div>' +
        '<form class="ask-in" id="ask-form"><textarea id="ask-q" rows="2" placeholder="Ask about ' + esc(c || 'your clients') + '…" aria-label="Your question"' + (ask.busy ? ' disabled' : '') + '></textarea>' +
        '<button class="btn btn-p btn-s" type="submit"' + (ask.busy ? ' disabled' : '') + '>Send</button></form>';
    el.innerHTML = '<div class="ask-h"><div><b><span class="ask-spark" aria-hidden="true">✦</span> Ask ' + BRAND + '</b><div class="small muted">' + esc(c ? c + ' · ' + ctx.page : ctx.page || '') + '</div></div>' +
      '<div class="row">' + (ask.msgs.length ? '<button class="btn btn-s" id="ask-new">New chat</button>' : '') + '<button class="btn btn-s" id="ask-close" aria-label="Close">✕</button></div></div>' + body;
    $('ask-close').addEventListener('click', closeAsk);
    if ($('ask-new')) $('ask-new').addEventListener('click', function () { ask.msgs = []; renderAsk(); });
    if ($('ask-key')) $('ask-key').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/api/assistant/key', { key: $('ask-key-v').value }).then(function (r) {
        if (r.status !== 200) { $('ask-key-err').textContent = r.data.error; return; }
        ask.status.ready = true; toast('Assistant turned on'); renderAsk();
      });
    });
    el.querySelectorAll('[data-q]').forEach(function (b) { b.addEventListener('click', function () { send(b.dataset.q); }); });
    var form = $('ask-form'), qEl = $('ask-q');
    if (form) {
      form.addEventListener('submit', function (e) { e.preventDefault(); send(qEl.value); });
      qEl.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(qEl.value); } });
      if (!ask.busy) qEl.focus();
    }
    var log = $('ask-log'); if (log) log.scrollTop = log.scrollHeight;
  }
  function send(text) {
    text = (text || '').trim();
    if (!text || ask.busy) return;
    ask.msgs.push({ role: 'user', text: text }); ask.busy = true; renderAsk();
    var ctx = askContext();
    api('POST', '/api/assistant/chat', { messages: ask.msgs.filter(function (m) { return !m.error; }).map(function (m) { return { role: m.role, text: m.text }; }), clientId: ctx.clientId, page: ctx.page })
      .then(function (r) {
        ask.busy = false;
        if (r.status === 200) ask.msgs.push({ role: 'assistant', text: r.data.answer });
        else { ask.msgs.push({ role: 'assistant', text: r.data.error || 'Something went wrong. Try again.', error: true }); if (r.status === 409) ask.status = null; }
        if (ask.open) renderAsk();
      });
  }

  // Site health: score and trend, the latest audit, and the fix queue (approve, then mark done).
  var SEV = { high: ['High', 'p-bad'], medium: ['Medium', 'p-warn'], low: ['Low', ''] };
  var siteTimer = null, prNote = null;   // prNote: the result of the last "open a pull request", shown once
  function loadSite() {
    var clientId = route.client;
    clearTimeout(siteTimer);
    api('GET', '/api/clients/' + clientId + '/site').then(function (r) {
      if (!$('panel') || route.client !== clientId || route.tab !== 'site') return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      var c = clients.find(function (x) { return x.id === clientId; }) || {};
      var runBtn = d.edit ? '<button class="btn btn-s btn-p" id="site-run"' + (d.running ? ' disabled' : '') + '>' + (d.running ? 'Auditing…' : 'Run audit') + '</button>' : '';
      if (!d.domain) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>No website set</b><span>Add the client’s website to audit it.</span></div></div>'; return; }
      if (!d.history.length) {
        $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + (d.running ? 'Auditing ' + esc(d.domain) + '…' : d.latest && d.latest.error ? 'The last audit couldn’t read the site' : 'No audit yet') + '</b><span>' +
          (d.running ? BRAND + ' reads up to 80 public pages, one a second, and obeys robots.txt. This takes a minute or two.'
            : d.latest && d.latest.error ? esc(d.latest.error) : 'The audit checks titles, descriptions, headings, broken pages, speed, schema, image alt text, internal links, robots.txt and the sitemap, then queues fixes for approval. It also runs weekly on its own.') +
          '</span>' + runBtn + '</div></div><div id="indexnow"></div>';
        wireSite(clientId, d); loadIndexNow(clientId); return;
      }
      var h = d.history[0], prev = d.history[1], site = (d.latest && d.latest.site) || {};
      var tone = h.score >= 85 ? 'p-good' : h.score >= 60 ? 'p-warn' : 'p-bad';
      var html = '<div class="card"><div class="card-h"><h3>Site health</h3><div class="row"><span class="small muted">Last audit ' + esc(when(h.at)) + ' · ' + h.pages + ' pages</span>' + runBtn + '</div></div>' +
        '<div class="card-b site-top"><div class="score ' + tone + '"><span class="score-v">' + h.score + '</span><span class="small">of 100</span></div>' +
        '<div class="tiles tiles-sm site-tiles"><div class="card tile"><span class="k">High</span><span class="v">' + h.counts.high + '</span></div>' +
        '<div class="card tile"><span class="k">Medium</span><span class="v">' + h.counts.medium + '</span></div>' +
        '<div class="card tile"><span class="k">Low</span><span class="v">' + h.counts.low + '</span></div>' +
        '<div class="card tile"><span class="k">Change</span><span class="v small">' + (prev ? (h.score - prev.score >= 0 ? '+' : '') + (h.score - prev.score) + ' since ' + esc(new Date(prev.at).toLocaleDateString([], { month: 'short', day: 'numeric' })) : 'First audit') + '</span></div></div>' +
        '<div class="small muted">robots.txt: ' + (site.robots ? 'found' : 'missing') + ' · sitemap: ' + (site.sitemap ? site.sitemapUrls + ' pages' : 'missing') + (d.latest && d.latest.blocked ? ' · ' + d.latest.blocked + ' pages skipped by robots.txt' : '') + '</div></div>';
      if (d.history.length > 1) html += '<div class="card-b">' + lineChart(d.history.slice().reverse().map(function (x) { return { weekEnding: x.at.slice(0, 10), clicks: x.score }; }), { unit: 'score', fmt: function (v) { return String(Math.round(v)); } }) + '</div>';
      html += '</div>';
      var groups = [['proposed', 'Needs a decision'], ['approved', 'Approved, to do'], ['done', 'Fixed in the last 30 days'], ['rejected', 'Not doing']];
      var cmsName = d.cms ? (d.cms.platform === 'webflow' ? 'Webflow' : 'WordPress') : '';
      html += '<div class="notice"><b>How fixes get made</b><span class="muted">' + (d.cms ? 'Approved too-long titles and meta descriptions are applied in ' + cmsName + ' directly' +
          (d.cms.platform === 'webflow' ? ', then the site is published (or left staged for you to publish in Webflow). ' : ' (live at once). ') +
          (d.mayMerge ? '' : 'Your agency asks for someone with Site health approve access to ' + (d.cms.platform === 'webflow' ? 'publish them. ' : 'apply them. ')) : '') + (d.repo
        ? 'Approved titles, descriptions, canonical links and robots.txt go to ' + esc(d.repo.repo) + ' as a pull request. ' + (d.mayMerge ? '\u201cFix and publish\u201d opens it and merges it in one step; you can also merge here or in GitHub.' : 'Someone with Site health approve access merges it, here or in GitHub.') + ' Merged fixes are marked done. Other fixes are tasks: mark each done when it\u2019s live.'
        : d.cms ? 'Other fixes are tasks: mark each done when it’s live; the next audit confirms it.'
        : c.cms === 'wordpress' || c.cms === 'webflow'
        ? 'Connect the ' + esc(cmsLabel(c.cms)) + ' site in Connected accounts and approved titles and descriptions are applied for you. Other fixes are tasks: mark each done when it’s live.'
        : 'This site is on another platform, so approved fixes are tasks for whoever edits the site. Mark each done when it’s live; the next audit confirms it.') + '</span></div>';
      groups.forEach(function (g) {
        var list = d.fixes.filter(function (f) { return f.status === g[0]; });
        if (!list.length) return;
        var sendable = g[0] === 'approved' ? list.filter(function (f) { return f.canPr && !f.prUrl; }).length : 0;
        var prBtn = sendable && d.edit ? (d.repo ? '<div class="row">' + (d.mayMerge ? '<button class="btn btn-s btn-p" id="site-publish">Fix and publish (' + sendable + ')</button><button class="btn btn-s" id="site-pr">Open a pull request</button>'
            : '<button class="btn btn-s btn-p" id="site-pr">Open a pull request (' + sendable + ')</button>') + '</div>'
          : d.cms ? '' : '<span class="small muted">Connect the site’s GitHub repository in Connected accounts to send ' + sendable + ' of these as a pull request</span>') : '';
        if (g[0] === 'approved' && d.cms && d.edit) {
          var applicable = list.filter(function (f) { return f.canCms && !f.prUrl && !f.appliedAt; }).length;
          var staged = list.filter(function (f) { return f.appliedVia === 'webflow'; }).length, cb = '';
          if (applicable && d.cms.platform === 'wordpress') cb = d.mayMerge ? '<button class="btn btn-s btn-p" id="site-apply">Apply in WordPress (' + applicable + ')</button>' : '<span class="small muted">Someone with Site health approve access can apply ' + applicable + ' of these in WordPress</span>';
          if (applicable && d.cms.platform === 'webflow') cb = (d.mayMerge ? '<button class="btn btn-s btn-p" id="site-apply">Apply and publish (' + applicable + ')</button><button class="btn btn-s" id="site-stage">Stage in Webflow</button>' : '<button class="btn btn-s btn-p" id="site-stage">Stage in Webflow (' + applicable + ')</button>');
          if (staged && d.mayMerge) cb += '<button class="btn btn-s' + (applicable ? '' : ' btn-p') + '" id="site-wfpub">Publish Webflow site (' + staged + ' staged)</button>';
          if (cb) prBtn = '<div class="row">' + cb + (prBtn ? prBtn.replace(/^<div class="row">|<\/div>$/g, '') : '') + '</div>';
        }
        var mergeShown = {};
        html += '<div class="card"><div class="card-h"><h3>' + esc(g[1]) + ' (' + list.length + ')</h3>' + prBtn + '</div>' + (g[0] === 'approved' && prNote && prNote.clientId === clientId ? prNote.html : '') + '<div class="fix-list">' + list.map(function (f) {
          var sv = SEV[f.severity] || [f.severity, ''], acts = '';
          if (f.status === 'proposed' && d.approve) acts = '<button class="btn btn-s btn-p" data-fix="approved" data-id="' + f.id + '">Approve</button><button class="btn btn-s" data-fix="rejected" data-id="' + f.id + '">Not doing</button>';
          if (f.status === 'approved' && d.edit && !f.prUrl) acts = '<button class="btn btn-s' + (f.canPr && d.repo ? '' : ' btn-p') + '" data-fix="done" data-id="' + f.id + '">Mark done</button>';
          return '<div class="fix"><div class="fix-h"><span class="pill ' + sv[1] + '">' + sv[0] + '</span><b>' + esc(f.title) + '</b>' + (f.url ? '<span class="mono small muted">' + esc(f.url.replace(/^https?:\/\/[^/]+/, '') || '/') + '</span>' : '') + '</div>' +
            '<p class="small">' + esc(f.detail) + '</p>' + (f.suggestion && !(f.ai && f.ai.text) ? '<p class="small"><span class="muted">Suggested:</span> <span class="mono">' + esc(f.suggestion) + '</span></p>' : '') + aiFix(f) +
            (f.appliedVia ? '<p class="small">' + (f.status === 'done' ? 'Applied in ' + (f.appliedVia === 'webflow' ? 'Webflow and published' : 'WordPress') : '<span class="pill p-warn">Staged in Webflow</span> <span class="muted">waiting to be published</span>') + '</p>' : '') +
            (f.prUrl ? '<p class="small"><a href="' + esc(f.prUrl) + '" target="_blank" rel="noopener">' + (f.status === 'done' ? 'Merged in pull request #' : 'In pull request #') + esc(f.prNumber) + '</a>' + (f.status === 'approved' && d.mayMerge && !mergeShown[f.prNumber] && (mergeShown[f.prNumber] = 1) ? ' <button class="btn btn-s btn-p" data-merge="' + esc(f.prNumber) + '">Merge and publish</button>'
              : f.status === 'approved' ? ' <span class="muted">· review and merge it in GitHub</span>' : '') + '</p>' : '') +
            (f.status === 'done' ? '<p class="small muted">Done by ' + esc(f.doneBy === 'system:audit' ? 'the audit (no longer found)' : /^github:/.test(f.doneBy) ? f.doneBy.slice(7) + ' (merged in GitHub)' : f.doneBy) + '</p>' : '') +
            (acts ? '<div class="row">' + acts + '</div>' : '') + '</div>';
        }).join('') + '</div></div>';
      });
      $('panel').innerHTML = html + '<div id="site-ai"></div><div id="indexnow"></div><div id="logs"></div>';
      prNote = null;
      wireChart();
      wireSite(clientId, d);
      loadIndexNow(clientId);
      loadFixAi(clientId);
      loadLogs(clientId);
    });
  }
  // IndexNow, under Site health: the key, whether the site serves the key file, and pages sent to Bing and the others.
  function loadIndexNow(clientId) {
    api('GET', '/api/clients/' + clientId + '/indexnow').then(function (r) {
      var box = $('indexnow'); if (!box || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { box.innerHTML = ''; return; }
      var s = d.site, btn = function (a, label, p) { return '<button class="btn btn-s' + (p ? ' btn-p' : '') + '" data-ix="' + a + '">' + label + '</button>'; };
      var acts = !d.manage ? '' : !s ? btn('enable', 'Turn on', true) : !s.active ? btn('enable', 'Turn back on', true)
        : (s.verifiedAt ? btn('submit-all', 'Send all audited pages') : btn('verify', 'Check the key file', true) + (d.repo ? ' ' + btn('key-pr', 'Add it with a pull request') : '')) + ' ' + btn('disable', 'Turn off');
      var html = '<div class="card"><div class="card-h"><h3>IndexNow</h3><div class="row">' + acts + '</div></div><div class="card-b">' +
        '<p class="small muted">Tells Bing, Yandex, Seznam, Naver and other IndexNow search engines when pages change, so fixes are crawled again within days. Google doesn’t use IndexNow; it re-reads the sitemap.</p>';
      if (!s) html += '<p class="small">' + (d.manage ? 'Off. Turn it on to get a key for ' + esc(d.domain || 'the site') + '.' : 'Off. Someone who can edit Site health can turn it on.') + '</p>';
      else if (!s.active) html += '<p class="small">Off: nothing is sent.</p>';
      else if (!s.verifiedAt) html += '<p class="small"><b>One step left:</b> the site must serve a file named <code>' + esc(s.key) + '.txt</code> at its top folder, containing just the key:</p><pre class="code">' + esc(s.key) + '</pre>' +
        '<p class="small muted">' + (d.repo ? BRAND + ' can add it with a pull request; merge it, then check. ' : 'Upload it to the site’s top folder (WordPress: with an IndexNow or SEO plugin, or by FTP), then check. ') + 'It must open at ' + esc(s.keyUrl) + ' or the www. address.</p>' +
        (s.checkError ? '<p class="small down">' + esc(s.checkError) + '</p>' : '');
      else html += '<p class="small">On. Key file found at <a href="' + esc(s.keyUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.keyUrl) + '</a>. Pages of fixes are sent within 5 minutes of being done' + (d.waiting ? ' (' + d.waiting + ' waiting now)' : '') + '.</p>' +
        (d.manage ? '<div class="row"><textarea id="ix-urls" rows="3" placeholder="Page addresses on ' + esc(s.host) + ', one per line" aria-label="Page addresses to send"></textarea> ' + btn('submit', 'Send these') + '</div>' : '');
      if (d.pings.length) html += '<table><thead><tr><th>When</th><th>Why</th><th>Pages</th><th>Answer</th></tr></thead><tbody>' + d.pings.map(function (p) {
        return '<tr><td>' + esc(when(p.at)) + '</td><td>' + ({ fix: 'Fixes done', manual: 'Sent by ' + esc(p.by), audit: 'All pages, by ' + esc(p.by) })[p.trigger] + '</td><td>' + p.count +
          '<div class="small muted">' + p.urls.map(esc).join('<br>') + (p.count > p.urls.length ? '<br>…' : '') + '</div></td><td><span class="pill ' + (p.ok ? 'p-good' : 'p-bad') + '">' + esc(p.message) + '</span></td></tr>'; }).join('') + '</tbody></table>';
      box.innerHTML = html + '</div></div>';
      box.querySelectorAll('[data-ix]').forEach(function (b) { b.addEventListener('click', function () {
        var a = b.dataset.ix, path = a === 'submit-all' || a === 'submit' ? 'submit' : a, body = a === 'submit-all' ? { all: true } : a === 'submit' ? { urls: ($('ix-urls').value || '').split(/\s+/).filter(Boolean) } : {};
        if (a === 'submit-all' && !confirm('Send every page from the latest audit to IndexNow?')) return;
        b.disabled = true;
        api('POST', '/api/clients/' + clientId + '/indexnow/' + path, body).then(function (x) {
          if (x.status !== 200) toast((x.data || {}).error || 'That didn’t work');
          else if (a === 'key-pr') toast(x.data.exists ? 'The key file is already in the repository. Check it once it’s live.' : 'Pull request opened. Merge it, then check the key file.');
          else if (path === 'submit') toast(x.data.ok ? x.data.sent + ' page' + (x.data.sent === 1 ? '' : 's') + ' sent' : x.data.message);
          else if (a === 'verify') toast(x.data.site && x.data.site.verifiedAt ? 'Key file found' : 'Key file not found yet');
          loadIndexNow(clientId);
        });
      }); });
    });
  }
  // What the AI wrote for a fix (040).
  function aiFix(f) {
    var a = f.ai; if (!a) return '';
    var who = '<span class="muted">Written by ' + esc(({ anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' })[a.by] || a.by) + ':</span> ', body = '';
    if (a.text) body = '<span class="mono">' + esc(a.text) + '</span>';
    else if (a.alt) body = '<ul class="small">' + a.alt.map(function (x) { return '<li><span class="mono">' + esc(x.src.split('/').pop()) + '</span>: ' + esc(x.alt) + '</li>'; }).join('') + '</ul>';
    else if (a.schema) body = '<pre class="code">' + esc(JSON.stringify(a.schema, null, 2)) + '</pre>';
    else if (a.outline) body = '<ul class="small">' + a.outline.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
    else if (a.links) body = '<ul class="small">' + a.links.map(function (x) { return '<li>“' + esc(x.anchor) + '” → <span class="mono">' + esc(x.url.replace(/^https?:\/\/[^/]+/, '') || '/') + '</span></li>'; }).join('') + '</ul>';
    return body ? '<div class="small">' + who + body + '</div>' : '';
  }
  var FA_KINDS = { title_long: 'Titles too long', title_short: 'Titles too short', title_missing: 'Missing titles', desc_long: 'Descriptions too long', desc_missing: 'Missing descriptions', img_alt: 'Image alt text', canonical_missing: 'Missing canonical tags', robots_missing: 'Missing robots.txt' };
  // AI-written fixes, under Site health: which AI, write now, write after every audit, kinds approved automatically.
  function loadFixAi(clientId) {
    api('GET', '/api/clients/' + clientId + '/site/ai').then(function (r) {
      var box = $('site-ai'); if (!box || route.client !== clientId || r.status !== 200) { if (box) box.innerHTML = ''; return; }
      var d = r.data, last = d.runs[0];
      var html = '<div class="card"><div class="card-h"><h3>AI-written fixes</h3><div class="row">' +
        (d.ai ? '<button class="btn btn-s btn-p" id="fa-write"' + (d.running ? ' disabled' : '') + '>' + (d.running ? 'Writing…' : 'Write fixes with AI') + '</button>' : '') + '</div></div><div class="card-b">' +
        '<p class="small muted">' + (d.ai ? esc(d.ai.name) + (d.ai.own ? ' (the client’s own key, from the AI studio)' : ' (the agency’s key, from Ask ' + BRAND + ')') + ' reads each page and writes titles, descriptions, headings, alt text, schema, outlines for thin pages and internal links for the fixes waiting for a decision. Nothing goes live until it’s approved.'
          : 'No AI is set up. Add the client’s Claude, ChatGPT or Gemini key in the AI studio, or the agency’s Claude key in Ask ' + BRAND + '.') + '</p>' +
        (last ? '<p class="small">Last run ' + esc(when(last.at)) + ' by ' + esc(last.by === 'system:ai-fixes' ? 'the audit' : last.by) + ': ' + last.fixes + ' fix' + (last.fixes === 1 ? '' : 'es') + ' written from ' + last.pages + ' page' + (last.pages === 1 ? '' : 's') + (last.error ? ' <span class="down">' + esc(last.error) + '</span>' : '') + '</p>' : '') +
        '<label class="small"><input type="checkbox" id="fa-auto"' + (d.aiDrafts ? ' checked' : '') + '> Write fixes with AI after every audit</label>' +
        '<p class="small"><b>Approve automatically</b> <span class="muted">(once written; they then go out with the next pull request or CMS update):</span></p><div class="row">' +
        d.kinds.map(function (k) { return '<label class="small"><input type="checkbox" data-fa="' + k + '"' + (d.autoApprove.indexOf(k) >= 0 ? ' checked' : '') + '> ' + esc(FA_KINDS[k] || k) + '</label>'; }).join(' ') + '</div></div></div>';
      box.innerHTML = html;
      var w = $('fa-write');
      if (w) w.addEventListener('click', function () {
        w.disabled = true; w.textContent = 'Writing…';
        api('POST', '/api/clients/' + clientId + '/site/ai/write', {}).then(function (x) {
          toast(x.status === 200 ? x.data.fixes + ' fix' + (x.data.fixes === 1 ? '' : 'es') + ' written' + (x.data.skipped ? ', ' + x.data.skipped + ' left for next time' : '') : (x.data || {}).error || 'That didn’t work');
          loadSite();
        });
      });
      var save = function () {
        var kinds = [].slice.call(box.querySelectorAll('[data-fa]')).filter(function (c) { return c.checked; }).map(function (c) { return c.dataset.fa; });
        api('POST', '/api/clients/' + clientId + '/site/ai', { aiDrafts: $('fa-auto').checked, autoApprove: kinds }).then(function (x) {
          if (x.status !== 200) { toast((x.data || {}).error || 'That didn’t work'); loadFixAi(clientId); return; }
          toast(x.data.approved ? 'Saved. ' + x.data.approved + ' fix' + (x.data.approved === 1 ? '' : 'es') + ' approved' : 'Saved'); if (x.data.approved) loadSite();
        });
      };
      box.querySelectorAll('input[type=checkbox]').forEach(function (c) { c.addEventListener('change', save); });
    });
  }
  // Server log analysis, under Site health (045): which bots visit, what Googlebot crawls, and where it hits errors.
  function loadLogs(clientId, openId) {
    api('GET', '/api/clients/' + clientId + '/logs').then(function (r) {
      var box = $('logs'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, html = '<div class="card"><div class="card-h"><h3>Server log analysis</h3></div><div class="card-b">' +
        '<p class="small muted">Which search engines, AI crawlers and SEO tools visit the site, what Googlebot crawls and where it hits errors. Upload the web server’s access log (Apache or nginx combined format, or JSON lines such as Cloudflare Logpush; .gz is fine). Only totals are kept: no IP addresses or visitor details.</p>';
      if (d.edit) html += '<form id="lg-f" class="row" novalidate><input type="file" id="lg-file" accept=".log,.txt,.gz,.json,.jsonl,text/plain" aria-label="Access log file"> <input id="lg-n" maxlength="120" placeholder="Name (optional)" aria-label="Name"> <button class="btn btn-s btn-p">Analyse</button> <span class="small muted" id="lg-st">Up to ' + d.maxMb + ' MB · ' + d.perDay + ' a day</span></form>';
      if (d.analyses.length > 1) html += '<p class="small">Earlier: ' + d.analyses.map(function (a) { return '<button class="btn btn-s" data-lg="' + a.id + '">' + esc(a.name) + '</button>'; }).join(' ') + '</p>';
      box.innerHTML = html + '</div><div id="lg-out"></div></div>';
      var f = $('lg-f');
      if (f) f.addEventListener('submit', function (e) {
        e.preventDefault(); var file = $('lg-file').files[0], btn = f.querySelector('button'), st = $('lg-st');
        if (!file) { toast('Choose the log file first'); return; }
        btn.disabled = true; st.textContent = 'Reading…';
        var read = /\.gz$/i.test(file.name) && window.DecompressionStream ? new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).text() : file.text();
        read.then(function (text) {
          if (text.length > d.maxMb * 1e6) { btn.disabled = false; st.textContent = ''; toast('That log is over ' + d.maxMb + ' MB unzipped. Upload a shorter period.'); return; }
          st.textContent = 'Analysing ' + Math.round(text.length / 1e5) / 10 + ' MB…';
          return api('POST', '/api/clients/' + clientId + '/logs', { name: $('lg-n').value, text: text }).then(function (x) {
            btn.disabled = false; st.textContent = '';
            if (x.status !== 200) { toast((x.data || {}).error || 'That didn’t work'); return; }
            toast(num(x.data.parsed) + ' requests read'); loadLogs(clientId, x.data.id);
          });
        }, function () { btn.disabled = false; st.textContent = ''; toast('Couldn’t read that file'); });
      });
      box.querySelectorAll('[data-lg]').forEach(function (b) { b.addEventListener('click', function () { api('GET', '/api/log-analyses/' + b.dataset.lg).then(function (x) { if (x.status === 200) drawLog(x.data); }); }); });
      if (openId) api('GET', '/api/log-analyses/' + openId).then(function (x) { if (x.status === 200) drawLog(x.data); });
      else if (d.latest) drawLog(d.latest);
    });
  }
  var LOG_KIND = { search: 'Search engine', ai: 'AI', seo: 'SEO tool', other: 'Other' };
  function drawLog(a) {
    var box = $('lg-out'); if (!box) return;
    var html = '<div class="card-b"><p class="small"><b>' + esc(a.name) + '</b> · ' + (a.from ? esc(a.from.slice(0, 10)) + ' to ' + esc((a.to || a.from).slice(0, 10)) + ' · ' : '') + num(a.parsed) + ' requests' + (a.skipped ? ' (' + num(a.skipped) + ' lines not read)' : '') + ' · ' + num(a.people) + ' from people · analysed ' + esc(when(a.at)) + ' by ' + esc(a.by) + '</p>';
    html += a.bots.length ? '<div class="tw"><table><thead><tr><th>Bot</th><th>Kind</th><th class="num">Hits</th><th class="num">Pages</th><th class="num">2xx</th><th class="num">3xx</th><th class="num">4xx</th><th class="num">5xx</th><th>Last visit</th><th>Real?</th></tr></thead><tbody>' +
      a.bots.map(function (b) { var v = b.verified; return '<tr><td>' + esc(b.name) + '</td><td>' + LOG_KIND[b.kind] + '</td><td class="num">' + num(b.hits) + '</td><td class="num">' + num(b.pages) + '</td><td class="num">' + num(b.statuses['2xx']) + '</td><td class="num">' + num(b.statuses['3xx']) +
        '</td><td class="num">' + num(b.statuses['4xx']) + '</td><td class="num">' + num(b.statuses['5xx']) + '</td><td>' + (b.lastSeen ? esc(b.lastSeen.slice(0, 16).replace('T', ' ')) : '—') + '</td><td class="small">' +
        (v ? (v.fakeHits ? '<span class="pill p-warn">' + num(v.fakeHits) + ' hits fake</span>' : '<span class="pill p-good">verified</span>') + ' <span class="muted">' + v.real + ' of ' + v.checked + ' addresses</span>' : '') + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<p class="muted">No bots in this log.</p>';
    if (a.days.length > 1) { var mx = Math.max.apply(null, a.days.map(function (x) { return x.google; }).concat([1]));
      html += '<p class="small"><b>Googlebot by day</b></p><svg class="spark wide" viewBox="0 0 ' + a.days.length * 10 + ' 40" aria-label="Googlebot requests by day">' + a.days.map(function (x, i) {
        var h = Math.max(1, Math.round(x.google / mx * 40)); return '<rect x="' + i * 10 + '" y="' + (40 - h) + '" width="8" height="' + h + '"><title>' + esc(x.day) + ': Googlebot ' + x.google + ', Bing ' + x.bing + ', AI ' + x.ai + '</title></rect>'; }).join('') + '</svg>'; }
    var g = a.googlebot;
    if (g.errors.length) html += '<p class="small"><b>Googlebot errors</b></p><div class="tw"><table><thead><tr><th>Page</th><th class="num">Answer</th><th class="num">Hits</th></tr></thead><tbody>' + g.errors.map(function (x) { return '<tr><td class="mono small">' + esc(x.path) + '</td><td class="num"><span class="pill p-bad">' + x.status + '</span></td><td class="num">' + num(x.hits) + '</td></tr>'; }).join('') + '</tbody></table></div>';
    if (g.topPages.length) html += '<details class="small"><summary><b>Pages Googlebot crawled most</b></summary><table><tbody>' + g.topPages.map(function (x) { return '<tr><td class="mono">' + esc(x.path) + '</td><td class="num">' + num(x.hits) + '</td><td class="num">' + x.status + '</td></tr>'; }).join('') + '</tbody></table></details>';
    if (g.auditedPages) html += '<p class="small"><b>' + num(g.notCrawledCount) + ' of ' + num(g.auditedPages) + ' audited pages</b> got no Googlebot visit in this log' + (g.notCrawledCount ? ': link to them from busier pages and keep them in the sitemap.' : '.') + '</p>' +
      (g.notCrawled.length ? '<details class="small"><summary>Show them</summary><ul class="mono">' + g.notCrawled.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul></details>' : '');
    else html += '<p class="small muted">Run a site audit to also see which pages Googlebot skipped.</p>';
    box.innerHTML = html + '</div>';
  }
  function wireSite(clientId, d) {
    $('panel').querySelectorAll('[data-merge]').forEach(function (b) { b.addEventListener('click', function () {
      if (!confirm('Merge pull request #' + b.dataset.merge + '? This publishes the changes to the live site.')) return;
      b.disabled = true; b.textContent = 'Merging…';
      api('POST', '/api/clients/' + clientId + '/site/pr/' + b.dataset.merge + '/merge', {}).then(function (x) {
        toast(x.status === 200 ? 'Merged. The site updates when its host finishes building (about a minute on Cloudflare Pages).' : x.data.error); loadSite();
      });
    }); });
    var send = function (publish, b) {
      if (publish && !confirm('Open a pull request with these fixes and merge it now? This publishes them to the live site.')) return;
      b.disabled = true; b.textContent = publish ? 'Publishing…' : 'Opening…';
      api('POST', '/api/clients/' + clientId + '/site/pr', { publish: publish }).then(function (x) {
        if (x.status !== 200) { toast(x.data.error); loadSite(); return; }
        var skipped = (x.data.skipped || []).map(function (s) { return '<li>' + esc(s.title) + ': ' + esc(s.why) + '</li>'; }).join('');
        prNote = { clientId: clientId, html: '<div class="card-b notice">' + (x.data.url ? '<b>' + (x.data.merged ? 'Published ' : 'Pull request opened with ') + x.data.applied + ' fix' + (x.data.applied === 1 ? '' : 'es') + (x.data.merged ? ' (merged).' : '.') + '</b> <a href="' + esc(x.data.url) + '" target="_blank" rel="noopener">' + (x.data.merged ? 'See the pull request' : 'Review it in GitHub') + '</a>' +
            (x.data.merged ? '<span class="muted small">The site updates when its host finishes building (about a minute on Cloudflare Pages).</span>' : '') + (x.data.mergeError ? '<span class="err small">Not merged: ' + esc(x.data.mergeError) + '</span>' : '')
            : '<b>No pull request opened.</b>') + (skipped ? '<span class="muted small">Not included (change by hand):</span><ul class="small">' + skipped + '</ul>' : '') + '</div>' };
        loadSite();
      });
    };
    var applyCms = function (publish, b) {
      var name = d.cms.platform === 'webflow' ? 'Webflow' : 'WordPress';
      if (publish && !confirm(d.cms.platform === 'webflow' ? 'Apply these fixes in Webflow and publish the site? Publishing also publishes any other unpublished Webflow changes.' : 'Apply these fixes in WordPress? They go live at once.')) return;
      b.disabled = true; b.textContent = 'Applying…';
      api('POST', '/api/clients/' + clientId + '/site/apply', { publish: publish }).then(function (x) {
        if (x.status !== 200) { toast(x.data.error); loadSite(); return; }
        var skipped = (x.data.skipped || []).map(function (s) { return '<li>' + esc(s.title) + ': ' + esc(s.why) + '</li>'; }).join('');
        prNote = { clientId: clientId, html: '<div class="card-b notice"><b>' + (x.data.applied ? (x.data.published ? 'Applied and live: ' : 'Staged in ' + name + ': ') + x.data.applied + ' fix' + (x.data.applied === 1 ? '' : 'es') + '.' : 'Nothing applied.') + '</b>' +
          (x.data.publishError ? '<span class="err small">Not published: ' + esc(x.data.publishError) + ' The changes are staged in Webflow.</span>' : '') +
          (skipped ? '<span class="muted small">Not applied (change by hand):</span><ul class="small">' + skipped + '</ul>' : '') + '</div>' };
        loadSite();
      });
    };
    if ($('site-apply')) $('site-apply').addEventListener('click', function () { applyCms(true, this); });
    if ($('site-stage')) $('site-stage').addEventListener('click', function () { applyCms(false, this); });
    if ($('site-wfpub')) $('site-wfpub').addEventListener('click', function () {
      if (!confirm('Publish the Webflow site? This also publishes any other unpublished Webflow changes.')) return;
      var b = this; b.disabled = true; b.textContent = 'Publishing…';
      api('POST', '/api/clients/' + clientId + '/site/publish', {}).then(function (x) { toast(x.status === 200 ? 'Published. ' + x.data.published + ' staged fix' + (x.data.published === 1 ? ' is' : 'es are') + ' now live.' : x.data.error); loadSite(); });
    });
    if ($('site-pr')) $('site-pr').addEventListener('click', function () { send(false, this); });
    if ($('site-publish')) $('site-publish').addEventListener('click', function () { send(true, this); });
    if (d.running) siteTimer = setTimeout(function () { if (route.tab === 'site' && route.client === clientId) loadSite(); }, 3000);
    if ($('site-run')) $('site-run').addEventListener('click', function () {
      this.disabled = true;
      api('POST', '/api/clients/' + clientId + '/site/audit', {}).then(function (x) { if (x.status !== 200) toast(x.data.error); else toast('Audit started'); loadSite(); });
    });
    $('panel').querySelectorAll('[data-fix]').forEach(function (b) { b.addEventListener('click', function () {
      b.disabled = true;
      api('POST', '/api/site-fixes/' + b.dataset.id, { status: b.dataset.fix }).then(function (x) {
        toast(x.status !== 200 ? x.data.error : { approved: 'Approved', rejected: 'Marked not doing', done: 'Marked done' }[b.dataset.fix]); loadSite();
      });
    }); });
  }

  // Paid search (Google Ads): campaign tools need a Google Ads developer token, which Google grants on application.
  function loadGoogleAds() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/google-ads').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var html = googleResults(r.status === 200 ? r.data : { connected: true, error: (r.data || {}).error }, null);
      api('GET', '/api/clients/' + clientId + '/microsoft-ads').then(function (m) {
        if (!$('panel') || route.client !== clientId) return;
        $('panel').innerHTML = html + (m.status === 200 && !m.data.connected ? '' : googleResults(m.status === 200 ? m.data : { connected: true, error: (m.data || {}).error }, null, true)) +
          '<p class="muted small">Build and run Google and Microsoft Search campaigns, and block wasted searches, in the Media buying tab.</p>';
      });
    });
  }
  // Google Ads results card with the search terms; `block` (our campaigns by Google resource name) adds Block buttons.
  function googleResults(g, block, ms) {
    var name = ms ? 'Microsoft Advertising' : 'Google Ads';
    if (ms && (!g || !g.connected)) return '<div class="card"><div class="empty"><b>Microsoft Advertising results</b><span>Connect Microsoft Advertising in Connected accounts and choose the client’s account to see spend, clicks and the searches on Bing that triggered ads.</span></div></div>';
    if (!g || !g.connected) return '<div class="card"><div class="empty"><b>Google Ads results</b><span>Choose this client’s Google Ads account in Connected accounts to see spend, clicks and the searches that triggered ads. Reconnect Google if no Google Ads account is listed.</span></div></div>';
    if (g.error) return '<div class="card"><div class="empty"><b>' + esc(g.error) + '</b></div></div>';
    var cur = g.currency || 'USD', t = g.totals;
    var html = '<div class="card"><div class="card-h"><h3>' + name + ', last 30 days</h3><span class="small muted">' + esc(g.account || '') + '</span></div><div class="card-b"><p>' +
      money(t.cost, cur) + ' spent · ' + num(t.clicks) + ' clicks · ' + num(Math.round(t.conversions)) + ' conversions' + (t.conversions ? ' · ' + money(t.cost / t.conversions, cur) + ' per conversion' : '') + '</p></div>';
    if (g.searchTerms && g.searchTerms.length) html += '<div class="tw"><table><thead><tr><th>Search people typed</th><th>Campaign</th><th>Cost</th><th>Clicks</th><th>Conversions</th><th></th></tr></thead><tbody>' +
      g.searchTerms.map(function (x) {
        var own = block && block[x.campaign];
        return '<tr><td>' + esc(x.term) + '</td><td class="small">' + esc(x.campaignName) + '</td><td>' + money(x.cost, cur) + '</td><td>' + num(x.clicks) + '</td><td>' + num(Math.round(x.conversions)) + '</td><td>' +
          (own && own.negatives.indexOf(x.term.toLowerCase()) < 0 ? '<button class="btn btn-s" data-block="' + own.id + '" data-term="' + esc(x.term) + '">Block</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    return html + '</div>';
  }

  // TikTok Ads results card: 30-day totals and campaigns.
  function tiktokResults(t) {
    if (t.error) return '<div class="card"><div class="empty"><b>' + esc(t.error) + '</b></div></div>';
    var cur = t.currency || 'USD', x = t.totals;
    return '<div class="card"><div class="card-h"><h3>' + esc(t.title || 'TikTok Ads') + ', last 30 days</h3><span class="small muted">' + esc(t.account || '') + '</span></div><div class="card-b"><p>' +
      money(x.cost, cur) + ' spent · ' + num(x.clicks) + ' clicks · ' + num(x.impressions) + ' views · ' + num(Math.round(x.conversions)) + ' conversions</p></div>' +
      (t.campaigns.length ? '<div class="tw"><table><thead><tr><th>Campaign</th><th>Cost</th><th>Clicks</th><th>Views</th><th>Conversions</th></tr></thead><tbody>' + t.campaigns.map(function (c) {
        return '<tr><td>' + esc(c.name) + '</td><td>' + money(c.cost, cur) + '</td><td>' + num(c.clicks) + '</td><td>' + num(c.impressions) + '</td><td>' + num(Math.round(c.conversions)) + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '') + '</div>';
  }

  // Paid social: the step-by-step campaign builder and the campaign list with live actions.
  var STATUS = { draft: ['Draft', ''], waiting_approval: ['Waiting for approval', 'p-warn'], launching: ['Launching', 'p-info'], active: ['Running', 'p-good'],
                 paused: ['Paused', ''], failed: ['Didn’t launch', 'p-bad'], rejected: ['Not approved', 'p-bad'] };
  var CTAS = [['LEARN_MORE', 'Learn more'], ['APPLY_NOW', 'Apply now'], ['CONTACT_US', 'Contact us'], ['SIGN_UP', 'Sign up'], ['GET_QUOTE', 'Get quote'], ['BOOK_NOW', 'Book now']];
  var CATS = [['none', 'None of these'], ['employment', 'Employment (job ads)'], ['housing', 'Housing'], ['credit', 'Credit or financial']];
  var STEPS = ['Goal', 'Audience', 'Budget and dates', 'Ad', 'Review and launch'];
  var wiz = null;   // { clientId, step, c: draft fields }

  function loadPaid() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/paid').then(function (r) {
      if (!$('paid') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('paid').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      if (wiz && wiz.clientId === clientId) return wiz.pinterest ? renderPinterestForm(d) : wiz.linkedin ? renderLinkedInForm(d) : wiz.tiktok ? renderTikTokForm(d) : wiz.google ? renderGoogleForm(d) : renderWizard(d);
      var html = '<div class="card"><div class="card-h"><h3>Campaigns</h3><div class="row">' +
        (d.owner ? '<label class="small muted" for="pm-mode">Live actions</label><select id="pm-mode" class="inline"><option value="immediate"' + (d.mode === 'immediate' ? ' selected' : '') + '>Run at once</option><option value="approve_first"' + (d.mode === 'approve_first' ? ' selected' : '') + '>Approve first</option></select>'
          : '<span class="small muted">' + (d.mode === 'approve_first' ? 'Launches and budget changes need approval' : 'Launches run at once') + '</span>') +
        (d.edit ? '<button class="btn btn-s btn-p" id="pm-new-g">New Google Search campaign</button>' + (d.microsoftReady ? '<button class="btn btn-s btn-p" id="pm-new-ms">New Microsoft Search campaign</button>' : '') + '<button class="btn btn-s btn-p" id="pm-new-tt">New TikTok campaign</button>' + (d.linkedInReady ? '<button class="btn btn-s btn-p" id="pm-new-li">New LinkedIn campaign</button>' : '') + (d.pinterestReady ? '<button class="btn btn-s btn-p" id="pm-new-pi">New Pinterest campaign</button>' : '') + '<button class="btn btn-s btn-p" id="pm-new">New Meta campaign</button>' : '') + '</div></div>';
      if (!d.adAccount || !d.googleAccount) html += '<div class="card-b"><p class="muted small">' + (!d.googleAccount ? 'Choose this client’s Google Ads account in Connected accounts (reconnect Google if it isn’t listed) before launching Google campaigns. ' : '') +
        (!d.adAccount ? 'Choose this client’s Meta ad account in Connected accounts before launching Meta campaigns. ' : '') + 'You can still build drafts.</p></div>';
      if (!d.campaigns.length) html += '<div class="empty"><b>No campaigns yet</b><span>Build one step by step: goal, audience, budget, ad, then launch.</span></div>';
      else html += '<div class="tw"><table><thead><tr><th>Campaign</th><th>Status</th><th>Daily budget</th><th></th></tr></thead><tbody>' + d.campaigns.map(function (c) {
        var s = STATUS[c.status] || [c.status, ''], acts = '';
        if (d.edit && ['draft', 'failed', 'rejected'].indexOf(c.status) >= 0) acts += '<button class="btn btn-s" data-pm-edit="' + c.id + '">Edit</button><button class="btn btn-s btn-p" data-pm="launch" data-id="' + c.id + '">Launch</button>';
        if (d.edit && c.status === 'active') acts += '<button class="btn btn-s" data-pm="pause" data-id="' + c.id + '">Pause</button>';
        if (d.edit && c.status === 'paused') acts += '<button class="btn btn-s btn-p" data-pm="resume" data-id="' + c.id + '">Resume</button>';
        if (d.edit && (c.status === 'active' || c.status === 'paused')) acts += '<button class="btn btn-s" data-pm-budget="' + c.id + '" data-cur="' + esc(c.daily_budget) + '">Budget</button>';
        if (d.edit && (c.channel === 'google' || c.channel === 'microsoft') && (c.status === 'active' || c.status === 'paused')) acts += '<button class="btn btn-s" data-pm-neg="' + c.id + '">Block searches</button>';
        if (d.approve && c.status === 'waiting_approval') acts += '<button class="btn btn-s btn-p" data-pm="approve" data-id="' + c.id + '">Approve</button><button class="btn btn-s" data-pm="reject" data-id="' + c.id + '">Reject</button>';
        var wait = c.pending ? ' (' + (c.pending.action === 'budget' ? 'budget to ' + c.pending.budget : c.pending.action) + ')' : '';
        if (c.channel === 'pinterest') return '<tr><td><span class="pill">Pinterest</span> <b>' + esc(c.name) + '</b><div class="small muted">Pin ad, traffic · ' + esc(c.countries.join(', ')) + '</div>' + (c.error ? '<div class="small err">' + esc(c.error) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + esc(s[0] + wait) + '</span></td><td>' + esc(Number(c.daily_budget).toFixed(2)) + '</td><td><div class="row">' + acts + '</div></td></tr>';
        if (c.channel === 'linkedin') return '<tr><td><span class="pill">LinkedIn</span> <b>' + esc(c.name) + '</b><div class="small muted">Website visits · ' + esc(c.countries.join(', ')) + '</div>' + (c.error ? '<div class="small err">' + esc(c.error) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + esc(s[0] + wait) + '</span></td><td>' + esc(Number(c.daily_budget).toFixed(2)) + '</td><td><div class="row">' + acts + '</div></td></tr>';
        if (c.channel === 'tiktok') return '<tr><td><span class="pill">TikTok</span> <b>' + esc(c.name) + '</b><div class="small muted">Video ad · ' + esc(c.countries.join(', ')) + ' · ages ' + c.age_min + (c.age_max >= 65 ? '+' : '–' + c.age_max) + '</div>' + (c.error ? '<div class="small err">' + esc(c.error) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + esc(s[0] + wait) + '</span></td><td>' + esc(Number(c.daily_budget).toFixed(2)) + '</td><td><div class="row">' + acts + '</div></td></tr>';
        if (c.channel !== 'meta') return '<tr><td><span class="pill">' + (c.channel === 'microsoft' ? 'Microsoft' : 'Google') + '</span> <b>' + esc(c.name) + '</b><div class="small muted">Search · ' + c.keywords.length + ' keywords · ' + c.negatives.length + ' blocked searches</div>' + (c.error ? '<div class="small err">' + esc(c.error) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + esc(s[0] + wait) + '</span></td><td>' + esc(Number(c.daily_budget).toFixed(2)) + '</td><td><div class="row">' + acts + '</div></td></tr>';
        return '<tr><td><span class="pill">Meta</span> <b>' + esc(c.name) + '</b><div class="small muted">' + esc((d.objectives.find(function (o) { return o.key === c.objective; }) || {}).label || c.objective) +
          (c.special_category !== 'none' ? ' · ' + esc(c.special_category) + ' ad' : '') + '</div>' + (c.error ? '<div class="small err">' + esc(c.error) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + s[1] + '">' + esc(s[0] + wait) + '</span></td><td>' + esc(Number(c.daily_budget).toFixed(2)) + '</td><td><div class="row">' + acts + '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
      $('paid').innerHTML = html + '</div>';
      if ($('pm-mode')) $('pm-mode').addEventListener('change', function () {
        api('POST', '/api/agency/live-actions', { mode: this.value }).then(function (x) { toast(x.status === 200 ? 'Saved' : x.data.error); loadPaid(); });
      });
      if ($('pm-new')) $('pm-new').addEventListener('click', function () {
        wiz = { clientId: clientId, step: 0, c: { name: '', objective: 'traffic', special_category: 'none', countries: 'US', cities: '', age_min: 18, age_max: 65, daily_budget: 10,
          start_date: '', end_date: '', page_id: d.pages.length === 1 ? d.pages[0].id : '', headline: '', primary_text: '', link_url: 'https://' + ((clients.find(function (x) { return x.id === clientId; }) || {}).domain || ''), image_url: '', call_to_action: 'LEARN_MORE' } };
        renderWizard(d);
      });
      [['pm-new-g', 'google'], ['pm-new-ms', 'microsoft']].forEach(function (nb) { if ($(nb[0])) $(nb[0]).addEventListener('click', function () {
        wiz = { clientId: clientId, google: true, c: { channel: nb[1], name: '', countries: 'US', daily_budget: 10, max_cpc: '', match_type: 'phrase', keywords: '', negatives: '', headlines: '', descriptions: '',
          link_url: 'https://' + ((clients.find(function (x) { return x.id === clientId; }) || {}).domain || '') } };
        renderGoogleForm(d);
      }); });
      if ($('pm-new-pi')) $('pm-new-pi').addEventListener('click', function () {
        wiz = { clientId: clientId, pinterest: true, c: { channel: 'pinterest', name: '', countries: 'US', daily_budget: 20, page_id: d.pinterestBoards.length === 1 ? d.pinterestBoards[0].id : '', headline: '', primary_text: '', image_url: '',
          link_url: 'https://' + ((clients.find(function (x) { return x.id === clientId; }) || {}).domain || '') } };
        renderPinterestForm(d);
      });
      if ($('pm-new-li')) $('pm-new-li').addEventListener('click', function () {
        wiz = { clientId: clientId, linkedin: true, c: { channel: 'linkedin', name: '', countries: 'US', daily_budget: 25, page_id: d.linkedInPages.length === 1 ? d.linkedInPages[0].id : '', headline: '', primary_text: '', image_url: '',
          link_url: 'https://' + ((clients.find(function (x) { return x.id === clientId; }) || {}).domain || '') } };
        renderLinkedInForm(d);
      });
      if ($('pm-new-tt')) $('pm-new-tt').addEventListener('click', function () {
        wiz = { clientId: clientId, tiktok: true, c: { channel: 'tiktok', name: '', countries: 'US', age_min: 18, age_max: 65, daily_budget: 20, video_url: '', display_name: (clients.find(function (x) { return x.id === clientId; }) || {}).name || '',
          primary_text: '', call_to_action: 'LEARN_MORE', link_url: 'https://' + ((clients.find(function (x) { return x.id === clientId; }) || {}).domain || '') } };
        renderTikTokForm(d);
      });
      $('paid').querySelectorAll('[data-pm-neg]').forEach(function (b) { b.addEventListener('click', function () {
        var v = prompt('Searches to block on this campaign (comma or one per line). Ads stop showing for searches that contain them.');
        if (!v) return;
        api('POST', '/api/paid/' + b.dataset.pmNeg + '/negatives', { keywords: v }).then(function (x) { toast(x.status === 200 ? 'Searches blocked' : x.data.error); loadPaid(); });
      }); });
      $('paid').querySelectorAll('[data-pm-edit]').forEach(function (b) { b.addEventListener('click', function () {
        var c = d.campaigns.find(function (x) { return x.id === b.dataset.pmEdit; });
        if (c.channel === 'pinterest') {
          wiz = { clientId: clientId, pinterest: true, c: { id: c.id, channel: 'pinterest', name: c.name, countries: c.countries.join(', '), daily_budget: c.daily_budget, page_id: c.page_id,
            headline: c.headline, primary_text: c.primary_text, image_url: c.image_url, link_url: c.link_url } };
          return renderPinterestForm(d);
        }
        if (c.channel === 'linkedin') {
          wiz = { clientId: clientId, linkedin: true, c: { id: c.id, channel: 'linkedin', name: c.name, countries: c.countries.join(', '), daily_budget: c.daily_budget, page_id: c.page_id,
            headline: c.headline, primary_text: c.primary_text, image_url: c.image_url, link_url: c.link_url } };
          return renderLinkedInForm(d);
        }
        if (c.channel === 'tiktok') {
          wiz = { clientId: clientId, tiktok: true, c: { id: c.id, channel: 'tiktok', name: c.name, countries: c.countries.join(', '), age_min: c.age_min, age_max: c.age_max, daily_budget: c.daily_budget,
            video_url: c.video_url, display_name: c.display_name, primary_text: c.primary_text, call_to_action: c.call_to_action, link_url: c.link_url } };
          return renderTikTokForm(d);
        }
        if (c.channel !== 'meta') {
          wiz = { clientId: clientId, google: true, c: { id: c.id, channel: c.channel, name: c.name, countries: c.countries.join(', '), daily_budget: c.daily_budget, max_cpc: c.max_cpc == null ? '' : c.max_cpc,
            match_type: c.match_type, keywords: c.keywords.join('\n'), negatives: c.negatives.join('\n'), headlines: c.headlines.join('\n'), descriptions: c.descriptions.join('\n'), link_url: c.link_url } };
          return renderGoogleForm(d);
        }
        wiz = { clientId: clientId, step: 0, c: Object.assign({}, c, { countries: c.countries.join(', '), start_date: c.start_date || '', end_date: c.end_date || '' }) };
        renderWizard(d);
      }); });
      $('paid').querySelectorAll('[data-pm]').forEach(function (b) { b.addEventListener('click', function () {
        var act = b.dataset.pm;
        var camp = d.campaigns.find(function (x) { return x.id === b.dataset.id; }) || {};
        if (act === 'launch' && !confirm('Launch this campaign on ' + ({ google: 'Google Ads', microsoft: 'Microsoft Advertising', tiktok: 'TikTok', linkedin: 'LinkedIn', pinterest: 'Pinterest' }[camp.channel] || 'Meta') + '? It starts spending its daily budget.')) return;
        b.disabled = true;
        api('POST', '/api/paid/' + b.dataset.id + '/' + act, {}).then(function (x) {
          toast(x.status !== 200 ? x.data.error : x.data.waiting ? 'Sent for approval' : { launch: 'Campaign is running', pause: 'Paused', resume: 'Running again', approve: 'Approved and done', reject: 'Rejected' }[act]);
          loadPaid();
        });
      }); });
      $('paid').querySelectorAll('[data-pm-budget]').forEach(function (b) { b.addEventListener('click', function () {
        var v = prompt('New daily budget', b.dataset.cur);
        if (!v) return;
        api('POST', '/api/paid/' + b.dataset.pmBudget + '/budget', { dailyBudget: Number(v) }).then(function (x) {
          toast(x.status !== 200 ? x.data.error : x.data.waiting ? 'Budget change sent for approval' : 'Budget changed'); loadPaid();
        });
      }); });
    });
  }

  function summary(rows) { return '<dl class="summary">' + rows.map(function (r) { return '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>'; }).join('') + '</dl>'; }
  function renderWizard(d) {
    var c = wiz.c, st = wiz.step;
    var opt = function (list, cur) { return list.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(cur) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join(''); };
    var f = function (id, label, html, hint) { return '<div class="field"><label for="w-' + id + '">' + esc(label) + '</label>' + html + (hint ? '<span class="small muted">' + esc(hint) + '</span>' : '') + '</div>'; };
    var inp = function (id, type, extra) { return '<input id="w-' + id + '" type="' + (type || 'text') + '" value="' + esc(c[id]) + '"' + (extra || '') + '>'; };
    var body = '';
    if (st === 0) body = f('name', 'Campaign name', inp('name', 'text', ' maxlength="120"')) +
      f('objective', 'Goal', '<select id="w-objective">' + opt(d.objectives.map(function (o) { return [o.key, o.label]; }), c.objective) + '</select>') +
      f('special_category', 'Is this ad about jobs, housing or credit?', '<select id="w-special_category">' + opt(CATS, c.special_category) + '</select>', 'Meta requires these to be declared. They must target everyone 18 to 65 in the area.');
    if (st === 1) body = f('countries', 'Countries', inp('countries'), 'Two-letter codes, separated by commas: US, CA') +
      f('cities', 'Cities or areas (notes)', inp('cities'), 'For your notes; targeting uses the countries above.') +
      (c.special_category !== 'none' ? '<p class="muted small">Ages are fixed at 18 to 65 for ' + esc(c.special_category) + ' ads.</p>'
        : '<div class="form-grid">' + f('age_min', 'Youngest age', inp('age_min', 'number', ' min="18" max="65"')) + f('age_max', 'Oldest age', inp('age_max', 'number', ' min="18" max="65"')) + '</div>');
    if (st === 2) body = f('daily_budget', 'Daily budget (ad account currency)', inp('daily_budget', 'number', ' min="1" step="1"')) +
      '<div class="form-grid">' + f('start_date', 'Start date (optional)', inp('start_date', 'date')) + f('end_date', 'End date (optional)', inp('end_date', 'date')) + '</div>';
    if (st === 3) body = (d.pages.length ? f('page_id', 'Facebook Page that runs the ad', '<select id="w-page_id"><option value="">Choose a Page</option>' + opt(d.pages.map(function (p) { return [p.id, p.label]; }), c.page_id) + '</select>')
        : '<p class="err">Connect the client’s Meta account (with their Facebook Page) in Connected accounts first.</p>') +
      f('headline', 'Headline', inp('headline', 'text', ' maxlength="255"')) +
      f('primary_text', 'Ad text', '<textarea id="w-primary_text" rows="4" maxlength="2000">' + esc(c.primary_text) + '</textarea>') +
      f('link_url', 'Website link', inp('link_url', 'url')) +
      f('image_url', 'Image link (optional)', inp('image_url', 'url'), 'A public https link to the image. Without one, Meta uses the page’s preview image.') +
      f('call_to_action', 'Button', '<select id="w-call_to_action">' + opt(CTAS, c.call_to_action) + '</select>');
    if (st === 4) {
      var page = (d.pages.find(function (p) { return p.id === c.page_id; }) || {}).label || 'No Page chosen';
      body = '<div class="ad-preview"><div class="small muted">' + esc(page) + ' · Sponsored</div><p>' + esc(c.primary_text || 'Ad text') + '</p>' +
        (c.image_url ? '<div class="ad-img small muted">Image: ' + esc(c.image_url) + '</div>' : '') +
        '<div class="ad-foot"><div><div class="small muted mono">' + esc((c.link_url || '').replace(/^https:\/\//, '')) + '</div><b>' + esc(c.headline || 'Headline') + '</b></div>' +
        '<span class="btn btn-s">' + esc((CTAS.find(function (x) { return x[0] === c.call_to_action; }) || [0, ''])[1]) + '</span></div></div>' +
        summary([['Goal', esc((d.objectives.find(function (o) { return o.key === c.objective; }) || {}).label)], ['Special category', esc(c.special_category)],
          ['Audience', esc(c.countries + ', ages ' + (c.special_category !== 'none' ? '18–65' : c.age_min + '–' + c.age_max))],
          ['Daily budget', esc(c.daily_budget)], ['Dates', esc((c.start_date || 'Starts when launched') + (c.end_date ? ' to ' + c.end_date : ', no end date'))],
          ['Ad account', esc(d.adAccount ? d.adAccount.label : 'None chosen yet')]]) +
        '<p class="muted small">' + (d.mode === 'approve_first' && !d.approve ? 'Launching sends this for approval first.' : 'Launching creates the campaign on Meta and starts it right away.') + '</p>';
    }
    $('paid').innerHTML = '<div class="card"><div class="card-h"><h3>' + (c.id ? 'Edit campaign' : 'New campaign') + '</h3><button class="btn btn-s" id="w-cancel">Close</button></div>' +
      '<ol class="wiz-steps">' + STEPS.map(function (s, i) { return '<li' + (i === st ? ' aria-current="step"' : '') + (i < st ? ' class="done"' : '') + '><button data-step="' + i + '">' + (i + 1) + '. ' + esc(s) + '</button></li>'; }).join('') + '</ol>' +
      '<form id="wf" class="card-b" novalidate>' + body + '<p class="err" id="w-err"></p><div class="row">' +
      (st > 0 ? '<button type="button" class="btn" id="w-back">Back</button>' : '') +
      (st < 4 ? '<button class="btn btn-p" type="submit">Next</button>' : '<button type="button" class="btn" id="w-save">Save draft</button><button class="btn btn-p" type="submit">Launch</button>') +
      '</div></form></div>';
    function collect() {
      Object.keys(c).forEach(function (k) { var el = $('w-' + k); if (el) c[k] = el.value; });
      if (c.special_category !== 'none') { c.age_min = 18; c.age_max = 65; }
    }
    function save() {
      collect();
      return api('POST', '/api/clients/' + wiz.clientId + '/paid', Object.assign({}, c)).then(function (r) {
        if (r.status !== 200) { $('w-err').textContent = r.data.error; return null; }
        c.id = r.data.id; return r.data;
      });
    }
    var first = $('wf').querySelector('input, select, textarea'); if (first) first.focus();
    $('w-cancel').addEventListener('click', function () { wiz = null; loadPaid(); });
    if ($('w-back')) $('w-back').addEventListener('click', function () { collect(); wiz.step--; renderWizard(d); });
    root.querySelectorAll('[data-step]').forEach(function (b) { b.addEventListener('click', function () { collect(); wiz.step = Number(b.dataset.step); renderWizard(d); }); });
    if ($('w-save')) $('w-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); wiz = null; loadPaid(); } }); });
    $('wf').addEventListener('submit', function (e) {
      e.preventDefault();
      if (st === 0) { collect(); if (!c.name.trim()) { $('w-err').textContent = 'Give the campaign a name'; return; } }
      if (st < 4) { collect(); wiz.step++; return renderWizard(d); }
      if (!confirm('Launch this campaign on Meta? It starts spending its daily budget.')) return;
      save().then(function (x) {
        if (!x) return;
        api('POST', '/api/paid/' + x.id + '/launch', {}).then(function (r) {
          if (r.status !== 200) { $('w-err').textContent = r.data.error; return; }
          toast(r.data.waiting ? 'Sent for approval' : 'Campaign is running'); wiz = null; loadPaid();
        });
      });
    });
  }

  /** Google Search campaign: one form (keywords, ad text with Google's limits, budget), save as draft or launch. */
  function renderGoogleForm(d) {
    var c = wiz.c, ms = c.channel === 'microsoft', who = ms ? 'Microsoft' : 'Google', acct = ms ? d.microsoftAccount : d.googleAccount;
    var f = function (id, label, html, hint) { return '<div class="field"><label for="g-' + id + '">' + esc(label) + '</label>' + html + (hint != null ? '<span class="small muted" id="g-' + id + '-hint">' + esc(hint) + '</span>' : '') + '</div>'; };
    var inp = function (id, type, extra) { return '<input id="g-' + id + '" type="' + (type || 'text') + '" value="' + esc(c[id]) + '"' + (extra || '') + '>'; };
    var ta = function (id, rows) { return '<textarea id="g-' + id + '" rows="' + rows + '">' + esc(c[id]) + '</textarea>'; };
    var mt = [['broad', 'Broad: related searches too'], ['phrase', 'Phrase: searches that include the meaning'], ['exact', 'Exact: the same meaning only']];
    $('paid').innerHTML = '<div class="card"><div class="card-h"><h3>' + (c.id ? 'Edit ' : 'New ') + who + ' Search campaign' + '</h3><button class="btn btn-s" id="g-cancel">Close</button></div>' +
      '<form id="gf" class="card-b" novalidate><div class="form-grid">' +
      f('name', 'Campaign name', inp('name', 'text', ' maxlength="120"')) + f('link_url', 'Landing page', inp('link_url', 'url')) +
      f('countries', 'Countries', inp('countries'), 'Two-letter codes separated by commas, e.g. US, CA, GB') +
      f('daily_budget', 'Daily budget (account currency)', inp('daily_budget', 'number', ' min="1" step="1"')) +
      f('max_cpc', 'Most to pay per click (optional)', inp('max_cpc', 'number', ' min="0.01" step="0.01"'), who + ' sets bids to get the most clicks; this caps each bid.') +
      f('match_type', 'Keyword match', '<select id="g-match_type">' + mt.map(function (o) { return '<option value="' + o[0] + '"' + (c.match_type === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      '<div class="full">' + f('keywords', 'Keywords', ta('keywords', 4), 'One per line or separated by commas. Use the Paid keyword analysis in Media buying to pick them.') + '</div>' +
      '<div class="full">' + f('negatives', 'Searches to block (negative keywords)', ta('negatives', 2), 'Ads won’t show for searches containing these, e.g. free, jobs, DIY.') + '</div>' +
      '<div class="full">' + f('headlines', 'Headlines (3 to 15, one per line, up to 30 characters each)', ta('headlines', 5), '') + '</div>' +
      '<div class="full">' + f('descriptions', 'Descriptions (2 to 4, one per line, up to 90 characters each)', ta('descriptions', 3), '') + '</div>' +
      '</div><p class="muted small">Ads show on ' + (ms ? 'Bing, Yahoo, DuckDuckGo and Microsoft’s partner search sites' : 'Google Search') + ' in English for the countries above. The campaign is created paused, built, then switched on. ' + (ms ? 'Microsoft Advertising' : 'Google Ads') + ' account: ' + esc(acct ? acct.label : 'none chosen yet') + '.</p>' +
      '<p class="err" id="g-err"></p><div class="row"><button type="button" class="btn" id="g-save">Save draft</button><button class="btn btn-p" type="submit">Launch</button></div></form></div>';
    function count(id, max) {
      var lines = $('g-' + id).value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
      var over = lines.filter(function (x) { return x.length > max; }).length;
      $('g-' + id + '-hint').textContent = lines.length + ' written' + (over ? ', ' + over + ' over ' + max + ' characters' : '');
      $('g-' + id + '-hint').className = 'small ' + (over ? 'err' : 'muted');
    }
    ['headlines', 'descriptions'].forEach(function (id) { var max = id === 'headlines' ? 30 : 90; count(id, max); $('g-' + id).addEventListener('input', function () { count(id, max); }); });
    function collect() { Object.keys(c).forEach(function (k) { var el = $('g-' + k); if (el) c[k] = el.value; }); }
    function save() {
      collect();
      return api('POST', '/api/clients/' + wiz.clientId + '/paid', Object.assign({}, c)).then(function (r) {
        if (r.status !== 200) { $('g-err').textContent = r.data.error; return null; }
        c.id = r.data.id; return r.data;
      });
    }
    $('g-name').focus();
    $('g-cancel').addEventListener('click', function () { wiz = null; loadPaid(); });
    $('g-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); wiz = null; loadPaid(); } }); });
    $('gf').addEventListener('submit', function (e) {
      e.preventDefault();
      if (!confirm('Launch this campaign on ' + (ms ? 'Microsoft Advertising' : 'Google Ads') + '? It starts spending its daily budget.')) return;
      save().then(function (x) {
        if (!x) return;
        api('POST', '/api/paid/' + x.id + '/launch', {}).then(function (r) {
          if (r.status !== 200) { $('g-err').textContent = r.data.error; return; }
          toast(r.data.waiting ? 'Sent for approval' : 'Campaign is running'); wiz = null; loadPaid();
        });
      });
    });
  }

  /** TikTok campaign: one form (video, ad text up to 100 characters, audience, budget), save as draft or launch. */
  function renderTikTokForm(d) {
    var c = wiz.c;
    var f = function (id, label, html, hint) { return '<div class="field"><label for="t-' + id + '">' + esc(label) + '</label>' + html + (hint != null ? '<span class="small muted" id="t-' + id + '-hint">' + esc(hint) + '</span>' : '') + '</div>'; };
    var inp = function (id, type, extra) { return '<input id="t-' + id + '" type="' + (type || 'text') + '" value="' + esc(c[id]) + '"' + (extra || '') + '>'; };
    $('paid').innerHTML = '<div class="card"><div class="card-h"><h3>' + (c.id ? 'Edit' : 'New') + ' TikTok campaign</h3><button class="btn btn-s" id="t-cancel">Close</button></div>' +
      '<form id="tf" class="card-b" novalidate><div class="form-grid">' +
      f('name', 'Campaign name', inp('name', 'text', ' maxlength="120"')) + f('link_url', 'Landing page', inp('link_url', 'url')) +
      '<div class="full">' + f('video_url', 'Video link', inp('video_url', 'url'), 'A public https link to the video file (MP4 or MOV), vertical 9:16 works best, 5 to 60 seconds.') + '</div>' +
      f('display_name', 'Name shown on the ad', inp('display_name', 'text', ' maxlength="40"')) +
      f('call_to_action', 'Button', '<select id="t-call_to_action">' + CTAS.map(function (o) { return '<option value="' + o[0] + '"' + (c.call_to_action === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      '<div class="full">' + f('primary_text', 'Ad text (up to 100 characters, no emoji)', '<textarea id="t-primary_text" rows="2" maxlength="100">' + esc(c.primary_text) + '</textarea>', '') + '</div>' +
      f('countries', 'Countries', inp('countries'), 'Two-letter codes separated by commas, e.g. US, CA') +
      f('daily_budget', 'Daily budget (account currency)', inp('daily_budget', 'number', ' min="1" step="1"'), 'TikTok asks for at least about 20 a day per ad group.') +
      f('age_min', 'Youngest age', inp('age_min', 'number', ' min="18" max="65"')) + f('age_max', 'Oldest age (65 means 55 and over)', inp('age_max', 'number', ' min="18" max="65"')) +
      '</div><p class="muted small">The ad shows in the TikTok feed and brings people to the landing page (Traffic, lowest cost per click). The campaign is created switched off, built, then switched on. Budget changes on TikTok take effect the next day. TikTok ad account: ' + esc(d.tiktokAccount ? d.tiktokAccount.label : 'none chosen yet') + '.</p>' +
      '<p class="err" id="t-err"></p><div class="row"><button type="button" class="btn" id="t-save">Save draft</button><button class="btn btn-p" type="submit">Launch</button></div></form></div>';
    var hint = function () { var n = $('t-primary_text').value.length; $('t-primary_text-hint').textContent = n + ' of 100 characters'; };
    hint(); $('t-primary_text').addEventListener('input', hint);
    function save() {
      Object.keys(c).forEach(function (k) { var el = $('t-' + k); if (el) c[k] = el.value; });
      return api('POST', '/api/clients/' + wiz.clientId + '/paid', Object.assign({}, c)).then(function (r) {
        if (r.status !== 200) { $('t-err').textContent = r.data.error; return null; }
        c.id = r.data.id; return r.data;
      });
    }
    $('t-name').focus();
    $('t-cancel').addEventListener('click', function () { wiz = null; loadPaid(); });
    $('t-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); wiz = null; loadPaid(); } }); });
    $('tf').addEventListener('submit', function (e) {
      e.preventDefault();
      if (!confirm('Launch this campaign on TikTok? It starts spending its daily budget.')) return;
      save().then(function (x) {
        if (!x) return;
        api('POST', '/api/paid/' + x.id + '/launch', {}).then(function (r) {
          if (r.status !== 200) { $('t-err').textContent = r.data.error; return; }
          toast(r.data.waiting ? 'Sent for approval' : 'Campaign is running'); wiz = null; loadPaid();
        });
      });
    });
  }

  /** Pinterest campaign: a Pin (title, description, link, image) saved to the client's board and promoted for clicks. */
  function renderPinterestForm(d) {
    var c = wiz.c;
    var f = function (id, label, html, hint) { return '<div class="field"><label for="pi-' + id + '">' + esc(label) + '</label>' + html + (hint != null ? '<span class="small muted" id="pi-' + id + '-hint">' + esc(hint) + '</span>' : '') + '</div>'; };
    var inp = function (id, type, extra) { return '<input id="pi-' + id + '" type="' + (type || 'text') + '" value="' + esc(c[id]) + '"' + (extra || '') + '>'; };
    $('paid').innerHTML = '<div class="card"><div class="card-h"><h3>' + (c.id ? 'Edit' : 'New') + ' Pinterest campaign</h3><button class="btn btn-s" id="pi-cancel">Close</button></div>' +
      '<form id="pif" class="card-b" novalidate><div class="form-grid">' +
      f('name', 'Campaign name', inp('name', 'text', ' maxlength="120"')) +
      f('page_id', 'Board the Pin is saved to', '<select id="pi-page_id"><option value="">Choose a board</option>' + d.pinterestBoards.map(function (b) { return '<option value="' + esc(b.id) + '"' + (c.page_id === b.id ? ' selected' : '') + '>' + esc(b.label) + '</option>'; }).join('') + '</select>',
        d.pinterestBoards.length ? null : 'Connect Pinterest in Connected accounts.') +
      f('headline', 'Pin title (up to 100 characters)', inp('headline', 'text', ' maxlength="100"')) + f('link_url', 'Landing page', inp('link_url', 'url')) +
      '<div class="full">' + f('primary_text', 'Pin description (up to 500 characters)', '<textarea id="pi-primary_text" rows="3" maxlength="500">' + esc(c.primary_text) + '</textarea>', '') + '</div>' +
      '<div class="full">' + f('image_url', 'Image link (https; vertical 1000 × 1500 works best)', inp('image_url', 'url'), 'Pinterest fetches the image from this address.') + '</div>' +
      f('countries', 'Countries', inp('countries'), 'Two-letter codes separated by commas, e.g. US, CA') +
      f('daily_budget', 'Daily budget (account currency)', inp('daily_budget', 'number', ' min="1" step="1"')) +
      '</div><p class="muted small">Traffic (Consideration) campaign: billed per click, with automatic bids. The Pin is saved to the board, then promoted. The campaign is built paused, then switched on. Pinterest ad account: ' + esc(d.pinterestAccount ? d.pinterestAccount.label : 'none chosen yet') + '.</p>' +
      '<p class="err" id="pi-err"></p><div class="row"><button type="button" class="btn" id="pi-save">Save draft</button><button class="btn btn-p" type="submit">Launch</button></div></form></div>';
    var hint = function () { $('pi-primary_text-hint').textContent = $('pi-primary_text').value.length + ' of 500 characters'; };
    hint(); $('pi-primary_text').addEventListener('input', hint);
    function save() {
      Object.keys(c).forEach(function (k) { var el = $('pi-' + k); if (el) c[k] = el.value; });
      return api('POST', '/api/clients/' + wiz.clientId + '/paid', Object.assign({}, c)).then(function (r) {
        if (r.status !== 200) { $('pi-err').textContent = r.data.error; return null; }
        c.id = r.data.id; return r.data;
      });
    }
    $('pi-name').focus();
    $('pi-cancel').addEventListener('click', function () { wiz = null; loadPaid(); });
    $('pi-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); wiz = null; loadPaid(); } }); });
    $('pif').addEventListener('submit', function (e) {
      e.preventDefault();
      if (!confirm('Launch this campaign on Pinterest? It starts spending its daily budget.')) return;
      save().then(function (x) {
        if (!x) return;
        api('POST', '/api/paid/' + x.id + '/launch', {}).then(function (r) {
          if (r.status !== 200) { $('pi-err').textContent = r.data.error; return; }
          toast(r.data.waiting ? 'Sent for approval' : 'Campaign is running'); wiz = null; loadPaid();
        });
      });
    });
  }

  /** LinkedIn Sponsored Content campaign: the company page posts the ad (intro text, link, headline, optional image). */
  function renderLinkedInForm(d) {
    var c = wiz.c;
    var f = function (id, label, html, hint) { return '<div class="field"><label for="l-' + id + '">' + esc(label) + '</label>' + html + (hint != null ? '<span class="small muted" id="l-' + id + '-hint">' + esc(hint) + '</span>' : '') + '</div>'; };
    var inp = function (id, type, extra) { return '<input id="l-' + id + '" type="' + (type || 'text') + '" value="' + esc(c[id]) + '"' + (extra || '') + '>'; };
    $('paid').innerHTML = '<div class="card"><div class="card-h"><h3>' + (c.id ? 'Edit' : 'New') + ' LinkedIn campaign</h3><button class="btn btn-s" id="l-cancel">Close</button></div>' +
      '<form id="lf" class="card-b" novalidate><div class="form-grid">' +
      f('name', 'Campaign name', inp('name', 'text', ' maxlength="120"')) +
      f('page_id', 'Company page that posts the ad', '<select id="l-page_id"><option value="">Choose a page</option>' + d.linkedInPages.map(function (pg) { return '<option value="' + esc(pg.id) + '"' + (c.page_id === pg.id ? ' selected' : '') + '>' + esc(pg.label) + '</option>'; }).join('') + '</select>',
        d.linkedInPages.length ? null : 'Connect LinkedIn with a page admin’s login in Connected accounts.') +
      '<div class="full">' + f('primary_text', 'Intro text (up to 600 characters; about 150 show before “see more”)', '<textarea id="l-primary_text" rows="3" maxlength="600">' + esc(c.primary_text) + '</textarea>', '') + '</div>' +
      f('link_url', 'Landing page', inp('link_url', 'url')) + f('headline', 'Headline (under the image)', inp('headline', 'text', ' maxlength="200"')) +
      '<div class="full">' + f('image_url', 'Image link (optional, 1200 × 627 works best)', inp('image_url', 'url')) + '</div>' +
      f('countries', 'Countries', inp('countries'), 'Two-letter codes separated by commas, e.g. US, CA') +
      f('daily_budget', 'Daily budget (account currency)', inp('daily_budget', 'number', ' min="10" step="1"'), 'LinkedIn asks for at least 10 a day.') +
      '</div><p class="muted small">The company page sponsors a post that only shows as an ad (it isn’t added to the page’s feed). Website visits, maximum delivery. The campaign is built as a draft, then switched on. LinkedIn ad account: ' + esc(d.linkedInAccount ? d.linkedInAccount.label : 'none chosen yet') + '.</p>' +
      '<p class="err" id="l-err"></p><div class="row"><button type="button" class="btn" id="l-save">Save draft</button><button class="btn btn-p" type="submit">Launch</button></div></form></div>';
    var hint = function () { $('l-primary_text-hint').textContent = $('l-primary_text').value.length + ' of 600 characters'; };
    hint(); $('l-primary_text').addEventListener('input', hint);
    function save() {
      Object.keys(c).forEach(function (k) { var el = $('l-' + k); if (el) c[k] = el.value; });
      return api('POST', '/api/clients/' + wiz.clientId + '/paid', Object.assign({}, c)).then(function (r) {
        if (r.status !== 200) { $('l-err').textContent = r.data.error; return null; }
        c.id = r.data.id; return r.data;
      });
    }
    $('l-name').focus();
    $('l-cancel').addEventListener('click', function () { wiz = null; loadPaid(); });
    $('l-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); wiz = null; loadPaid(); } }); });
    $('lf').addEventListener('submit', function (e) {
      e.preventDefault();
      if (!confirm('Launch this campaign on LinkedIn? It starts spending its daily budget.')) return;
      save().then(function (x) {
        if (!x) return;
        api('POST', '/api/paid/' + x.id + '/launch', {}).then(function (r) {
          if (r.status !== 200) { $('l-err').textContent = r.data.error; return; }
          toast(r.data.waiting ? 'Sent for approval' : 'Campaign is running'); wiz = null; loadPaid();
        });
      });
    });
  }

  // Organic social: compose posts for Facebook and Instagram, publish now or schedule, and a content calendar.
  var POST_STATUS = { draft: ['Draft', ''], waiting_approval: ['Waiting for approval', 'p-warn'], scheduled: ['Scheduled', 'p-info'], publishing: ['Publishing', 'p-info'],
                      published: ['Published', 'p-good'], partly_published: ['Partly published', 'p-warn'], failed: ['Didn’t publish', 'p-bad'], rejected: ['Not approved', 'p-bad'] };
  var composer = null;           // { clientId, p: post fields }
  var calMonth = null;           // first day of the month shown
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function localInput(iso) { if (!iso) return ''; var d = new Date(iso); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function postWhen(p) { return p.scheduled_at || p.published_at || p.created_at; }
  // Instagram grid preview: how the profile will look, planned posts (newest first, as Instagram shows them) above
  // the published ones. Tiles open the post like the lists do.
  var igOpen = false;
  function igGrid(posts) {
    var ig = posts.filter(function (p) { return p.networks.indexOf('instagram') >= 0 && p.image_url && ['rejected'].indexOf(p.status) < 0; });
    if (!ig.length) return '';
    var planned = ig.filter(function (p) { return !p.published_at && ['published', 'partly_published'].indexOf(p.status) < 0; })
      .sort(function (a, b) { return Date.parse(postWhen(b)) - Date.parse(postWhen(a)); });
    var done = ig.filter(function (p) { return planned.indexOf(p) < 0; }).sort(function (a, b) { return Date.parse(postWhen(b)) - Date.parse(postWhen(a)); });
    var tile = function (p, plan) {
      var st = POST_STATUS[p.status] || [p.status, ''];
      return '<button class="ig-t' + (plan ? ' ig-plan' : '') + '" data-post="' + p.id + '" title="' + esc((plan ? st[0] + ' · ' : '') + (p.message || 'Image post').slice(0, 100)) + '">' +
        (p.image_url.indexOf(location.origin + '/media/') === 0 ? '<img src="' + esc(p.image_url) + '" alt="' + esc(((p.image_alts || [])[0]) || (p.message || 'Image post').slice(0, 100)) + '" loading="lazy">'
          : '<span class="ig-txt">' + esc((p.message || 'Image from another site').slice(0, 60)) + '</span>') +
        (p.more_images && p.more_images.length ? '<span class="ig-many" aria-label="Several images">' + (p.more_images.length + 1) + '</span>' : '') +
        (plan ? '<span class="ig-when">' + esc(p.scheduled_at ? new Date(p.scheduled_at).toLocaleDateString([], { month: 'short', day: 'numeric' }) : st[0]) + '</span>' : '') + '</button>';
    };
    return '<div class="card"><details' + (igOpen ? ' open' : '') + ' id="ig-d"><summary class="card-h"><h3>Instagram grid preview</h3><span class="small muted">' + planned.length + ' planned, ' + done.length + ' published</span></summary>' +
      '<div class="card-b"><p class="small muted">How the profile will look once the planned posts go out (outlined, newest first, like Instagram shows them). Square crops; Instagram shows the first image of a carousel.</p>' +
      '<div class="ig-grid">' + planned.slice(0, 18).map(function (p) { return tile(p, true); }).join('') + done.slice(0, 18).map(function (p) { return tile(p, false); }).join('') + '</div></div></details></div>';
  }

  function loadPosts() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/posts').then(function (r) {
      if (!$('posts') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('posts').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      if (composer && composer.clientId === clientId) return renderComposer(d);
      if (bulkOpen === clientId) return renderBulk(d, clientId);
      if (!calMonth) { var t = new Date(); calMonth = new Date(t.getFullYear(), t.getMonth(), 1); }
      var html = '<div class="card"><div class="card-h"><h3>Posts</h3><div class="row"><span class="small muted">' +
        (d.mode === 'approve_first' ? (d.approve ? 'Your posts go out directly' : 'Posts need approval before they go out') : 'Posts go out directly') + '</span>' +
        (d.edit ? '<button class="btn btn-s" id="ps-bulk">Bulk schedule</button><button class="btn btn-s btn-p" id="ps-new">New post</button>' : '') + '</div></div>';
      var allLabels = [];
      d.posts.forEach(function (p) { (p.labels || []).forEach(function (l) { if (allLabels.indexOf(l) < 0) allLabels.push(l); }); });
      allLabels.sort(function (a, b) { return a.toLowerCase().localeCompare(b.toLowerCase()); });
      if (allLabels.indexOf(labelFilter) < 0) labelFilter = '';
      var everyPost = d.posts;
      if (labelFilter) d = Object.assign({}, d, { posts: d.posts.filter(function (p) { return (p.labels || []).indexOf(labelFilter) >= 0; }) });
      if (allLabels.length) html += '<div class="card-b row snips"><span class="small muted">Label:</span><button type="button" class="btn btn-s' + (labelFilter ? '' : ' btn-p') + '" data-lf="">All</button>' +
        allLabels.map(function (l) { return '<button type="button" class="btn btn-s' + (l === labelFilter ? ' btn-p' : '') + '" data-lf="' + esc(l) + '">' + esc(l) + '</button>'; }).join('') + '</div>';
      if (!d.pages.length && !d.xAccount) html += '<div class="card-b"><p class="muted small">Connect the client’s Meta account (a Facebook Page admin) or X account in Connected accounts to post. Instagram posts go to the professional account linked to the Page.</p></div>';
      html += calendar(d.posts) + '</div>';
      var waiting = d.posts.filter(function (p) { return ['draft', 'waiting_approval', 'scheduled', 'failed', 'rejected', 'partly_published'].indexOf(p.status) >= 0; });
      var recent = d.posts.filter(function (p) { return p.status === 'published'; }).slice(0, 10);
      var month = d.posts.filter(function (p) { return p.published_at && Date.parse(p.published_at) > Date.now() - 30 * 864e5; });
      var tot = { likes: 0, comments: 0, shares: 0 }, counted = false;
      month.forEach(function (p) { Object.keys(p.metrics || {}).forEach(function (n) { var x = p.metrics[n]; counted = true; tot.likes += x.likes || 0; tot.comments += x.comments || 0; tot.shares += x.shares || 0; }); });
      if (month.length) html += '<div class="tiles"><div class="card tile"><span class="k">Published, last 30 days</span><span class="v">' + month.length + '</span></div>' +
        (counted ? '<div class="card tile"><span class="k">Likes</span><span class="v">' + num(tot.likes) + '</span></div><div class="card tile"><span class="k">Comments</span><span class="v">' + num(tot.comments) + '</span></div><div class="card tile"><span class="k">Shares</span><span class="v">' + num(tot.shares) + '</span></div>'
          : '<div class="card tile"><span class="k">Likes and comments</span><span class="v small">Read back within a few hours of posting</span></div>') + '</div>';
      // Numbers per label over the last 30 days (all posts, whatever label is picked above).
      var byLabel = {};
      everyPost.filter(function (p) { return p.published_at && Date.parse(p.published_at) > Date.now() - 30 * 864e5; }).forEach(function (p) {
        (p.labels || []).forEach(function (l) {
          var e = byLabel[l] = byLabel[l] || { posts: 0, likes: 0, comments: 0, shares: 0 }; e.posts++;
          Object.keys(p.metrics || {}).forEach(function (n) { var x = p.metrics[n]; e.likes += x.likes || 0; e.comments += x.comments || 0; e.shares += x.shares || 0; });
        });
      });
      var labelRows = Object.keys(byLabel).sort(function (a, b) { return byLabel[b].posts - byLabel[a].posts; });
      if (labelRows.length) html += '<div class="card"><div class="card-h"><h3>Labels, last 30 days</h3></div><div class="tw"><table><thead><tr><th>Label</th><th>Posts</th><th>Likes</th><th>Comments</th><th>Shares</th><th>Per post</th></tr></thead><tbody>' +
        labelRows.map(function (l) { var e = byLabel[l]; return '<tr><td><span class="pill">' + esc(l) + '</span></td><td>' + e.posts + '</td><td>' + num(e.likes) + '</td><td>' + num(e.comments) + '</td><td>' + num(e.shares) + '</td><td>' + (Math.round((e.likes + 2 * e.comments + 3 * e.shares) / e.posts * 10) / 10) + '</td></tr>'; }).join('') +
        '</tbody></table></div><p class="small muted card-b">Per post: likes + 2× comments + 3× shares, averaged.</p></div>';
      d.allPosts = everyPost; html += '<div id="pmix">' + mixCard(d) + '</div>';
      html += rhythmCard(d);
      html += networkCard(d);
      html += hashtagCard(d);
      html += postTypeCard(d);
      html += captionCard(d);
      html += igGrid(d.posts);
      html += gapsCard(d);
      html += postDaysCard(d);
      html += repostCard(d);
      html += '<div id="pjobs"></div><div id="pq"></div><div id="pw"></div><div id="prl"></div><div id="pbio"></div><div id="plt"></div><div id="pf"></div><div id="sc"></div>' + postList('Drafts, scheduled and needing attention', waiting, d, true) + postList('Recently published', recent, d);
      $('posts').innerHTML = html;
      wirePosts(d, clientId);
      loadComments(clientId);
      loadQueue(clientId, d.edit);
      postWordsCard(clientId, d);
      jobsCard(clientId, d);
      wireMix(clientId, d);
      loadFeeds(clientId, d);
      loadReviewLinks(clientId);
      loadBio(clientId);
      renderLinkTracking(clientId, d);
    });
  }
  // Link tracking: UTM tags added to post links as they're published (the server does the tagging; this card turns it on).
  var UTM = { facebook: ['facebook', 'social'], instagram: ['instagram', 'social'], x: ['x', 'social'], linkedin: ['linkedin', 'social'], google: ['google', 'organic'] };
  function tagLink(url, n, campaign) {
    var u; try { u = new URL(url); } catch (e) { return url; }
    if (!/^https?:$/.test(u.protocol) || Array.from(u.searchParams.keys()).some(function (k) { return /^utm_/i.test(k); })) return url;
    u.searchParams.append('utm_source', UTM[n][0]); u.searchParams.append('utm_medium', UTM[n][1]); u.searchParams.append('utm_campaign', campaign);
    return u.toString();
  }
  function renderLinkTracking(clientId, d) {
    var box = $('plt'), lt = d.linkTracking; if (!box || !lt) return;
    box.innerHTML = '<div class="card"><div class="card-h"><h3>Link tracking</h3></div><div class="card-b">' +
      '<p class="small muted">Adds UTM tags to post links as they go out (source: the network, medium: social, campaign: below), so visits show as social traffic in GA4 and Web analytics. Links that already have UTM tags are left as they are.</p>' +
      (d.edit ? '<form id="plt-f" class="row" novalidate><label class="row small"><input type="checkbox" id="plt-on"' + (lt.enabled ? ' checked' : '') + '> Tag links</label>' +
        '<input id="plt-c" aria-label="Campaign name" value="' + esc(lt.campaign) + '" maxlength="60"><button class="btn btn-s" type="submit">Save</button></form><p class="err" id="plt-err"></p>'
        : '<p class="small">' + (lt.enabled ? 'On, campaign <b>' + esc(lt.campaign) + '</b>' : 'Off') + '</p>') + '</div></div>';
    if ($('plt-f')) $('plt-f').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/api/clients/' + clientId + '/link-tracking', { enabled: $('plt-on').checked, campaign: $('plt-c').value.trim() }).then(function (x) {
        if (x.status !== 200) { $('plt-err').textContent = x.data.error || 'That didn’t work'; return; }
        d.linkTracking = x.data; toast(x.data.enabled ? 'Links will be tagged (campaign ' + x.data.campaign + ')' : 'Link tracking off'); renderLinkTracking(clientId, d);
      });
    });
  }
  function calendar(list) {
    var y = calMonth.getFullYear(), mo = calMonth.getMonth(), first = new Date(y, mo, 1), days = new Date(y, mo + 1, 0).getDate();
    var lead = (first.getDay() + 6) % 7, cells = '', today = new Date().toDateString();
    for (var i = 0; i < lead; i++) cells += '<div class="cal-d cal-x"></div>';
    for (var dd = 1; dd <= days; dd++) {
      var day = new Date(y, mo, dd), items = list.filter(function (p) { return new Date(postWhen(p)).toDateString() === day.toDateString() && p.status !== 'draft'; });
      cells += '<div class="cal-d' + (day.toDateString() === today ? ' cal-today' : '') + '"><span class="cal-n">' + dd + '</span>' + items.slice(0, 3).map(function (p) {
        var st = POST_STATUS[p.status] || ['', ''];
        return '<button class="cal-p ' + st[1] + '" data-post="' + p.id + '" title="' + esc(st[0]) + '">' + esc(new Date(postWhen(p)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + ' ' + esc((p.message || 'Image post').slice(0, 24)) + '</button>';
      }).join('') + (items.length > 3 ? '<span class="small muted">+' + (items.length - 3) + ' more</span>' : '') + '</div>';
    }
    return '<div class="card-b"><div class="row cal-nav"><button class="btn btn-s" id="cal-prev" aria-label="Previous month">‹</button><b>' +
      esc(first.toLocaleDateString([], { month: 'long', year: 'numeric' })) + '</b><button class="btn btn-s" id="cal-next" aria-label="Next month">›</button></div>' +
      '<div class="cal">' + ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (w) { return '<div class="cal-h">' + w + '</div>'; }).join('') + cells + '</div></div>';
  }
  // Blog feeds: each new item of the client's RSS or Atom feed becomes a draft here.
  var feedForm = false;
  // Client approval links: a private page where the client approves posts waiting for approval or asks for changes.
  var reviewNew = null, reviewForm = false;
  function loadReviewLinks(clientId) {
    api('GET', '/api/clients/' + clientId + '/review-links').then(function (r) {
      var box = $('prl'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data;
      var html = '<div class="card"><div class="card-h"><h3>Client approval links</h3>' + (d.canMake ? '<button class="btn btn-s" id="prl-new">Make a link</button>' : '') + '</div><div class="card-b">' +
        (d.stats && d.stats.answers ? '<p class="small"><b>Last 90 days:</b> ' + num(d.stats.answers) + (d.stats.answers === 1 ? ' answer' : ' answers') + ' (' + num(d.stats.approved) + ' approved, ' + num(d.stats.changes) + ' asked for changes)' +
          (d.stats.posts ? ' · ' + Math.round(d.stats.firstTime / d.stats.posts * 100) + '% of posts approved at the first answer' : '') + ' · last ' + esc(when(d.stats.last)) +
          (d.stats.byReviewer.length > 1 ? '<br><span class="muted">' + d.stats.byReviewer.map(function (x) { return esc(x.reviewer) + ': ' + x.approved + ' approved, ' + x.changes + ' changes'; }).join(' · ') + '</span>' : '') + '</p>' : '') +
        '<p class="small muted">Send the client a private link: they see the posts waiting for approval, with previews, and approve each one or ask for changes, without signing in. A link lasts 14 days; remove it to stop it sooner.</p>';
      if (reviewForm && d.canMake) html += '<div class="notice"><div class="field"><label for="prl-label">Name for this link</label><input id="prl-label" maxlength="100" placeholder="For example, Dana at the client"></div>' +
        '<div class="field"><label for="prl-to">Email it to (optional, up to 5, separated by commas)</label><input id="prl-to" placeholder="dana@client.com"></div>' +
        '<div class="field"><label for="prl-note">Message (optional)</label><textarea id="prl-note" rows="2" maxlength="1000" placeholder="Here are next week’s posts."></textarea></div>' +
        '<p class="small muted">The email comes from your agency’s name; replies go to you.</p><div class="row"><button class="btn btn-s btn-p" id="prl-make">Make the link</button><button class="btn btn-s" id="prl-cancel">Cancel</button></div></div>';
      if (reviewNew && reviewNew.clientId === clientId) html += '<div class="notice small"><b>Copy this link now; it isn’t shown again.</b><div class="row"><input id="prl-url" readonly value="' + esc(reviewNew.url) + '"><button class="btn btn-s btn-p" id="prl-copy">Copy</button></div></div>';
      if (d.links.length) html += '<div class="tw"><table><thead><tr><th>Link</th><th>Made</th><th>Lasts until</th><th>Answers</th><th></th></tr></thead><tbody>' + d.links.map(function (l) {
        return '<tr><td>' + esc(l.label || 'Approval link') + (l.sentTo && l.sentTo.length ? '<div class="small muted">Emailed to ' + esc(l.sentTo.join(', ')) + '</div>' : '') + (l.lastUsedAt ? '<div class="small muted">Last opened ' + esc(when(l.lastUsedAt)) + '</div>' : '') + '</td><td class="small">' + esc(when(l.createdAt)) + '<div class="muted">' + esc(l.createdBy) + '</div></td>' +
          '<td class="small">' + (l.revokedAt ? 'Removed' : l.active ? esc(when(l.expiresAt)) : 'Expired') + '</td><td>' + num(l.answers) + '</td><td>' + (l.active && d.canMake ? '<button class="btn btn-s" data-prlr="' + l.id + '">Remove</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
      else html += '<p class="small muted">No links yet.</p>';
      box.innerHTML = html + '</div></div>';
      if ($('prl-new')) $('prl-new').addEventListener('click', function () { reviewForm = true; reviewNew = null; loadReviewLinks(clientId); });
      if ($('prl-cancel')) $('prl-cancel').addEventListener('click', function () { reviewForm = false; loadReviewLinks(clientId); });
      if ($('prl-make')) $('prl-make').addEventListener('click', function () {
        var btn = $('prl-make'); btn.disabled = true;
        api('POST', '/api/clients/' + clientId + '/review-links', { label: $('prl-label').value, emails: $('prl-to').value, note: $('prl-note').value }).then(function (x) {
          btn.disabled = false;
          if (x.status !== 200) return toast(x.data.error);
          reviewForm = false; reviewNew = { clientId: clientId, url: x.data.url }; loadReviewLinks(clientId);
          if (x.data.failed && x.data.failed.length) toast('The link was made, but the email to ' + x.data.failed.join(', ') + ' didn’t send. Copy the link and send it yourself.');
          else if (x.data.emailed && x.data.emailed.length) toast('Link emailed to ' + x.data.emailed.join(', '));
        });
      });
      if ($('prl-copy')) $('prl-copy').addEventListener('click', function () {
        var u = $('prl-url'); u.select();
        (navigator.clipboard ? navigator.clipboard.writeText(u.value) : Promise.reject()).then(function () { toast('Link copied'); }, function () { toast('Select the link and copy it'); });
      });
      box.querySelectorAll('[data-prlr]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm remove'; b.classList.add('btn-p'); return; }
          api('POST', '/api/review-links/' + b.dataset.prlr + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error); reviewNew = null; toast('Link removed; it no longer works'); loadReviewLinks(clientId); });
        });
      });
    });
  }
  // Link-in-bio page: one public page per client for its social profiles, with link buttons and recent image posts.
  var bioEdit = false, bioDraft = null, bioData = null;
  function loadBio(clientId) {
    api('GET', '/api/clients/' + clientId + '/bio').then(function (r) {
      if (!$('pbio') || route.client !== clientId || r.status !== 200) return;
      bioData = { clientId: clientId, d: r.data }; renderBio(clientId);
    });
  }
  function renderBio(clientId) {
    {
      var box = $('pbio'); if (!box || !bioData || bioData.clientId !== clientId) return;
      var d = bioData.d, pg = d.page;
      var html = '<div class="card"><div class="card-h"><h3>Link-in-bio page</h3>' + (d.edit && !bioEdit ? '<button class="btn btn-s" id="pbio-edit">' + (pg ? 'Edit page' : 'Set up a page') + '</button>' : '') + '</div><div class="card-b">';
      if (bioEdit) {
        if (!bioDraft) bioDraft = { slug: pg ? pg.slug : d.suggestedSlug, title: pg ? pg.title : '', intro: pg ? pg.intro : '', posts: !pg || pg.showPosts, jobs: !pg || pg.showJobs !== false, pub: !!(pg && pg.published), rows: (pg ? pg.links : []).concat([{ label: '', url: '' }]) };
        var bd = bioDraft, bioRows = bd.rows;
        html += '<form id="pbio-f" novalidate><div class="field"><label for="pbio-slug">Page address</label><div class="row"><span class="small muted">' + esc(d.base) + '</span><input id="pbio-slug" maxlength="60" value="' + esc(bd.slug) + '"></div></div>' +
          '<div class="field"><label for="pbio-title">Title</label><input id="pbio-title" maxlength="100" value="' + esc(bd.title) + '" placeholder="The client’s name is used when empty"></div>' +
          '<div class="field"><label for="pbio-intro">Intro (optional)</label><textarea id="pbio-intro" rows="2" maxlength="300">' + esc(bd.intro) + '</textarea></div>' +
          '<fieldset class="field"><legend class="small"><b>Buttons</b> (up to 20; https://, mailto: or tel:)</legend>' + bioRows.map(function (l, i) {
            return '<div class="row"><input data-bl="' + i + '" maxlength="80" placeholder="Button label" aria-label="Button ' + (i + 1) + ' label" value="' + esc(l.label) + '">' +
              '<input data-bu="' + i + '" maxlength="2000" placeholder="https://" aria-label="Button ' + (i + 1) + ' address" value="' + esc(l.url) + '">' +
              '<button type="button" class="btn btn-s" data-bx="' + i + '" aria-label="Remove button ' + (i + 1) + '">Remove</button></div>'; }).join('') +
          (bioRows.length < 20 ? '<button type="button" class="btn btn-s" id="pbio-add">Add a button</button>' : '') + '</fieldset>' +
          '<label class="row small"><input type="checkbox" id="pbio-posts"' + (bd.posts ? ' checked' : '') + '> Show the latest published image posts (each opens the post’s link)</label>' +
          '<label class="row small"><input type="checkbox" id="pbio-jobs"' + (bd.jobs ? ' checked' : '') + '> Show open jobs from Job openings, each with an Apply button and its own page</label>' +
          '<label class="row small"><input type="checkbox" id="pbio-pub"' + (bd.pub ? ' checked' : '') + '> Published (anyone with the address can see it)</label>' +
          '<p class="err" id="pbio-err"></p><div class="row"><button type="button" class="btn" id="pbio-cancel">Cancel</button><button class="btn btn-p" type="submit">Save page</button></div></form>';
      } else if (!pg) {
        html += '<p class="small muted">A simple public page to put in the client’s Instagram, TikTok, Threads or Pinterest profile: link buttons and the latest image posts, with clicks counted. It shows your agency’s name at the bottom.</p>';
      } else {
        html += '<div class="row"><span class="pill ' + (pg.published ? 'ok' : '') + '">' + (pg.published ? 'Published' : 'Not published') + '</span><input id="pbio-url" readonly value="' + esc(d.url) + '" aria-label="Page address">' +
          '<button class="btn btn-s" id="pbio-copy">Copy</button>' + (pg.published ? '<a class="btn btn-s" href="' + esc(d.url) + '" target="_blank" rel="noopener">Open</a>' : '') + '</div>' +
          '<p class="small muted">' + num(pg.links.length) + ' buttons' + (pg.showPosts ? ', latest image posts' : '') + (pg.showJobs ? ', open jobs' : '') + '. ' + num(d.totalClicks) + ' clicks in the last 30 days.</p>';
        if (pg.published && pg.showJobs) html += '<p class="small muted">Each open job has its own page that Google’s job search can list. To have Google find them sooner, add this sitemap in the client’s Google Search Console: <code>' + esc(d.url) + '/sitemap.xml</code></p>' +
          '<p class="small muted">Job boards: give this feed (Indeed’s XML format) to job boards that read feeds, such as Talent.com, Jooble or ZipRecruiter, so new jobs appear there and filled ones drop off on their own: <code>' + esc(d.url) + '/jobs.xml</code></p>';
        if (d.clicks.length) html += '<div class="tw"><table><thead><tr><th>Clicked</th><th>Clicks (30 days)</th></tr></thead><tbody>' + d.clicks.map(function (c) {
          return '<tr><td>' + esc(c.label || 'Link') + (/^l/.test(c.target) ? '' : ' <span class="small muted">(post)</span>') + '</td><td>' + num(c.n) + '</td></tr>'; }).join('') + '</tbody></table></div>';
      }
      box.innerHTML = html + '</div></div>';
      function readDraft() {
        var f0 = $('pbio-f');
        bioDraft = { slug: $('pbio-slug').value, title: $('pbio-title').value, intro: $('pbio-intro').value, posts: $('pbio-posts').checked, jobs: $('pbio-jobs').checked, pub: $('pbio-pub').checked,
          rows: bioDraft.rows.map(function (l, i) { return { label: f0.querySelector('[data-bl="' + i + '"]').value, url: f0.querySelector('[data-bu="' + i + '"]').value }; }) };
      }
      if ($('pbio-edit')) $('pbio-edit').addEventListener('click', function () { bioEdit = true; bioDraft = null; renderBio(clientId); });
      if ($('pbio-cancel')) $('pbio-cancel').addEventListener('click', function () { bioEdit = false; bioDraft = null; renderBio(clientId); });
      if ($('pbio-copy')) $('pbio-copy').addEventListener('click', function () {
        var u = $('pbio-url'); u.select();
        (navigator.clipboard ? navigator.clipboard.writeText(u.value) : Promise.reject()).then(function () { toast('Address copied'); }, function () { toast('Select the address and copy it'); });
      });
      var f = $('pbio-f'); if (!f) return;
      if ($('pbio-add')) $('pbio-add').addEventListener('click', function () { readDraft(); bioDraft.rows.push({ label: '', url: '' }); renderBio(clientId); });
      f.querySelectorAll('[data-bx]').forEach(function (b) { b.addEventListener('click', function () { readDraft(); bioDraft.rows.splice(Number(b.dataset.bx), 1); if (!bioDraft.rows.length) bioDraft.rows.push({ label: '', url: '' }); renderBio(clientId); }); });
      f.addEventListener('submit', function (e) {
        e.preventDefault(); readDraft();
        api('POST', '/api/clients/' + clientId + '/bio', { slug: bioDraft.slug, title: bioDraft.title, intro: bioDraft.intro, links: bioDraft.rows,
          showPosts: bioDraft.posts, showJobs: bioDraft.jobs, published: bioDraft.pub }).then(function (x) {
          if (x.status !== 200) { $('pbio-err').textContent = x.data.error; return; }
          bioEdit = false; bioDraft = null; bioData = { clientId: clientId, d: x.data }; toast(x.data.page.published ? 'Page saved and published' : 'Page saved; it isn’t published yet'); renderBio(clientId);
        });
      });
    }
  }
  function loadFeeds(clientId, pd) {
    api('GET', '/api/clients/' + clientId + '/feeds').then(function (r) {
      var box = $('pf'); if (!box || route.client !== clientId || r.status !== 200) return;
      var list = r.data.feeds, nets = [['facebook', 'Facebook', pd.pages.length], ['instagram', 'Instagram (needs an image)', pd.pages.length], ['x', 'X', pd.xAccount], ['linkedin', 'LinkedIn', pd.linkedInPage], ['google', 'Google Business Profile', pd.gbpLocation], ['threads', 'Threads', pd.threadsAccount], ['bluesky', 'Bluesky', pd.blueskyAccount]];
      var html = '<div class="card"><div class="card-h"><h3>Blog feeds</h3>' + (pd.edit && !feedForm && list.length < r.data.max ? '<button class="btn btn-s" id="pf-add">Add a feed</button>' : '') + '</div><div class="card-b">';
      if (feedForm) {
        html += '<form id="pf-f" novalidate><div class="field"><label for="pf-url">Feed address</label><input id="pf-url" type="url" placeholder="https://example.com/feed"><span class="small muted">The blog’s RSS or Atom feed (WordPress: the site address followed by /feed).</span></div>' +
          '<fieldset class="field nets"><legend class="small"><b>Drafts post to</b></legend>' + nets.map(function (n) {
            return '<label class="row small"><input type="checkbox" data-pfn="' + n[0] + '"' + (n[2] ? '' : ' disabled') + (n[0] === nets.filter(function (x) { return x[2]; }).map(function (x) { return x[0]; })[0] ? ' checked' : '') + '> ' + esc(n[1]) + (n[2] ? '' : ' (not connected)') + '</label>'; }).join('') + '</fieldset>' +
          (pd.pages.length > 1 ? '<div class="field"><label for="pf-page">Facebook Page</label><select id="pf-page">' + pd.pages.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.label) + '</option>'; }).join('') + '</select></div>' : '') +
          '<p class="err" id="pf-err"></p><div class="row"><button type="button" class="btn" id="pf-cancel">Cancel</button><button class="btn btn-p" type="submit" id="pf-go">Add feed</button></div></form>';
      } else if (!list.length) {
        html += '<p class="small muted">Add the client’s blog, news or job feed: each new article becomes a draft here (title, summary, link and image) to review and schedule. Nothing posts by itself.</p>';
      }
      if (!feedForm && list.length) html += '<div class="tw"><table><thead><tr><th>Feed</th><th>Drafts to</th><th>Drafts made</th><th>Checked</th><th></th></tr></thead><tbody>' + list.map(function (f) {
        return '<tr><td><b>' + esc(f.title || f.url) + '</b><div class="small muted mono">' + esc(f.url) + '</div>' + (f.last_error ? '<div class="err small">' + esc(f.last_error) + '</div>' : '') + '</td><td class="small">' + esc(f.networks.map(netName).join(', ')) + '</td><td>' + num(f.drafts) + '</td>' +
          '<td class="small">' + (f.last_checked_at ? esc(when(f.last_checked_at)) : 'Not yet') + '</td><td><div class="row">' + (pd.edit ? '<button class="btn btn-s" data-pfc="' + f.id + '">Check now</button><button class="btn btn-s" data-pfr="' + f.id + '">Remove</button>' : '') + '</div></td></tr>';
      }).join('') + '</tbody></table></div><p class="small muted">Checked about every hour. Up to 5 new items become drafts per check.</p>';
      box.innerHTML = html + '</div></div>';
      if ($('pf-add')) $('pf-add').addEventListener('click', function () { feedForm = true; loadFeeds(clientId, pd); });
      if ($('pf-cancel')) $('pf-cancel').addEventListener('click', function () { feedForm = false; loadFeeds(clientId, pd); });
      if ($('pf-f')) $('pf-f').addEventListener('submit', function (e) {
        e.preventDefault();
        var chosen = Array.prototype.map.call(box.querySelectorAll('[data-pfn]:checked'), function (c) { return c.dataset.pfn; });
        $('pf-go').disabled = true; $('pf-go').textContent = 'Reading the feed…';
        api('POST', '/api/clients/' + clientId + '/feeds', { url: $('pf-url').value.trim(), networks: chosen, page_id: $('pf-page') ? $('pf-page').value : (pd.pages.length === 1 ? pd.pages[0].id : '') }).then(function (x) {
          if (x.status !== 200) { $('pf-go').disabled = false; $('pf-go').textContent = 'Add feed'; $('pf-err').textContent = x.data.error || 'That didn’t work'; return; }
          feedForm = false; toast('Feed added. ' + x.data.found + ' existing article' + (x.data.found === 1 ? ' was' : 's were') + ' skipped; new ones become drafts.'); loadFeeds(clientId, pd);
        });
      });
      box.querySelectorAll('[data-pfc]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true;
        api('POST', '/api/feeds/' + b.dataset.pfc + '/check', {}).then(function (x) {
          if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
          toast(x.data.made ? x.data.made + ' new draft' + (x.data.made === 1 ? '' : 's') : 'No new articles'); loadPosts();
        });
      }); });
      box.querySelectorAll('[data-pfr]').forEach(function (b) { b.addEventListener('click', function () {
        if (!confirm('Stop turning this feed into drafts? Drafts already made stay.')) return;
        api('POST', '/api/feeds/' + b.dataset.pfr + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); loadFeeds(clientId, pd); });
      }); });
    });
  }
  // Posting queue: weekly posting times per client; "Add to queue" takes the next free one.
  var queueEdit = false;
  // Words to avoid in posts: whole words or phrases, any case (same rule as the server's avoidedIn).
  function avoidedIn(text, words) {
    var norm = function (x) { return x.toLowerCase().replace(/[^\p{L}\p{N}@#$]+/gu, ' '); }, t = ' ' + norm(text) + ' ';
    return (words || []).filter(function (w) { var k = norm(w).trim(); return k && t.indexOf(' ' + k + ' ') >= 0; });
  }
  // Content mix: the share of posts with each target label, published in the last 30 days and planned for the next
  // 30 (scheduled, waiting for approval, or drafts with a time). A post with two target labels counts for both.
  function mixStats(posts, targets, now) {
    var day = 864e5, past = [], next = [];
    posts.forEach(function (p) {
      if (p.status === 'published' && p.published_at && Date.parse(p.published_at) > now - 30 * day) past.push(p);
      else if (['scheduled', 'waiting_approval', 'draft'].indexOf(p.status) >= 0 && p.scheduled_at && Date.parse(p.scheduled_at) > now && Date.parse(p.scheduled_at) <= now + 30 * day) next.push(p);
    });
    var has = function (p, l) { return (p.labels || []).some(function (x) { return x.toLowerCase() === l.toLowerCase(); }); };
    var share = function (list, l) { var n = list.filter(function (p) { return has(p, l); }).length; return { n: n, pct: list.length ? Math.round(n / list.length * 100) : null }; };
    var rows = targets.map(function (t) {
      var a = share(past, t.label), b = share(next, t.label), gap = a.pct === null ? null : a.pct - t.pct;
      return { label: t.label, target: t.pct, past: a, next: b, state: gap === null ? 'none' : Math.abs(gap) <= 10 ? 'on' : gap < 0 ? 'under' : 'over' };
    });
    var other = function (list) { return list.filter(function (p) { return !targets.some(function (t) { return has(p, t.label); }); }).length; };
    return { rows: rows, past: past.length, next: next.length, otherPast: other(past), otherNext: other(next) };
  }
  // In the post editor: the content mix labels furthest below target over the last 30 days plus the next 30, one tap to add.
  function mixHint(d) {
    var box = $('pc-mix'); if (!box) return;
    var t = d.mix || [];
    if (!t.length) { box.innerHTML = ''; return; }
    var now = Date.now(), cur = composer && composer.p && composer.p.id;
    var list = (d.allPosts || d.posts).filter(function (p) { return p.id !== cur; });
    var m = mixStats(list, t, now), total = m.past + m.next;
    var behind = m.rows.map(function (r) { var share = total ? Math.round((r.past.n + r.next.n) / total * 100) : 0; return { label: r.label, target: r.target, share: share }; })
      .filter(function (r) { return r.share < r.target - 5; }).sort(function (a, b) { return (a.share - a.target) - (b.share - b.target); }).slice(0, 3);
    var have = $('pc-lab').value.split(',').map(function (x) { return x.trim().toLowerCase(); });
    behind = behind.filter(function (r) { return have.indexOf(r.label.toLowerCase()) < 0; });
    if (!behind.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<span class="small muted">Behind on the content mix:</span>' + behind.map(function (r) { return '<button type="button" class="btn btn-s" data-mixadd="' + esc(r.label) + '" title="' + r.share + '% of posts in the last and next 30 days; target ' + r.target + '%">+ ' + esc(r.label) + ' <span class="muted">' + r.share + '% of ' + r.target + '%</span></button>'; }).join('');
    box.querySelectorAll('[data-mixadd]').forEach(function (b) { b.addEventListener('click', function () {
      var v = $('pc-lab').value.trim(); $('pc-lab').value = (v ? v.replace(/,\s*$/, '') + ', ' : '') + b.dataset.mixadd; mixHint(d);
    }); });
  }
  var mixEdit = false;
  function mixCard(d) {
    var t = d.mix || [];
    if (!t.length && !d.edit) return '';
    var h = '<div class="card"><div class="card-h"><h3>Content mix</h3>' + (d.edit && !mixEdit ? '<button class="btn btn-s" id="mix-edit">' + (t.length ? 'Change targets' : 'Set targets') + '</button>' : '') + '</div><div class="card-b">';
    if (mixEdit) return h + '<p class="small muted">The share of posts each label should get, like <b>Hiring 40, Team 30, Tips 20</b>. Up to 10 labels, adding up to 100% or less. Posts are matched by their labels.</p>' +
      '<div class="field"><label for="mix-t" class="small">Targets</label><input id="mix-t" maxlength="600" value="' + esc(t.map(function (x) { return x.label + ' ' + x.pct; }).join(', ')) + '" placeholder="Hiring 40, Team 30, Tips 20"></div>' +
      '<p class="err" id="mix-err"></p><div class="row"><button class="btn btn-s" id="mix-cancel">Cancel</button><button class="btn btn-s btn-p" id="mix-save">Save targets</button></div></div></div>';
    if (!t.length) return h + '<p class="small muted">Set how much of this client’s posting each label should get (for example Hiring 40%, Team 30%), then see the last 30 days and what’s planned against it.</p></div></div>';
    var m = mixStats(d.allPosts || d.posts, t, Date.now()), pc = function (x) { return x.pct === null ? '<span class="muted">–</span>' : x.pct + '% <span class="muted">(' + x.n + ')</span>'; };
    var pill = { on: '<span class="pill p-good">On target</span>', under: '<span class="pill p-warn">Below</span>', over: '<span class="pill">Above</span>', none: '<span class="muted small">No posts yet</span>' };
    return h.replace('<div class="card-b">', '') + '<div class="tw"><table><thead><tr><th>Label</th><th>Target</th><th>Last 30 days</th><th>Next 30 days</th><th></th></tr></thead><tbody>' +
      m.rows.map(function (r) { return '<tr><td><span class="pill">' + esc(r.label) + '</span></td><td>' + r.target + '%</td><td>' + pc(r.past) + '</td><td>' + pc(r.next) + '</td><td>' + pill[r.state] + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="small muted card-b">' + m.past + ' post' + (m.past === 1 ? '' : 's') + ' published in the last 30 days' + (m.otherPast ? ' (' + m.otherPast + ' with none of these labels)' : '') + '; ' + m.next + ' planned for the next 30' + (m.otherNext ? ' (' + m.otherNext + ' with none of these labels)' : '') + '. A post with two of the labels counts for both; on target means within 10 points.</p></div>';
  }
  function wireMix(clientId, d) {
    var redraw = function () { $('pmix').innerHTML = mixCard(d); wireMix(clientId, d); };
    if ($('mix-edit')) $('mix-edit').addEventListener('click', function () { mixEdit = true; redraw(); });
    if ($('mix-cancel')) $('mix-cancel').addEventListener('click', function () { mixEdit = false; redraw(); });
    if ($('mix-save')) $('mix-save').addEventListener('click', function () {
      api('POST', '/api/clients/' + clientId + '/content-mix', { targets: $('mix-t').value }).then(function (x) {
        if (x.status !== 200) { $('mix-err').textContent = x.data.error || 'That didn’t work'; return; }
        d.mix = x.data.targets; mixEdit = false; redraw(); toast(x.data.targets.length ? 'Targets saved' : 'Targets cleared');
      });
    });
  }
  // Job openings (109): a client's open jobs; each becomes a post draft or a Meta job ad (Employment) in one tap.
  var jobsOpen = false, jobEdit = null;
  function jobText(j) {
    return ['Now hiring: ' + j.title + (j.location ? ' in ' + j.location : ''), j.pay ? 'Pay: ' + j.pay : '', j.schedule ? 'Schedule: ' + j.schedule : '']
      .filter(Boolean).join('\n') + (j.details ? '\n\n' + j.details : '') + (j.pageUrl && j.applyUrl ? '\n\nDetails and apply: ' + j.pageUrl : j.applyUrl ? '\n\nApply: ' + j.applyUrl : '');
  }
  // Job page views and Apply clicks (30 days), with the share of viewers who clicked Apply.
  function jobFunnel(j) {
    var v = j.pageViews || 0, c = j.applyClicks || 0;
    if (!v && !c) return '';
    return ' · ' + (v ? num(v) + ' job page view' + (v === 1 ? '' : 's') + ' and ' : '') + num(c) + ' Apply click' + (c === 1 ? '' : 's') + ' in 30 days' +
      (v >= 10 ? ' (' + Math.round(Math.min(c, v) * 100 / v) + '% clicked Apply)' : '') +
      ((j.viewSources || []).length ? '<br>Views from: ' + j.viewSources.slice(0, 6).map(function (x) { return esc(JOB_SRC[x.source] || x.source) + ' ' + num(x.n) + (x.applies ? ' (' + num(x.applies) + ' applied)' : ''); }).join(', ') +
        (j.viewSources.length > 6 ? ', others' : '') : '');
  }
  var JOB_SRC = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', google: 'Google', x: 'X', tiktok: 'TikTok', threads: 'Threads', bluesky: 'Bluesky',
    pinterest: 'Pinterest', youtube: 'YouTube', indeed: 'Indeed', search: 'other search', bio: 'link-in-bio page', other: 'other sites', shared: 'shared by visitors', jobfeed: 'job boards', direct: 'direct or app' };
  function jobPost(j, clientId, d) {
    composer = { clientId: clientId, p: { page_id: d.pages.length === 1 ? d.pages[0].id : '', networks: d.pages.length ? ['facebook'] : d.linkedInPage ? ['linkedin'] : d.xAccount ? ['x'] : ['facebook'],
      message: jobText(j), link_url: (j.applyUrl && j.pageUrl) || j.applyUrl || '', image_url: '', scheduled_at: '', labels: ['Hiring'] } };
    renderComposer(d); window.scrollTo(0, 0);
    toast('A post draft is filled in from the job; add an image and choose where it goes');
  }
  // A hiring roundup: every open job in one post, pointing to the link-in-bio page when it shows them (else the first apply link).
  function jobRoundup(list, clientId, d) {
    api('GET', '/api/clients/' + clientId + '/bio').then(function (r) {
      var pg = r.status === 200 && r.data.page, bio = pg && pg.published && pg.showJobs !== false ? r.data.url : '';
      var link = bio || (list.find(function (j) { return j.applyUrl; }) || {}).applyUrl || '';
      var lines = list.slice(0, 15).map(function (j) { return '• ' + [j.title, j.location, j.pay].filter(Boolean).join(' – '); });
      var msg = 'We’re hiring! Open jobs right now:\n\n' + lines.join('\n') + (list.length > 15 ? '\n…and ' + (list.length - 15) + ' more' : '') + (link ? '\n\n' + (bio ? 'See all jobs and apply: ' : 'Apply: ') + link : '');
      composer = { clientId: clientId, p: { page_id: d.pages.length === 1 ? d.pages[0].id : '', networks: d.pages.length ? ['facebook'] : d.linkedInPage ? ['linkedin'] : d.xAccount ? ['x'] : ['facebook'],
        message: msg, link_url: link, image_url: '', scheduled_at: '', labels: ['Hiring'] } };
      renderComposer(d); window.scrollTo(0, 0);
      toast('A roundup post of ' + list.length + ' open jobs is filled in' + (bio ? ', linking to the link-in-bio page' : '') + '; add an image and choose where it goes');
    });
  }
  function jobWhen(j) {
    var days = j.lastPosted ? Math.floor((Date.now() - Date.parse(j.lastPosted)) / 86400000) : null;
    var last = days === null ? 'Not posted yet' : 'Last posted ' + (days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago');
    var stale = j.status === 'open' && !j.nextPost && (days === null || days >= 14);
    return '<div class="small' + (stale ? ' warn' : ' muted') + '">' + last + (j.nextPost ? ' · next post ' + esc(when(j.nextPost)) : stale ? (days === null ? '' : ' · worth posting again') : '') + '</div>';
  }
  function jobAd(j, clientId, d) {
    var cl = clients.find(function (x) { return x.id === clientId; }) || {}, head = 'Now hiring: ' + j.title;
    wiz = { clientId: clientId, step: 0, c: { name: 'Job: ' + j.title + (j.location ? ', ' + j.location : ''), objective: 'traffic', special_category: 'employment', countries: 'US', cities: '', age_min: 18, age_max: 65, daily_budget: 10,
      start_date: '', end_date: '', page_id: d.pages.length === 1 ? d.pages[0].id : '', headline: head.length > 40 ? head.slice(0, 39).replace(/\s+\S*$/, '') + '…' : head,
      primary_text: jobText(Object.assign({}, j, { pageUrl: '' })).slice(0, 2000), link_url: j.applyUrl || 'https://' + (cl.domain || ''), image_url: '', call_to_action: 'APPLY_NOW' } };
    route.sub = 'paid'; render(); window.scrollTo(0, 0);
    toast('The Meta campaign builder is filled in from the job, marked as a job ad (Meta requires it). Add an image, check the budget, then save or launch.');
  }
  function jobsCard(clientId, d) {
    api('GET', '/api/clients/' + clientId + '/jobs').then(function (r) {
      var box = $('pjobs'); if (!box || route.client !== clientId) return;
      if (r.status !== 200) { box.innerHTML = ''; return; }
      var J = r.data, ads = can('ads', 'edit');
      // Posts link each job's own page when the link-in-bio page shows jobs (it has the Apply button, counts clicks and is listed by Google).
      J.open.forEach(function (j) { j.pageUrl = J.pageBase ? J.pageBase + j.id : ''; });
      if (!J.open.length && !J.done.length && !J.edit) { box.innerHTML = ''; return; }
      var form = function (j) {
        var f = function (k, lbl, v, ph, max) { return '<div class="field"><label class="small" for="jo-' + k + '">' + lbl + '</label><input id="jo-' + k + '" maxlength="' + max + '" placeholder="' + ph + '" value="' + esc(v || '') + '"></div>'; };
        return '<form id="jo-f" novalidate>' + f('title', 'Job title', j.title, 'Forklift driver', 100) + f('location', 'Where', j.location, 'Phoenix, AZ', 100) + f('pay', 'Pay', j.pay, '$19–$21/hr', 60) +
          f('schedule', 'Schedule', j.schedule, 'Full time, nights', 60) + f('apply_url', 'Apply link', j.applyUrl, 'https://…', 500) +
          '<div class="field"><label class="small" for="jo-closes_on">Open until (optional)</label><input id="jo-closes_on" type="date" value="' + esc(j.closesOn || '') + '"><span class="small muted">The job closes itself after this day.</span></div>' +
          '<div class="field"><label class="small" for="jo-details">Details (optional)</label><textarea id="jo-details" rows="3" maxlength="1000" placeholder="What the job needs, benefits, start date">' + esc(j.details || '') + '</textarea></div>' +
          '<p class="err" id="jo-err"></p><div class="row"><button type="button" class="btn btn-s" id="jo-cancel">Cancel</button><button class="btn btn-s btn-p" type="submit">' + (j.id ? 'Save job' : 'Add job') + '</button></div></form>';
      };
      var jobAdsLine = function (j) {
        var ra = J.ads ? j.runningAds || [] : []; if (!ra.length) return '';
        var per = ra.reduce(function (a, c) { return a + Number(c.dailyBudget || 0); }, 0), open = j.status === 'open';
        return '<div class="small' + (open ? ' muted' : ' warn') + '">' + num(ra.length) + ' job ad' + (ra.length === 1 ? '' : 's') + (open ? ' running' : ' still running') + ' (' + num(per) + ' a day in all)' +
          (!open && can('ads', 'edit') ? ' <button class="btn btn-s" data-jpause="' + j.id + '">Pause job ad' + (ra.length === 1 ? '' : 's') + '</button>' : '') + '</div>';
      };
      var row = function (j) {
        var meta = [j.location, j.pay, j.schedule].filter(Boolean).map(esc).concat(j.status === 'open' && j.closesOn ? ['open until ' + esc(new Date(j.closesOn + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }))] : []).join(' · ');
        return '<li class="job"><div><b>' + esc(j.title) + '</b>' + (j.status !== 'open' ? ' <span class="pill">' + (j.status === 'filled' ? 'Filled' : 'Closed') + '</span>' : '') +
          (meta ? '<div class="small muted">' + meta + '</div>' : '') + (j.status === 'open' && j.applyUrl ? jobWhen(j) : '') + (J.ads && j.applicants && j.applicants.n ? '<div class="small">' + num(j.applicants.n) + ' applicant' + (j.applicants.n === 1 ? '' : 's') + ' from job ads' +
          (j.applicants.qualified ? ' · ' + num(j.applicants.qualified) + ' qualified' : '') + (j.applicants.won ? ' · ' + num(j.applicants.won) + ' hired' : '') + '</div>' : '') + jobAdsLine(j) + (j.applyUrl ? '<div class="small"><a href="' + esc(j.applyUrl) + '" target="_blank" rel="noopener">Apply link</a>' + (j.pageUrl ? ' · <a href="' + esc(j.pageUrl) + '" target="_blank" rel="noopener" title="Shared links show the job title, details and the picture from its newest post">Job page</a>' : '') + jobFunnel(j) + '</div>' : '') + '</div><div class="row">' +
          (j.status === 'open' ? (J.edit ? '<button class="btn btn-s btn-p" data-jpost="' + j.id + '">Make a post</button>' : '') + (ads ? '<button class="btn btn-s" data-jad="' + j.id + '">Make a job ad</button>' : '') +
            (J.edit ? '<button class="btn btn-s" data-jedit="' + j.id + '">Edit</button><button class="btn btn-s" data-jst="filled" data-id="' + j.id + '">Filled</button><button class="btn btn-s" data-jst="closed" data-id="' + j.id + '">Close</button>' : '')
            : J.edit ? '<button class="btn btn-s" data-jst="open" data-id="' + j.id + '">Open again</button>' : '') + '</div></li>';
      };
      box.innerHTML = '<details id="jo-d" class="card pw-card"' + (jobsOpen || jobEdit ? ' open' : '') + '><summary class="card-h"><h3>Job openings</h3>' +
        (J.open.length ? '<span class="pill">' + J.open.length + ' open</span>' : '<span class="small muted">None open</span>') + '</summary><div class="card-b">' +
        '<p class="small muted">The client’s open jobs. Make a post turns one into a post draft with the apply link and the Hiring label; Make a job ad fills in a Meta campaign marked as a job ad. Open jobs also show on the client’s link-in-bio page, each with an Apply button and its own page that Google’s job search can list. Posts are matched to a job by its apply link' + (J.ads ? '; applicants are lead form leads from Meta campaigns whose name starts with “Job: ” and the job title (Make a job ad names them that way)' : '') + '.</p>' +
        (jobEdit ? form(jobEdit) : (J.edit ? '<div class="row"><button class="btn btn-s btn-p" id="jo-new">Add a job</button>' + (J.open.length > 1 ? '<button class="btn btn-s" id="jo-round" title="One post listing every open job">Make a roundup post</button>' : '') + '</div>' : '')) +
        (J.open.length ? '<ul class="jobs">' + J.open.map(row).join('') + '</ul>' : '') +
        (J.done.length ? '<details' + (J.ads && J.done.some(function (j) { return (j.runningAds || []).length; }) ? ' open' : '') + '><summary class="small">Filled and closed (' + J.done.length + ')</summary><ul class="jobs">' + J.done.map(row).join('') + '</ul></details>' : '') + '</div></details>';
      var all = J.open.concat(J.done), byId = function (id) { return all.find(function (x) { return x.id === id; }); };
      var after = function (x, msg) { if (x.status !== 200) { if ($('jo-err')) $('jo-err').textContent = x.data.error; else toast(x.data.error); return; } jobEdit = null; jobsOpen = true; toast(msg); jobsCard(clientId, d); };
      $('jo-d').addEventListener('toggle', function () { jobsOpen = this.open; });
      if ($('jo-new')) $('jo-new').addEventListener('click', function () { jobEdit = {}; jobsCard(clientId, d); });
      if ($('jo-round')) $('jo-round').addEventListener('click', function () { jobRoundup(J.open, clientId, d); });
      if ($('jo-cancel')) $('jo-cancel').addEventListener('click', function () { jobEdit = null; jobsCard(clientId, d); });
      if ($('jo-f')) $('jo-f').addEventListener('submit', function (e) {
        e.preventDefault();
        var b = { title: $('jo-title').value, location: $('jo-location').value, pay: $('jo-pay').value, schedule: $('jo-schedule').value, apply_url: $('jo-apply_url').value.trim(), details: $('jo-details').value, closes_on: $('jo-closes_on').value };
        api('POST', jobEdit.id ? '/api/jobs/' + jobEdit.id : '/api/clients/' + clientId + '/jobs', b).then(function (x) { after(x, jobEdit && jobEdit.id ? 'Job saved' : 'Job added'); });
      });
      box.querySelectorAll('[data-jedit]').forEach(function (b) { b.addEventListener('click', function () { jobEdit = byId(b.dataset.jedit); jobsCard(clientId, d); }); });
      box.querySelectorAll('[data-jst]').forEach(function (b) { b.addEventListener('click', function () {
        var ra = J.ads ? (byId(b.dataset.id).runningAds || []).length : 0;
        api('POST', '/api/jobs/' + b.dataset.id, { status: b.dataset.jst }).then(function (x) {
          after(x, (b.dataset.jst === 'open' ? 'Job open again' : b.dataset.jst === 'filled' ? 'Marked filled' : 'Job closed') + (ra && b.dataset.jst !== 'open' ? '; its ' + (ra === 1 ? 'job ad is' : ra + ' job ads are') + ' still running, pause below' : ''));
        });
      }); });
      // Pausing goes through each campaign's own pause (at once, Ads edit), one after another.
      box.querySelectorAll('[data-jpause]').forEach(function (b) { b.addEventListener('click', function () {
        var ra = byId(b.dataset.jpause).runningAds || [], ok = 0, errs = [];
        b.disabled = true; b.textContent = 'Pausing…';
        ra.reduce(function (pr, c) { return pr.then(function () { return api('POST', '/api/paid/' + c.id + '/pause', {}).then(function (x) { if (x.status === 200) ok++; else errs.push(c.name + ': ' + (x.data.error || 'didn’t pause')); }); }); }, Promise.resolve())
          .then(function () { jobsOpen = true; toast(errs.length ? 'Paused ' + ok + '; ' + errs.join('; ') : 'Paused ' + ok + ' job ad' + (ok === 1 ? '' : 's')); jobsCard(clientId, d); });
      }); });
      box.querySelectorAll('[data-jpost]').forEach(function (b) { b.addEventListener('click', function () { jobPost(byId(b.dataset.jpost), clientId, d); }); });
      box.querySelectorAll('[data-jad]').forEach(function (b) { b.addEventListener('click', function () { jobAd(byId(b.dataset.jad), clientId, d); }); });
    });
  }
  var postWordsOpen = false;
  function postWordsCard(clientId, d) {
    var box = $('pw'); if (!box) return;
    var w = d.avoid || [];
    if (!w.length && !d.edit) { box.innerHTML = ''; return; }
    box.innerHTML = '<details id="pw-d" class="card pw-card"' + (postWordsOpen ? ' open' : '') + '><summary class="card-h"><h3>Words to avoid in posts</h3>' + (w.length ? '<span class="pill">' + w.length + ' word' + (w.length === 1 ? '' : 's') + '</span>' : '<span class="small muted">None set</span>') + '</summary><div class="card-b">' +
      '<p class="small muted">Words or phrases this client’s posts must not use: a competitor’s name, a claim you can’t make, a word the client asked you to drop. The post editor flags them as you type, and a post that uses one can’t be posted, scheduled or sent for approval. Whole words only, any case.</p>' +
      '<div class="field"><label for="pw-w" class="small">Words to avoid, separated by commas</label><textarea id="pw-w" rows="2" maxlength="6000" placeholder="guaranteed, cheapest, Acme Staffing"' + (d.edit ? '' : ' disabled') + '>' + esc(w.join(', ')) + '</textarea></div>' +
      (d.edit ? '<button class="btn btn-s btn-p" id="pw-save">Save</button>' : '') + '</div></details>';
    $('pw-d').addEventListener('toggle', function () { postWordsOpen = this.open; });
    if ($('pw-save')) $('pw-save').addEventListener('click', function () {
      api('POST', '/api/clients/' + clientId + '/post-words', { words: $('pw-w').value }).then(function (x) {
        if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
        d.avoid = x.data.words; postWordsOpen = true; postWordsCard(clientId, d);
        toast(x.data.words.length ? 'Saved; posts are checked for ' + x.data.words.length + ' word' + (x.data.words.length === 1 ? '' : 's') : 'Saved; posts aren’t checked for words');
      });
    });
  }
  function loadQueue(clientId, canEdit) {
    api('GET', '/api/clients/' + clientId + '/posting-queue').then(function (r) {
      var box = $('pq'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], order = [1, 2, 3, 4, 5, 6, 0];
      var byDay = function (n) { return d.slots.filter(function (s) { return s.day === n; }).map(function (s) { return s.time; }); };
      var hour = function (h) { return (h % 12 || 12) + (h < 12 ? ' AM' : ' PM'); };
      var html = '<div class="card"><div class="card-h"><h3>Posting queue</h3>' + (canEdit && !queueEdit ? '<button class="btn btn-s" id="pq-edit">' + (d.slots.length ? 'Change times' : 'Set posting times') + '</button>' : '') + '</div><div class="card-b">';
      if (queueEdit) {
        var tz = d.slots.length ? d.tz : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
        html += '<form id="pq-f" novalidate><p class="small muted">Times each day when queued posts go out, like 09:30, 17:00. Leave a day empty for none.</p>' +
          order.map(function (n) { return '<div class="field"><label for="pq-' + n + '">' + DAYS[n] + '</label><input id="pq-' + n + '" placeholder="e.g. 09:30, 17:00" value="' + esc(byDay(n).join(', ')) + '"></div>'; }).join('') +
          '<div class="field"><label for="pq-tz">Time zone</label><input id="pq-tz" value="' + esc(tz) + '"></div>' +
          '<p class="err" id="pq-err"></p><div class="row"><button type="button" class="btn" id="pq-cancel">Cancel</button><button class="btn btn-p" type="submit">Save times</button></div></form>';
      } else if (!d.slots.length) {
        html += '<p class="small muted">Set the days and times this client posts, then use <b>Add to queue</b> on a draft to schedule it at the next free time.</p>';
      } else {
        html += '<p class="small">' + order.filter(function (n) { return byDay(n).length; }).map(function (n) { return '<b>' + DAYS[n].slice(0, 3) + '</b> ' + esc(byDay(n).join(', ')); }).join(' · ') + ' <span class="muted">(' + esc(d.tz) + ')</span></p>' +
          (d.next.length ? '<p class="small muted">Next free: ' + d.next.map(function (t) { return esc(when(t)); }).join(', ') + '</p>' : '<p class="small muted">Every time in the next 8 weeks is taken.</p>');
      }
      if (!queueEdit) html += d.best.length
        ? '<p class="small">Best times so far <span class="muted">(likes, comments and shares per post, ' + esc(d.tz) + ')</span>: ' + d.best.map(function (b) { return '<b>' + DAYS[b.day].slice(0, 3) + ' ' + hour(b.hour) + '</b> <span class="muted">' + b.avg + ' over ' + b.posts + ' posts</span>'; }).join(' · ') + '</p>'
        : '<p class="small muted">Best times to post show here once ' + (d.measured < 5 ? 'at least 5 posts have numbers (' + d.measured + ' so far).' : 'two posts share a day and hour.') + '</p>';
      box.innerHTML = html + '</div></div>';
      if ($('pq-edit')) $('pq-edit').addEventListener('click', function () { queueEdit = true; loadQueue(clientId, canEdit); });
      if ($('pq-cancel')) $('pq-cancel').addEventListener('click', function () { queueEdit = false; loadQueue(clientId, canEdit); });
      if ($('pq-f')) $('pq-f').addEventListener('submit', function (e) {
        e.preventDefault();
        var slots = [], bad = '';
        order.forEach(function (n) { $('pq-' + n).value.split(/[\s,;]+/).filter(Boolean).forEach(function (t) {
          var m = /^(\d{1,2}):(\d{2})\s*([ap]m)?$/i.exec(t) || /^(\d{1,2})()([ap]m)$/i.exec(t);
          if (!m) { bad = DAYS[n] + ': use times like 09:30 or 5:00pm'; return; }
          var h = +m[1], mi = m[2] || '00'; if (m[3]) h = h % 12 + (m[3].toLowerCase() === 'pm' ? 12 : 0);
          slots.push({ day: n, time: (h < 10 ? '0' : '') + h + ':' + mi });
        }); });
        if (bad) { $('pq-err').textContent = bad; return; }
        api('POST', '/api/clients/' + clientId + '/posting-queue', { tz: $('pq-tz').value.trim(), slots: slots }).then(function (x) {
          if (x.status !== 200) { $('pq-err').textContent = x.data.error || 'That didn’t work'; return; }
          queueEdit = false; toast('Posting times saved'); loadQueue(clientId, canEdit);
        });
      });
    });
  }
  // Days worth posting about: US holidays and observances, several tied to work and hiring. Fixed dates, or the nth
  // weekday of a month (n = -1 for the last); "after" is days after another rule (Thanksgiving + n).
  var POST_DAYS = [
    ['New Year’s Day', { m: 1, d: 1 }, 'New year, new job: share open roles and how to apply.'],
    ['Martin Luther King Jr. Day', { m: 1, wd: 1, n: 3 }, 'A day of service: share how the team gives back.'],
    ['Valentine’s Day', { m: 2, d: 14 }, 'Show some love for the people who keep things running: a team or client shout-out.'],
    ['Employee Appreciation Day', { m: 3, wd: 5, n: 1 }, 'Thank the workers placed with clients: a photo, a story, a name.'],
    ['International Women’s Day', { m: 3, d: 8 }, 'Celebrate women on the team or in the trades you staff.'],
    ['Earth Day', { m: 4, d: 22 }, 'Something green the business does, big or small.'],
    ['Mother’s Day', { m: 5, wd: 0, n: 2 }, 'Flexible shifts for working parents, if you have them.'],
    ['Memorial Day', { m: 5, wd: 1, n: -1 }, 'Honor those who served; share holiday hours.'],
    ['Juneteenth', { m: 6, d: 19 }, 'Recognize the day and what it means to the team.'],
    ['Father’s Day', { m: 6, wd: 0, n: 3 }, 'A shout-out to the dads on the team.'],
    ['Independence Day', { m: 7, d: 4 }, 'Holiday hours, and any shifts still open over the weekend.'],
    ['National Intern Day', { m: 7, wd: 4, n: -1 }, 'Interns, entry-level roles, first jobs.'],
    ['Labor Day', { m: 9, wd: 1, n: 1 }, 'Thank the workforce; share roles starting after the holiday.'],
    ['Manufacturing Day', { m: 10, wd: 5, n: 1 }, 'Behind the scenes on a plant or warehouse floor, and roles in manufacturing.'],
    ['World Mental Health Day', { m: 10, d: 10 }, 'How the business supports workers’ wellbeing.'],
    ['Halloween', { m: 10, d: 31 }, 'Team costumes or a light-hearted post.'],
    ['Veterans Day', { m: 11, d: 11 }, 'Thank veterans; invite them to apply.'],
    ['Thanksgiving', { m: 11, wd: 4, n: 4 }, 'Thank workers, clients and candidates; share holiday hours.'],
    ['Small Business Saturday', { m: 11, wd: 4, n: 4, after: 2 }, 'Thank the local businesses you work with.'],
    ['Giving Tuesday', { m: 11, wd: 4, n: 4, after: 5 }, 'A cause the team supports.'],
    ['Christmas', { m: 12, d: 25 }, 'Season’s greetings and holiday hours.'],
    ['New Year’s Eve', { m: 12, d: 31 }, 'Look back on the year: people placed, milestones, thanks.'],
  ];
  function postDayDate(rule, year) {
    if (rule.d) return new Date(year, rule.m - 1, rule.d);
    var dt;
    if (rule.n > 0) { dt = new Date(year, rule.m - 1, 1); dt.setDate(1 + (rule.wd - dt.getDay() + 7) % 7 + (rule.n - 1) * 7); }
    else { dt = new Date(year, rule.m, 0); dt.setDate(dt.getDate() - (dt.getDay() - rule.wd + 7) % 7); }
    if (rule.after) dt.setDate(dt.getDate() + rule.after);
    return dt;
  }
  /** Days from today through the next `days` days, soonest first. */
  function upcomingPostDays(from, days) {
    var start = new Date(from.getFullYear(), from.getMonth(), from.getDate()), end = new Date(start.getTime() + days * 864e5), out = [];
    [start.getFullYear(), start.getFullYear() + 1].forEach(function (y) {
      POST_DAYS.forEach(function (x) { var dt = postDayDate(x[1], y); if (dt >= start && dt <= end) out.push({ name: x[0], date: dt, idea: x[2] }); });
    });
    return out.sort(function (a, b) { return a.date - b.date; });
  }
  // Posts worth posting again: published 45 to 400 days ago, scored like the labels table (likes + 2× comments + 3× shares),
  // top 5 that scored at least the median of the posts in that window, leaving out any whose text was used again in the last 45 days.
  function worthReposting(posts, now) {
    var score = function (p) { return Object.keys(p.metrics || {}).reduce(function (n, k) { var x = p.metrics[k]; return n + (x.likes || 0) + 2 * (x.comments || 0) + 3 * (x.shares || 0); }, 0); };
    var pub = posts.filter(function (p) { var age = (now - Date.parse(p.published_at)) / 864e5; return p.published_at && (p.status === 'published' || p.status === 'partly_published') && age >= 45 && age <= 400; });
    var scores = pub.map(score).sort(function (a, b) { return a - b; }), median = scores.length ? scores[Math.floor((scores.length - 1) / 2)] : 0;
    var recent = {}; posts.forEach(function (p) { if (Date.parse(p.created_at || p.published_at || 0) > now - 45 * 864e5 && p.message) recent[p.message.trim().toLowerCase()] = 1; });
    return pub.filter(function (p) { return !(p.message && recent[p.message.trim().toLowerCase()]); })
      .map(function (p) { return { p: p, score: score(p) }; }).filter(function (x) { return x.score > 0 && x.score >= median; })
      .sort(function (a, b) { return b.score - a.score; }).slice(0, 5);
  }
  // Posting rhythm: posts published per week over the last 12 weeks (Monday to Sunday), with the average score per post,
  // so gaps and the link between how often and how well the client posts are easy to see.
  function postingWeeks(posts, now) {
    var d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (d.getDay() + 6) % 7);
    var weeks = [];
    for (var i = 11; i >= 0; i--) { var st = new Date(d); st.setDate(d.getDate() - 7 * i); weeks.push({ start: st, posts: 0, score: 0, scored: 0 }); }
    posts.forEach(function (p) {
      if (!p.published_at || (p.status !== 'published' && p.status !== 'partly_published')) return;
      var t = Date.parse(p.published_at);
      for (var j = weeks.length - 1; j >= 0; j--) if (t >= weeks[j].start.getTime()) {
        var end = new Date(weeks[j].start); end.setDate(end.getDate() + 7);
        if (t < end.getTime()) {
          weeks[j].posts++;
          var keys = Object.keys(p.metrics || {});
          if (keys.length) { weeks[j].scored++; weeks[j].score += keys.reduce(function (n, k) { var x = p.metrics[k]; return n + (x.likes || 0) + 2 * (x.comments || 0) + 3 * (x.shares || 0); }, 0); }
        }
        break;
      }
    });
    return weeks;
  }
  // Hashtags, last 90 days: for each hashtag used on 2+ published posts with numbers, the average score per post
  // (likes + 2× comments + 3× shares) beside the client's average, so tags that go with stronger posts stand out.
  function hashtagStats(posts, now) {
    var score = function (p) { var k = Object.keys(p.metrics || {}); return k.length ? k.reduce(function (n, x) { var m = p.metrics[x]; return n + (m.likes || 0) + 2 * (m.comments || 0) + 3 * (m.shares || 0); }, 0) : null; };
    var by = {}, all = 0, n = 0;
    posts.forEach(function (p) {
      if (!p.published_at || Date.parse(p.published_at) < now - 90 * 864e5 || (p.status !== 'published' && p.status !== 'partly_published')) return;
      var sc = score(p); if (sc == null) return;
      all += sc; n++;
      var seen = {};
      (String(p.message || '').match(/#[\p{L}\p{N}_]{2,60}/gu) || []).forEach(function (t) {
        var k = t.toLowerCase(); if (seen[k]) return; seen[k] = 1;
        var e = by[k] = by[k] || { tag: t, posts: 0, score: 0 }; e.posts++; e.score += sc;
      });
    });
    var avg = n ? all / n : 0;
    var rows = Object.keys(by).map(function (k) { var e = by[k]; return { tag: e.tag, posts: e.posts, avg: e.score / e.posts, lift: avg ? Math.round((e.score / e.posts / avg - 1) * 100) : null }; })
      .filter(function (e) { return e.posts >= 2; }).sort(function (a, b) { return b.avg - a.avg || b.posts - a.posts; }).slice(0, 15);
    return { avg: avg, posts: n, rows: rows };
  }
  function hashtagCard(d) {
    var h = hashtagStats(d.posts, Date.now()); if (!h.rows.length) return '';
    var r1 = function (x) { return Math.round(x * 10) / 10; };
    return '<div class="card"><div class="card-h"><h3>Hashtags, last 90 days</h3><span class="small muted">' + num(h.posts) + ' posts with numbers, ' + r1(h.avg) + ' per post on average</span></div><div class="tw"><table><thead><tr><th>Hashtag</th><th>Posts</th><th>Score per post</th><th>Against average</th></tr></thead><tbody>' +
      h.rows.map(function (e) { return '<tr><td>' + esc(e.tag) + '</td><td>' + e.posts + '</td><td>' + r1(e.avg) + '</td><td>' + (e.lift == null ? '—' : '<span class="pill ' + (e.lift >= 20 ? 'p-good' : e.lift <= -20 ? 'p-warn' : '') + '">' + (e.lift > 0 ? '+' : '') + e.lift + '%</span>') + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="small muted card-b">Score: likes + 2× comments + 3× shares, across networks. Hashtags used on at least 2 posts. A tag beside stronger posts isn’t proof it caused them; the topic and timing matter too.</p></div>';
  }
  // Post types, last 90 days: video, several images, one image, link, text only. Score per post for each against the
  // client's average, and the network where that type does best, so the team can lean on what works for this client.
  function postKind(p) { return p.video_id ? 'video' : (p.more_images || []).length ? 'images' : p.image_url ? 'image' : p.link_url ? 'link' : 'text'; }
  var KIND_NAME = { video: 'Video', images: 'Several images', image: 'One image', link: 'Link', text: 'Text only' };
  function postTypeStats(posts, now) {
    var sc = function (m) { return (m.likes || 0) + 2 * (m.comments || 0) + 3 * (m.shares || 0); };
    var by = {}, all = 0, n = 0;
    posts.forEach(function (p) {
      if (!p.published_at || Date.parse(p.published_at) < now - 90 * 864e5 || (p.status !== 'published' && p.status !== 'partly_published')) return;
      var keys = Object.keys(p.metrics || {}); if (!keys.length) return;
      var total = keys.reduce(function (t, k) { return t + sc(p.metrics[k]); }, 0), kind = postKind(p);
      all += total; n++;
      var e = by[kind] = by[kind] || { kind: kind, posts: 0, score: 0, nets: {} }; e.posts++; e.score += total;
      keys.forEach(function (k) { var x = e.nets[k] = e.nets[k] || { posts: 0, score: 0 }; x.posts++; x.score += sc(p.metrics[k]); });
    });
    var avg = n ? all / n : 0;
    var rows = Object.keys(by).map(function (k) {
      var e = by[k], best = null;
      Object.keys(e.nets).forEach(function (net) { var x = e.nets[net]; if (x.posts >= 2 && (!best || x.score / x.posts > best.avg)) best = { net: net, avg: x.score / x.posts }; });
      return { kind: k, posts: e.posts, avg: e.score / e.posts, lift: avg ? Math.round((e.score / e.posts / avg - 1) * 100) : null, best: best };
    }).sort(function (a, b) { return b.avg - a.avg; });
    return { avg: avg, posts: n, rows: rows };
  }
  function postTypeCard(d) {
    var h = postTypeStats(d.posts, Date.now()); if (h.rows.length < 2) return '';
    var r1 = function (x) { return Math.round(x * 10) / 10; };
    return '<div class="card"><div class="card-h"><h3>Post types, last 90 days</h3><span class="small muted">' + num(h.posts) + ' posts with numbers, ' + r1(h.avg) + ' per post on average</span></div><div class="tw"><table><thead><tr><th>Type</th><th>Posts</th><th>Score per post</th><th>Against average</th><th>Does best on</th></tr></thead><tbody>' +
      h.rows.map(function (e) { return '<tr><td>' + KIND_NAME[e.kind] + '</td><td>' + e.posts + '</td><td>' + r1(e.avg) + '</td><td>' + (e.lift == null ? '—' : '<span class="pill ' + (e.lift >= 20 ? 'p-good' : e.lift <= -20 ? 'p-warn' : '') + '">' + (e.lift > 0 ? '+' : '') + e.lift + '%</span>') + '</td><td class="small">' + (e.best ? esc(netName(e.best.net)) + ' (' + r1(e.best.avg) + ')' : '—') + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="small muted card-b">Score: likes + 2× comments + 3× shares, across networks. Does best on: the network with the highest score per post for that type, where it has at least 2 posts.</p></div>';
  }
  // Caption length, last 90 days: short (under 80 characters), medium (80–250), long (over 250), links and hashtags
  // left out of the count. Score per post for each against the client's average, so the team writes to what works.
  var LEN_NAME = { short: 'Short (under 80 characters)', medium: 'Medium (80–250)', long: 'Long (over 250)' };
  function captionLength(msg) { return String(msg || '').replace(/https?:\/\/\S+/g, '').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim().length; }
  function captionStats(posts, now) {
    var sc = function (m) { return (m.likes || 0) + 2 * (m.comments || 0) + 3 * (m.shares || 0); };
    var by = {}, all = 0, n = 0;
    posts.forEach(function (p) {
      if (!p.published_at || Date.parse(p.published_at) < now - 90 * 864e5 || (p.status !== 'published' && p.status !== 'partly_published')) return;
      var keys = Object.keys(p.metrics || {}); if (!keys.length) return;
      var total = keys.reduce(function (t, k) { return t + sc(p.metrics[k]); }, 0), len = captionLength(p.message);
      var b = len < 80 ? 'short' : len <= 250 ? 'medium' : 'long';
      all += total; n++;
      var e = by[b] = by[b] || { band: b, posts: 0, score: 0 }; e.posts++; e.score += total;
    });
    var avg = n ? all / n : 0;
    var rows = ['short', 'medium', 'long'].filter(function (b) { return by[b]; }).map(function (b) { var e = by[b]; return { band: b, posts: e.posts, avg: e.score / e.posts, lift: avg ? Math.round((e.score / e.posts / avg - 1) * 100) : null }; });
    return { avg: avg, posts: n, rows: rows };
  }
  function captionCard(d) {
    var h = captionStats(d.posts, Date.now()); if (h.rows.length < 2) return '';
    var r1 = function (x) { return Math.round(x * 10) / 10; };
    return '<div class="card"><div class="card-h"><h3>Caption length, last 90 days</h3><span class="small muted">' + num(h.posts) + ' posts with numbers, ' + r1(h.avg) + ' per post on average</span></div><div class="tw"><table><thead><tr><th>Length</th><th>Posts</th><th>Score per post</th><th>Against average</th></tr></thead><tbody>' +
      h.rows.map(function (e) { return '<tr><td>' + LEN_NAME[e.band] + '</td><td>' + e.posts + '</td><td>' + r1(e.avg) + '</td><td>' + (e.lift == null ? '—' : '<span class="pill ' + (e.lift >= 20 ? 'p-good' : e.lift <= -20 ? 'p-warn' : '') + '">' + (e.lift > 0 ? '+' : '') + e.lift + '%</span>') + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="small muted card-b">Score: likes + 2× comments + 3× shares, across networks. Links and hashtags aren’t counted in the length.</p></div>';
  }
  // Networks, last 90 days: per network, posts with numbers, likes, comments, shares and score per post against the
  // average across networks, so the team knows where this client's audience answers.
  function networkStats(posts, now) {
    var by = {}, all = 0, n = 0;
    posts.forEach(function (p) {
      if (!p.published_at || Date.parse(p.published_at) < now - 90 * 864e5 || (p.status !== 'published' && p.status !== 'partly_published')) return;
      Object.keys(p.metrics || {}).forEach(function (k) {
        var m = p.metrics[k], sc = (m.likes || 0) + 2 * (m.comments || 0) + 3 * (m.shares || 0);
        var e = by[k] = by[k] || { net: k, posts: 0, likes: 0, comments: 0, shares: 0, score: 0 };
        e.posts++; e.likes += m.likes || 0; e.comments += m.comments || 0; e.shares += m.shares || 0; e.score += sc; all += sc; n++;
      });
    });
    var avg = n ? all / n : 0;
    return { avg: avg, rows: Object.keys(by).map(function (k) { var e = by[k]; e.avg = e.score / e.posts; e.lift = avg ? Math.round((e.avg / avg - 1) * 100) : null; return e; }).sort(function (a, b) { return b.avg - a.avg; }) };
  }
  function networkCard(d) {
    var h = networkStats(d.posts, Date.now()); if (h.rows.length < 2) return '';
    var r1 = function (x) { return Math.round(x * 10) / 10; };
    return '<div class="card"><div class="card-h"><h3>Networks, last 90 days</h3><span class="small muted">' + r1(h.avg) + ' per post on average</span></div><div class="tw"><table><thead><tr><th>Network</th><th class="num">Posts</th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th><th class="num">Score per post</th><th>Against average</th></tr></thead><tbody>' +
      h.rows.map(function (e) { return '<tr><td>' + esc(netName(e.net)) + '</td><td class="num">' + num(e.posts) + '</td><td class="num">' + num(e.likes) + '</td><td class="num">' + num(e.comments) + '</td><td class="num">' + num(e.shares) + '</td><td class="num">' + r1(e.avg) + '</td><td>' +
        (e.lift == null ? '—' : '<span class="pill ' + (e.lift >= 20 ? 'p-good' : e.lift <= -20 ? 'p-warn' : '') + '">' + (e.lift > 0 ? '+' : '') + e.lift + '%</span>') + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="small muted card-b">Published posts with numbers read back, counted once per network they went to. Score: likes + 2× comments + 3× shares. Audiences differ in size, so compare a network with itself over time too.</p></div>';
  }
  function rhythmCard(d) {
    var w = postingWeeks(d.posts, Date.now()), total = w.reduce(function (n, x) { return n + x.posts; }, 0);
    if (!total) return '';
    var mx = Math.max.apply(null, w.map(function (x) { return x.posts; })), empty = w.filter(function (x) { return !x.posts; }).length;
    return '<div class="card"><div class="card-h"><h3>Posting rhythm, last 12 weeks</h3><span class="small muted">' + num(total) + ' posts, about ' + (Math.round(total / 12 * 10) / 10) + ' a week' + (empty ? '; ' + empty + (empty === 1 ? ' week' : ' weeks') + ' with none' : '') + '</span></div>' +
      '<div class="card-b"><div class="rhythm" role="img" aria-label="Posts per week, last 12 weeks: ' + w.map(function (x) { return x.posts; }).join(', ') + '">' + w.map(function (x) {
        var avg = x.scored ? Math.round(x.score / x.scored) : null, label = x.start.toLocaleDateString([], { month: 'short', day: 'numeric' });
        return '<div class="rh-col" title="Week of ' + esc(label) + ': ' + x.posts + (x.posts === 1 ? ' post' : ' posts') + (avg != null ? ', average score ' + avg : '') + '">' +
          '<span class="rh-n">' + (x.posts || '') + '</span><div class="rh-bar rh-h' + (x.posts ? Math.max(1, Math.round(x.posts / mx * 10)) : 0) + (x.posts ? '' : ' rh-none') + '"></div>' +
          '<span class="rh-avg">' + (avg != null ? avg : '') + '</span><span class="rh-w">' + esc(label) + '</span></div>';
      }).join('') + '</div><p class="small muted">Bars: posts published each week (weeks start Monday). Number under each bar: average score per post (likes + 2× comments + 3× shares), where numbers were read back.</p></div></div>';
  }
  var againOpen = false;
  function repostCard(d) {
    var list = worthReposting(d.posts, Date.now());
    if (!list.length) return '';
    return '<details class="card" id="pagain"' + (againOpen ? ' open' : '') + '><summary class="card-h"><h3>Worth posting again</h3><span class="small muted">' + list.length + ' of the best posts from 45 days to a year ago</span></summary><div class="tw"><table><thead><tr><th>Post</th><th>Posted</th><th>Score</th><th></th></tr></thead><tbody>' +
      list.map(function (x) {
        return '<tr><td><div class="post-txt">' + esc(x.p.message || '(image only)') + '</div><span class="small muted">' + esc(x.p.networks.map(netName).join(', ')) + '</span></td><td class="small">' + esc(when(x.p.published_at)) + '</td><td>' + num(x.score) + '</td><td>' +
          (d.edit ? '<button class="btn btn-s" data-ps="duplicate" data-id="' + x.p.id + '">Post again</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div><p class="small muted card-b">Score: likes + 2× comments + 3× shares. Post again copies it to a new draft to freshen up and schedule; any post you’ve reused in the last 45 days is left out.</p></details>';
  }
  // Gaps, next 14 days: days (viewer's time) with nothing scheduled, waiting approval or already published, shown for
  // clients that posted in the last 60 days, with Draft a post for that day at 10 AM. Weekends count; skip them if you like.
  function postingGaps(posts, now) {
    var day = function (t) { return localDay(t); }, covered = {}, active = false;
    posts.forEach(function (p) {
      var t = p.status === 'published' || p.status === 'partly_published' ? p.published_at : (p.status === 'scheduled' || p.status === 'waiting_approval' || p.status === 'publishing') ? p.scheduled_at : null;
      if (!t) return; covered[day(Date.parse(t))] = true;
      if (p.published_at && Date.parse(p.published_at) > now - 60 * 864e5) active = true;
    });
    if (!active) return [];
    var out = [], base = new Date(now);
    for (var i = 0; i < 14; i++) { var x = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i); if (!covered[day(x.getTime())]) out.push(x); }
    return out;
  }
  function gapsCard(d) {
    var g = postingGaps(d.posts, Date.now()); if (!g.length) return '';
    return '<div class="card"><div class="card-h"><h3>Nothing planned yet</h3><span class="small muted">' + g.length + ' of the next 14 days</span></div><div class="card-b"><div class="row">' +
      g.map(function (x, i) { var label = esc(x.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }));
        return d.edit ? '<button class="btn btn-s" data-pgap="' + i + '" title="Draft a post for this day">' + label + '</button>' : '<span class="pill">' + label + '</span>'; }).join('') +
      '</div><p class="small muted">Days with no post scheduled, waiting for approval or published' + (d.edit ? '; pick one to draft a post for 10 AM that day' : '') + '.</p></div></div>';
  }
  var daysOpen = false;
  function postDaysCard(d) {
    var list = upcomingPostDays(new Date(), 45);
    if (!list.length) return '';
    return '<details class="card" id="pdays"' + (daysOpen ? ' open' : '') + '><summary class="card-h"><h3>Days coming up</h3><span class="small muted">' + list.length + ' in the next 45 days</span></summary><div class="tw"><table><tbody>' +
      list.map(function (x, i) {
        var days = Math.round((x.date - new Date(new Date().toDateString())) / 864e5);
        return '<tr><td class="small">' + esc(x.date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })) + '<div class="muted">' + (days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : 'In ' + days + ' days') + '</div></td>' +
          '<td><b>' + esc(x.name) + '</b><div class="small muted">' + esc(x.idea) + '</div></td><td>' + (d.edit ? '<button class="btn btn-s" data-pday="' + i + '">Draft a post</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div><p class="small muted card-b">US holidays and observances. A draft opens set for 10 AM that day, with the idea as a starting point to rewrite.</p></details>';
  }
  // A published post's score: likes + 2× comments + 3× shares across networks (null before numbers are read back).
  function postScore(p) { var k = Object.keys(p.metrics || {}); if (!k.length) return null; return k.reduce(function (a, n) { var x = p.metrics[n]; return a + (x.likes || 0) + 2 * (x.comments || 0) + 3 * (x.shares || 0); }, 0); }
  // "Doing well": at least twice the client's average score over posts published in the last 90 days (5+ with numbers).
  function wellBar(posts) {
    var s = posts.filter(function (p) { return p.status === 'published' && p.published_at && Date.parse(p.published_at) > Date.now() - 90 * 864e5; }).map(postScore).filter(function (x) { return x !== null; });
    if (s.length < 5) return null;
    var avg = s.reduce(function (a, b) { return a + b; }, 0) / s.length;
    return avg > 0 ? { bar: 2 * avg, avg: avg } : null;
  }
  // Promote a published Facebook post as a Meta ad: opens the Meta campaign builder in Paid social with the post's text,
  // link, image and Page filled in, as an engagement campaign draft. Nothing is spent until it's launched there.
  function promotePost(p, clientId) {
    var cl = clients.find(function (x) { return x.id === clientId; }) || {}, https = function (u) { return /^https:\/\/\S+$/.test(u || '') ? u : ''; };
    var flat = (p.message || '').replace(/\s+/g, ' ').trim(), first = flat.length > 50 ? flat.slice(0, 50).replace(/\s+\S*$/, '') + '…' : flat;
    var job = /\b(hiring|hire|jobs?|apply|applicants?|positions?|careers?|openings?|now staffing|recruit\w*)\b/i.test(p.message || '');
    wiz = { clientId: clientId, step: 0, c: { name: 'Promote: ' + (first || 'post from ' + new Date(p.published_at).toLocaleDateString()), objective: 'engagement', special_category: job ? 'employment' : 'none', countries: 'US', cities: '', age_min: 18, age_max: 65, daily_budget: 10,
      start_date: '', end_date: '', page_id: p.page_id || '', headline: '', primary_text: (p.message || '').slice(0, 2000), link_url: https(p.link_url) || 'https://' + (cl.domain || ''), image_url: https(p.image_url), call_to_action: 'LEARN_MORE' } };
    route.sub = 'paid'; render(); window.scrollTo(0, 0);
    toast('The Meta campaign builder is filled in from the post' + (job ? ', marked as a job ad (Meta requires it)' : '') + '. Check the audience and budget, then save or launch.');
  }
  function postList(title, list, d, bulk) {
    if (!list.length) return '';
    var well = wellBar(d.allPosts || d.posts), promo = can('ads', 'edit');
    bulk = bulk && (d.edit || d.approve) && list.length > 1;
    return '<div class="card"><div class="card-h"><h3>' + esc(title) + '</h3>' + (bulk ? '<div class="row" id="pb-bar" role="group" aria-label="Selected posts"><span class="small muted" id="pb-n">Tick posts to act on several at once</span>' +
        (d.approve ? '<button class="btn btn-s btn-p" data-pb="approve" hidden>Approve</button>' : '') + (d.edit ? '<button class="btn btn-s" data-pb="submit" hidden>Schedule / send for approval</button><button class="btn btn-s" data-pb="queue" hidden>Add to queue</button>' +
        '<button class="btn btn-s" data-pb="labels" hidden>Add a label</button><button class="btn btn-s" data-pb="unschedule" hidden>Back to draft</button>' : '') + '</div>' : '') +
      '</div><div class="tw"><table><thead><tr>' + (bulk ? '<th><input type="checkbox" id="pb-all" aria-label="Select all"></th>' : '') + '<th>Post</th><th>Where</th><th>When</th><th>Status</th><th></th></tr></thead><tbody>' +
      list.map(function (p) {
        var st = POST_STATUS[p.status] || [p.status, ''], acts = '';
        if (d.edit && ['draft', 'failed', 'rejected'].indexOf(p.status) >= 0) acts += '<button class="btn btn-s" data-post="' + p.id + '">Edit</button><button class="btn btn-s btn-p" data-ps="submit" data-id="' + p.id + '">' + (p.scheduled_at && Date.parse(p.scheduled_at) > Date.now() ? 'Schedule' : 'Post now') + '</button>';
        if (d.edit) acts += '<button class="btn btn-s" data-ps="duplicate" data-id="' + p.id + '">Duplicate</button>' + (clients.length > 1 ? '<button class="btn btn-s" data-pcopy="' + p.id + '" title="Copy this post to other clients as drafts">Copy to clients</button>' : '') + '<button class="btn btn-s" data-pl="' + p.id + '">Labels</button>';
        if (d.edit && ['draft', 'failed', 'rejected'].indexOf(p.status) >= 0) acts += '<button class="btn btn-s" data-ps="queue" data-id="' + p.id + '">Add to queue</button>';
        var sc = p.status === 'published' ? postScore(p) : null;
        if (well && sc !== null && sc >= well.bar) acts = '<span class="pill p-good" title="Score ' + sc + ' vs this client’s average of ' + Math.round(well.avg * 10) / 10 + ' (likes + 2× comments + 3× shares, last 90 days)">Doing well</span>' + acts;
        if (promo && p.status === 'published' && !p.story && (p.networks || []).indexOf('facebook') >= 0) acts += '<button class="btn btn-s" data-promote="' + p.id + '" title="Turn this post into a Meta ad draft in Paid social">Promote as an ad</button>';
        if (d.edit && p.repeat_weeks) acts += '<button class="btn btn-s" data-ps="stop-repeat" data-id="' + p.id + '">Stop repeating</button>';
        if (d.edit && (p.status === 'scheduled' || p.status === 'waiting_approval')) acts += '<button class="btn btn-s" data-ps="unschedule" data-id="' + p.id + '">Back to draft</button>';
        if (d.approve && p.status === 'waiting_approval') acts += '<button class="btn btn-s btn-p" data-ps="approve" data-id="' + p.id + '">Approve</button><button class="btn btn-s" data-ps="reject" data-id="' + p.id + '">Reject</button>';
        var mt = Object.keys(p.metrics || {}).map(function (n) { var x = p.metrics[n], bits = [];
          if (x.likes != null) bits.push(num(x.likes) + ' like' + (x.likes === 1 ? '' : 's'));
          if (x.comments != null) bits.push(num(x.comments) + ' comment' + (x.comments === 1 ? '' : 's'));
          if (x.shares != null) bits.push(num(x.shares) + ' share' + (x.shares === 1 ? '' : 's'));
          if (x.views != null) bits.push(num(x.views) + ' views');
          return bits.length ? '<span class="muted">' + esc(netName(n)) + ': ' + bits.join(' \u00b7 ') + '</span>' : ''; }).filter(Boolean).join('<br>');
        var res = Object.keys(p.results || {}).map(function (n) { var x = p.results[n];
          return x.url ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(netName(n)) + '</a>' + (x.firstCommentError ? ' <span class="err small">first comment: ' + esc(x.firstCommentError) + '</span>' : '') : x.error ? '<span class="err small">' + esc(netName(n)) + ': ' + esc(x.error) + '</span>' : x.pending ? '<span class="small muted">' + esc(netName(n)) + ': processing</span>' : ''; }).join(' ');
        var labs = (p.labels || []).map(function (l) { return '<span class="pill">' + esc(l) + '</span>'; }).join(' ') +
          (p.repeat_weeks ? ' <span class="pill">Repeats every ' + (p.repeat_weeks === 1 ? 'week' : p.repeat_weeks + ' weeks') + ', ' + p.repeat_left + ' more</span>' : '') + (p.repeat_of ? ' <span class="pill">Repeat</span>' : '') + (p.notes ? ' <span class="pill">' + p.notes + (p.notes === 1 ? ' note' : ' notes') + '</span>' : '');
        return '<tr>' + (bulk ? '<td><input type="checkbox" data-pick="' + p.id + '" aria-label="Select post: ' + esc((p.message || 'image post').slice(0, 40)) + '"></td>' : '') + '<td><div class="post-txt">' + (p.story ? '<span class="pill">Story</span> ' : '') + (p.video_id ? '<span class="pill">Video</span> ' : '') + esc(p.message || (p.video_id ? '' : '(image only)')) + '</div>' + (p.review_note && p.status === 'draft' ? '<div class="small notice"><b>Client asked for changes:</b> ' + esc(p.review_note) + '</div>' : '') + (labs ? '<div class="small">' + labs + '</div>' : '') + (res ? '<div class="small">' + res + '</div>' : '') + (mt ? '<div class="small">' + mt + '</div>' : '') + '</td><td>' + esc(p.networks.map(netName).join(', ')) + '</td>' +
          '<td class="small">' + esc(p.scheduled_at || p.published_at ? when(postWhen(p)) : 'When sent') + '</td><td><span class="pill ' + st[1] + '">' + esc(st[0]) + '</span></td><td><div class="row">' + acts + '</div></td></tr>';
      }).join('') + '</tbody></table></div></div>';
  }
  var labelFilter = '';
  var scAll = false;
  // Saved replies (089): reusable answers per client; {name} becomes the commenter's first name.
  var savedOpen = false, filterOpen = false;
  function loadComments(clientId) {
    Promise.all([api('GET', '/api/clients/' + clientId + '/social-comments'), api('GET', '/api/clients/' + clientId + '/saved-replies')]).then(function (rs) {
      var r = rs[0], sv = rs[1].status === 200 ? rs[1].data : { items: [], edit: false };
      var box = $('sc'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, list = scAll ? d.items : d.items.filter(function (c) { return c.open; });
      var fill = function (body, author) { var first = String(author || '').trim().split(/\s+/)[0] || 'there'; return body.replace(/\{name\}/g, first); };
      var pick = function (c) { return sv.items.length ? '<select class="inline" data-svp="' + c.id + '" aria-label="Use a saved reply"><option value="">Saved reply…</option>' +
        sv.items.map(function (x, i) { return '<option value="' + i + '">' + esc(x.label) + '</option>'; }).join('') + '</select>' : ''; };
      var manage = '<details id="sv-d"' + (savedOpen ? ' open' : '') + '><summary class="small"><b>Saved replies</b> <span class="muted">' + (sv.items.length ? sv.items.length + ' for this client' : 'none yet') + '</span></summary>' +
        '<p class="small muted">Reusable answers to common questions. Pick one under a comment to fill the reply; <code>{name}</code> becomes the commenter’s first name. You can edit it before sending.</p>' +
        sv.items.map(function (x) { return '<div class="sv-item"><b class="small">' + esc(x.label) + '</b><div class="small">' + esc(x.body) + '</div>' + (sv.edit ? '<button class="btn btn-s" data-svr="' + x.id + '">Remove</button>' : '') + '</div>'; }).join('') +
        (sv.edit ? '<form id="sv-f" class="form-grid"><div class="field"><label for="sv-l">Name</label><input id="sv-l" maxlength="60" placeholder="How to apply"></div>' +
          '<div class="field full"><label for="sv-b">Reply</label><textarea id="sv-b" maxlength="1250" rows="3" placeholder="Hi {name}, you can apply at …"></textarea></div><div class="full"><button class="btn btn-s btn-p" type="submit">Save reply</button></div></form>' : '') + '</details>';
      var fl = d.filter || { enabled: false, words: [] };
      var blockHtml = '<details id="bw-d"' + (filterOpen ? ' open' : '') + '><summary class="small"><b>Hide comments with blocked words</b> ' + (fl.enabled ? '<span class="pill p-good">On</span> <span class="muted">' + fl.words.length + ' word' + (fl.words.length === 1 ? '' : 's') + '</span>' : '<span class="pill">Off</span>') + '</summary>' +
        '<p class="small muted">New Facebook and Instagram comments containing any of these words or phrases are hidden automatically (the commenter and their friends still see them). Whole words only, any case. Turning it on also checks the comments waiting for an answer.</p>' +
        '<label class="row small"><input type="checkbox" id="bw-on"' + (fl.enabled ? ' checked' : '') + (d.edit ? '' : ' disabled') + '> Hide comments with these words</label>' +
        '<div class="field"><label for="bw-w" class="small">Blocked words, separated by commas</label><textarea id="bw-w" rows="2" maxlength="6000" placeholder="crypto, giveaway winner, dm me"' + (d.edit ? '' : ' disabled') + '>' + esc(fl.words.join(', ')) + '</textarea></div>' +
        (d.edit ? '<button class="btn btn-s btn-p" id="bw-save">Save</button>' : '') + '</details>';
      if (!d.items.length && !sv.items.length && !sv.edit) { box.innerHTML = ''; return; }
      if (!d.items.length) { box.innerHTML = ''; return; }
      var st = d.stats, rt = function (m) { return m < 60 ? Math.max(1, Math.round(m)) + ' min' : m < 1440 ? Math.round(m / 60 * 10) / 10 + ' h' : Math.round(m / 1440 * 10) / 10 + ' days'; };
      var statsHtml = st && st.comments ? '<p class="small">Last 30 days: <b>' + num(st.comments) + '</b> comment' + (st.comments === 1 ? '' : 's') + ', <b>' + Math.round(st.answered / st.comments * 100) + '%</b> answered' +
        (st.medianMinutes != null ? ', median time to first reply <b>' + rt(st.medianMinutes) + '</b>' : '') + '.' +
        (st.byPerson.length ? ' <span class="muted">Replies: ' + st.byPerson.map(function (x) { return esc(x.by.split('@')[0]) + ' ' + num(x.replies); }).join(', ') + '.</span>' : '') + '</p>' : '';
      box.innerHTML = '<div class="card"><div class="card-h"><h3>Comments' + (d.open ? ' <span class="pill p-warn">' + d.open + ' to answer</span>' : '') + '</h3><button class="btn btn-s" id="sc-all">' + (scAll ? 'Show open only' : 'Show all') + '</button></div><div class="card-b">' + statsHtml +
        (list.length ? list.map(function (c) {
          return '<div class="sc-item"><div class="small muted">' + esc(netName(c.network)) + ' \u00b7 ' + esc(c.author || 'Someone') + (c.at ? ' \u00b7 ' + esc(when(c.at)) : '') + ' \u00b7 on ' +
            (c.postUrl ? '<a href="' + esc(c.postUrl) + '" target="_blank" rel="noopener">' + esc(c.post || 'a post') + '</a>' : esc(c.post || 'a post')) + '</div><div>' + esc(c.body) + '</div>' +
            c.replies.map(function (x) { return '<div class="small"><b>Reply</b> by ' + esc(x.by) + ' \u00b7 ' + esc(when(x.at)) + ': ' + esc(x.body) + '</div>'; }).join('') +
            (c.hiddenAt ? '<div class="small"><span class="pill">Hidden</span> <span class="muted">by ' + esc(c.hiddenBy === 'system:comment-filter' ? 'blocked words' : c.hiddenBy) + '</span>' + (d.reply ? ' <button class="btn btn-s" data-sch="unhide" data-id="' + c.id + '">Show again</button>' : '') + '</div>' : '') +
            (!c.hiddenAt && c.doneAt ? '<div class="small muted">Marked handled by ' + esc(c.doneBy) + (d.edit ? ' <button class="btn btn-s" data-scd="reopen" data-id="' + c.id + '">Reopen</button>' : '') + '</div>' : '') +
            (c.open && (d.reply || d.edit) ? '<div class="row">' + (d.reply ? '<input class="grow" id="scr-' + c.id + '" maxlength="1250" aria-label="Reply" placeholder="Reply as the page">' + pick(c) + '<button class="btn btn-s" data-sci="' + c.id + '" title="Three reply options from this client’s AI; you choose and edit before sending">Suggest replies</button><button class="btn btn-s btn-p" data-scr="' + c.id + '">Reply</button>' : '<span class="small muted">Replies need someone with Social approve access.</span>') +
              (d.edit ? '<button class="btn btn-s" data-scd="done" data-id="' + c.id + '">Mark handled</button>' : '') +
              (d.reply && c.network !== 'linkedin' ? '<button class="btn btn-s" data-sch="hide" data-id="' + c.id + '" title="Hidden from the public; the commenter and their friends still see it">Hide</button>' : '') + '</div>' : '') + '</div>';
        }).join('') : '<p class="muted small">No comments waiting for an answer.</p>') + manage + blockHtml + '</div></div>';
      $('sc-all').addEventListener('click', function () { scAll = !scAll; loadComments(clientId); });
      $('sv-d').addEventListener('toggle', function () { savedOpen = this.open; });
      $('bw-d').addEventListener('toggle', function () { filterOpen = this.open; });
      if ($('bw-save')) $('bw-save').addEventListener('click', function () {
        api('POST', '/api/clients/' + clientId + '/comment-filter', { enabled: $('bw-on').checked, words: $('bw-w').value }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error);
          toast(x.data.filter.enabled ? 'Saved' + (x.data.hidden ? '; ' + x.data.hidden + ' comment' + (x.data.hidden === 1 ? '' : 's') + ' hidden' : '') : 'Saved; nothing is hidden automatically'); filterOpen = true; loadComments(clientId);
        });
      });
      box.querySelectorAll('[data-sch]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true;
        api('POST', '/api/social-comments/' + b.dataset.id + '/' + b.dataset.sch, {}).then(function (x) { b.disabled = false; if (x.status !== 200) return toast(x.data.error || 'That didn\u2019t work'); toast(b.dataset.sch === 'hide' ? 'Hidden' : 'Shown again'); loadComments(clientId); });
      }); });
      box.querySelectorAll('[data-svp]').forEach(function (sel) { sel.addEventListener('change', function () {
        var x = sv.items[Number(sel.value)], c = d.items.find(function (y) { return y.id === sel.dataset.svp; }), inp = $('scr-' + sel.dataset.svp);
        if (x && inp) { inp.value = fill(x.body, c && c.author); inp.focus(); }
        sel.value = '';
      }); });
      box.querySelectorAll('[data-svr]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/saved-replies/' + b.dataset.svr + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error); toast('Removed'); loadComments(clientId); });
      }); });
      if ($('sv-f')) $('sv-f').addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/saved-replies', { label: $('sv-l').value, body: $('sv-b').value }).then(function (x) {
          if (x.status !== 200) return toast(x.data.error); toast('Saved'); savedOpen = true; loadComments(clientId);
        });
      });
      box.querySelectorAll('[data-sci]').forEach(function (b) { b.addEventListener('click', function () {
        var id = b.dataset.sci, item = b.closest('.sc-item'); b.disabled = true; b.textContent = 'Thinking…';
        api('POST', '/api/social-comments/' + id + '/reply-ideas', {}).then(function (x) {
          b.disabled = false; b.textContent = 'Suggest replies';
          if (x.status !== 200) return toast(x.data.error || 'That didn’t work');
          var old = item.querySelector('.sc-ideas'); if (old) old.remove();
          var div = document.createElement('div'); div.className = 'sc-ideas small';
          div.innerHTML = '<span class="muted">Pick one to edit, then Reply:</span>' + x.data.options.map(function (t, i) { return '<button class="btn btn-s sc-idea" data-i="' + i + '">' + esc(t) + '</button>'; }).join('');
          item.appendChild(div);
          div.querySelectorAll('.sc-idea').forEach(function (o) { o.addEventListener('click', function () { var inp = $('scr-' + id); inp.value = x.data.options[+o.dataset.i]; inp.focus(); }); });
        });
      }); });
      box.querySelectorAll('[data-scr]').forEach(function (b) { b.addEventListener('click', function () {
        var t = $('scr-' + b.dataset.scr).value; b.disabled = true;
        api('POST', '/api/social-comments/' + b.dataset.scr + '/reply', { text: t }).then(function (x) { b.disabled = false; if (x.status !== 200) return toast(x.data.error || 'That didn\u2019t work'); toast('Reply sent'); loadComments(clientId); });
      }); });
      box.querySelectorAll('[data-scd]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/social-comments/' + b.dataset.id + '/' + b.dataset.scd, {}).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn\u2019t work'); loadComments(clientId); });
      }); });
    });
  }
  var bulkOpen = null;
  var BULK_SAMPLE = 'date,time,networks,text,link,image\n2026-12-15,9:30 AM,facebook;linkedin,"We\u2019re hiring forklift operators in Columbus.",https://example.com/jobs,\n2026-12-16,12:00,google,"Open Saturday 9 to 1.",,';
  function renderBulk(d, clientId, result, csv) {
    var tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    var html = '<div class="card"><div class="card-h"><h3>Bulk schedule</h3><button class="btn btn-s" id="bk-close">Close</button></div><form id="bk" class="card-b" novalidate>' +
      '<p class="small muted">Paste or open a CSV with a header row: <b>date</b>, <b>time</b>, <b>text</b>, and optionally <b>networks</b> (facebook, instagram, x, linkedin, google; separate several with ;), <b>link</b>, <b>image</b> (https address), <b>page</b> (the Facebook Page name), <b>first comment</b> and <b>labels</b> (separate several with commas, in quotes). Times are in ' + esc(tz) + '. Up to 100 posts; each is scheduled like one made by hand' + (d.mode === 'approve_first' && !d.approve ? ' and sent for approval' : '') + '.</p>' +
      '<div class="field"><label for="bk-csv">CSV</label><textarea id="bk-csv" rows="8" placeholder="' + esc(BULK_SAMPLE) + '">' + esc(csv || '') + '</textarea></div>' +
      '<div class="row"><label class="btn btn-s" for="bk-file">Open a CSV file</label><input id="bk-file" type="file" accept=".csv,text/csv" hidden><button class="btn btn-p">Check</button>' +
      (result && !result.bad && !result.created ? '<button type="button" class="btn btn-p" id="bk-go">Schedule ' + result.ok + ' post' + (result.ok === 1 ? '' : 's') + '</button>' : '') + '</div><p class="err" id="bk-err"></p></form></div>';
    if (result) html += table(result.created ? 'Scheduled ' + result.scheduled + (result.waiting ? ', ' + result.waiting + ' waiting for approval' : '') : result.bad ? result.bad + ' of ' + (result.ok + result.bad) + ' rows need fixing; nothing was scheduled' : 'Ready: ' + result.ok + ' posts',
      ['Row', 'When', 'Where', 'Text', ''], result.rows.map(function (x) {
        return [String(x.line), x.at ? esc(when(x.at)) : '\u2014', esc(x.networks.map(netName).join(', ')), esc(x.text), x.error ? '<span class="err small">' + esc(x.error) + '</span>' : '<span class="pill p-good">OK</span>'];
      }));
    $('posts').innerHTML = html;
    $('bk-close').addEventListener('click', function () { bulkOpen = null; loadPosts(); });
    $('bk-file').addEventListener('change', function () {
      var f = this.files[0]; if (!f) return;
      if (f.size > 1e6) { $('bk-err').textContent = 'That file is over 1 MB'; return; }
      f.text().then(function (t) { $('bk-csv').value = t; });
    });
    var send = function (go) {
      var text = $('bk-csv').value; $('bk-err').textContent = '';
      return api('POST', '/api/clients/' + clientId + '/posts/bulk', { csv: text, tz: tz, go: go }).then(function (x) {
        if (x.status !== 200) { $('bk-err').textContent = x.data.error || 'That didn\u2019t work'; return; }
        renderBulk(d, clientId, x.data, go && x.data.created ? '' : text);
        if (go && x.data.created) toast('Scheduled ' + x.data.created + ' posts');
      });
    };
    $('bk').addEventListener('submit', function (e) { e.preventDefault(); send(false); });
    if ($('bk-go')) $('bk-go').addEventListener('click', function () { this.disabled = true; this.textContent = 'Scheduling\u2026'; send(true); });
  }
  function wirePosts(d, clientId) {
    root.querySelectorAll('[data-promote]').forEach(function (b) { b.addEventListener('click', function () {
      var p = (d.allPosts || d.posts).find(function (x) { return x.id === b.dataset.promote; }); if (p) promotePost(p, clientId);
    }); });
    if ($('ps-bulk')) $('ps-bulk').addEventListener('click', function () { bulkOpen = clientId; renderBulk(d, clientId); });
    var nav = function (n) { calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + n, 1); loadPosts(); };
    if ($('cal-prev')) $('cal-prev').addEventListener('click', function () { nav(-1); });
    if ($('cal-next')) $('cal-next').addEventListener('click', function () { nav(1); });
    var open = function (p) { composer = { clientId: clientId, p: p }; renderComposer(d); };
    if ($('ps-new')) $('ps-new').addEventListener('click', function () {
      open({ page_id: d.pages.length === 1 ? d.pages[0].id : '', networks: d.pages.length || (!d.xAccount && !d.linkedInPage && !d.gbpLocation) ? ['facebook'] : d.xAccount ? ['x'] : d.linkedInPage ? ['linkedin'] : ['google'], message: '', link_url: '', image_url: '', scheduled_at: '' });
    });
    if ($('pdays')) $('pdays').addEventListener('toggle', function () { daysOpen = this.open; });
    if ($('pagain')) $('pagain').addEventListener('toggle', function () { againOpen = this.open; });
    $('posts').querySelectorAll('[data-pgap]').forEach(function (b) { b.addEventListener('click', function () {
      var x = postingGaps(d.posts, Date.now())[+b.dataset.pgap]; if (!x) return;
      var at = new Date(x.getFullYear(), x.getMonth(), x.getDate(), 10);
      if (at < new Date()) at = new Date(Date.now() + 3600e3);
      open({ page_id: d.pages.length === 1 ? d.pages[0].id : '', networks: d.pages.length || (!d.xAccount && !d.linkedInPage && !d.gbpLocation) ? ['facebook'] : d.xAccount ? ['x'] : d.linkedInPage ? ['linkedin'] : ['google'],
        message: '', link_url: '', image_url: '', scheduled_at: at.toISOString() });
    }); });
    $('posts').querySelectorAll('[data-pday]').forEach(function (b) { b.addEventListener('click', function () {
      var x = upcomingPostDays(new Date(), 45)[+b.dataset.pday]; if (!x) return;
      var at = new Date(x.date.getFullYear(), x.date.getMonth(), x.date.getDate(), 10);
      if (at < new Date()) at = null;
      open({ page_id: d.pages.length === 1 ? d.pages[0].id : '', networks: d.pages.length || (!d.xAccount && !d.linkedInPage && !d.gbpLocation) ? ['facebook'] : d.xAccount ? ['x'] : d.linkedInPage ? ['linkedin'] : ['google'],
        message: x.name + ': ' + x.idea, link_url: '', image_url: '', scheduled_at: at ? at.toISOString() : '' });
    }); });
    $('posts').querySelectorAll('[data-post]').forEach(function (b) { b.addEventListener('click', function () {
      var p = d.posts.find(function (x) { return x.id === b.dataset.post; });
      if (p && d.edit && ['draft', 'failed', 'rejected'].indexOf(p.status) >= 0) open(Object.assign({}, p));
      else if (p) toast((POST_STATUS[p.status] || [p.status])[0] + ': ' + (p.message || 'image post').slice(0, 80));
    }); });
    $('posts').querySelectorAll('[data-lf]').forEach(function (b) { b.addEventListener('click', function () { labelFilter = b.dataset.lf; loadPosts(); }); });
    // Bulk actions: each ticked post that the action fits, one after another; the rest are skipped and counted.
    var BULK_FITS = { approve: ['waiting_approval'], submit: ['draft', 'failed', 'rejected'], queue: ['draft', 'failed', 'rejected'], unschedule: ['scheduled', 'waiting_approval'], labels: null };
    var picked = function () { return [].slice.call($('posts').querySelectorAll('[data-pick]:checked')).map(function (c) { return d.posts.find(function (x) { return x.id === c.dataset.pick; }); }).filter(Boolean); };
    var bulkBar = function () {
      var sel = picked(); if (!$('pb-n')) return;
      $('pb-n').textContent = sel.length ? sel.length + ' selected' : 'Tick posts to act on several at once';
      $('posts').querySelectorAll('[data-pb]').forEach(function (b) {
        var fits = BULK_FITS[b.dataset.pb], n = fits ? sel.filter(function (p) { return fits.indexOf(p.status) >= 0; }).length : sel.length;
        b.hidden = !n; b.textContent = b.textContent.replace(/ \(\d+\)$/, '') + (n && n < sel.length ? ' (' + n + ')' : '');
      });
    };
    $('posts').querySelectorAll('[data-pick]').forEach(function (c) { c.addEventListener('change', bulkBar); });
    if ($('pb-all')) $('pb-all').addEventListener('change', function () { var on = this.checked; $('posts').querySelectorAll('[data-pick]').forEach(function (c) { c.checked = on; }); bulkBar(); });
    $('posts').querySelectorAll('[data-pb]').forEach(function (b) { b.addEventListener('click', function () {
      var act = b.dataset.pb, fits = BULK_FITS[act], sel = picked(), todo = fits ? sel.filter(function (p) { return fits.indexOf(p.status) >= 0; }) : sel;
      if (!todo.length) return;
      var label = '';
      if (act === 'labels') { label = (prompt('Label to add to ' + todo.length + ' posts', '') || '').trim(); if (!label) return; }
      if (act === 'approve' && !confirm('Approve ' + todo.length + ' post' + (todo.length === 1 ? '' : 's') + '? Scheduled ones go out at their times; any whose time has passed are published now.')) return;
      $('posts').querySelectorAll('[data-pb]').forEach(function (x) { x.disabled = true; });
      var ok = 0, failed = [], i = 0;
      var next = function () {
        if (i >= todo.length) {
          toast((ok ? ok + ' done' : 'Nothing changed') + (failed.length ? '; ' + failed.length + ' didn’t work: ' + failed[0] : '') + (sel.length > todo.length ? '; ' + (sel.length - todo.length) + ' skipped (not in a state for that)' : ''));
          return loadPosts();
        }
        var p = todo[i++], body = act === 'labels' ? { labels: (p.labels || []).filter(function (l) { return l.toLowerCase() !== label.toLowerCase(); }).concat([label]) } : {};
        api('POST', '/api/posts/' + p.id + '/' + act, body).then(function (x) { if (x.status === 200) ok++; else failed.push((x.data && x.data.error) || 'error'); next(); });
      };
      next();
    }); });
    if ($('ig-d')) $('ig-d').addEventListener('toggle', function () { igOpen = this.open; });
    $('posts').querySelectorAll('[data-pcopy]').forEach(function (b) { b.addEventListener('click', function () {
      var id = b.dataset.pcopy, host = b.parentNode, open = host.querySelector('.pcopy-panel');
      if (open) { open.remove(); return; }
      var others = clients.filter(function (c) { return c.id !== clientId; });
      var panel = document.createElement('div'); panel.className = 'pcopy-panel small';
      panel.innerHTML = '<div class="muted">Copy as a draft to:</div>' + others.map(function (c) { return '<label><input type="checkbox" value="' + esc(c.id) + '"> ' + esc(c.name) + '</label>'; }).join('') +
        '<div class="muted">The Facebook Page and any video aren’t copied; pick them in each draft.</div><button class="btn btn-s btn-p">Copy</button>';
      host.appendChild(panel);
      panel.querySelector('button').addEventListener('click', function () {
        var ids = [].slice.call(panel.querySelectorAll('input:checked')).map(function (x) { return x.value; });
        if (!ids.length) return toast('Tick at least one client');
        this.disabled = true;
        api('POST', '/api/posts/' + id + '/copy-to', { clientIds: ids }).then(function (x) {
          if (x.status !== 200) { toast(x.data.error || 'That didn’t work'); panel.querySelector('button').disabled = false; return; }
          toast('Copied to ' + x.data.copied.length + (x.data.copied.length === 1 ? ' client' : ' clients') + ' as drafts' + (x.data.skipped.length ? '; ' + x.data.skipped.length + ' skipped (no Social edit access)' : '') + (x.data.videoLeftOut ? '; the video wasn’t copied' : ''));
          panel.remove();
        });
      });
    }); });
    $('posts').querySelectorAll('[data-pl]').forEach(function (b) { b.addEventListener('click', function () {
      var p = d.posts.find(function (x) { return x.id === b.dataset.pl; }); if (!p) return;
      var v = prompt('Labels for this post, separated by commas (up to 5; they stay in ' + BRAND + ')', (p.labels || []).join(', '));
      if (v === null) return;
      api('POST', '/api/posts/' + p.id + '/labels', { labels: v }).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); toast('Labels saved'); loadPosts(); });
    }); });
    $('posts').querySelectorAll('[data-ps]').forEach(function (b) { b.addEventListener('click', function () {
      var act = b.dataset.ps; b.disabled = true;
      api('POST', '/api/posts/' + b.dataset.id + '/' + act, {}).then(function (x) {
        if (act === 'duplicate' && x.status === 200) { toast('Copied to a new draft'); composer = { clientId: clientId, p: x.data.post }; return renderComposer(d); }
        var st = x.data.post ? x.data.post.status : '';
        toast(x.status !== 200 ? x.data.error : x.data.waiting ? 'Sent for approval' + (x.data.at ? ' (queued for ' + when(x.data.at) + ')' : '') : act === 'queue' ? 'Queued for ' + when(x.data.at) : act === 'reject' ? 'Rejected' : act === 'stop-repeat' ? 'It won’t repeat again' : act === 'unschedule' ? 'Back to drafts' :
          st === 'scheduled' ? 'Scheduled' : st === 'published' ? 'Published' : st === 'partly_published' ? 'Published on some networks; see the error' : 'Didn’t publish; see the error');
        loadPosts();
      });
    }); });
  }
  /** Threads' length: emoji count as their UTF-8 bytes. */
  function thLen(t) { var n = 0; Array.from(t).forEach(function (ch) { n += /\p{Extended_Pictographic}/u.test(ch) ? new TextEncoder().encode(ch).length : 1; }); return n; }
  /** Bluesky's length: graphemes. */
  function bsLen(t) { return window.Intl && Intl.Segmenter ? Array.from(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(t)).length : Array.from(t).length; }
  function netName(n) { return { facebook: 'Facebook', instagram: 'Instagram', x: 'X', linkedin: 'LinkedIn', google: 'Google Business Profile', tiktok: 'TikTok', youtube: 'YouTube', threads: 'Threads', bluesky: 'Bluesky', pinterest: 'Pinterest' }[n] || n; }
  // Saved snippets in the composer: insert at the cursor, save the selected text (or all of it), remove.
  function loadSnippets(clientId, after) {
    api('GET', '/api/clients/' + clientId + '/snippets').then(function (r) {
      var box = $('pc-snips'); if (!box || r.status !== 200) return;
      var list = r.data.snippets;
      box.innerHTML = '<span class="small muted">Snippets:</span>' + list.map(function (s) {
        return '<span class="snip"><button type="button" class="btn btn-s" data-snip="' + s.id + '" title="' + esc(s.body.slice(0, 200)) + '">+ ' + esc(s.name) + '</button>' +
          '<button type="button" class="btn btn-s" data-snipx="' + s.id + '" aria-label="Remove snippet ' + esc(s.name) + '">×</button></span>'; }).join('') +
        '<button type="button" class="btn btn-s" id="pc-snip-save">Save text as snippet</button>';
      box.querySelectorAll('[data-snip]').forEach(function (b) { b.addEventListener('click', function () {
        var s = list.find(function (x) { return x.id === b.dataset.snip; }), ta = $('pc-msg'), a = ta.selectionStart, z = ta.selectionEnd, v = ta.value;
        var pre = v.slice(0, a), ins = (pre && !/\s$/.test(pre) ? '\n\n' : '') + s.body;
        ta.value = (pre + ins + v.slice(z)).slice(0, 2200); ta.focus(); ta.selectionStart = ta.selectionEnd = Math.min(pre.length + ins.length, ta.value.length); if (after) after();
      }); });
      box.querySelectorAll('[data-snipx]').forEach(function (b) { b.addEventListener('click', function () {
        if (!confirm('Remove this snippet for everyone on this client?')) return;
        api('POST', '/api/snippets/' + b.dataset.snipx + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); loadSnippets(clientId, after); });
      }); });
      $('pc-snip-save').addEventListener('click', function () {
        var ta = $('pc-msg'), text = (ta.value.slice(ta.selectionStart, ta.selectionEnd) || ta.value).trim();
        if (!text) return toast('Write or select the text to save first');
        var name = prompt('Name this snippet (for example: Hashtags, Sign-off)'); if (!name || !name.trim()) return;
        api('POST', '/api/clients/' + clientId + '/snippets', { name: name.trim(), body: text }).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); toast('Snippet saved'); loadSnippets(clientId, after); });
      });
    });
  }
  // How the post will look on each chosen network (text as sent, link handling, limits).
  function previewPost(d) {
    var box = $('pc-prev'); if (!box) return;
    var msg = $('pc-msg').value.trim(), link = $('pc-link').value.trim(), img = $('pc-img').value.trim(), fc = $('pc-fc') ? $('pc-fc').value.trim() : '', vid = composer && composer.p.video_id;
    var nImg = img ? 1 + ((composer && composer.p.more_images) || []).length : 0;
    var withLink = link && msg.indexOf(link) < 0 ? (msg ? msg + '\n\n' : '') + link : msg;
    var nets = [['pc-fb', 'facebook'], ['pc-ig', 'instagram'], ['pc-x', 'x'], ['pc-li', 'linkedin'], ['pc-gb', 'google'], ['pc-tt', 'tiktok'], ['pc-yt', 'youtube'], ['pc-th', 'threads'], ['pc-bs', 'bluesky'], ['pc-pi', 'pinterest']].filter(function (n) { return $(n[0]).checked; }).map(function (n) { return n[1]; });
    if (!nets.length || (!msg && !img && !vid)) { box.innerHTML = ''; return; }
    var lt = d.linkTracking && d.linkTracking.enabled ? d.linkTracking : null;
    box.innerHTML = '<h4 class="small">Preview</h4><div class="prev-grid">' + nets.map(function (n) {
      var tagged = lt && link ? tagLink(link, n, lt.campaign) : link, tag = function (t) { return tagged !== link ? t.split(link).join(tagged) : t; };
      var text = tag(n === 'facebook' && !img ? msg : withLink), notes = [];
      if (vid) { if (n === 'facebook') text = withLink; notes.push(n === 'facebook' ? 'Page video; the link is in the text.' : n === 'instagram' ? 'Posted as a Reel (also shown in the feed).' : n === 'x' ? 'Video up to 2 min 20 s.' : n === 'linkedin' ? 'Video from 3 s to 30 min.' : 'Video posts can’t go here (untick it).'); }
      else if (n === 'facebook') notes.push(nImg > 1 ? nImg + ' photos in one post; the link is in the text.' : img ? 'Photo post; the link is in the text.' : link ? 'The link shows as a preview card under the text.' : '');
      if (nImg > 1 && !vid) {
        if (n === 'instagram' || n === 'threads') notes.push('A carousel of ' + nImg + ' images.');
        if (n === 'linkedin') notes.push(nImg + ' images in one post.');
        if ((n === 'x' || n === 'bluesky') && nImg > 4) notes.push('Takes up to 4 images (too many images).');
        if (n === 'google' || n === 'pinterest') notes.push('Takes one image; can’t go here with ' + nImg + '.');
      }
      if (n === 'instagram') { notes.push('Links in captions aren’t clickable on Instagram.'); if (!img && !vid) notes.push('Needs an image or a video.'); }
      if (n === 'pinterest') { var pl = Array.from(msg).length; notes.push(vid ? 'Video Pins aren’t supported here yet; can’t go here.' : !img ? 'Needs an image.' : 'Pin title: ' + ((msg.split('\n').map(function (x) { return x.trim(); }).filter(Boolean)[0] || '(none)').slice(0, 100)) + '. ' + pl + ' / ' + d.pinterestLimit + ' characters' + (pl > d.pinterestLimit ? ' (too long)' : '') + (link ? '. The link opens from the Pin.' : '.')); }
      if (n === 'bluesky') { var bl = bsLen(text); notes.push(vid ? 'Bluesky video isn’t supported here yet; can’t go here.' : bl + ' / ' + d.blueskyLimit + ' characters' + (bl > d.blueskyLimit ? ' (too long)' : '') + '. Links and hashtags become clickable.'); }
      if (n === 'threads') { var tl = thLen(text); notes.push(tl + ' / ' + d.threadsLimit + ' characters' + (tl > d.threadsLimit ? ' (too long)' : '') + '. The first link shows as a card.'); }
      if (n === 'x') { var c = Array.from(text.replace(/https?:\/\/\S+/g, '#'.repeat(23))).length; notes.push(c + ' / ' + d.xLimit + ' characters' + (c > d.xLimit ? ' (too long)' : '')); }
      if (n === 'youtube') { var ytT = (($('pc-yt-title') && $('pc-yt-title').value.trim()) || msg.split('\n')[0] || '').replace(/[<>]/g, ''); notes.push(vid ? 'Title: ' + (ytT ? ytT.slice(0, 100) + (ytT.length > 100 ? '… (cut at 100)' : '') : '(none yet)') + '. The text is the description. Vertical or square videos up to 3 minutes become Shorts.' : 'Needs a video (YouTube posts here are videos only).'); if (!ytT) notes.push('Needs a title.'); }
      if (n === 'tiktok') { notes.push(vid ? 'Video caption; TikTok can take a few minutes to process it after posting.' : 'Needs a video (TikTok posts here are videos only).'); if (withLink.length > d.tiktokLimit) notes.push('Over ' + num(d.tiktokLimit) + ' characters (too long).'); if (link) notes.push('Links in TikTok captions aren’t clickable.'); }
      if (n === 'google') { text = tag(msg); if (msg.length > d.gbpLimit) notes.push('Over ' + num(d.gbpLimit) + ' characters (too long).'); if (link) notes.push('The link becomes a Learn more button.'); }
      if (tagged !== link) notes.push('Link tagged for tracking' + (n === 'facebook' && !img ? ': ' + tagged : '') + '.');
      if (fc && (n === 'facebook' || n === 'instagram' || n === 'linkedin')) notes.push('First comment: ' + fc.slice(0, 80) + (fc.length > 80 ? '…' : ''));
      var bad = /too long|Needs an image|Needs a video|Needs a title|can’t go here|too many images/.test(notes.join(' '));
      return '<div class="prev' + (bad ? ' prev-bad' : '') + '"><b class="small">' + esc(netName(n)) + '</b>' + (img ? '<span class="small muted">' + (nImg > 1 ? '[' + nImg + ' images]' : '[image]') + '</span>' : vid ? '<span class="small muted">[video]</span>' : '') +
        '<div class="post-txt small">' + esc(text.length > 600 ? text.slice(0, 600) + '…' : text) + '</div>' +
        (n === 'google' && link ? '<span class="pill">Learn more</span>' : '') + notes.filter(Boolean).map(function (t) { return '<div class="small muted">' + esc(t) + '</div>'; }).join('') + '</div>';
    }).join('') + '</div>';
  }
  // AI help in the post editor: write options from a brief, or rewrite the text. The person picks an option.
  function wireAssist(clientId, after) {
    var box = $('pc-ai'); if (!box) return;
    var nets = function () { return [['pc-fb', 'facebook'], ['pc-ig', 'instagram'], ['pc-x', 'x'], ['pc-li', 'linkedin'], ['pc-gb', 'google'], ['pc-tt', 'tiktok'], ['pc-yt', 'youtube'], ['pc-th', 'threads'], ['pc-bs', 'bluesky'], ['pc-pi', 'pinterest']].filter(function (n) { return $(n[0]).checked; }).map(function (n) { return n[1]; }); };
    var run = function (mode, brief) {
      var out = $('pc-ai-out'); out.innerHTML = '<p class="small muted">Asking the AI…</p>';
      api('POST', '/api/clients/' + clientId + '/studio/assist', { mode: mode, text: $('pc-msg').value, brief: brief || '', networks: nets() }).then(function (r) {
        if (r.status !== 200) { out.innerHTML = '<p class="err small">' + esc(r.data.error || 'That didn’t work') + '</p>'; return; }
        out.innerHTML = r.data.options.map(function (t, i) {
          return '<div class="ai-opt"><div class="post-txt small">' + esc(t) + '</div><div class="row">' + (mode === 'hashtags'
            ? '<button type="button" class="btn btn-s" data-aiadd="' + i + '">Add to text</button><button type="button" class="btn btn-s" data-aifc="' + i + '">Use as first comment</button>'
            : '<button type="button" class="btn btn-s btn-p" data-aiuse="' + i + '">Use this</button>') + '</div></div>'; }).join('') +
          '<p class="small muted">' + (r.data.own ? 'The client’s own AI' : 'The agency’s Claude key') + ' wrote these. Check facts and fill in any [placeholders] before posting.</p>';
        var pick = function (attr, fn) { out.querySelectorAll('[' + attr + ']').forEach(function (b) { b.addEventListener('click', function () { fn(r.data.options[+b.getAttribute(attr)]); out.innerHTML = ''; if (after) after(); }); }); };
        pick('data-aiuse', function (t) { $('pc-msg').value = t; });
        pick('data-aiadd', function (t) { var v = $('pc-msg').value.replace(/\s+$/, ''); $('pc-msg').value = (v ? v + '\n\n' : '') + t; });
        pick('data-aifc', function (t) { $('pc-fc').value = t; });
      });
    };
    $('pc-ai-write').addEventListener('click', function () {
      var brief = prompt('What should the post be about? (a sentence or two)', ''); if (brief && brief.trim()) run('write', brief.trim());
    });
    box.querySelectorAll('[data-aimode]').forEach(function (b) { b.addEventListener('click', function () {
      if (!$('pc-msg').value.trim()) return toast('Write some text first, or use Write with AI');
      run(b.dataset.aimode);
    }); });
  }
  // Team notes: an internal thread on a post (never published or shown to the client); @name emails a teammate.
  function loadNotes(postId, fresh, clear) {
    (fresh ? Promise.resolve(fresh) : api('GET', '/api/posts/' + postId + '/notes')).then(function (r) {
      var box = $('pc-notes'); if (!box || !composer || !composer.p || composer.p.id !== postId) return;
      if (r.status !== 200) { box.innerHTML = '<p class="err">' + esc(r.data.error) + '</p>'; return; }
      var d = r.data, draft = $('pn-body') ? $('pn-body').value : '';
      var mark = function (t) { return esc(t).replace(/(^|[^\w@.])@([A-Za-z0-9._-]{2,64})/g, '$1<b>@$2</b>'); };
      box.innerHTML = '<h4>Team notes</h4><p class="small muted">Only your team sees these; they’re never posted or shown on approval links. Type @ and a name to email someone' +
        (d.team.length ? ' (' + d.team.slice(0, 8).map(function (x) { return '@' + esc(x.handle); }).join(', ') + (d.team.length > 8 ? ', …' : '') + ')' : '') + '.</p>' +
        (d.notes.length ? '<ul class="notes">' + d.notes.map(function (n) {
          return '<li><div class="small"><b>' + esc(n.authorName || n.author) + '</b> <span class="muted">' + esc(when(n.createdAt)) + '</span>' +
            (n.mine && !n.removed ? ' <button class="btn btn-s" data-pnr="' + n.id + '">Remove</button>' : '') + '</div>' +
            (n.removed ? '<div class="small muted">Note removed</div>' : '<div class="note-b">' + mark(n.body) + '</div>') + '</li>'; }).join('') + '</ul>' : '<p class="small muted">No notes yet.</p>') +
        '<div class="field"><label for="pn-body">Add a note</label><textarea id="pn-body" rows="2" maxlength="2000" placeholder="Add a note for the team"></textarea></div>' +
        '<div class="row"><button type="button" class="btn btn-s" id="pn-add">Add note</button></div>';
      $('pn-body').value = clear ? '' : draft;
      $('pn-add').addEventListener('click', function () {
        var b = this, body = $('pn-body').value; if (!body.trim()) return toast('Write a note first');
        b.disabled = true;
        api('POST', '/api/posts/' + postId + '/notes', { body: body }).then(function (x) {
          b.disabled = false; if (x.status !== 200) return toast(x.data.error);
          var last = x.data.notes[x.data.notes.length - 1];
          toast(last && last.mentions.length ? 'Note added; ' + last.mentions.length + (last.mentions.length === 1 ? ' person' : ' people') + ' emailed' : 'Note added');
          loadNotes(postId, x, true);
        });
      });
      box.querySelectorAll('[data-pnr]').forEach(function (b) {
        b.addEventListener('click', function () {
          api('POST', '/api/post-notes/' + b.dataset.pnr + '/remove', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error); loadNotes(postId, x); });
        });
      });
    });
  }
  function renderComposer(d) {
    var p = composer.p, has = function (n) { return p.networks.indexOf(n) >= 0; };
    $('posts').innerHTML = '<div class="card"><div class="card-h"><h3>' + (p.id ? 'Edit post' : 'New post') + '</h3><button class="btn btn-s" id="pc-close">Close</button></div>' +
      '<form id="pc" class="card-b" novalidate>' +
      (d.pages.length ? '<div class="field"><label for="pc-page">Post as</label><select id="pc-page"><option value="">Choose a Page</option>' + d.pages.map(function (x) {
        return '<option value="' + esc(x.id) + '"' + (x.id === p.page_id ? ' selected' : '') + '>' + esc(x.label) + '</option>'; }).join('') + '</select></div>'
        : d.xAccount || d.linkedInPage || d.gbpLocation ? '' : '<p class="err">Connect the client’s Meta, X, LinkedIn or Google account in Connected accounts first.</p>') +
      '<fieldset class="field nets"><legend class="small"><b>Where</b></legend><label class="row small"><input type="checkbox" id="pc-fb"' + (has('facebook') ? ' checked' : '') + '> Facebook Page</label>' +
      '<label class="row small"><input type="checkbox" id="pc-ig"' + (has('instagram') ? ' checked' : '') + '> Instagram (needs an image)</label>' +
      '<label class="row small"><input type="checkbox" id="pc-pi"' + (has('pinterest') ? ' checked' : '') + (d.pinterestBoard ? '' : ' disabled') + '> Pinterest' + (d.pinterestBoard ? ' ' + esc(d.pinterestBoard) + ' (needs an image)' : d.pinterestConnected ? ' (choose the board in Connected accounts)' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-bs"' + (has('bluesky') ? ' checked' : '') + (d.blueskyAccount ? '' : ' disabled') + '> Bluesky' + (d.blueskyAccount ? ' ' + esc(d.blueskyAccount) + ' (up to ' + d.blueskyLimit + ' characters; upload images in ' + BRAND + ')' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-th"' + (has('threads') ? ' checked' : '') + (d.threadsAccount ? '' : ' disabled') + '> Threads' + (d.threadsAccount ? ' ' + esc(d.threadsAccount) + ' (up to ' + d.threadsLimit + ' characters)' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-x"' + (has('x') ? ' checked' : '') + (d.xAccount ? '' : ' disabled') + '> X' + (d.xAccount ? ' ' + esc(d.xAccount) + ' (up to ' + d.xLimit + ' characters; upload images in ' + BRAND + ')' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-li"' + (has('linkedin') ? ' checked' : '') + (d.linkedInPage ? '' : ' disabled') + '> LinkedIn' + (d.linkedInPage ? ' ' + esc(d.linkedInPage) + ' (upload images in ' + BRAND + ')' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-gb"' + (has('google') ? ' checked' : '') + (d.gbpLocation ? '' : ' disabled') + '> Google Business Profile' + (d.gbpLocation ? ' ' + esc(d.gbpLocation) + ' (up to ' + num(d.gbpLimit) + ' characters; the link becomes a Learn more button)' : ' (choose the location in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-tt"' + (has('tiktok') ? ' checked' : '') + (d.tiktokAccount ? '' : ' disabled') + '> TikTok' + (d.tiktokAccount ? ' ' + esc(d.tiktokAccount) + ' (videos only)' : ' (connect it in Connected accounts)') + '</label>' +
      '<label class="row small"><input type="checkbox" id="pc-yt"' + (has('youtube') ? ' checked' : '') + (d.youtubeChannel ? '' : ' disabled') + '> YouTube' + (d.youtubeChannel ? ' ' + esc(d.youtubeChannel) + ' (videos only)' : ' (reconnect Google and choose the channel in Connected accounts)') + '</label></fieldset>' +
      '<div class="field"><label class="row small"><input type="checkbox" id="pc-story"' + (p.story ? ' checked' : '') + '> Post as a Story on Facebook and Instagram</label>' +
        '<p class="small muted" id="pc-story-note"' + (p.story ? '' : ' hidden') + '>A Story is one image or one video up to 60 seconds, shown for 24 hours. Stories have no caption: the text, link and first comment aren’t posted, so put any words in the image. Other networks are turned off.</p></div>' +
      '<div id="pc-tt-box" class="field"></div>' +
      '<div id="pc-yt-box" class="field"' + (has('youtube') ? '' : ' hidden') + '><fieldset class="nets"><legend class="small"><b>YouTube</b></legend>' +
        '<label class="small" for="pc-yt-title">Title</label><input id="pc-yt-title" maxlength="100" placeholder="Leave empty to use the first line of the text" value="' + esc(p.youtube_title || '') + '">' +
        '<label class="small" for="pc-yt-priv">Who can see it</label><select id="pc-yt-priv"><option value="">Choose…</option>' + [['public', 'Everyone (public)'], ['unlisted', 'Anyone with the link (unlisted)'], ['private', 'Only the channel (private)']].map(function (o) { return '<option value="' + o[0] + '"' + (p.youtube_privacy === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        '<p class="small" style="margin-bottom:0">Is it made for kids? (YouTube requires an answer)</p><label class="row small"><input type="radio" name="pc-yt-kids" id="pc-yt-kids-n"' + (p.youtube_kids === false ? ' checked' : '') + '> No, it’s not made for kids</label><label class="row small"><input type="radio" name="pc-yt-kids" id="pc-yt-kids-y"' + (p.youtube_kids === true ? ' checked' : '') + '> Yes, it’s made for kids</label>' +
        '<label class="row small"><input type="checkbox" id="pc-yt-ai"' + (p.youtube_synthetic ? ' checked' : '') + '> It has realistic altered or AI-made content (YouTube labels it)</label></fieldset></div>' +
      '<div class="field"><label for="pc-msg">Text</label><textarea id="pc-msg" rows="5" maxlength="2200">' + esc(p.message) + '</textarea><span class="small muted" id="pc-count"></span><p class="err small" id="pc-avoid" role="status"></p><div class="row snips" id="pc-snips"></div><div id="pc-ai" class="pc-ai"><div class="row"><button type="button" class="btn btn-s" id="pc-ai-write"><span class="ask-spark" aria-hidden="true">\u2726</span> Write with AI</button><span class="small muted">Rewrite:</span><button type="button" class="btn btn-s" data-aimode="shorter">Shorter</button><button type="button" class="btn btn-s" data-aimode="friendlier">Friendlier</button><button type="button" class="btn btn-s" data-aimode="professional">More professional</button><button type="button" class="btn btn-s" data-aimode="fix">Fix spelling</button><button type="button" class="btn btn-s" data-aimode="hashtags">Hashtags</button></div><div id="pc-ai-out"></div></div></div>' +
      '<details class="field" id="pc-nt"' + (p.network_texts && Object.keys(p.network_texts).length ? ' open' : '') + '><summary class="small"><b>Different text per network (optional)</b></summary><p class="small muted">Leave a box empty to use the text above there. Handy for a short version on X or a longer one on LinkedIn.</p><div id="pc-nt-box"></div><button type="button" class="btn btn-s" id="pc-nt-ai">Adapt for each network with AI</button></details>' +
      '<div class="field"><label for="pc-fc">First comment (optional)</label><textarea id="pc-fc" rows="2" maxlength="2200" placeholder="Hashtags, a link or a call to action">' + esc(p.first_comment) + '</textarea><span class="small muted">Posted as the first comment right after the post goes out on Facebook, Instagram and LinkedIn.</span></div>' +
      '<div class="field"><label for="pc-lab">Labels (optional)</label><input id="pc-lab" placeholder="e.g. Hiring, Open house" value="' + esc(Array.isArray(p.labels) ? p.labels.join(', ') : p.labels || '') + '"><span class="small muted">Up to 5, separated by commas. For filtering and numbers per label; they aren’t posted.</span><div id="pc-mix" class="row snips"></div></div>' +
      '<div class="field"><label for="pc-rep">Repeat (optional)</label><div class="row"><select id="pc-rep">' + [[0, 'Don’t repeat'], [1, 'Every week'], [2, 'Every 2 weeks'], [4, 'Every 4 weeks'], [8, 'Every 8 weeks'], [12, 'Every 12 weeks']].map(function (o) {
        return '<option value="' + o[0] + '"' + (Number(p.repeat_weeks || 0) === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        '<input id="pc-rep-n" type="number" min="1" max="52" value="' + esc(p.repeat_left || 3) + '" aria-label="How many more times"><span class="small muted">more times</span></div>' +
        '<span class="small muted">For evergreen posts like job openings: after it goes out, the same post is scheduled again. X may refuse a post identical to a recent one.</span></div>' +
      '<div class="field"><label for="pc-link">Link (optional)</label><input id="pc-link" type="url" placeholder="https://" value="' + esc(p.link_url) + '"></div>' +
      '<div class="field"><label for="pc-img">Image</label><div class="row"><input id="pc-img" class="grow" type="url" placeholder="https:// link, or upload" value="' + esc(p.image_url) + '">' +
        '<label class="btn btn-s" for="pc-file">Upload</label><input id="pc-file" type="file" accept="image/jpeg,image/png" multiple hidden><button type="button" class="btn btn-s" id="pc-lib-b">Library</button><button type="button" class="btn btn-s" id="pc-vid-b">Video</button></div>' +
        '<img id="pc-thumb" class="thumb" alt="" hidden><div id="pc-more"></div><div id="pc-alts"></div><span class="small muted">Once there’s an image, Upload and Library add more (up to 10: a carousel on Instagram and Threads, several photos on Facebook and LinkedIn, up to 4 on X and Bluesky).</span><div id="pc-lib"></div><div id="pc-vid" class="small"></div></div>' +
      '<div class="field"><label for="pc-at">When</label><input id="pc-at" type="datetime-local" value="' + esc(localInput(p.scheduled_at)) + '"><span class="small muted">Leave empty to post as soon as you send it.</span></div>' +
      '<div id="pc-prev" class="pc-prev"></div>' +
      '<p class="err" id="pc-err"></p><div class="row"><button type="button" class="btn" id="pc-save">Save draft</button><button class="btn btn-p" type="submit" id="pc-go">Post now</button></div></form>' +
      (p.id ? '<div class="card-b" id="pc-notes" aria-live="polite"></div>' : '') + '</div>';
    if (p.id) loadNotes(p.id);
    var thumb = function () { var u = $('pc-img').value, t = $('pc-thumb'); var same = u.indexOf(location.origin + '/media/') === 0; t.hidden = !same; if (same) t.src = u; };
    p.more_images = Array.isArray(p.more_images) ? p.more_images.slice() : [];
    // Each image's description (alt text), kept by address so it follows its image when others are added or removed.
    var altBy = {};
    [p.image_url].concat(p.more_images).forEach(function (u, i) { if (u && (p.image_alts || [])[i]) altBy[u] = p.image_alts[i]; });
    var images = function () { var main = $('pc-img').value.trim(); return main ? [main].concat(p.more_images) : []; };
    var showAlts = function () {
      var box = $('pc-alts'), list = p.video_id ? [] : images();
      if (!list.length) { box.innerHTML = ''; return; }
      box.innerHTML = '<details class="alts"' + (list.some(function (u) { return altBy[u]; }) ? ' open' : '') + '><summary class="small">Image descriptions (alt text) for people using screen readers</summary>' + list.map(function (u, i) {
        return '<label class="small" for="pc-alt-' + i + '">' + (list.length > 1 ? 'Image ' + (i + 1) : 'The image') + '</label><input id="pc-alt-' + i + '" data-alt-url="' + esc(u) + '" maxlength="500" placeholder="What the image shows, e.g. Two forklift drivers loading pallets in a warehouse" value="' + esc(altBy[u] || '') + '">'; }).join('') +
        '<span class="small muted">Sent to Facebook, Instagram, X, LinkedIn, Threads, Bluesky and Pinterest. Up to 500 characters each.</span>' +
        (list.every(function (u) { return u.indexOf(location.origin + '/media/') === 0 || /\/media\/[0-9a-f]{32}\.(jpg|png)$/.test(u); }) ? '<div class="row"><button type="button" class="btn btn-s" id="pc-alt-ai">Describe with AI</button><span class="small err" id="pc-alt-err"></span></div>' : '') + '</details>';
      box.querySelectorAll('[data-alt-url]').forEach(function (el) { el.addEventListener('input', function () { altBy[el.dataset.altUrl] = el.value; }); });
      if ($('pc-alt-ai')) $('pc-alt-ai').addEventListener('click', function () {
        var btn = $('pc-alt-ai'); btn.disabled = true; btn.textContent = 'Looking at the images…'; $('pc-alt-err').textContent = '';
        api('POST', '/api/clients/' + composer.clientId + '/alt-text', { images: list, text: $('pc-msg').value }).then(function (r) {
          if (r.status !== 200) { btn.disabled = false; btn.textContent = 'Describe with AI'; $('pc-alt-err').textContent = r.data.error; return; }
          list.forEach(function (u, i) { if (!(altBy[u] || '').trim()) altBy[u] = r.data.alts[i]; });
          showAlts(); box.querySelector('details').open = true;
          toast('Descriptions written; check them before posting');
        });
      });
    };
    // The post's other images, in order after the first; each can be removed.
    var showMore = function () {
      showAlts();
      var box = $('pc-more');
      if (!p.more_images.length) { box.innerHTML = ''; return; }
      box.innerHTML = '<p class="small more-note">' + (p.more_images.length + 1) + ' images, posted in this order (the one above first):</p><div class="lib-grid">' + p.more_images.map(function (u, i) {
        var own = u.indexOf(location.origin + '/media/') === 0;   // only our own uploads can show here (the page loads no outside images)
        return '<div class="lib-item">' + (own ? '<img src="' + esc(u) + '" alt="Image ' + (i + 2) + '" loading="lazy">' : '<span class="small more-link">' + (i + 2) + '. ' + esc(u) + '</span>') +
          '<button type="button" class="btn btn-s" data-mx="' + i + '">Remove</button></div>'; }).join('') + '</div>';
      box.querySelectorAll('[data-mx]').forEach(function (b) { b.addEventListener('click', function () { p.more_images.splice(+b.dataset.mx, 1); showMore(); label(); }); });
    };
    // Upload and Library fill the image field first, then add more images after it.
    var addImage = function (u) {
      var main = $('pc-img').value.trim();
      if (!main || p.video_id) $('pc-img').value = u;
      else if (u !== main && p.more_images.indexOf(u) < 0) {
        if (p.more_images.length >= 9) { toast('Up to 10 images a post'); return; }
        p.more_images.push(u);
      }
      p.video_id = ''; showVid(); thumb(); showMore(); label();
    };
    var label = function () { var v = $('pc-at').value; $('pc-go').textContent = v && new Date(v).getTime() > Date.now() ? 'Schedule' : 'Post now'; $('pc-count').textContent = $('pc-msg').value.length + ' / 2,200';
      if ($('pc-x').checked) {
        var lk = $('pc-link').value.trim(), m = netText('x'), t = lk && m.indexOf(lk) < 0 ? m + '\n\n' + lk : m;
        var n = Array.from(t.trim().replace(/https?:\/\/\S+/g, '#'.repeat(23))).length;
        $('pc-count').textContent += ' · X: ' + n + ' / ' + d.xLimit + (n > d.xLimit ? ' (too long for X)' : '');
      }
      if ($('pc-bs').checked) {
        var lk3 = $('pc-link').value.trim(), m3 = netText('bluesky'), n3 = bsLen((lk3 && m3.indexOf(lk3) < 0 ? m3 + '\n\n' + lk3 : m3).trim());
        $('pc-count').textContent += ' · Bluesky: ' + n3 + ' / ' + d.blueskyLimit + (n3 > d.blueskyLimit ? ' (too long for Bluesky)' : '');
      }
      if ($('pc-th').checked) {
        var lk2 = $('pc-link').value.trim(), m2 = netText('threads'), n2 = thLen((lk2 && m2.indexOf(lk2) < 0 ? m2 + '\n\n' + lk2 : m2).trim());
        $('pc-count').textContent += ' · Threads: ' + n2 + ' / ' + d.threadsLimit + (n2 > d.threadsLimit ? ' (too long for Threads)' : '');
      }
      var hit = avoidedIn([$('pc-msg').value, $('pc-fc') ? $('pc-fc').value : ''].concat(['x', 'bluesky', 'threads', 'linkedin', 'facebook', 'instagram', 'google', 'pinterest', 'tiktok', 'youtube'].map(function (n) { var el = $('pc-nt-' + n); return el ? el.value : ''; })).join('\n'), d.avoid);
      $('pc-avoid').textContent = hit.length ? 'Words to avoid for this client: ' + hit.map(function (w) { return '“' + w + '”'; }).join(', ') + '. Change them before posting.' : '';
      previewPost(d); };
    thumb(); label(); mixHint(d);
    $('pc-lab').addEventListener('change', function () { mixHint(d); });
    ['pc-fb', 'pc-ig', 'pc-li', 'pc-gb'].forEach(function (id) { $(id).addEventListener('change', label); });
    // TikTok asks apps to show who is posting and that account's current options, with nothing chosen in advance.
    var ttBox = function () {
      var box = $('pc-tt-box'); if (!$('pc-tt').checked) { box.innerHTML = ''; return; }
      if (box.dataset.ready) return;
      box.innerHTML = '<p class="small muted">Asking TikTok for the account’s options…</p>';
      api('GET', '/api/clients/' + composer.clientId + '/tiktok-creator').then(function (r) {
        if (!$('pc-tt').checked) { box.innerHTML = ''; return; }
        if (r.status !== 200) { box.innerHTML = '<p class="err small">' + esc(r.data.error) + '</p>'; return; }
        var c = r.data, names = { PUBLIC_TO_EVERYONE: 'Everyone', MUTUAL_FOLLOW_FRIENDS: 'Friends', FOLLOWER_OF_CREATOR: 'Followers', SELF_ONLY: 'Only me' };
        var chk = function (id, lbl, on, off) { return '<label class="row small"><input type="checkbox" id="' + id + '"' + (on && !off ? ' checked' : '') + (off ? ' disabled' : '') + '> ' + lbl + (off ? ' (turned off in this account’s TikTok settings)' : '') + '</label>'; };
        box.dataset.ready = '1';
        box.innerHTML = '<fieldset class="nets"><legend class="small"><b>TikTok</b></legend><p class="small">Posting as <b>' + esc(c.nickname || c.username) + '</b>' + (c.username ? ' (@' + esc(c.username) + ')' : '') + '. Videos up to ' + Math.floor(c.maxSeconds / 60) + ' minutes.</p>' +
          '<label class="small" for="pc-tt-priv">Who can see it</label><select id="pc-tt-priv"><option value="">Choose…</option>' + c.privacy.map(function (v) { return '<option value="' + esc(v) + '"' + (p.tiktok_privacy === v ? ' selected' : '') + '>' + esc(names[v] || v) + '</option>'; }).join('') + '</select>' +
          chk('pc-tt-c', 'Allow comments', p.tiktok_comments, c.commentOff) + chk('pc-tt-d', 'Allow Duet', p.tiktok_duet, c.duetOff) + chk('pc-tt-s', 'Allow Stitch', p.tiktok_stitch, c.stitchOff) +
          '<label class="row small"><input type="checkbox" id="pc-tt-promo"' + (p.tiktok_promo && p.tiktok_promo !== 'none' ? ' checked' : '') + '> This video promotes a brand, product or service</label>' +
          '<div id="pc-tt-promo-b" class="small"><label class="row small"><input type="checkbox" id="pc-tt-own"' + (p.tiktok_promo === 'own_brand' ? ' checked' : '') + '> Your brand (the client promoting itself)</label>' +
          '<label class="row small"><input type="checkbox" id="pc-tt-paid"' + (p.tiktok_promo === 'paid_partnership' ? ' checked' : '') + '> Branded content (a paid partnership with a third party; can’t be Only me)</label></div>' +
          '<p class="small muted" id="pc-tt-consent"></p></fieldset>';
        var sync = function () {
          var promo = $('pc-tt-promo').checked, paid = $('pc-tt-paid').checked;
          $('pc-tt-promo-b').hidden = !promo;
          var only = $('pc-tt-priv').querySelector('option[value="SELF_ONLY"]'); if (only) only.disabled = promo && paid;
          if (promo && paid && $('pc-tt-priv').value === 'SELF_ONLY') $('pc-tt-priv').value = '';
          $('pc-tt-consent').textContent = 'By posting, you agree to TikTok’s ' + (promo && paid ? 'Branded Content Policy and ' : '') + 'Music Usage Confirmation.' + (promo && paid ? ' The video will be labelled “Paid partnership”.' : promo && $('pc-tt-own').checked ? ' The video will be labelled “Promotional content”.' : '');
          $('pc-go').disabled = promo && !paid && !$('pc-tt-own').checked;
        };
        ['pc-tt-promo', 'pc-tt-own', 'pc-tt-paid', 'pc-tt-priv'].forEach(function (id) { $(id).addEventListener('change', sync); });
        sync();
      });
    };
    // Stories go to Facebook and Instagram only: the other networks are unticked and turned off while it's on.
    var STORY_OFF = ['pc-x', 'pc-li', 'pc-gb', 'pc-tt', 'pc-yt', 'pc-th', 'pc-bs', 'pc-pi'];
    STORY_OFF.forEach(function (id) { $(id).dataset.off = $(id).disabled ? '1' : ''; });
    var storySync = function (fire) {
      var on = $('pc-story').checked; $('pc-story-note').hidden = !on;
      STORY_OFF.forEach(function (id) { var el = $(id); if (on && el.checked) { el.checked = false; if (fire) el.dispatchEvent(new Event('change')); } el.disabled = on || el.dataset.off === '1'; });
      if (on && !$('pc-fb').checked && !$('pc-ig').checked) { $('pc-ig').checked = true; if (fire) $('pc-ig').dispatchEvent(new Event('change')); }
    };
    storySync(false);
    $('pc-story').addEventListener('change', function () { storySync(true); label(); });
    $('pc-th').addEventListener('change', label);
    $('pc-bs').addEventListener('change', label);
    $('pc-pi').addEventListener('change', label);
    $('pc-yt').addEventListener('change', function () { $('pc-yt-box').hidden = !$('pc-yt').checked; label(); });
    $('pc-yt-title').addEventListener('input', label);
    $('pc-tt').addEventListener('change', function () { if (!$('pc-tt').checked) { $('pc-tt-box').dataset.ready = ''; $('pc-go').disabled = false; } ttBox(); label(); });
    ttBox();
    $('pc-img').addEventListener('input', label); $('pc-fc').addEventListener('input', label);
    $('pc-img').addEventListener('input', thumb); $('pc-img').addEventListener('change', showAlts); $('pc-at').addEventListener('input', label); $('pc-msg').addEventListener('input', label); $('pc-link').addEventListener('input', label); $('pc-x').addEventListener('change', label);
    loadSnippets(composer.clientId, label);
    wireAssist(composer.clientId, label);

    $('pc-close').addEventListener('click', function () { composer = null; loadPosts(); });
    // Image library: the client's earlier uploads and AI images; picking one fills the image field.
    $('pc-lib-b').addEventListener('click', function () {
      var box = $('pc-lib');
      if (box.innerHTML) { box.innerHTML = ''; return; }
      box.innerHTML = '<p class="small muted">Loading images…</p>';
      api('GET', '/api/clients/' + composer.clientId + '/media').then(function (r) {
        if (r.status !== 200) { box.innerHTML = '<p class="err small">' + esc(r.data.error || 'That didn’t work') + '</p>'; return; }
        if (!r.data.images.length) { box.innerHTML = '<p class="small muted">No images yet. Upload one, or make one in AI studio.</p>'; return; }
        box.innerHTML = '<div class="lib-grid">' + r.data.images.map(function (i, n) {
          return '<button type="button" class="lib-item" data-lib="' + n + '" title="' + esc((i.name || 'image') + ' · ' + when(i.at) + (i.used ? ' · used in ' + i.used + ' post' + (i.used === 1 ? '' : 's') : '')) + '"><img src="' + esc(i.url) + '" alt="' + esc(i.name || 'Image') + '" loading="lazy">' +
            (i.used ? '<span class="small muted">Used ' + i.used + '×</span>' : '<span class="small muted">Not used yet</span>') + '</button>'; }).join('') + '</div>';
        box.querySelectorAll('[data-lib]').forEach(function (b) { b.addEventListener('click', function () {
          box.innerHTML = ''; addImage(r.data.images[+b.dataset.lib].url);
        }); });
      });
    });
    // Video from the client's video library (Facebook Page video, Instagram Reel). A post has an image or a video.
    var showVid = function (v) {
      var box = $('pc-vid');
      if (!p.video_id) { box.innerHTML = ''; return; }
      box.innerHTML = '<div class="row"><span>Video: <b>' + esc(v ? v.name || 'video' : 'chosen video') + '</b>' + (v ? ' <span class="muted">' + Math.round(v.duration) + ' s</span>' : '') +
        ' <span class="muted">(Facebook, Instagram Reel, X, LinkedIn)</span></span><button type="button" class="btn btn-s" id="pc-vid-x">Remove video</button></div>';
      $('pc-vid-x').addEventListener('click', function () { p.video_id = ''; showVid(); label(); });
    };
    showVid(); showMore();
    $('pc-vid-b').addEventListener('click', function () {
      var box = $('pc-lib');
      box.innerHTML = '<p class="small muted">Loading videos…</p>';
      api('GET', '/api/clients/' + composer.clientId + '/videos').then(function (r) {
        if (r.status !== 200) { box.innerHTML = '<p class="err small">' + esc(r.data.error || 'That didn’t work') + '</p>'; return; }
        var list = r.data.videos.filter(function (v) { return v.status === 'ready'; });
        if (p.video_id) showVid(list.find(function (v) { return v.id === p.video_id; }));
        if (!list.length) { box.innerHTML = '<p class="small muted">No videos yet. Upload one in the Video tab.</p>'; return; }
        box.innerHTML = '<div class="lib-grid">' + list.map(function (v, n) {
          return '<button type="button" class="lib-item" data-vid="' + n + '" title="' + esc(v.name || 'video') + '"><img src="' + esc(v.thumb) + '" alt="' + esc(v.name || 'Video') + '" loading="lazy"><span class="small muted">' + Math.round(v.duration) + ' s · ' + v.width + '×' + v.height + '</span></button>'; }).join('') + '</div>';
        box.querySelectorAll('[data-vid]').forEach(function (b) { b.addEventListener('click', function () {
          var v = list[+b.dataset.vid]; p.video_id = v.id; $('pc-img').value = ''; p.more_images = []; box.innerHTML = ''; thumb(); showMore(); showVid(v); label();
        }); });
      });
    });
    $('pc-img').addEventListener('input', function () { if ($('pc-img').value.trim() && p.video_id) { p.video_id = ''; showVid(); } });
    // Several files can be chosen at once; they're uploaded one after another, in order.
    $('pc-file').addEventListener('change', function () {
      var files = Array.prototype.slice.call(this.files, 0, 10), input = this;
      if (!files.length) return;
      if (files.some(function (f) { return f.size > 8 * 1024 * 1024; })) { $('pc-err').textContent = 'Images can be up to 8 MB'; input.value = ''; return; }
      var next = function (i) {
        if (i >= files.length) { $('pc-err').textContent = ''; input.value = ''; return; }
        var rd = new FileReader();
        rd.onload = function () {
          $('pc-err').textContent = 'Uploading' + (files.length > 1 ? ' ' + (i + 1) + ' of ' + files.length : '') + '…';
          api('POST', '/api/clients/' + composer.clientId + '/media', { data: rd.result, name: files[i].name }).then(function (r) {
            if (r.status !== 200) { $('pc-err').textContent = r.data.error; input.value = ''; return; }
            addImage(r.data.url); next(i + 1);
          });
        };
        rd.readAsDataURL(files[i]);
      };
      next(0);
    });
    // Different text per network: one box per ticked network, kept in ntext while networks are ticked and unticked.
    var NT_NAME = { facebook: 'Facebook', instagram: 'Instagram', x: 'X', linkedin: 'LinkedIn', google: 'Google Business Profile', tiktok: 'TikTok', youtube: 'YouTube', threads: 'Threads', bluesky: 'Bluesky', pinterest: 'Pinterest' };
    var NT_IDS = { facebook: 'pc-fb', instagram: 'pc-ig', x: 'pc-x', linkedin: 'pc-li', google: 'pc-gb', tiktok: 'pc-tt', youtube: 'pc-yt', threads: 'pc-th', bluesky: 'pc-bs', pinterest: 'pc-pi' };
    var ntext = Object.assign({}, p.network_texts || {});
    function checkedNets() { return Object.keys(NT_IDS).filter(function (n) { return $(NT_IDS[n]) && $(NT_IDS[n]).checked; }); }
    function ntSync() { $('pc-nt-box').querySelectorAll('[data-nt]').forEach(function (t) { ntext[t.dataset.nt] = t.value; }); }
    function netText(n) { var el = $('pc-nt-' + n); return el && el.value.trim() ? el.value : $('pc-msg').value; }
    function ntDraw() {
      ntSync();
      var ns = checkedNets();
      $('pc-nt-box').innerHTML = ns.length < 2 ? '<p class="small muted">Tick two or more networks to give them different text.</p>' : ns.map(function (n) {
        return '<label class="small" for="pc-nt-' + n + '">' + NT_NAME[n] + '</label><textarea id="pc-nt-' + n + '" data-nt="' + n + '" rows="2" maxlength="2200" placeholder="Same as the text above">' + esc(ntext[n] || '') + '</textarea>';
      }).join('');
    }
    ntDraw();
    $('pc-nt-box').addEventListener('input', function () { label(); });
    $('pc-nt-ai').addEventListener('click', function () {
      var btn = this, ns = checkedNets();
      if (!$('pc-msg').value.trim()) return toast('Write the main text first');
      if (ns.length < 2) return toast('Tick two or more networks');
      btn.disabled = true; btn.textContent = 'Writing…';
      api('POST', '/api/clients/' + composer.clientId + '/studio/adapt', { text: $('pc-msg').value, link: $('pc-link').value, networks: ns }).then(function (r) {
        btn.disabled = false; btn.textContent = 'Adapt for each network with AI';
        if (r.status !== 200) return toast(r.data.error || 'That didn’t work');
        ntSync(); Object.keys(r.data.texts).forEach(function (n) { ntext[n] = r.data.texts[n]; }); ntDraw(); label();
        toast('Filled ' + Object.keys(r.data.texts).length + ' networks; check them before posting' + (r.data.tooLong.length ? ' (' + r.data.tooLong.map(function (n) { return NT_NAME[n]; }).join(', ') + ' came back too long and was left as is)' : ''));
      });
    });
    Object.keys(NT_IDS).forEach(function (n) { if ($(NT_IDS[n])) $(NT_IDS[n]).addEventListener('change', ntDraw); });
    function collect() {
      p.page_id = $('pc-page') ? $('pc-page').value : '';
      p.networks = [$('pc-fb').checked && 'facebook', $('pc-ig').checked && 'instagram', $('pc-x').checked && 'x', $('pc-li').checked && 'linkedin', $('pc-gb').checked && 'google', $('pc-tt').checked && 'tiktok', $('pc-yt').checked && 'youtube', $('pc-th').checked && 'threads', $('pc-bs').checked && 'bluesky', $('pc-pi').checked && 'pinterest'].filter(Boolean);
      if ($('pc-yt-priv')) { p.youtube_title = $('pc-yt-title').value.trim(); p.youtube_privacy = $('pc-yt-priv').value; p.youtube_kids = $('pc-yt-kids-y').checked ? true : $('pc-yt-kids-n').checked ? false : null; p.youtube_synthetic = $('pc-yt-ai').checked; }
      if ($('pc-tt-priv')) { p.tiktok_privacy = $('pc-tt-priv').value; p.tiktok_comments = $('pc-tt-c').checked; p.tiktok_duet = $('pc-tt-d').checked; p.tiktok_stitch = $('pc-tt-s').checked;
        p.tiktok_promo = !$('pc-tt-promo').checked ? 'none' : $('pc-tt-paid').checked ? 'paid_partnership' : $('pc-tt-own').checked ? 'own_brand' : ''; }
      p.image_alts = p.video_id ? [] : images().map(function (u) { return (altBy[u] || '').trim(); });
      ntSync(); p.network_texts = {}; checkedNets().forEach(function (n) { if ((ntext[n] || '').trim()) p.network_texts[n] = ntext[n]; });
      p.message = $('pc-msg').value; p.link_url = $('pc-link').value.trim(); p.image_url = $('pc-img').value.trim(); p.first_comment = $('pc-fc').value; p.labels = $('pc-lab').value; p.video_id = p.video_id || ''; p.story = $('pc-story').checked;
      p.repeat_weeks = Number($('pc-rep').value); p.repeat_times = p.repeat_weeks ? Number($('pc-rep-n').value) : 0;
      var at = $('pc-at').value; p.scheduled_at = at ? new Date(at).toISOString() : '';
    }
    function save() {
      collect();
      if (!p.networks.length) { $('pc-err').textContent = 'Choose where to post'; return Promise.resolve(null); }
      return api('POST', '/api/clients/' + composer.clientId + '/posts', p).then(function (r) {
        if (r.status !== 200) { $('pc-err').textContent = r.data.error; return null; }
        p.id = r.data.id; return r.data;
      });
    }
    $('pc-save').addEventListener('click', function () { save().then(function (x) { if (x) { toast('Draft saved'); composer = null; loadPosts(); } }); });
    $('pc').addEventListener('submit', function (e) {
      e.preventDefault();
      save().then(function (x) {
        if (!x) return;
        $('pc-go').disabled = true;
        api('POST', '/api/posts/' + x.id + '/submit', {}).then(function (r) {
          $('pc-go').disabled = false;
          if (r.status !== 200) { $('pc-err').textContent = r.data.error; return; }
          var st = r.data.post.status;
          if (st === 'failed') { $('pc-err').textContent = Object.keys(r.data.post.results).map(function (n) { return n + ': ' + r.data.post.results[n].error; }).join(' · '); return; }
          toast(r.data.waiting ? 'Sent for approval' : st === 'scheduled' ? 'Scheduled' : st === 'published' ? 'Published' : 'Published on some networks; see the error');
          composer = null; loadPosts();
        });
      });
    });
  }

  function loadSocial() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/social').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      if (!d.connected) {
        $('panel').innerHTML = '<div class="card"><div class="empty"><b>Facebook Page</b><span>' +
          (d.pages ? 'Choose the client’s Page in Connected accounts.' : 'Connect the client’s Meta account to see Page followers and post engagement.') + '</span>' +
          (can('accounts', 'view') ? '<button class="btn btn-p" data-tab-go="accounts">Go to Connected accounts</button>' : '') + '</div></div>';
        var g = root.querySelector('[data-tab-go]'); if (g) g.addEventListener('click', function () { route.tab = 'accounts'; render(); });
        return;
      }
      if (d.error) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b>' + (d.reconnect ? '<span>Reconnect the Meta account in Connected accounts.</span>' : '') + '</div></div>'; return; }
      var html = '<div class="tiles">' +
        '<div class="card tile"><span class="k">Followers</span><span class="v">' + num(d.followers) + '</span><span class="small muted">' + esc(d.page) + '</span></div>' +
        '<div class="card tile"><span class="k">Posts, last 28 days</span><span class="v">' + num(d.posts28) + '</span><span class="small muted">' + (d.posts28 ? '' : 'Nothing posted recently') + '</span></div>' +
        '<div class="card tile"><span class="k">Engagement, last 28 days</span><span class="v">' + num(d.engagement28) + '</span><span class="small muted">Reactions, comments and shares</span></div></div>';
      if (d.posts && d.posts.length) {
        var top = d.posts.slice().sort(function (a, b) { return b.engagement - a.engagement; }).slice(0, 10);
        html += table('Top posts', ['Post', 'Date', 'Reactions', 'Comments', 'Shares'], top.map(function (p) {
          var label = esc(p.text || '(photo or video)');
          return [p.link ? '<a href="' + esc(p.link) + '" target="_blank" rel="noopener">' + label + '</a>' : label,
                  esc(new Date(p.created).toLocaleDateString()), num(p.reactions), num(p.comments), num(p.shares)];
        }));
      } else html += '<div class="card"><div class="empty"><b>No posts yet</b><span>Posts on ' + esc(d.page) + ' will show here with their engagement.</span></div></div>';
      html += '<p class="muted small">Read-only from Meta. ' + BRAND + ' never posts or comments as the Page.</p>';
      $('panel').innerHTML = html;
    });
  }
  // AI search: does the client show up when buyers ask AI tools?
  var ENGINE_NAMES = { openai: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
  function loadAi() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/ai').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      var d = r.data || {};
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc(d.error) + '</b></div></div>'; return; }
      var edit = can('ai', 'edit'), p = d.profile || { industry: '', services: [], locations: [] }, html = '';
      // Daily prompt tracking (last 30 days): how often named, tone, place among brands, AI Share of Voice, cited sources
      var rc = d.recent || {}, tk = d.tracked || [];
      if (rc.answers) {
        html += '<div class="tiles"><div class="card tile"><span class="k">Named, last 30 days</span><span class="v">' + Math.round(rc.mentioned / rc.answers * 100) + '%</span><span class="small muted">' + num(rc.mentioned) + ' of ' + num(rc.answers) + ' answers</span></div>' +
          '<div class="card tile"><span class="k">Tone when named</span><span class="v small"><span class="pill p-good">' + num(rc.positive) + ' positive</span> <span class="pill">' + num(rc.neutral) + ' neutral</span> <span class="pill p-bad">' + num(rc.negative) + ' negative</span></span><span class="small muted">Estimated from the wording</span></div>' +
          '<div class="card tile"><span class="k">Average place in answers</span><span class="v">' + (rc.avgRank == null ? '\u2014' : '#' + rc.avgRank) + '</span><span class="small muted">Among the client and confirmed competitors</span></div></div>';
        var vt = (d.voice || []).reduce(function (a, v) { return a + Number(v.answers); }, 0);
        if (vt) html += '<div class="card"><div class="card-h"><h3>AI Share of Voice (last 30 days)</h3><span class="small muted">Share of brand mentions across all answers</span></div><div class="card-b"><ul class="checks">' + d.voice.map(function (v) {
          var pct = Math.round(Number(v.answers) / vt * 1000) / 10; return '<li><svg class="spark wide" viewBox="0 0 100 10" aria-hidden="true"><rect x="0" y="0" width="' + Math.max(1, pct) + '" height="10"></rect></svg> <b>' + pct + '%</b> ' + esc(v.brand) + ' <span class="small muted">' + num(v.answers) + ' answers</span></li>'; }).join('') + '</ul></div></div>';
        if ((d.cited || []).length) html += table('Sources the AI tools cite most (last 30 days)', ['Site', 'Answers citing it'], d.cited.map(function (c) { return [(c.own ? '<b>' + esc(c.host) + '</b> <span class="pill p-good">client</span>' : esc(c.host)), num(c.n)]; }));
      }
      if (tk.length) html += table('Tracked daily', ['Question'].concat(['openai', 'perplexity', 'gemini'].map(function (e) { return ENGINE_NAMES[e]; })).concat(['30 days']), tk.map(function (t) {
        var by = {}; t.latest.forEach(function (l) { by[l.engine] = l; });
        var cell = function (e) { var l = by[e]; if (!l) return '\u2014'; if (l.error) return '<span class="small err">error</span>';
          return l.mentioned ? '<span class="pill ' + (l.sentiment === 'positive' ? 'p-good' : l.sentiment === 'negative' ? 'p-bad' : '') + '">' + (l.rank ? '#' + l.rank : 'named') + (l.linked ? ' \u00B7 linked' : '') + '</span>' : '<span class="muted">not named</span>'; };
        var h = t.history.filter(function (x) { return x.pct != null; });
        var spark = h.length > 1 ? '<svg class="spark" viewBox="0 0 ' + h.length * 4 + ' 20" aria-hidden="true">' + h.map(function (x, i) { var v = Math.max(1, Math.round(Number(x.pct) / 5)); return '<rect x="' + i * 4 + '" y="' + (20 - v) + '" width="3" height="' + v + '"></rect>'; }).join('') + '</svg>' : '';
        return [esc(t.question)].concat(['openai', 'perplexity', 'gemini'].map(cell)).concat([spark]); }));
      // Monthly results
      var months = {}; (d.trend || []).forEach(function (t) { (months[t.month] = months[t.month] || {})[t.engine] = t; });
      var mk = Object.keys(months).sort().reverse();
      if (mk.length) {
        var latest = months[mk[0]], asked = 0, named = 0, linked = 0;
        Object.keys(latest).forEach(function (e) { asked += latest[e].asked; named += latest[e].mentioned; linked += latest[e].linked; });
        html += '<div class="tiles">' +
          '<div class="card tile"><span class="k">Named in AI answers</span><span class="v">' + (asked ? Math.round(named / asked * 100) : 0) + '%</span><span class="small muted">' + num(named) + ' of ' + num(asked) + ' answers, ' + esc(mk[0].slice(0, 7)) + '</span></div>' +
          '<div class="card tile"><span class="k">Linked as a source</span><span class="v">' + (asked ? Math.round(linked / asked * 100) : 0) + '%</span><span class="small muted">Answers citing the client’s site</span></div>' +
          '<div class="card tile"><span class="k">Gaps to close</span><span class="v">' + num((d.gaps || []).length) + '</span><span class="small muted">Competitors named, client not</span></div></div>';
        html += table('By month and AI tool', ['Month'].concat(['openai', 'perplexity', 'gemini'].map(function (e) { return ENGINE_NAMES[e]; })), mk.map(function (m) {
          return [esc(m.slice(0, 7))].concat(['openai', 'perplexity', 'gemini'].map(function (e) { var t = months[m][e]; return t && t.asked ? Math.round(t.mentioned / t.asked * 100) + '% named' : '—'; }));
        }));
        if ((d.gaps || []).length) html += table('Where competitors show up and the client doesn’t', ['Question', 'Competitors named', 'What to do'], d.gaps.map(function (g) {
          var fix = 'Publish a page or FAQ that answers this directly, with FAQ schema';
          if (g.sources && g.sources.length) fix += '; get listed or quoted on ' + g.sources.slice(0, 3).map(esc).join(', ');
          return [esc(g.question) + '<div class="small muted">' + (g.engines || []).map(function (e) { return ENGINE_NAMES[e]; }).join(', ') + '</div>', esc((g.competitors || []).join(', ')), fix];
        }));
      } else html += '<div class="card"><div class="empty"><b>No AI search results yet</b><span>' + ((d.engines || []).length ? 'Checks run monthly; use Check now for a first look.' : 'Add a ChatGPT, Perplexity or Gemini API key below to start.') + '</span></div></div>';
      // Setup
      html += '<div class="card"><div class="card-h"><h3>What the client sells</h3></div><form id="aip" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field full"><label for="ai-ind">Industry</label><input id="ai-ind" value="' + esc(p.industry) + '" ' + (edit ? '' : 'disabled') + ' placeholder="Staffing"></div>' +
        '<div class="field"><label for="ai-svc">Services (comma separated)</label><input id="ai-svc" value="' + esc((p.services || []).join(', ')) + '" ' + (edit ? '' : 'disabled') + ' placeholder="travel nurse staffing, strike contingency staffing"></div>' +
        '<div class="field"><label for="ai-loc">Locations (comma separated)</label><input id="ai-loc" value="' + esc((p.locations || []).join(', ')) + '" ' + (edit ? '' : 'disabled') + ' placeholder="Arizona, Texas, United States"></div></div>' +
        (edit ? '<div class="row"><button class="btn btn-p">Save</button>' + ((p.services || []).length ? '<button type="button" class="btn" id="ai-seed">Write starter questions</button>' : '') +
          ((d.engines || []).length ? '<button type="button" class="btn" id="ai-run">Check now</button>' : '') + '</div>' : '') + '</form></div>';
      var qs = d.questions || [];
      html += '<div class="card"><div class="card-h"><h3>Buyer questions (' + qs.filter(function (q) { return q.active; }).length + ' active)</h3></div><div class="card-b">' +
        '<p class="small muted">Active questions are asked monthly; mark up to 25 to track daily (each daily question is asked of every connected AI tool each day, billed to the agency\u2019s keys).</p>' +
        (qs.length ? qs.map(function (q) { return '<div class="row"><label class="grow"><input type="checkbox" data-aiq="' + q.id + '"' + (q.active ? ' checked' : '') + (edit ? '' : ' disabled') + '> ' + esc(q.question) + '</label>' +
          (q.active ? '<label class="small"><input type="checkbox" data-aid="' + q.id + '"' + (q.daily ? ' checked' : '') + (edit ? '' : ' disabled') + '> Daily</label>' : '') + '</div>'; }).join('') : '<p class="muted">No questions yet.</p>') +
        (edit ? '<form id="aiq" class="row" novalidate><input id="aiq-t" class="grow" placeholder="Add a question buyers ask"><button class="btn">Add</button></form>' : '') + '</div></div>';
      html += '<div class="card"><div class="card-h"><h3>AI tools</h3></div><div class="card-b"><p class="small">' + ['openai', 'perplexity', 'gemini'].map(function (e) {
        return esc(ENGINE_NAMES[e]) + ' <span class="pill ' + ((d.engines || []).indexOf(e) >= 0 ? 'p-good">connected' : '">no key') + '</span>'; }).join(' · ') +
        ' · Google AI Overviews <span class="pill">no official API</span></p>' +
        '<form id="aik" class="form-grid" novalidate><div class="field"><label for="aik-p">Add or replace a key (owner)</label><select id="aik-p"><option value="openai">ChatGPT (OpenAI)</option><option value="perplexity">Perplexity</option><option value="gemini">Gemini (Google AI Studio)</option></select></div>' +
        '<div class="field"><label for="aik-k">API key</label><input id="aik-k" type="password" autocomplete="off"></div><div class="full"><button class="btn">Save key</button></div></form></div></div>';
      $('panel').innerHTML = html;
      var csv = function (id) { return $(id).value.split(',').map(function (x) { return x.trim(); }).filter(Boolean); };
      var after = function (msg) { return function (r) { if (r.status !== 200) return toast(r.data.error || 'That didn’t work'); if (msg) toast(msg); loadAi(); }; };
      if ($('aip')) $('aip').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/clients/' + clientId + '/ai/profile', { industry: $('ai-ind').value, services: csv('ai-svc'), locations: csv('ai-loc') }).then(after('Saved')); });
      if ($('ai-seed')) $('ai-seed').addEventListener('click', function () { api('POST', '/api/clients/' + clientId + '/ai/seed', {}).then(function (r) { after(r.status === 200 ? r.data.added + ' questions added' : '')(r); }); });
      if ($('ai-run')) $('ai-run').addEventListener('click', function () { toast('Checking… this takes a minute'); api('POST', '/api/clients/' + clientId + '/ai/run', {}).then(after('Check finished')); });
      if ($('aiq')) $('aiq').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/clients/' + clientId + '/ai/questions', { questions: [$('aiq-t').value] }).then(after('')); });
      root.querySelectorAll('[data-aid]').forEach(function (c) { c.addEventListener('change', function () { api('POST', '/api/ai-questions/' + c.dataset.aid, { daily: c.checked }).then(after(c.checked ? 'Tracked daily' : 'Back to monthly')); }); });
      root.querySelectorAll('[data-aiq]').forEach(function (c) { c.addEventListener('change', function () { api('POST', '/api/ai-questions/' + c.dataset.aiq, { active: c.checked }).then(after('')); }); });
      $('aik').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/agency/ai-keys', { provider: $('aik-p').value, key: $('aik-k').value }).then(after('Key saved')); });
    });
  }
  function loadCompetitors() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/competitors').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var edit = can('competitors', 'edit'), list = r.data || [];
      var src = { agency: 'Added', ai_search: 'From AI answers', search_console: 'From Search Console', serp: 'From search results' };
      var html = list.length ? table('Competitors', ['Company', 'Website', 'Found by', 'Status'], list.map(function (c) {
        return [esc(c.name), '<a href="https://' + esc(c.domain) + '" target="_blank" rel="noopener">' + esc(c.domain) + '</a>', esc(src[c.source] || c.source),
          c.status === 'suggested' && edit ? '<button class="btn btn-s" data-cc="' + c.id + '" data-st="confirmed">Confirm</button> <button class="btn btn-s" data-cc="' + c.id + '" data-st="rejected">Not a competitor</button>'
            : '<span class="pill ' + (c.status === 'confirmed' ? 'p-good' : c.status === 'rejected' ? '' : 'p-warn') + '">' + esc(c.status) + '</span>'];
      })) : '<div class="card"><div class="empty"><b>No competitors yet</b><span>Add them below, use “Find competitors” under Market data, or run AI search checks to get suggestions.</span></div></div>';
      if (edit) html += '<div class="card"><div class="card-h"><h3>Add a competitor</h3></div><form id="ccf" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="cc-n">Company</label><input id="cc-n"></div><div class="field"><label for="cc-d">Website</label><input id="cc-d" placeholder="example.com"></div></div><button class="btn btn-p">Add</button></form></div>';
      html += '<div id="cmp-market"></div><div id="cmp-traffic"></div><div id="cmp-analysis"></div>';
      $('panel').innerHTML = html;
      loadMarket(clientId);
      loadTraffic(clientId);
      loadAnalysis(clientId, list.some(function (c) { return c.status === 'confirmed'; }));
      var after = function (r) { if (r.status !== 200) return toast(r.data.error || 'That didn’t work');
        if (r.data && r.data.analysis === 'started') toast('Added. Comparing their site now (about a minute). Traffic and the backlink gap come from the buttons under Market data.');
        else if (r.data && r.data.analysis === 'running') toast('Added. A comparison is already running; run Analyze now afterwards to include this one.');
        loadCompetitors(); };
      root.querySelectorAll('[data-cc]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/competitors/' + b.dataset.cc, { status: b.dataset.st }).then(after); }); });
      if ($('ccf')) $('ccf').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/clients/' + clientId + '/competitors', { name: $('cc-n').value, domain: $('cc-d').value }).then(after); });
    });
  }
  // Traffic estimates (DataForSEO): the client vs confirmed competitors, or any domain; history and top pages.
  function loadTraffic(clientId) {
    api('GET', '/api/clients/' + clientId + '/traffic').then(function (r) {
      var box = $('cmp-traffic'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data;
      if (!d.connected) { box.innerHTML = ''; return; }
      var role = { client: '<span class="pill p-info">client</span>', competitor: '<span class="pill">competitor</span>', other: '' };
      var bars = function (h) {
        if (!h.length) return '';
        var mx = Math.max.apply(null, h.map(function (x) { return x.organic; }).concat([1]));
        return '<svg class="spark wide" viewBox="0 0 ' + h.length * 10 + ' 30" role="img" aria-label="Organic visits by month">' + h.map(function (x, j) {
          var ht = Math.max(1, Math.round(x.organic / mx * 30)); return '<rect x="' + j * 10 + '" y="' + (30 - ht) + '" width="7" height="' + ht + '"><title>' + esc(x.month) + ': ' + num(x.organic) + '</title></rect>'; }).join('') + '</svg>';
      };
      var html = '<div class="card"><div class="card-h"><h3>Traffic estimates</h3><span class="small muted">Google, US · $' + d.spentThisMonth.toFixed(2) + ' this month</span></div><div class="card-b">' +
        '<p class="small muted">Estimated from rankings and search volumes (not real visits), refreshed at most once a day per site.</p>' +
        (d.edit ? '<div class="row"><button class="btn btn-s" id="tr-cmp">' + (d.rivals.length ? 'Compare with competitors' : 'Estimate the client\u2019s traffic') + '</button>' +
          '<form id="tr-f" class="row" novalidate><input id="tr-d" class="inline" placeholder="any-site.com" aria-label="Domain to look up"><button class="btn btn-s">Look up</button></form></div>' : '') + '</div>';
      if (d.sites.length) {
        html += '<div class="tw"><table><thead><tr><th>Site</th><th class="num">Organic visits / mo</th><th class="num">Keywords</th><th class="num">Top 10</th><th class="num">Traffic value</th><th class="num">Paid visits</th><th>12 months</th></tr></thead><tbody>' +
          d.sites.sort(function (a, b) { return (a.role === 'client' ? -1 : 0) - (b.role === 'client' ? -1 : 0) || b.organic.traffic - a.organic.traffic; }).map(function (s) {
            return '<tr><td>' + esc(s.domain) + ' ' + (role[s.role] || '') + '</td><td class="num">' + num(s.organic.traffic) + '</td><td class="num">' + num(s.organic.keywords) + '</td><td class="num">' + num(s.organic.top10) +
              '</td><td class="num">$' + num(s.organic.value) + '</td><td class="num">' + num(s.paid.traffic) + '</td><td>' + bars(s.history) + '</td></tr>'; }).join('') + '</tbody></table></div>';
        html += '<div class="card-b">' + d.sites.map(function (s) {
          return '<details class="small"><summary><b>' + esc(s.domain) + '</b> · top pages · ' + esc(when(s.at)) + '</summary>' + (s.pages.length ? '<div class="tw"><table><thead><tr><th>Page</th><th class="num">Est. visits</th><th class="num">Keywords</th></tr></thead><tbody>' +
            s.pages.map(function (p) { return '<tr><td><a href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">' + esc(p.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 70)) + '</a></td><td class="num">' + num(p.traffic) + '</td><td class="num">' + num(p.keywords) + '</td></tr>'; }).join('') +
            '</tbody></table></div>' : '<p class="muted">No pages with estimated traffic.</p>') + '</details>'; }).join('') + '</div>';
      }
      box.innerHTML = html + '</div>';
      var after = function (x) { if (x.status !== 200) toast(x.data.error || 'That didn\u2019t work'); loadTraffic(clientId); };
      if ($('tr-cmp')) $('tr-cmp').addEventListener('click', function () { this.disabled = true; this.textContent = 'Working\u2026'; api('POST', '/api/clients/' + clientId + '/traffic/compare', {}).then(after); });
      if ($('tr-f')) $('tr-f').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/clients/' + clientId + '/traffic/lookup', { domain: $('tr-d').value }).then(after); });
    });
  }
  // Market data (DataForSEO, the agency's own account): discovered competitors, their Google Ads keywords and the
  // backlink gap, plus links to their ads in the Meta Ad Library and Google Ads Transparency Center.
  // DataForSEO budget, under Market data: with a monthly budget, pulls aren't held to once a day (042).
  function budgetHtml(d) {
    var b = d.budget, auto = b && b.mode === 'auto', html = '<div><b class="small">How often data is pulled</b>';
    html += b ? '<p class="small">Budget: <b>$' + Number(b.monthlyUsd).toFixed(2) + ' a month</b> ' + (b.scope === 'agency' ? '(every client’s default)' : '(this client)') + ' · $' + Number(b.spent).toFixed(2) + ' used this month. ' +
        (auto ? '<span class="pill p-good">Auto</span> Refreshed by itself every <b>' + b.cooldownMinutes + ' min</b> (what the site ranks for, traffic beside competitors, their Google Ads keywords, the backlink gap) until the budget is used; buttons still work.'
          : '<span class="pill">Manual</span> Pulled only when someone presses a button, as often as needed until the budget is used' + (b.cooldownMinutes ? ', at least ' + b.cooldownMinutes + ' min apart.' : '.')) + '</p>'
      : '<p class="small muted">No budget: each kind of pull runs at most once or a few times a day, only when pressed. With a monthly budget, pick Manual (pull when pressed) or Auto (refreshed every so many minutes).</p>';
    if (d.owner) html += '<form id="bud-f" class="row"><label class="small" for="bud-u">$ a month</label><input id="bud-u" type="number" min="1" step="1" value="' + (b ? Number(b.monthlyUsd) : 50) + '">' +
      '<select id="bud-m" aria-label="Pull mode"><option value="manual"' + (auto ? '' : ' selected') + '>Manual</option><option value="auto"' + (auto ? ' selected' : '') + '>Auto</option></select>' +
      '<label class="small" for="bud-c" id="bud-cl">' + (auto ? 'refresh every (min)' : 'min between pulls') + '</label><input id="bud-c" type="number" min="' + (auto ? 15 : 0) + '" max="1440" value="' + (b ? b.cooldownMinutes : 60) + '">' +
      '<select id="bud-s" aria-label="Budget for"><option value="client"' + (b && b.scope === 'agency' ? '' : ' selected') + '>for this client</option><option value="agency"' + (b && b.scope === 'agency' ? ' selected' : '') + '>for every client</option></select>' +
      '<button class="btn btn-s btn-p" type="submit">Save</button>' + (b ? '<button class="btn btn-s" type="button" id="bud-off">Turn off</button>' : '') + '</form>';
    return html + '</div>';
  }
  function loadMarket(clientId) {
    api('GET', '/api/clients/' + clientId + '/market').then(function (r) {
      var box = $('cmp-market'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data, p = d.pulls || {}, html = '';
      var stamp = function (x) { return x ? '<span class="small muted">' + (x.error ? '<span class="err">' + esc(x.error) + '</span> · ' : '') + 'Last pulled ' + esc(when(x.at)) + ' by ' + esc(x.by) + ' · $' + Number(x.cost).toFixed(2) + '</span>' : ''; };
      var btn = function (id, label, ok) { return ok ? '<button class="btn btn-s" id="' + id + '">' + label + '</button>' : ''; };
      html += '<div class="card"><div class="card-h"><h3>Market data</h3><span class="small muted">' + (d.connected ? 'DataForSEO' + (d.login ? ' (' + esc(d.login) + ')' : '') + ' · $' + Number(d.spentThisMonth).toFixed(2) + ' spent for this client this month' : 'Not connected') + '</span></div><div class="card-b">';
      if (!d.connected) {
        html += '<p class="small muted">Finding competitors automatically, the Google Ads keywords they bid on, and the sites that link to them need search data. ' + BRAND + ' uses the agency’s own <b>DataForSEO</b> account (pay as you go, about 1 to 5 cents per pull; $50 minimum top-up).</p>' +
          (d.owner ? '<ol class="steps small"><li>Sign up at dataforseo.com and add funds.</li><li>Open API Access in the DataForSEO dashboard and copy the API login and API password (not your account password).</li><li>Paste them below.</li></ol>' +
            '<form id="dfs-f" class="form-grid"><div class="field"><label for="dfs-l">API login</label><input id="dfs-l" autocomplete="off"></div><div class="field"><label for="dfs-p">API password</label><input id="dfs-p" type="password" autocomplete="off"></div>' +
            '<div class="full"><p class="err" id="dfs-err"></p><button class="btn btn-p" type="submit">Connect DataForSEO</button></div></form>' : '<p class="small muted">The agency owner can connect it here.</p>');
      } else {
        html += '<div class="row">' + btn('mk-disc', 'Find competitors', d.edit) + btn('mk-ads', 'Their Google Ads keywords', d.edit && d.rivals.length) + btn('mk-bl', 'Backlink gap', d.rivals.length && can('backlinks', 'edit')) + '</div>' +
          '<p class="small muted">Each pull is charged to the agency’s DataForSEO balance. Searches are for the United States, in English.</p>' + budgetHtml(d);
      }
      html += '</div>';
      if (p.discover && p.discover.result && p.discover.result.found) html += '<div class="card-b"><b class="small">Sites that compete in Google search</b> ' + stamp(p.discover) +
        '<div class="tw"><table><thead><tr><th>Site</th><th class="num">Shared searches</th><th class="num">Their avg position</th><th class="num">Est. monthly visits</th><th class="num">Paid keywords</th></tr></thead><tbody>' +
        p.discover.result.found.map(function (x) { return '<tr><td>' + esc(x.domain) + '</td><td class="num">' + num(x.shared) + '</td><td class="num">' + (x.avgPosition || '—') + '</td><td class="num">' + num(x.traffic) + '</td><td class="num">' + num(x.paidKeywords) + '</td></tr>'; }).join('') +
        '</tbody></table></div><p class="small muted">New ones are added to the list above as suggestions to confirm or reject.</p></div>';
      if (p.ad_keywords && p.ad_keywords.result && p.ad_keywords.result.rivals) html += '<div class="card-b"><b class="small">Google Ads keywords competitors bid on</b> ' + stamp(p.ad_keywords) +
        p.ad_keywords.result.rivals.map(function (x) {
          return '<details class="small"><summary><b>' + esc(x.domain) + '</b> · ' + num(x.total) + ' paid keywords</summary>' + (x.keywords.length ? '<div class="tw"><table><thead><tr><th>Keyword</th><th class="num">Monthly searches</th><th class="num">Cost per click</th></tr></thead><tbody>' +
            x.keywords.map(function (k) { return '<tr><td>' + esc(k.keyword) + '</td><td class="num">' + num(k.volume) + '</td><td class="num">$' + Number(k.cpc).toFixed(2) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<p class="muted">No Google Ads found for this site.</p>') + '</details>';
        }).join('') + '</div>';
      if (p.backlinks && p.backlinks.result && p.backlinks.result.sites) html += '<div class="card-b"><b class="small">Backlinks side by side</b> ' + stamp(p.backlinks) +
        '<div class="tw"><table><thead><tr><th>Site</th><th class="num">Authority (of 1000)</th><th class="num">Linking sites</th><th class="num">Backlinks</th></tr></thead><tbody>' +
        p.backlinks.result.sites.map(function (x) { return '<tr><td>' + esc(x.domain) + (x.role === 'client' ? ' <span class="pill p-info">client</span>' : '') + '</td><td class="num">' + num(x.rank) + '</td><td class="num">' + num(x.referringDomains) + '</td><td class="num">' + num(x.backlinks) + '</td></tr>'; }).join('') +
        '</tbody></table></div><p class="small muted">' + num(p.backlinks.result.gap) + ' sites link to competitors but not to the client; they’re in the Backlinks tab as graded opportunities.</p></div>';
      if (d.ads.length) html += '<div class="card-b"><b class="small">Their ads</b><p class="small muted">Live ads in the public ad libraries (opens Meta and Google). Meta’s library is searched by company name; if the brand advertises under another name, search that there.</p><ul class="small">' + d.ads.map(function (a) {
        return '<li>' + esc(a.name ? a.name + ' (' + a.domain + ')' : a.domain) + ': <a href="' + esc(a.meta) + '" target="_blank" rel="noopener">Facebook and Instagram ads</a> · <a href="' + esc(a.google) + '" target="_blank" rel="noopener">Google ads</a></li>'; }).join('') + '</ul></div>';
      box.innerHTML = html + '</div>';
      if ($('bud-m')) $('bud-m').addEventListener('change', function () {
        var a = this.value === 'auto', c = $('bud-c');
        $('bud-cl').textContent = a ? 'refresh every (min)' : 'min between pulls'; c.min = a ? 15 : 0;
        if (a && Number(c.value) < 15) c.value = 60;
      });
      if ($('bud-f')) $('bud-f').addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/agency/budgets', { clientId: $('bud-s').value === 'client' ? clientId : null, monthlyUsd: Number($('bud-u').value), cooldownMinutes: Number($('bud-c').value), mode: $('bud-m').value }).then(function (x) {
          if (x.status !== 200) { toast(x.data.error); return; } toast('Budget saved'); loadMarket(clientId);
        });
      });
      if ($('bud-off')) $('bud-off').addEventListener('click', function () {
        var b = d.budget;
        if (!confirm('Turn off this budget? ' + (b.scope === 'agency' ? 'Clients without their own budget go back to the daily limits.' : 'This client then follows the budget for every client, if there is one, or the daily limits.'))) return;
        api('POST', '/api/agency/budgets', { clientId: b.scope === 'client' ? clientId : null, monthlyUsd: b.monthlyUsd, cooldownMinutes: b.cooldownMinutes, mode: b.mode, active: false }).then(function (x) {
          if (x.status !== 200) { toast(x.data.error); return; } toast('Budget turned off'); loadMarket(clientId);
        });
      });
      if ($('dfs-f')) $('dfs-f').addEventListener('submit', function (e) {
        e.preventDefault(); $('dfs-err').textContent = 'Checking with DataForSEO…';
        api('POST', '/api/agency/dataforseo', { login: $('dfs-l').value, password: $('dfs-p').value }).then(function (x) {
          if (x.status !== 200) { $('dfs-err').textContent = x.data.error; return; }
          toast('DataForSEO connected · balance $' + Number(x.data.balance).toFixed(2)); loadMarket(clientId);
        });
      });
      var run = function (id, path, msg) {
        if (!$(id)) return;
        $(id).addEventListener('click', function () {
          var b = this; b.disabled = true; b.textContent = 'Working…';
          api('POST', '/api/clients/' + clientId + '/market/' + path, {}).then(function (x) {
            if (x.status !== 200) { toast(x.data.error); loadMarket(clientId); return; }
            toast(msg(x.data) + ' · cost $' + Number(x.data.cost).toFixed(2));
            if (path === 'discover') loadCompetitors(); else loadMarket(clientId);
          });
        });
      };
      run('mk-disc', 'discover', function (x) { return x.suggested ? x.suggested + ' new competitor' + (x.suggested === 1 ? '' : 's') + ' suggested' : 'No new competitors found'; });
      run('mk-ads', 'ad-keywords', function () { return 'Ad keywords pulled'; });
      run('mk-bl', 'backlinks', function (x) { return x.added + ' new link opportunit' + (x.added === 1 ? 'y' : 'ies') + ' added to Backlinks'; });
    });
  }
  // AI studio tab: the client's own AI (or the agency's Claude key) writes landing pages, website pages and social posts.
  var AI_NAMES = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' };
  var KIND_NAMES = { landing_page: 'Landing page', site_page: 'Website page', social_post: 'Social post' };
  function xLen(t) { return Array.from(String(t).replace(/https?:\/\/\S+/g, '#'.repeat(23))).length; }
  // How to get an API key, per provider; links open the provider's own key page.
  var AI_KEY_HELP = {
    gemini: ['https://aistudio.google.com/apikey', 'Google AI Studio', ['Sign in with the client’s Google account.', 'Click <b>Create API key</b> and choose (or create) a Google Cloud project.', 'Copy the key (it starts with <span class="mono">AIza</span>) and paste it below.'],
      'Writing works on the free tier, within Google’s limits. For images, turn on billing for that project in AI Studio (<b>Set up billing</b>).'],
    openai: ['https://platform.openai.com/api-keys', 'the OpenAI platform', ['Sign in with the client’s OpenAI account.', 'Click <b>Create new secret key</b>, name it, and copy it (it starts with <span class="mono">sk-</span>). It’s shown only once.', 'Add credit under <b>Settings → Billing</b>.'],
      'For images (gpt-image-1), OpenAI also asks the organization to be verified under <b>Settings → Organization → General</b>.'],
    anthropic: ['https://console.anthropic.com/settings/keys', 'the Anthropic Console', ['Sign in with the client’s Anthropic account.', 'Click <b>Create Key</b>, name it, and copy it (it starts with <span class="mono">sk-ant-</span>). It’s shown only once.', 'Add credit under <b>Settings → Billing</b>.'],
      'Claude writes only; add Gemini or ChatGPT for images.'],
  };
  function aiKeyHelp(p, use) {
    var h = AI_KEY_HELP[p]; if (!h) return '';
    return '<div class="small"><b>Get a ' + esc(AI_NAMES[p]) + ' key</b> <span class="muted">(' + (use === 'image' ? 'for images' : 'for writing') + ')</span><ol>' +
      '<li>Open <a href="' + h[0] + '" target="_blank" rel="noopener noreferrer">' + esc(h[1]) + '</a>.</li>' + h[2].map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ol><p class="muted">' + h[3] + '</p></div>';
  }
  function loadStudio() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/studio').then(function (r) {
      var box = $('panel'); if (!box || route.client !== clientId || route.tab !== 'studio') return;
      if (r.status !== 200) { box.innerHTML = '<div class="card"><div class="empty"><span>' + esc(r.data.error) + '</span></div></div>'; return; }
      var d = r.data, html = '';
      var aiOf = function (x, img) { return '<b>' + esc(AI_NAMES[x.provider]) + '</b> · ' + esc(img ? x.imageModel : x.model) + (!img && x.imageModel ? ' <span class="small muted">(also makes images: ' + esc(x.imageModel) + ')</span>' : '') + ' <span class="small muted">added by ' + esc(x.addedBy) + '</span>'; };
      var rm = function (u) { return d.accountsEdit ? ' <button class="btn btn-s" type="button" data-sax="' + u + '">Remove</button>' : ''; };
      html += '<div class="card"><div class="card-h"><h3>This client’s AI</h3></div><div class="card-b">' +
        '<p class="small"><span class="muted">Writing (pages, posts, image descriptions, fixes):</span> ' + (d.ai ? aiOf(d.ai) + rm('text') : d.fallback ? 'the agency’s Claude key (from Ask ' + BRAND + ')' : 'none yet') + '</p>' +
        '<p class="small"><span class="muted">Images for posts:</span> ' + (d.imageAi ? aiOf(d.imageAi, true) + rm('image') : d.ai && d.ai.imageModel ? 'the writing AI (' + esc(AI_NAMES[d.ai.provider]) + ')' : (d.ai || d.fallback ? 'none yet (Claude writes only; add Gemini or ChatGPT for images)' : 'none yet')) + '</p>';
      if (d.accountsEdit) {
        html += '<details' + (d.ai || d.fallback ? '' : ' open') + '><summary class="small">Add or change an AI</summary>' +
          '<form id="sa-f" class="form-grid"><div class="field"><label for="sa-u">Use it for</label><select id="sa-u"><option value="text">Writing</option><option value="image">Images</option></select></div>' +
          '<div class="field"><label for="sa-p">AI</label><select id="sa-p"><option value="gemini">Gemini (Google AI Studio)</option><option value="openai">ChatGPT (OpenAI)</option><option value="anthropic">Claude (Anthropic)</option></select></div>' +
          '<div class="field" id="sa-mf"><label for="sa-m">Model</label><input id="sa-m" autocomplete="off"></div>' +
          '<div class="field"><label for="sa-i">Image model</label><input id="sa-i" autocomplete="off"></div>' +
          '<div class="field full" id="sa-help"></div>' +
          '<div class="field"><label for="sa-k">API key</label><input id="sa-k" type="password" autocomplete="off"></div>' +
          '<div class="full"><p class="small muted">The key is checked with the provider and kept in the secret store. The client’s account pays for what it writes and makes. Leave the model fields empty for the suggested ones.</p><p class="err" id="sa-err"></p>' +
          '<button class="btn btn-p" type="submit">Save</button></div></form></details>';
      }
      html += '</div></div>';
      var kinds = [];
      if (d.pagesEdit) kinds.push(['landing_page', 'Landing page'], ['site_page', 'Website page']);
      if (d.postsEdit) kinds.push(['social_post', 'Social posts (3 options)']);
      if (kinds.length && (d.ai || d.fallback)) {
        html += '<div class="card"><div class="card-h"><h3>Create</h3></div><div class="card-b"><form id="sg-f" class="form-grid">' +
          '<div class="field"><label for="sg-k">What</label><select id="sg-k">' + kinds.map(function (k) { return '<option value="' + k[0] + '">' + k[1] + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label for="sg-l">Link (call to action)</label><input id="sg-l" placeholder="https://"></div>' +
          '<div class="field full"><label for="sg-b">Brief</label><textarea id="sg-b" rows="4" placeholder="Who it’s for, the offer, the tone, anything it must say"></textarea></div>' +
          '<div class="field full" id="sg-nets"><label>Networks</label><label class="small"><input type="checkbox" value="facebook" checked> Facebook</label> <label class="small"><input type="checkbox" value="instagram"> Instagram</label> <label class="small"><input type="checkbox" value="x"> X</label> <label class="small"><input type="checkbox" value="linkedin"> LinkedIn</label> <label class="small"><input type="checkbox" value="google"> Google Business Profile</label></div>' +
          '<div class="full"><p class="small muted">The AI doesn’t invent prices, phone numbers or reviews: it leaves [placeholders] to fill in. Read every draft before using it.</p><p class="err" id="sg-err"></p><button class="btn btn-p" type="submit">Write it</button></div></form></div></div>';
      }
      var pages = d.drafts.filter(function (x) { return x.kind !== 'social_post'; }), posts = d.drafts.filter(function (x) { return x.kind === 'social_post'; });
      if (d.pages) {
        html += '<div class="card"><div class="card-h"><h3>Pages</h3><span class="small muted">Published pages live at ' + esc(d.publicBase) + '… (no scripts or forms; not indexed by search engines)</span></div>';
        html += pages.length ? '<div class="tw"><table><thead><tr><th>Page</th><th>Status</th><th>Written</th><th></th></tr></thead><tbody>' + pages.map(function (p) {
          var st = p.status === 'published' ? '<span class="pill p-ok">Live</span>' + (p.changedSincePublish ? ' <span class="pill p-warn">Edited since</span>' : '') + '<div class="small"><a href="' + esc(p.url) + '" target="_blank" rel="noopener">' + esc(p.url) + '</a></div>'
            : p.status === 'unpublished' ? '<span class="pill">Taken down</span>' : '<span class="pill p-info">Draft</span>';
          var acts = '<a class="btn btn-s" href="/studio/preview/' + esc(p.id) + '" target="_blank" rel="noopener">Preview</a> <a class="btn btn-s" href="/studio/preview/' + esc(p.id) + '?download=1">Download</a>';
          if (d.pagesEdit) acts += ' <button class="btn btn-s" data-sedit="' + esc(p.id) + '">Edit</button>';
          if (d.mayPublish) acts += ' <button class="btn btn-s" data-spub="' + esc(p.id) + '">' + (p.status === 'published' ? 'Update live page' : 'Publish') + '</button>';
          if (d.pagesEdit && p.status === 'published') acts += ' <button class="btn btn-s" data-sdown="' + esc(p.id) + '">Take down</button>';
          return '<tr><td><b>' + esc(p.title || 'Untitled') + '</b><div class="small muted">' + esc(KIND_NAMES[p.kind]) + ' · ' + esc(AI_NAMES[p.provider]) + ' ' + esc(p.model) + '</div><div id="se-' + esc(p.id) + '"></div></td><td>' + st + '</td><td class="small">' + esc(when(p.createdAt)) + '<div class="muted">' + esc(p.createdBy) + '</div></td><td>' + acts + '</td></tr>';
        }).join('') + '</tbody></table></div>' + (!d.mayPublish && d.pagesEdit ? '<p class="small muted card-b">Your agency asks for someone with Site health approve access to publish pages.</p>' : '')
          : '<div class="empty"><span>No pages yet.</span></div>';
        html += '</div>';
      }
      if (d.posts) {
        html += '<div class="card"><div class="card-h"><h3>Social drafts</h3></div>';
        html += posts.length ? posts.map(function (p) {
          var imgOk = d.postsEdit && (d.imageAi || (d.ai && d.ai.imageModel));
          return '<div class="card-b"><div class="small muted">' + esc((p.networks || []).map(netName).join(', ')) + ' · ' + esc(when(p.createdAt)) + ' · ' + esc(p.createdBy) + '</div>' +
            '<div class="field"><textarea rows="4" id="sp-' + esc(p.id) + '"' + (d.postsEdit ? '' : ' readonly') + '>' + esc(p.content) + '</textarea></div>' +
            ((p.networks || []).indexOf('x') >= 0 ? '<div class="small muted" id="spn-' + esc(p.id) + '"></div>' : '') +
            (p.imageUrl ? '<img class="thumb" src="' + esc(p.imageUrl) + '" alt="AI image for this post">' : '') +
            (d.postsEdit ? '<div class="row"><button class="btn btn-s" data-ssave="' + esc(p.id) + '">Save</button>' + (imgOk ? ' <button class="btn btn-s" data-simg="' + esc(p.id) + '">' + (p.imageUrl ? 'New image' : 'Make an image') + '</button>' : '') +
              ' <button class="btn btn-p" data-ssoc="' + esc(p.id) + '">Send to Social</button></div>' : '') + '</div>';
        }).join('') : '<div class="empty"><span>No social drafts yet.</span></div>';
        html += '</div>';
      }
      box.innerHTML = html;

      // Wiring
      box.querySelectorAll('[data-sax]').forEach(function (b) { b.addEventListener('click', function () {
        if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Confirm remove'; b.classList.add('btn-p'); return; }
        api('POST', '/api/clients/' + clientId + '/studio/ai/disconnect', { purpose: b.dataset.sax }).then(function (x) { if (x.status !== 200) { toast(x.data.error); return; } toast('Removed'); loadStudio(); });
      }); });
      if ($('sa-f')) {
        var setDefaults = function () {
          var u = $('sa-u').value, p = $('sa-p').value;
          $('sa-p').querySelector('[value=anthropic]').disabled = u === 'image';
          if (u === 'image' && p === 'anthropic') { $('sa-p').value = p = 'gemini'; }
          $('sa-mf').hidden = u === 'image';
          $('sa-m').placeholder = d.defaults[p].text; $('sa-i').placeholder = d.defaults[p].image || 'Claude doesn’t make images'; $('sa-i').disabled = p === 'anthropic';
          $('sa-help').innerHTML = aiKeyHelp(p, u);
        };
        var fill = function () { var x = $('sa-u').value === 'image' ? d.imageAi : d.ai; $('sa-m').value = x && x.model || ''; $('sa-i').value = x && x.imageModel || ''; if (x) $('sa-p').value = x.provider; };
        fill(); setDefaults();
        $('sa-u').addEventListener('change', function () { fill(); setDefaults(); });
        $('sa-p').addEventListener('change', function () { $('sa-m').value = ''; $('sa-i').value = ''; setDefaults(); });
        $('sa-f').addEventListener('submit', function (e) {
          e.preventDefault(); $('sa-err').textContent = 'Checking the key…';
          api('POST', '/api/clients/' + clientId + '/studio/ai', { purpose: $('sa-u').value, provider: $('sa-p').value, model: $('sa-m').value, imageModel: $('sa-i').value, key: $('sa-k').value }).then(function (x) {
            if (x.status !== 200) { $('sa-err').textContent = x.data.error; return; }
            toast(AI_NAMES[x.data.provider] + ' connected for ' + (x.data.purpose === 'image' ? 'images' : 'writing')); loadStudio();
          });
        });
      }
      if ($('sg-f')) {
        var nets = function () { $('sg-nets').hidden = $('sg-k').value !== 'social_post'; };
        nets(); $('sg-k').addEventListener('change', nets);
        $('sg-f').addEventListener('submit', function (e) {
          e.preventDefault();
          var btn = this.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Writing… (up to a minute)'; $('sg-err').textContent = '';
          var n = []; $('sg-nets').querySelectorAll('input:checked').forEach(function (c) { n.push(c.value); });
          api('POST', '/api/clients/' + clientId + '/studio/generate', { kind: $('sg-k').value, brief: $('sg-b').value, linkUrl: $('sg-l').value, networks: n }).then(function (x) {
            btn.disabled = false; btn.textContent = 'Write it';
            if (x.status !== 200) { $('sg-err').textContent = x.data.error; return; }
            toast(x.data.ids.length > 1 ? x.data.ids.length + ' drafts written' : 'Draft written'); loadStudio();
          });
        });
      }
      box.querySelectorAll('[data-spub]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true;
        api('POST', '/api/studio/' + b.dataset.spub + '/publish', {}).then(function (x) { if (x.status !== 200) { toast(x.data.error); b.disabled = false; return; } toast('Live at ' + x.data.url); loadStudio(); });
      }); });
      box.querySelectorAll('[data-sdown]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/studio/' + b.dataset.sdown + '/unpublish', {}).then(function (x) { if (x.status !== 200) { toast(x.data.error); return; } toast('Page taken down'); loadStudio(); });
      }); });
      box.querySelectorAll('[data-sedit]').forEach(function (b) { b.addEventListener('click', function () {
        var id = b.dataset.sedit, slot = $('se-' + id);
        if (slot.innerHTML) { slot.innerHTML = ''; return; }
        fetch('/studio/preview/' + id, { credentials: 'same-origin' }).then(function (r) { return r.text(); }).then(function (t) {
          slot.innerHTML = '<div class="field"><label for="st-' + id + '">HTML</label><textarea rows="14" class="mono" id="st-' + id + '"></textarea></div><button class="btn btn-s" id="ss-' + id + '">Save page</button>';
          $('st-' + id).value = t;
          $('ss-' + id).addEventListener('click', function () {
            api('POST', '/api/studio/' + id, { content: $('st-' + id).value }).then(function (x) { if (x.status !== 200) { toast(x.data.error); return; } toast('Saved. Publish again to update the live page.'); loadStudio(); });
          });
        });
      }); });
      posts.forEach(function (p) {
        var ta = $('sp-' + p.id), cnt = $('spn-' + p.id);
        if (ta && cnt) { var upd = function () { var n = xLen(p.linkUrl && ta.value.indexOf(p.linkUrl) < 0 ? ta.value + '\n\n' + p.linkUrl : ta.value); cnt.textContent = 'X: ' + n + ' of 280 characters (a link counts as 23)'; cnt.className = 'small ' + (n > 280 ? 'err' : 'muted'); }; upd(); ta.addEventListener('input', upd); }
      });
      box.querySelectorAll('[data-ssave]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/studio/' + b.dataset.ssave, { content: $('sp-' + b.dataset.ssave).value }).then(function (x) { toast(x.status === 200 ? 'Saved' : x.data.error); });
      }); });
      box.querySelectorAll('[data-simg]').forEach(function (b) { b.addEventListener('click', function () {
        b.disabled = true; b.textContent = 'Making the image…';
        api('POST', '/api/studio/' + b.dataset.simg + '/image', {}).then(function (x) { if (x.status !== 200) { toast(x.data.error); b.disabled = false; b.textContent = 'Make an image'; return; } toast('Image made'); loadStudio(); });
      }); });
      box.querySelectorAll('[data-ssoc]').forEach(function (b) { b.addEventListener('click', function () {
        var id = b.dataset.ssoc;
        api('POST', '/api/studio/' + id, { content: $('sp-' + id).value }).then(function (s) {
          if (s.status !== 200) { toast(s.data.error); return; }
          api('POST', '/api/studio/' + id + '/to-social', {}).then(function (x) {
            if (x.status !== 200) { toast(x.data.error); return; }
            toast('Draft added to the Social tab' + (x.data.xTooLong ? ' (too long for X: shorten it there)' : ''));
          });
        });
      }); });
    });
  }
  // Video tab: the client's video library, FFmpeg edits on the server, and projects for Final Cut Pro / DaVinci Resolve.
  var SHAPE_NAMES = { original: 'Original shape', square: 'Square 1:1 (feed)', vertical: 'Vertical 9:16 (Reels, Stories, TikTok)', landscape: 'Landscape 16:9 (YouTube)' };
  var videoTimer = null;
  function mmss(s) { s = Math.round(s); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
  function mb(b) { return b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.max(0.1, b / 1048576).toFixed(1) + ' MB'; }
  function loadVideo() {
    var clientId = route.client;
    clearTimeout(videoTimer);
    api('GET', '/api/clients/' + clientId + '/videos').then(function (r) {
      var box = $('panel'); if (!box || route.client !== clientId || route.tab !== 'video') return;
      if (r.status !== 200) { box.innerHTML = '<div class="card"><div class="empty"><span>' + esc(r.data.error) + '</span></div></div>'; return; }
      var d = r.data, html = '';
      if (d.edit) html += '<div class="card"><div class="card-h"><h3>Upload a video</h3></div><div class="card-b">' +
        '<p class="small muted">MP4 or MOV up to 2 GB and 30 minutes: straight from a phone, or exported from Final Cut Pro, Premiere, DaVinci Resolve (free), CapCut (free) or iMovie (free).</p>' +
        '<div class="row"><input type="file" id="vu-f" accept="video/mp4,video/quicktime,.mp4,.mov,.m4v"> <button class="btn btn-p" id="vu-b">Upload</button></div><p class="small" id="vu-s"></p></div></div>';
      html += '<div class="card"><div class="card-h"><h3>Videos</h3><span class="small muted">Edits make a new copy; the original is kept.</span></div>';
      if (!d.videos.length) html += '<div class="empty"><span>No videos yet.</span></div>';
      d.videos.forEach(function (v) {
        var meta = v.status === 'ready' ? mmss(v.duration) + ' · ' + v.width + '×' + v.height + ' · ' + mb(v.bytes) + (v.hasAudio ? '' : ' · no sound')
          : v.status === 'processing' ? '<span class="pill p-info">Editing…</span>' : '<span class="pill p-warn">Failed</span> <span class="err">' + esc(v.error || '') + '</span>';
        html += '<div class="card-b vid"><div class="vid-row">' + (v.thumb ? '<img class="thumb" src="' + esc(v.thumb) + '" alt="">' : '') + '<div><b>' + esc(v.name || 'Video') + '</b>' +
          (v.source === 'edit' ? ' <span class="pill">Edited copy</span>' : '') + '<div class="small muted">' + meta + '</div><div class="small muted">' + esc(when(v.createdAt)) + ' · ' + esc(v.createdBy) + '</div>';
        if (v.status === 'ready') {
          html += '<div class="row"><button class="btn btn-s" data-vplay="' + esc(v.id) + '">Play</button> <a class="btn btn-s" href="' + esc(v.url) + '" download>Download video</a> ' +
            '<a class="btn btn-s" href="/api/videos/' + esc(v.id) + '/fcpxml">Final Cut / Resolve project</a>' + (d.edit ? ' <button class="btn btn-s" data-vedit="' + esc(v.id) + '">Edit</button> <button class="btn btn-s" data-vrm="' + esc(v.id) + '">Remove</button>' : '') + '</div>';
        } else if (v.status === 'failed' && d.edit) html += '<div class="row"><button class="btn btn-s" data-vrm="' + esc(v.id) + '">Remove</button></div>';
        html += '</div></div><div id="vp-' + esc(v.id) + '"></div><div id="ve-' + esc(v.id) + '"></div></div>';
      });
      html += '<div class="card-b"><details class="small"><summary>Editing in Final Cut Pro or DaVinci Resolve</summary><ol class="steps small">' +
        '<li>Download the video and its Final Cut / Resolve project, and keep both files in the same folder.</li>' +
        '<li>Final Cut Pro: File › Import › XML. DaVinci Resolve (free): File › Import › Timeline. If it asks where the clip is, choose the downloaded video.</li>' +
        '<li>A trimmed copy opens as the full original with the same cut, so you can still change it.</li>' +
        '<li>When you’re done, export (H.264 MP4 or MOV) and upload the result here.</li></ol></details></div></div>';
      box.innerHTML = html;

      if ($('vu-b')) $('vu-b').addEventListener('click', function () {
        var f = $('vu-f').files[0], s = $('vu-s'), btn = this;
        if (!f) { s.textContent = 'Choose a video first.'; return; }
        if (f.size > d.maxUploadBytes) { s.textContent = 'Videos can be up to 2 GB.'; return; }
        btn.disabled = true;
        var x = new XMLHttpRequest();
        x.open('POST', '/api/clients/' + clientId + '/videos/upload?name=' + encodeURIComponent(f.name));
        x.setRequestHeader('x-requested-with', 'ordix');
        x.setRequestHeader('content-type', f.type || 'application/octet-stream');
        x.upload.onprogress = function (e) { if (e.lengthComputable) s.textContent = 'Uploading… ' + Math.round(e.loaded * 100 / e.total) + '%'; };
        x.onload = function () {
          btn.disabled = false;
          var res = {}; try { res = JSON.parse(x.responseText); } catch (e) { /* not JSON */ }
          if (x.status !== 200) { s.textContent = res.error || 'The upload didn’t finish. Try again.'; return; }
          toast('Video uploaded'); loadVideo();
        };
        x.onerror = function () { btn.disabled = false; s.textContent = 'The upload didn’t finish. Check the connection and try again.'; };
        s.textContent = 'Uploading…'; x.send(f);
      });
      box.querySelectorAll('[data-vplay]').forEach(function (b) { b.addEventListener('click', function () {
        var v = d.videos.find(function (x) { return x.id === b.dataset.vplay; }), slot = $('vp-' + v.id);
        if (slot.innerHTML) { slot.innerHTML = ''; return; }
        var el = document.createElement('video'); el.controls = true; el.preload = 'metadata'; el.src = v.url; el.className = 'player'; slot.appendChild(el);
      }); });
      box.querySelectorAll('[data-vrm]').forEach(function (b) { b.addEventListener('click', function () {
        if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Click again to delete the file'; return; }
        api('POST', '/api/videos/' + b.dataset.vrm + '/remove', {}).then(function (x) { if (x.status !== 200) { toast(x.data.error); return; } toast('Video removed'); loadVideo(); });
      }); });
      box.querySelectorAll('[data-vedit]').forEach(function (b) { b.addEventListener('click', function () {
        var v = d.videos.find(function (x) { return x.id === b.dataset.vedit; }), slot = $('ve-' + v.id), id = v.id;
        if (slot.innerHTML) { slot.innerHTML = ''; return; }
        slot.innerHTML = '<form class="form-grid" id="vf-' + id + '">' +
          '<div class="field"><label for="vs-' + id + '">Start (seconds)</label><input id="vs-' + id + '" type="number" min="0" step="0.1" value="0"></div>' +
          '<div class="field"><label for="vn-' + id + '">End (seconds)</label><input id="vn-' + id + '" type="number" min="0" step="0.1" value="' + Number(v.duration).toFixed(1) + '"></div>' +
          '<div class="field"><label for="vh-' + id + '">Shape</label><select id="vh-' + id + '">' + Object.keys(SHAPE_NAMES).map(function (k) { return '<option value="' + k + '">' + SHAPE_NAMES[k] + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label for="vi-' + id + '">Fit</label><select id="vi-' + id + '"><option value="crop">Crop to fill</option><option value="pad">Fit inside (black bars)</option></select></div>' +
          '<div class="field"><label for="vz-' + id + '">Size</label><select id="vz-' + id + '"><option value="1080">1080p</option><option value="720">720p (smaller)</option></select></div>' +
          '<div class="field"><label><input type="checkbox" id="vm-' + id + '"> Remove the sound</label></div>' +
          '<div class="full"><button class="btn btn-p" type="submit">Make edited copy</button></div></form>';
        $('vf-' + id).addEventListener('submit', function (e) {
          e.preventDefault();
          api('POST', '/api/videos/' + id + '/edit', { start: Number($('vs-' + id).value), end: Number($('vn-' + id).value), shape: $('vh-' + id).value, fit: $('vi-' + id).value,
            size: Number($('vz-' + id).value), mute: $('vm-' + id).checked }).then(function (x) {
            if (x.status !== 200) { toast(x.data.error); return; }
            toast('Editing on the server. The copy appears here when it’s ready.'); loadVideo();
          });
        });
      }); });
      if (d.videos.some(function (v) { return v.status === 'processing'; }))
        videoTimer = setTimeout(function () { if (route.tab === 'video' && route.client === clientId) loadVideo(); }, 4000);
    });
  }
  // Infrastructure tab (agency owner only): the client's Cloudflare, GitHub, GoDaddy and AWS, with the same
  // propose → approve with a code → (confirm) → run rules as Ordix Ops.
  var INFRA_NAMES = { cloudflare: 'Cloudflare', github: 'GitHub', godaddy: 'GoDaddy', aws: 'AWS' };
  var INFRA_HELP = {
    cloudflare: 'Cloudflare › My Profile › API Tokens › Create token: Zone › DNS › Edit and Zone › Zone › Read for this client’s zone only, plus Account › Cloudflare Pages › Edit if you list Pages projects.',
    github: 'GitHub › Settings › Developer settings › Fine-grained tokens: only the listed repositories, Contents read and write.',
    godaddy: 'developer.godaddy.com/keys › Create a Production key. Paste {"key":"…","secret":"…"}. GoDaddy opens its DNS API only to some accounts (for example ones with many domains); if it refuses, move the DNS to Cloudflare.',
    aws: 'An IAM user in the client’s own AWS account with only the Lightsail, S3 or SES permissions it needs. Paste {"id":"AKIA…","secret":"…"}. The health platform’s AWS account is always refused.'
  };
  function loadInfra() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/infra').then(function (r) {
      var box = $('panel'); if (!box || route.client !== clientId || route.tab !== 'infra') return;
      if (r.status !== 200) { box.innerHTML = '<div class="card"><div class="empty"><span>' + esc(r.data.error) + '</span></div></div>'; return; }
      var d = r.data, s = d.scope || { cloudflareZones: [], pagesProjects: [], githubRepos: [], godaddyDomains: [], awsAccount: null, awsRegion: 'us-east-2', awsServices: [] };
      var c = clients.find(function (x) { return x.id === clientId; }) || {};
      var opt = function (v, l) { return '<option value="' + esc(v) + '">' + esc(l || v) + '</option>'; };
      var flat = function (mm) { return Object.keys(mm).reduce(function (a, k) { return a.concat(mm[k].map(function (x) { return [k, x]; })); }, []); };
      var open = d.actions.filter(function (a) { return a.status === 'proposed' || (a.status === 'approved' && a.destructive); });
      var html = '<div class="card"><div class="card-h"><h3>Waiting for your approval</h3><span class="small muted">Only you (the agency owner) see this tab</span></div>' + (open.length ? open.map(function (a) {
        var act = a.status === 'proposed'
          ? '<form class="row" data-iappr="' + a.id + '"><input class="inline" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Authenticator code" aria-label="Authenticator code"><button class="btn btn-s btn-p">Approve' + (a.destructive ? '' : ' and run') + '</button><button type="button" class="btn btn-s" data-irej="' + a.id + '">Reject</button></form>'
          : '<form class="row" data-iconf="' + a.id + '"><input class="inline grow" placeholder="Type ' + esc(a.target) + ' to confirm" aria-label="Type the target to confirm"><button class="btn btn-s btn-p">Confirm and run</button><button type="button" class="btn btn-s" data-irej="' + a.id + '">Reject</button></form>';
        return '<div class="card-b"><b>' + esc(a.summary) + '</b> ' + (a.destructive ? '<span class="pill p-bad">needs a second confirmation</span>' : '') +
          '<div class="small muted">' + esc(INFRA_NAMES[a.provider]) + ' ' + esc(a.action) + ' · proposed by ' + esc(a.proposedBy) + '</div><pre class="draft" data-idiff="' + a.id + '"></pre>' + act + '</div>';
      }).join('') : '<div class="empty"><span>Nothing to approve.</span></div>') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Look something up</h3></div><form id="inf-read" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="ir-w">What</label><select id="ir-w">' + flat(d.reads).map(function (x) { return opt(x[0] + '|' + x[1], INFRA_NAMES[x[0]] + ': ' + x[1]); }).join('') + '</select></div>' +
        '<div class="field"><label for="ir-t">Target</label><input id="ir-t" placeholder="zone, Pages project, owner/repo or domain"></div>' +
        '<div class="field"><label for="ir-p">Options (JSON)</label><input id="ir-p" placeholder=\'{"path":"index.html"}\'></div></div><button class="btn btn-s">Look up</button><pre class="draft" id="ir-out" hidden></pre></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Propose a change</h3><span class="small muted">You see the diff and approve it before anything happens</span></div><form id="inf-prop" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="ip-a">Action</label><select id="ip-a">' + flat(d.actionsAvailable).map(function (x) { return opt(x[0] + '|' + x[1], INFRA_NAMES[x[0]] + ': ' + x[1]); }).join('') + '</select></div>' +
        '<div class="field"><label for="ip-t">Target</label><input id="ip-t" placeholder="zone, Pages project, owner/repo, domain or instance"></div>' +
        '<div class="field full"><label for="ip-p">Details (JSON)</label><input id="ip-p" placeholder=\'{"type":"TXT","name":"@","content":"…"}\'></div></div><button class="btn btn-s">Propose</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Recent changes</h3></div>' + (d.actions.length ? '<div class="tw"><table><thead><tr><th>Change</th><th>Status</th><th>Result</th></tr></thead><tbody>' +
        d.actions.map(function (a) { return '<tr><td>' + esc(a.summary) + '<div class="small muted">' + esc(a.proposedBy) + (a.approvedBy ? ' · approved by ' + esc(a.approvedBy) : '') + '</div></td>' +
          '<td><span class="pill ' + ({ done: 'p-good', failed: 'p-bad', rejected: '', proposed: 'p-warn', approved: 'p-info' }[a.status] || '') + '">' + esc(a.status) + '</span></td><td class="small mono">' + esc(a.result ? JSON.stringify(a.result) : '') + '</td></tr>'; }).join('') +
        '</tbody></table></div>' : '<div class="empty"><span>No changes yet.</span></div>') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Allowed list</h3><span class="small muted">' + BRAND + ' can only look at and change what’s listed here</span></div><form id="inf-scope" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="is-z">Cloudflare zones</label><input id="is-z" placeholder="' + esc(c.domain || 'example.com') + '"></div>' +
        '<div class="field"><label for="is-pp">Cloudflare Pages projects</label><input id="is-pp"></div>' +
        '<div class="field"><label for="is-g">GitHub repositories</label><input id="is-g" placeholder="owner/repo"></div>' +
        '<div class="field"><label for="is-gd">GoDaddy domains</label><input id="is-gd" placeholder="' + esc(c.domain || 'example.com') + '"></div>' +
        '<div class="field"><label for="is-aa">AWS account</label><input id="is-aa" placeholder="12 digits"></div>' +
        '<div class="field"><label for="is-ar">AWS region</label><input id="is-ar"></div>' +
        '<div class="field"><label for="is-as">AWS services</label><input id="is-as" placeholder="lightsail, s3, ses"></div></div><button class="btn btn-s">Save allowed list</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>Credentials</h3><span class="small muted">Kept in the secret store; give each one only what the list needs</span></div><div class="card-b">' +
        (d.credentials.length ? d.credentials.map(function (k) { return '<div class="row small"><b>' + esc(INFRA_NAMES[k.provider]) + '</b> ' + esc(k.note || '') + ' <span class="muted">added by ' + esc(k.addedBy) + '</span> <button class="btn btn-s" data-irev="' + k.id + '">Revoke</button></div>'; }).join('') : '<p class="small muted">None yet.</p>') +
        '<form id="inf-cred" class="form-grid"><div class="field"><label for="ic-p">Service</label><select id="ic-p">' + opt('cloudflare', 'Cloudflare API token') + opt('github', 'GitHub fine-grained token') + opt('godaddy', 'GoDaddy API key (JSON)') + opt('aws', 'AWS access key (JSON)') + '</select></div>' +
        '<div class="field"><label for="ic-s">Token or key</label><input id="ic-s" type="password" autocomplete="off"></div><div class="field"><label for="ic-n">What it can do</label><input id="ic-n" placeholder="DNS edit for example.com"></div>' +
        '<div class="full"><p class="small muted" id="ic-h"></p><button class="btn btn-s">Save credential</button></div></form></div></div>';
      box.innerHTML = html;
      open.forEach(function (a) { var pre = box.querySelector('[data-idiff="' + a.id + '"]'); if (pre) pre.textContent = a.diff; });
      $('is-z').value = s.cloudflareZones.join(', '); $('is-pp').value = s.pagesProjects.join(', '); $('is-g').value = s.githubRepos.join(', '); $('is-gd').value = s.godaddyDomains.join(', ');
      $('is-aa').value = s.awsAccount || ''; $('is-ar').value = s.awsRegion || 'us-east-2'; $('is-as').value = s.awsServices.join(', ');
      var help = function () { $('ic-h').textContent = INFRA_HELP[$('ic-p').value]; }; help(); $('ic-p').addEventListener('change', help);
      var after = function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); if (x.data && x.data.status === 'failed') toast('Failed: ' + x.data.error); else if (x.data && x.data.status) toast(x.data.status === 'approved' ? 'Approved; confirm to run it' : 'Done'); loadInfra(); };
      var json = function (v) { try { return v.trim() ? JSON.parse(v) : {}; } catch (e) { toast('Details must be JSON'); return null; } };
      box.querySelectorAll('[data-iappr]').forEach(function (fm) { fm.addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/infra/actions/' + fm.dataset.iappr + '/approve', { code: fm.querySelector('input').value }).then(after); }); });
      box.querySelectorAll('[data-iconf]').forEach(function (fm) { fm.addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/infra/actions/' + fm.dataset.iconf + '/confirm', { target: fm.querySelector('input').value }).then(after); }); });
      box.querySelectorAll('[data-irej]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/infra/actions/' + b.dataset.irej + '/reject', {}).then(after); }); });
      box.querySelectorAll('[data-irev]').forEach(function (b) { b.addEventListener('click', function () { api('POST', '/api/infra/credentials/' + b.dataset.irev + '/revoke', {}).then(after); }); });
      $('inf-read').addEventListener('submit', function (e) { e.preventDefault(); var w = $('ir-w').value.split('|'), p = json($('ir-p').value); if (!p) return;
        api('POST', '/api/clients/' + clientId + '/infra/read', { provider: w[0], what: w[1], target: $('ir-t').value, params: p }).then(function (x) {
          $('ir-out').textContent = x.status === 200 ? (x.data && typeof x.data.text === 'string' ? x.data.text : JSON.stringify(x.data, null, 2)) : x.data.error; $('ir-out').hidden = false; }); });
      $('inf-prop').addEventListener('submit', function (e) { e.preventDefault(); var a = $('ip-a').value.split('|'), p = json($('ip-p').value); if (!p) return;
        api('POST', '/api/clients/' + clientId + '/infra/actions', { provider: a[0], action: a[1], target: $('ip-t').value, params: p }).then(function (x) { if (x.status === 200) toast('Proposed. Check the diff and approve it.'); after(x.status === 200 ? { status: 200, data: {} } : x); }); });
      $('inf-scope').addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/infra/scope', { cloudflareZones: $('is-z').value, pagesProjects: $('is-pp').value, githubRepos: $('is-g').value, godaddyDomains: $('is-gd').value,
          awsAccount: $('is-aa').value.trim(), awsRegion: $('is-ar').value.trim(), awsServices: $('is-as').value }).then(function (x) { if (x.status === 200) toast('Allowed list saved'); after(x.status === 200 ? { status: 200, data: {} } : x); }); });
      $('inf-cred').addEventListener('submit', function (e) { e.preventDefault();
        api('POST', '/api/clients/' + clientId + '/infra/credentials', { provider: $('ic-p').value, secret: $('ic-s').value, note: $('ic-n').value }).then(function (x) { if (x.status === 200) toast('Credential saved'); after(x.status === 200 ? { status: 200, data: {} } : x); }); });
    });
  }
  var CHANGE_KIND = { new_page: 'New page', rewrite: 'Rewrite', schema: 'Schema', link: 'Internal links', speed: 'Speed' };
  function loadAnalysis(clientId, hasConfirmed) {
    api('GET', '/api/clients/' + clientId + '/competitors/analysis').then(function (r) {
      var box = $('cmp-analysis'); if (!box || route.client !== clientId) return;
      if (r.status !== 200) return;
      var d = r.data, edit = can('competitors', 'edit'), appr = can('competitors', 'approve'), html = '';
      html += '<div class="card"><div class="card-h"><h3>Site comparison</h3>' + (edit && hasConfirmed ? '<button class="btn btn-s" id="cmp-run"' + (d.running ? ' disabled' : '') + '>' + (d.running ? 'Analyzing…' : 'Analyze now') + '</button>' : '') + '</div>' +
        (d.sites.length ? '<div class="tw"><table><thead><tr><th>Site</th><th class="num">Pages read</th><th class="num">Avg words</th><th class="num">Response</th><th>Structured data</th></tr></thead><tbody>' + d.sites.map(function (x) {
          return '<tr><td>' + esc(x.domain) + (x.role === 'client' ? ' <span class="pill p-info">client</span>' : '') + (x.error ? '<div class="small muted">' + esc(x.error) + '</div>' : '') + '</td><td class="num">' + num(x.pages) +
            (x.blocked ? '<div class="small muted">' + num(x.blocked) + ' blocked by robots.txt</div>' : '') + '</td><td class="num">' + (x.avgWords ? num(x.avgWords) : '—') + '</td><td class="num">' + (x.medianMs ? num(x.medianMs) + ' ms' : '—') +
            '</td><td>' + esc((x.schemaTypes || []).join(', ') || 'none') + '</td></tr>'; }).join('') + '</tbody></table></div>'
          : '<div class="empty"><span>' + (hasConfirmed ? 'Run an analysis to compare the client’s site with confirmed competitors. Only public pages are read, robots.txt is obeyed, and no text is copied.' : 'Confirm at least one competitor to compare sites.') + '</span></div>') + '</div>';
      if (d.queue.length) html += '<div class="card"><div class="card-h"><h3>Proposed changes</h3><span class="small muted">Nothing changes on the site until it’s approved</span></div><div class="tw"><table><thead><tr><th>Change</th><th>Why</th><th>Status</th></tr></thead><tbody>' +
        d.queue.map(function (c) {
          var act = c.status === 'proposed' && appr ? '<button class="btn btn-s btn-p" data-chg="' + c.id + '" data-st="approved">Approve</button> <button class="btn btn-s" data-chg="' + c.id + '" data-st="rejected">Reject</button>'
            : c.status === 'approved' && edit ? '<span class="pill p-good">approved</span> <button class="btn btn-s" data-chg="' + c.id + '" data-st="done">Mark done</button>'
            : '<span class="pill ' + (c.status === 'done' ? 'p-good' : c.status === 'approved' ? 'p-info' : 'p-warn') + '">' + esc(c.status) + '</span>';
          var ex = (c.evidence && c.evidence.examples || []).slice(0, 2).map(function (u) { return '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(u.replace(/^https?:\/\//, '')) + '</a>'; }).join('<br>');
          return '<tr><td><span class="pill">' + esc(CHANGE_KIND[c.kind] || c.kind) + '</span> ' + esc(c.title) + '</td><td class="small">' + esc(c.detail) + (ex ? '<div class="muted">' + ex + '</div>' : '') + '</td><td>' + act + '</td></tr>';
        }).join('') + '</tbody></table></div></div>';
      box.innerHTML = html;
      if ($('cmp-run')) $('cmp-run').addEventListener('click', function () {
        api('POST', '/api/clients/' + clientId + '/competitors/analyze', {}).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); toast('Analyzing; this takes a few minutes'); loadAnalysis(clientId, hasConfirmed); setTimeout(function () { loadAnalysis(clientId, hasConfirmed); }, 60000); });
      });
      box.querySelectorAll('[data-chg]').forEach(function (b) { b.addEventListener('click', function () {
        api('POST', '/api/changes/' + b.dataset.chg, { status: b.dataset.st }).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); loadAnalysis(clientId, hasConfirmed); });
      }); });
    });
  }
  // Backlinks tab: graded link opportunities and hand-tracked outreach (Ordix never sends or buys links).
  var BL_KIND = { directory: 'Directory', association: 'Association', citation_source: 'Cited by AI', competitor_link: 'Competitor link', local: 'Local listing', industry: 'Industry site', media: 'Media', other: 'Other' };
  var BL_Q = { high: ['High', 'p-good'], medium: ['Medium', 'p-info'], low: ['Low', ''], avoid: ['Avoid', 'p-bad'] };
  var BL_ST = ['new', 'drafting', 'contacted', 'replied', 'won', 'lost', 'skipped'];
  // Backlink analytics (DataForSEO): the client's or any domain's profile, history, strongest links, anchors, lost links.
  var lpShown = {};
  function loadLinkProfile(clientId, show) {
    api('GET', '/api/clients/' + clientId + '/link-profile').then(function (r) {
      var box = $('bl-profile'); if (!box || route.client !== clientId || r.status !== 200) return;
      var d = r.data;
      if (!d.connected) { box.innerHTML = ''; return; }
      if (show) lpShown[clientId] = show;
      var cur = d.profiles.find(function (p) { return p.domain === lpShown[clientId]; }) || d.profiles.find(function (p) { return p.role === 'client'; }) || d.profiles[0];
      var html = '<div class="card"><div class="card-h"><h3>Backlink analytics</h3><span class="small muted">$' + d.spentThisMonth.toFixed(2) + ' this month</span></div><div class="card-b">' +
        (d.edit ? '<div class="row"><button class="btn btn-s" id="lp-own">' + (d.client ? 'Analyze ' + esc(d.client) : 'Analyze the client') + '</button>' +
          d.rivals.map(function (x) { return '<button class="btn btn-s" data-lpd="' + esc(x) + '">' + esc(x) + '</button>'; }).join('') +
          '<form id="lp-f" class="row" novalidate><input id="lp-d" class="inline" placeholder="any-site.com" aria-label="Domain to analyze"><button class="btn btn-s">Analyze</button></form></div>' : '') +
        (d.profiles.length > 1 ? '<div class="row small">Showing: ' + d.profiles.map(function (p) { return '<button class="btn btn-s" data-lps="' + esc(p.domain) + '"' + (p === cur ? ' aria-pressed="true"' : '') + '>' + esc(p.domain) + '</button>'; }).join('') + '</div>' : '') + '</div>';
      if (cur) {
        var s = cur.summary, h = cur.history, mx = Math.max.apply(null, h.map(function (x) { return x.referringDomains; }).concat([1]));
        html += '<div class="card-b"><div class="tiles">' +
          '<div class="card tile"><span class="k">Authority (of 1000)</span><span class="v">' + num(s.authority) + '</span></div>' +
          '<div class="card tile"><span class="k">Linking sites</span><span class="v">' + num(s.referringDomains) + '</span></div>' +
          '<div class="card tile"><span class="k">Backlinks</span><span class="v">' + num(s.backlinks) + '</span></div>' +
          '<div class="card tile"><span class="k">Followed links</span><span class="v">' + (s.followShare == null ? '\u2014' : s.followShare + '%') + '</span></div>' +
          '<div class="card tile"><span class="k">Spam score</span><span class="v">' + num(s.spamScore) + '</span></div></div>' +
          '<p class="small muted">' + esc(cur.domain) + ' · ' + esc(when(cur.at)) + ' by ' + esc(cur.by) + '</p>' +
          (h.length ? '<p class="small"><b>Linking sites, 12 months</b></p><svg class="spark wide" viewBox="0 0 ' + h.length * 10 + ' 30" role="img" aria-label="Linking sites by month">' + h.map(function (x, j) {
            var ht = Math.max(1, Math.round(x.referringDomains / mx * 30)); return '<rect x="' + j * 10 + '" y="' + (30 - ht) + '" width="7" height="' + ht + '"><title>' + esc(x.month) + ': ' + num(x.referringDomains) + ' (+' + num(x.newDomains) + ' / \u2212' + num(x.lostDomains) + ')</title></rect>'; }).join('') + '</svg>' : '') + '</div>';
        // Long anchors and addresses are cut to a short column; hover (or tab to) one to see all of it.
        var clip = function (t) { return '<span class="clip" tabindex="0" title="' + esc(t) + '">' + esc(t) + '</span>'; };
        var link = function (u, label) { return u ? '<a class="clip" href="' + esc(u) + '" title="' + esc(u) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(label) + '</a>' : clip(label); };
        var TEXT_COLS = ['From', 'Anchor', 'Anchor text', 'Site'];
        var sec = function (title, cols, rows) { var nm = function (i) { return TEXT_COLS.indexOf(cols[i]) < 0 ? ' class="num"' : ''; };
          return rows.length ? '<details class="card-b small"><summary><b>' + esc(title) + '</b> (' + rows.length + ')</summary><div class="tw"><table class="lp-t"><thead><tr>' +
          cols.map(function (c, i) { return '<th' + nm(i) + '>' + c + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.map(function (r) { return '<tr>' + r.map(function (c, i) { return '<td' + nm(i) + '>' + c + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div></details>' : ''; };
        html += sec('Strongest links (one per site)', ['From', 'Anchor', 'Authority', 'Followed', 'First seen'], cur.links.map(function (l) { return [link(l.fromUrl, l.from), clip(l.anchor || '\u2014'), num(l.authority), l.follow ? 'Yes' : 'No', esc(l.firstSeen || '')]; })) +
          sec('Top anchors', ['Anchor text', 'Linking sites', 'Backlinks'], cur.anchors.map(function (a) { return [clip(a.anchor || '(no text)'), num(a.referringDomains), num(a.backlinks)]; })) +
          sec('Top linking sites', ['Site', 'Authority', 'Backlinks', 'First seen'], cur.domains.map(function (x) { return [clip(x.domain), num(x.authority), num(x.backlinks), esc(x.firstSeen || '')]; })) +
          sec('Links lost in the last 90 days', ['From', 'Anchor', 'Authority', 'Lost'], cur.lost.map(function (l) { return [link(l.fromUrl, l.from), clip(l.anchor || '\u2014'), num(l.authority), esc(l.lostOn || '')]; }));
      } else html += '<div class="card-b"><p class="muted small">No analysis yet. Each analysis is charged to the agency\u2019s DataForSEO balance and reused for 20 hours.</p></div>';
      box.innerHTML = html + '</div>';
      var go = function (domain, btn) { if (btn) { btn.disabled = true; btn.textContent = 'Working\u2026'; }
        api('POST', '/api/clients/' + clientId + '/link-profile', { domain: domain }).then(function (x) { if (x.status !== 200) toast(x.data.error || 'That didn\u2019t work'); loadLinkProfile(clientId, x.status === 200 ? x.data.domain : null); }); };
      if ($('lp-own')) $('lp-own').addEventListener('click', function () { go('', this); });
      box.querySelectorAll('[data-lpd]').forEach(function (b) { b.addEventListener('click', function () { go(b.dataset.lpd, b); }); });
      box.querySelectorAll('[data-lps]').forEach(function (b) { b.addEventListener('click', function () { loadLinkProfile(clientId, b.dataset.lps); }); });
      if ($('lp-f')) $('lp-f').addEventListener('submit', function (e) { e.preventDefault(); go($('lp-d').value); });
    });
  }
  function loadBacklinks() {
    var clientId = route.client;
    api('GET', '/api/clients/' + clientId + '/backlinks').then(function (r) {
      if (!$('panel') || route.client !== clientId) return;
      if (r.status !== 200) { $('panel').innerHTML = '<div class="card"><div class="empty"><b>' + esc((r.data || {}).error) + '</b></div></div>'; return; }
      var edit = can('backlinks', 'edit'), list = r.data || [];
      var count = function (q) { return list.filter(function (o) { return o.quality === q; }).length; };
      var won = list.filter(function (o) { return o.status === 'won'; }).length;
      var html = '<div class="card"><div class="card-h"><h3>Link opportunities</h3>' + (edit ? '<button class="btn btn-s btn-p" id="bl-find">Find opportunities</button>' : '') + '</div>' +
        '<div class="card-b small muted">' + num(count('high')) + ' high · ' + num(count('medium')) + ' medium · ' + num(count('low')) + ' low · ' + num(count('avoid')) + ' to avoid · ' + num(won) + ' links won. ' +
        'Outreach is tracked here; ' + BRAND + ' never sends email or buys links.</div>';
      if (list.length) html += '<div class="tw"><table><thead><tr><th>Site</th><th>Quality</th><th>Why</th><th>Outreach</th></tr></thead><tbody>' + list.map(function (o) {
        var q = BL_Q[o.quality] || [o.quality, ''];
        var why = esc((o.reasons || []).join('; ')) + (o.competitors && o.competitors.length ? '<div class="muted">Links to ' + esc(o.competitors.join(', ')) + '</div>' : '');
        var out = o.quality === 'avoid' ? '<span class="muted small">Don’t pursue</span>' : edit
          ? '<select class="inline" data-bls="' + o.id + '" aria-label="Outreach status for ' + esc(o.domain) + '">' + BL_ST.map(function (s) { return '<option' + (s === o.status ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select> ' +
            '<button class="btn btn-s" data-bld="' + o.id + '">' + (o.draft ? 'Show draft' : 'Draft email') + '</button>'
          : '<span class="pill">' + esc(o.status) + '</span>';
        return '<tr><td>' + (o.url ? '<a href="' + esc(o.url) + '" target="_blank" rel="noopener">' + esc(o.name) + '</a>' : esc(o.name)) + '<div class="small muted">' + esc(BL_KIND[o.kind] || o.kind) + ' · ' + esc(o.domain) + '</div></td>' +
          '<td><span class="pill ' + q[1] + '">' + q[0] + '</span></td><td class="small">' + why + '</td><td>' + out + '<div class="small" id="bld-' + o.id + '" hidden></div></td></tr>';
      }).join('') + '</tbody></table></div>';
      else html += '<div class="empty"><span>Find opportunities adds the directories and associations for this client’s industry and sites AI answers cite. Fill in the industry and services on the AI search tab first.</span></div>';
      html += '</div>';
      if (edit) html += '<div class="card"><div class="card-h"><h3>Add sites</h3></div><div class="card-b">' +
        '<form id="blf" class="row" novalidate><input id="bl-u" class="grow" placeholder="example.com or a page address" aria-label="Website"><select id="bl-k" class="inline" aria-label="Kind">' +
        Object.keys(BL_KIND).map(function (k) { return '<option value="' + k + '">' + BL_KIND[k] + '</option>'; }).join('') + '</select><button class="btn btn-s">Add</button></form>' +
        '<p class="small muted">Import a CSV of linking sites exported from any SEO tool (Ahrefs, Semrush, Moz) or from Search Console’s Links report.</p>' +
        '<form id="bli" class="row" novalidate><select id="bl-of" class="inline" aria-label="Whose links"><option value="competitor">A competitor’s links</option><option value="client">The client’s own links</option></select>' +
        '<input id="bl-c" class="grow" placeholder="competitor.com" aria-label="Competitor"><input id="bl-f" type="file" accept=".csv,.tsv,.txt" aria-label="CSV file"><button class="btn btn-s">Import</button></form></div></div>';
      $('panel').innerHTML = '<div id="bl-profile"></div>' + html;
      loadLinkProfile(clientId);
      var after = function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); if (x.data && typeof x.data.added === 'number') toast(x.data.added + ' added'); loadBacklinks(); };
      if ($('bl-find')) $('bl-find').addEventListener('click', function () { api('POST', '/api/clients/' + clientId + '/backlinks/discover', {}).then(after); });
      if ($('blf')) $('blf').addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/clients/' + clientId + '/backlinks', { url: $('bl-u').value, kind: $('bl-k').value }).then(after); });
      if ($('bl-of')) $('bl-of').addEventListener('change', function () { $('bl-c').hidden = $('bl-of').value === 'client'; });
      if ($('bli')) $('bli').addEventListener('submit', function (e) {
        e.preventDefault(); var f = $('bl-f').files[0]; if (!f) return toast('Choose a CSV file');
        if (f.size > 1900000) return toast('That file is too large; keep it under 2 MB');
        f.text().then(function (csv) { api('POST', '/api/clients/' + clientId + '/backlinks/import', { csv: csv, of: $('bl-of').value, competitor: $('bl-c').value }).then(after); });
      });
      root.querySelectorAll('[data-bls]').forEach(function (s) { s.addEventListener('change', function () {
        api('POST', '/api/backlinks/' + s.dataset.bls, { status: s.value }).then(function (x) { if (x.status !== 200) { toast(x.data.error || 'That didn’t work'); loadBacklinks(); } else toast('Saved'); });
      }); });
      root.querySelectorAll('[data-bld]').forEach(function (b) { b.addEventListener('click', function () {
        var o = list.find(function (x) { return x.id === b.dataset.bld; }), box = $('bld-' + b.dataset.bld);
        var show = function (t) { box.innerHTML = '<pre class="draft"></pre><span class="muted">Copy this into your own email; edit before sending.</span>'; box.querySelector('pre').textContent = t; box.hidden = false; };
        if (o.draft) return show(o.draft);
        api('POST', '/api/backlinks/' + o.id, { draft: true }).then(function (x) { if (x.status !== 200) return toast(x.data.error || 'That didn’t work'); o.draft = x.data.draft; show(x.data.draft); });
      }); });
    });
  }
  function table(title, cols, rows) {
    return '<div class="card"><div class="card-h"><h3>' + esc(title) + '</h3></div><div class="tw"><table><thead><tr>' + cols.map(function (c, i) { return '<th' + (i ? ' class="num"' : '') + '>' + c + '</th>'; }).join('') +
      '</tr></thead><tbody>' + rows.map(function (r) { return '<tr>' + r.map(function (c, i) { return '<td' + (i ? ' class="num"' : '') + '>' + c + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div></div>';
  }
  function lineChart(weeks, opt) {
    opt = opt || { unit: 'clicks', fmt: num };
    var W = 960, H = 260, L = 52, R = 16, T = 12, B = 30, vals = weeks.map(function (w) { return w.clicks; });
    var step = Math.max(1, Math.ceil(Math.max.apply(null, vals.concat([4])) / 4 / 10) * 10), mx = step * 4;
    var x = function (i) { return L + i * (W - L - R) / (vals.length - 1); }, y = function (v) { return T + (1 - v / mx) * (H - T - B); };
    var g = '', i;
    for (i = 0; i <= 4; i++) g += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(step * i) + '" y2="' + y(step * i) + '"/><text x="' + (L - 8) + '" y="' + (y(step * i) + 4) + '" text-anchor="end">' + esc(opt.fmt(step * i)) + '</text>';
    for (i = 0; i < weeks.length; i += 3) g += '<text x="' + x(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(new Date(weeks[i].weekEnding + 'T12:00').toLocaleDateString([], { month: 'short', day: 'numeric' })) + '</text>';
    var pts = vals.map(function (v, i) { return x(i).toFixed(1) + ',' + y(v).toFixed(1); });
    var hits = vals.map(function (v, i) { var w = (W - L - R) / (vals.length - 1); return '<rect data-i="' + i + '" x="' + (x(i) - w / 2) + '" y="' + T + '" width="' + w + '" height="' + (H - T - B) + '" fill="transparent"/>'; }).join('');
    return '<div class="chart-wrap" data-unit="' + esc(opt.unit) + '" data-weeks="' + esc(JSON.stringify(weeks)) + '"><svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + (opt.unit === 'spend' ? 'Ad spend' : 'Clicks from Google') + ' by week">' + g +
      '<path class="area" d="M' + x(0) + ',' + y(0) + ' L' + pts.join(' L') + ' L' + x(vals.length - 1) + ',' + y(0) + ' Z"/><polyline class="line" points="' + pts.join(' ') + '"/>' +
      '<circle class="dot" cx="' + x(vals.length - 1) + '" cy="' + y(vals[vals.length - 1]) + '" r="4.5"/><line class="cross" y1="' + T + '" y2="' + (H - B) + '" visibility="hidden"/>' + hits + '</svg><div class="tip" hidden></div></div>';
  }
  function wireChart() {
    root.querySelectorAll('.chart-wrap').forEach(function (wrap) {
      var weeks = JSON.parse(wrap.dataset.weeks), svg = wrap.querySelector('svg'), tip = wrap.querySelector('.tip'), cross = svg.querySelector('.cross');
      svg.querySelectorAll('rect[data-i]').forEach(function (rect) {
        rect.addEventListener('mouseenter', function () {
          var i = +rect.dataset.i, p = svg.querySelector('.line').getAttribute('points').split(' ')[i].split(','), sx = svg.getBoundingClientRect().width / 960;
          cross.setAttribute('x1', p[0]); cross.setAttribute('x2', p[0]); cross.setAttribute('visibility', 'visible');
          tip.style.left = (p[0] * sx) + 'px'; tip.style.top = (p[1] * sx) + 'px';
          var v = wrap.dataset.unit === 'spend' ? '$' + num(weeks[i].clicks) + ' spent' : num(weeks[i].clicks) + ' clicks';
          tip.textContent = 'Week ending ' + new Date(weeks[i].weekEnding + 'T12:00').toLocaleDateString([], { month: 'short', day: 'numeric' }) + ': ' + v; tip.hidden = false;
        });
      });
      svg.addEventListener('mouseleave', function () { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
    });
  }

  // Team
  // API keys: read-only keys that act as you (your access, your clients) for the /v1 API and the MCP server.
  function loadApiKeys(fresh) {
    api('GET', '/api/api-keys').then(function (r) {
      if (r.status !== 200) return shell('<div class="empty"><b>' + esc((r.data || {}).error) + '</b></div>');
      var d = r.data, base = location.origin, when = function (t) { return t ? new Date(t).toLocaleDateString() : '—'; };
      var html = '<div class="page-head"><div><h1>API and MCP</h1><p>Read-only keys for your own scripts, dashboards and AI assistants. A key sees exactly what you see and can’t change anything.</p></div></div>';
      html += '<div class="card"><div class="card-h"><h3>Looker Studio</h3></div><div class="card-b"><p class="small">Build dashboards from ' + BRAND + ' data: open your agency’s ' + BRAND + ' connector link in Looker Studio, paste a key, then choose a client and a dataset (Search Console, tracked keywords, site health, GA4 channels and AI visits, web analytics, Google reviews). The agency sets the connector up once; the steps are in <span class="mono">connectors/looker-studio/README.md</span>.</p></div></div>';
      if (fresh) html += '<div class="card"><div class="card-h"><h3>Your new key</h3></div><div class="card-b"><p class="small">Copy it now. ' + BRAND + ' stores only a fingerprint, so it won’t be shown again.</p>' +
        '<pre class="draft mono" id="ak-new"></pre><button class="btn btn-s" id="ak-copy">Copy key</button></div></div>';
      html += '<div class="card"><div class="card-h"><h3>Keys</h3></div>' + (d.keys.length ? '<div class="tw"><table><thead><tr><th>Name</th>' + (d.owner ? '<th>Person</th>' : '') +
        '<th>Key</th><th>Created</th><th>Expires</th><th>Last used</th><th></th></tr></thead><tbody>' + d.keys.map(function (k) {
          var dead = k.expiresAt && new Date(k.expiresAt) < new Date();
          return '<tr><td>' + esc(k.name) + '</td>' + (d.owner ? '<td>' + esc(k.person || '') + '</td>' : '') + '<td class="mono">' + esc(k.prefix) + '…</td><td>' + when(k.createdAt) +
            '</td><td>' + (k.expiresAt ? when(k.expiresAt) : 'never') + '</td><td>' + when(k.lastUsedAt) + '</td><td>' +
            (k.revokedAt ? '<span class="pill">revoked</span>' : dead ? '<span class="pill">expired</span>' : '<button class="btn btn-s" data-akrev="' + esc(k.id) + '">Revoke</button>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' : '<div class="empty"><span>No keys yet.</span></div>') + '</div>';
      html += '<div class="card"><div class="card-h"><h3>Create a key</h3></div><form id="ak-f" class="card-b" novalidate><div class="form-grid">' +
        '<div class="field"><label for="ak-n">Name</label><input id="ak-n" maxlength="80" placeholder="e.g. Claude on my laptop" required></div>' +
        '<div class="field"><label for="ak-d">Expires</label><select id="ak-d"><option value="30">in 30 days</option><option value="90" selected>in 90 days</option><option value="365">in a year</option><option value="0">never</option></select></div>' +
        '</div><p class="small muted">Up to ' + d.max + ' active keys each.</p><p class="err" id="ak-e" role="alert"></p><button class="btn btn-p">Create key</button></form></div>';
      html += '<div class="card"><div class="card-h"><h3>How to use it</h3></div><div class="card-b small">' +
        '<p><b>MCP server</b> (Claude, ChatGPT, Cursor and other AI assistants): add a remote server with this URL and the header <span class="mono">Authorization: Bearer &lt;your key&gt;</span>.</p><pre class="draft mono">' + esc(base + '/mcp') + '</pre>' +
        '<p>In Claude Code:</p><pre class="draft mono">' + esc('claude mcp add --transport http ordix ' + base + '/mcp --header "Authorization: Bearer <your key>"') + '</pre>' +
        '<p><b>REST API</b>: GET requests with the same header, for example</p><pre class="draft mono">' + esc('curl -H "Authorization: Bearer <your key>" ' + base + '/v1/clients') + '</pre>' +
        '<p class="muted">Then <span class="mono">/v1/clients/&lt;id&gt;/seo</span>, <span class="mono">/keywords</span>, <span class="mono">/site</span>, <span class="mono">/backlinks</span>, <span class="mono">/competitors</span>, <span class="mono">/web-analytics</span>, <span class="mono">/gbp</span> and more. 300 requests a minute per key.</p></div></div>';
      shell(html);
      if (fresh) { $('ak-new').textContent = fresh; $('ak-copy').addEventListener('click', function () { navigator.clipboard.writeText(fresh); this.textContent = 'Copied'; }); }
      $('ak-f').addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/api-keys', { name: $('ak-n').value.trim(), days: Number($('ak-d').value) }).then(function (c) {
          if (c.status !== 200 && c.status !== 201) { $('ak-e').textContent = (c.data || {}).error || 'Could not create the key'; return; }
          loadApiKeys(c.data.key);
        });
      });
      root.querySelectorAll('[data-akrev]').forEach(function (b) {
        b.addEventListener('click', function () { b.disabled = true; api('POST', '/api/api-keys/' + b.dataset.akrev + '/revoke', {}).then(function () { loadApiKeys(); }); });
      });
    });
  }

  function loadTeam() {
    api('GET', '/api/team').then(function (r) {
      if (r.status !== 200) return shell('<div class="empty"><b>' + esc(r.data.error) + '</b></div>');
      shell(viewTeam(r.data)); wireTeam(r.data);
    });
  }
  function viewTeam(team) {
    var edit = can('team', 'edit');
    var head = '<tr><th>Person</th><th>Works on</th>' + AREAS.map(function (a) { return '<th>' + a[1] + '</th>'; }).join('') + '<th>Status</th></tr>';
    var rows = team.map(function (m) {
      var cells = AREAS.map(function (a) {
        var lvl = m.access[a[0]];
        var locked = !edit || m.isOwner || !m.active || (m.clientId && AGENCY_ONLY.indexOf(a[0]) >= 0);
        if (locked) return '<td>' + (lvl === 'none' ? '<span class="muted">none</span>' : esc(lvl)) + '</td>';
        return '<td><select class="inline" aria-label="' + esc(m.name + ': ' + a[1]) + '" data-acc="' + esc(m.id) + '" data-mod="' + a[0] + '">' +
          LEVELS.map(function (l) { return '<option' + (l === lvl ? ' selected' : '') + '>' + l + '</option>'; }).join('') + '</select></td>';
      }).join('');
      var status = m.isOwner ? '<span class="pill p-info">Owner</span>' : !edit || m.id === S.workspace.membershipId ? (m.active ? '<span class="pill p-good">Active</span>' : '<span class="pill">Inactive</span>')
        : '<button class="btn btn-s" data-active="' + esc(m.id) + '" data-to="' + (!m.active) + '">' + (m.active ? 'Deactivate' : 'Reactivate') + '</button>';
      return '<tr><td><b>' + esc(m.name) + '</b><div class="muted small">' + esc(m.title) + ' · ' + esc(m.email) + '</div></td><td>' + esc(m.client || 'Agency') + '</td>' + cells + '<td>' + status + '</td></tr>';
    }).join('');
    var tpl = S.templates.map(function (t) { return '<option value="' + esc(t.key) + '" data-client-level="' + t.clientLevel + '">' + esc(t.title) + (t.clientLevel ? ' (client team)' : '') + '</option>'; }).join('');
    var form = edit ? '<div class="card"><div class="card-h"><h3>Add a person</h3><span class="muted small">Pick a starting role; adjust any area afterwards</span></div><form id="tf" class="card-b" novalidate><div class="form-grid">' +
      '<div class="field"><label for="t-name">Full name</label><input id="t-name" autocomplete="off"></div>' +
      '<div class="field"><label for="t-email">Email</label><input id="t-email" type="email" autocomplete="off"></div>' +
      '<div class="field"><label for="t-role">Starting role</label><select id="t-role">' + tpl + '</select></div>' +
      '<div class="field" id="t-client-f" hidden><label for="t-client">Client</label><select id="t-client">' + clients.map(function (c) { return '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>'; }).join('') + '</select></div>' +
      '</div><p class="err" id="t-err"></p><div><button class="btn btn-p" type="submit">Add person</button></div><div id="t-pass"></div></form></div>' : '';
    if (S.workspace.isOwner && !S.workspace.clientId) form += '<div class="card"><div class="card-h"><h3>Add an owner</h3><span class="muted small">Owners have full access to everything, billing and team included</span></div>' +
      '<form id="of" class="card-b" novalidate><div class="form-grid">' +
      '<div class="field"><label for="o-name">Full name</label><input id="o-name" autocomplete="off"></div>' +
      '<div class="field"><label for="o-email">Email</label><input id="o-email" type="email" autocomplete="off"></div>' +
      '<div class="field"><label for="o-for">Owner of</label><select id="o-for"><option value="">The whole agency</option>' + clients.map(function (c) { return '<option value="' + esc(c.id) + '">' + esc(c.name) + ' only</option>'; }).join('') + '</select>' +
      '<span class="small muted">A client owner has full access to that client only: never other clients, billing, team or branding.</span></div>' +
      '<div class="field"><label for="o-pass">Password for their first sign-in</label><div class="row"><input id="o-pass" autocomplete="new-password" spellcheck="false" placeholder="At least 12 characters"><button class="btn btn-s" type="button" id="o-gen">Generate</button></div>' +
      '<span class="small muted">They can keep it or choose their own when they first sign in.</span></div>' +
      '</div><p class="err" id="o-err"></p><div><button class="btn btn-p" type="submit">Add owner</button></div><div id="o-msg"></div></form></div>';
    return '<div class="page-head"><div><h1>Team and access</h1><p>Each person gets none, view, edit or approve for each area. Client teams never see margins, team or branding.</p></div></div>' +
      form + '<div class="card"><div class="tw"><table><thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div></div>';
  }
  function wireTeam() {
    root.querySelectorAll('[data-acc]').forEach(function (s) {
      s.addEventListener('change', function () {
        api('POST', '/api/team/' + s.dataset.acc + '/access', { module: s.dataset.mod, level: s.value }).then(function (r) {
          toast(r.status === 200 ? 'Access updated' : r.data.error); if (r.status !== 200) loadTeam();
        });
      });
    });
    root.querySelectorAll('[data-active]').forEach(function (b) {
      b.addEventListener('click', function () {
        api('POST', '/api/team/' + b.dataset.active + '/active', { active: b.dataset.to === 'true' }).then(function (r) { toast(r.status === 200 ? 'Saved' : r.data.error); loadTeam(); });
      });
    });
    if ($('of')) {
      $('o-gen').addEventListener('click', function () {
        var abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', a = new Uint32Array(16), out = '';
        crypto.getRandomValues(a); for (var i = 0; i < a.length; i++) out += abc.charAt(a[i] % abc.length);
        $('o-pass').value = out;
      });
      $('of').addEventListener('submit', function (e) {
        e.preventDefault();
        var name = $('o-name').value.trim(), email = $('o-email').value.trim(), typed = $('o-pass').value, forId = $('o-for').value;
        var forName = forId ? $('o-for').selectedOptions[0].textContent.replace(/ only$/, '') : '';
        if (!typed && !confirm('No password entered. Generate one for them?')) return;
        api('POST', '/api/team/owner', { fullName: name, email: email, password: typed, clientId: forId }).then(function (r) {
          if (r.status !== 200) { $('o-err').textContent = r.data.error; return; }
          var first = name.split(/\s+/)[0] || name, agency = forName || S.agency.name, url = location.origin + '/', product = BRAND;   // owner request 2026-12-11: invites name the product (BRAND), client owners included
          var msg = r.data.password
            ? 'Hi ' + first + ', I added you as an owner of ' + agency + ' on ' + product + '.\n\nSign in: ' + url + '\nEmail: ' + email + '\nPassword: ' + r.data.password +
              '\n\nWhen you first sign in you’ll set up an authenticator app, then you can keep this password or choose your own.'
            : 'Hi ' + first + ', I added you as an owner of ' + agency + ' on ' + product + '.\n\nSign in with your usual login at ' + url + ' and choose ' + agency + ' as the workspace.';
          loadTeam();
          setTimeout(function () {
            if (!$('o-msg')) return;
            $('o-msg').innerHTML = '<div class="notice"><b>Send this to ' + esc(email) + '</b>' + (r.data.password ? '<span class="small muted">The password is shown only now. Send it by text or email, then close this page.</span>' : '<span class="small muted">' + esc(email) + ' already has a sign-in, so no password is needed.</span>') +
              '<div class="copy-box"><pre id="o-text">' + esc(msg) + '</pre><button class="btn btn-s copy-btn" type="button" id="o-copy" aria-label="Copy message" title="Copy">\u2398 Copy</button></div>' +
              '<div class="row small"><a href="mailto:' + encodeURIComponent(email) + '?subject=' + encodeURIComponent('You’re an owner of ' + agency) + '&body=' + encodeURIComponent(msg) + '">Open in email</a>' +
              '<a href="sms:?&body=' + encodeURIComponent(msg) + '">Open in Messages</a></div></div>';
            $('o-copy').addEventListener('click', function () {
              var done = function () { $('o-copy').textContent = '\u2713 Copied'; setTimeout(function () { if ($('o-copy')) $('o-copy').textContent = '\u2398 Copy'; }, 2000); };
              if (navigator.clipboard) navigator.clipboard.writeText(msg).then(done, function () { selectText(); });
              else selectText();
              function selectText() { var rg = document.createRange(); rg.selectNodeContents($('o-text')); var sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg); try { document.execCommand('copy'); done(); } catch (x) {} }
            });
          }, 300);
        });
      });
    }
    if (!$('tf')) return;
    var syncClient = function () { $('t-client-f').hidden = $('t-role').selectedOptions[0].dataset.clientLevel !== 'true'; };
    $('t-role').addEventListener('change', syncClient); syncClient();
    $('tf').addEventListener('submit', function (e) {
      e.preventDefault();
      var clientLevel = !$('t-client-f').hidden;
      if (clientLevel && !clients.length) { $('t-err').textContent = 'Add a client first'; return; }
      api('POST', '/api/team', { fullName: $('t-name').value, email: $('t-email').value, template: $('t-role').value, clientId: clientLevel ? $('t-client').value : '' }).then(function (r) {
        if (r.status !== 200) { $('t-err').textContent = r.data.error; return; }
        var email = $('t-email').value;
        loadTeam();
        setTimeout(function () {
          if (!$('t-pass')) return;
          $('t-pass').innerHTML = r.data.temporaryPassword
            ? '<div class="notice"><b>Send these sign-in details to ' + esc(email) + '</b><span>Temporary password, shown once:</span><p class="secret">' + esc(r.data.temporaryPassword) +
              '</p><span class="muted small">They’ll set up an authenticator app and choose their own password at first sign-in.</span></div>'
            : '<div class="notice"><b>' + esc(email) + ' already has a sign-in</b><span class="muted">They’ll see your agency as a workspace the next time they sign in.</span></div>';
        }, 300);
      });
    });
  }

  // Branding
  function viewBranding() {
    var colors = ['#0A7A6A', '#2557C9', '#6E3FA8', '#B4322A', '#B86E00', '#1F2937'];
    return '<div class="page-head"><div><h1>Branding</h1><p>What your clients see: the portal, reports and emails carry your name and color, never ' + BRAND + '.</p></div></div>' +
      '<div class="card"><form id="bf" class="card-b" novalidate>' +
      '<div class="field"><label for="b-name">Agency name</label><input id="b-name" value="' + esc(S.agency.name) + '"></div>' +
      '<div class="field"><label for="b-portal">Portal address (optional)</label><input id="b-portal" placeholder="portal.youragency.com" value="' + esc(S.agency.portalDomain || '') + '"></div>' +
      '<div class="field"><span class="small"><b>Brand color</b></span><div class="swatches">' + colors.map(function (c) {
        return '<button type="button" class="sw" data-color="' + c + '" aria-label="Use ' + c + '" aria-pressed="' + (c.toLowerCase() === S.agency.brandColor.toLowerCase()) + '"></button>'; }).join('') + '</div></div>' +
      '<p class="err" id="b-err"></p><div><button class="btn btn-p" type="submit">Save branding</button></div></form></div>';
  }
  function wireBranding() {
    var color = S.agency.brandColor;
    root.querySelectorAll('.sw').forEach(function (b) {
      b.style.background = b.dataset.color;
      b.addEventListener('click', function () {
        color = b.dataset.color; setBrand(color);
        root.querySelectorAll('.sw').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      });
    });
    $('bf').addEventListener('submit', function (e) {
      e.preventDefault();
      api('POST', '/api/agency/branding', { name: $('b-name').value, brandColor: color, portalDomain: $('b-portal').value }).then(function (r) {
        if (r.status !== 200) { $('b-err').textContent = r.data.error; return; }
        toast('Branding saved'); loadApp();
      });
    });
  }

  // Billing (the agency owner; off unless the server has Stripe set up)
  function billingNotice() {
    var b = S.billing, owner = S.workspace.isOwner && !S.workspace.clientId;
    if (!b || route.page === 'billing') return '';
    var go = owner ? '<button class="btn btn-s" data-page="billing">Billing</button>' : '';
    if (!b.mayAct) return '<div class="notice bad" role="status"><span>' + BRAND + ' is read-only: the agency\u2019s subscription has lapsed. Nothing is deleted, and you can still pause and stop things.' +
      (owner ? '' : ' Ask the agency owner to renew it.') + '</span>' + go + '</div>';
    if (owner && b.standing === 'grace') return '<div class="notice warn" role="status"><span>A payment didn\u2019t go through. Update the card by ' + esc(new Date(b.graceUntil).toLocaleDateString()) + ' to keep ' + BRAND + ' running.</span>' + go + '</div>';
    if (owner && b.standing === 'trial' && b.trialEndsAt && new Date(b.trialEndsAt) - Date.now() < 5 * 864e5)
      return '<div class="notice" role="status"><span>Your free trial ends ' + esc(new Date(b.trialEndsAt).toLocaleDateString()) + '.</span>' + go + '</div>';
    return '';
  }
  function loadBilling() {
    api('GET', '/api/billing').then(function (r) {
      if (r.status !== 200) return shell('<div class="empty"><b>' + esc(r.data.error) + '</b></div>');
      var b = r.data, date = function (x) { return x ? new Date(x).toLocaleDateString() : '\u2014'; };
      var price = b.price && b.price.amount != null ? new Intl.NumberFormat([], { style: 'currency', currency: b.price.currency.toUpperCase() }).format(b.price.amount / 100) + ' per client per ' + b.price.interval : '';
      var STAND = { comped: ['Free', 'p-good'], trial: ['Free trial', 'p-info'], active: ['Active', 'p-good'], grace: ['Payment failed', 'p-warn'], lapsed: ['Lapsed (read-only)', 'p-bad'] };
      var st = STAND[b.standing] || [b.standing, ''];
      var head = '<div class="page-head"><div><h1>Billing</h1><p>Your ' + BRAND + ' subscription. Card details stay with Stripe; ' + BRAND + ' never sees them.</p></div></div>';
      if (b.plan === 'comped') return shell(head + '<div class="card"><div class="card-b"><p><span class="pill p-good">Free</span> Your agency doesn\u2019t pay for ' + BRAND + (b.compReason ? ' (' + esc(b.compReason) + ')' : '') + '.</p></div></div>');
      var tiles = '<div class="tiles">' +
        '<div class="card tile"><span class="k">Status</span><span class="v small"><span class="pill ' + st[1] + '">' + esc(st[0]) + '</span></span></div>' +
        '<div class="card tile"><span class="k">Active clients</span><span class="v">' + esc(String(b.activeClients)) + '</span></div>' +
        '<div class="card tile"><span class="k">' + (b.hasSubscription ? (b.cancelAtPeriodEnd ? 'Ends' : 'Renews') : 'Trial ends') + '</span><span class="v small">' + esc(date(b.hasSubscription ? b.periodEnd : b.trialEndsAt)) + '</span></div></div>';
      var body = '<div class="card"><div class="card-b">' + (price ? '<p>' + esc(price) + '. The number of clients updates on its own (prorated) as you add clients.</p>' : '') +
        (b.standing === 'grace' ? '<p class="err">A payment didn\u2019t go through. Update your card by ' + esc(date(b.graceUntil)) + ', or ' + BRAND + ' becomes read-only (nothing is deleted).</p>' : '') +
        (b.standing === 'lapsed' ? '<p class="err">' + BRAND + ' is read-only until the subscription is renewed. Nothing has been deleted.</p>' : '') +
        '<p class="err" id="bl-err"></p><div class="row">' +
        (b.hasSubscription ? '' : '<button class="btn btn-p" id="bl-start">' + (b.standing === 'lapsed' ? 'Renew subscription' : 'Start subscription') + '</button> ') +
        (b.canManage ? '<button class="btn btn-s" id="bl-portal">Manage card, invoices and cancellation</button>' : '') + '</div></div></div>';
      shell(head + tiles + body);
      function go(path, btn) {
        btn.disabled = true;
        api('POST', path, {}).then(function (x) { if (x.status === 200 && /^https:\/\//.test(x.data.url)) location.href = x.data.url; else { btn.disabled = false; $('bl-err').textContent = x.data.error || 'Try again'; } });
      }
      if ($('bl-start')) $('bl-start').addEventListener('click', function () { go('/api/billing/checkout', this); });
      if ($('bl-portal')) $('bl-portal').addEventListener('click', function () { go('/api/billing/portal', this); });
    });
  }

  // Activity
  function loadActivity() {
    api('GET', '/api/activity').then(function (r) {
      if (r.status !== 200) return shell('<div class="empty"><b>' + esc(r.data.error) + '</b></div>');
      shell('<div class="page-head"><div><h1>Activity log</h1><p>Every change in your agency, with who made it. Entries can’t be edited or deleted.</p></div></div>' +
        '<div class="card"><div class="card-b"><ul class="log">' + (r.data.length ? r.data.map(function (a) {
          return '<li><span class="muted small">' + esc(when(a.at)) + '</span><span><b>' + esc(a.actor) + '</b> · ' + esc(describe(a)) + '</span></li>'; }).join('')
          : '<li><span></span><span class="muted">No activity yet</span></li>') + '</ul></div></div>');
    });
  }
  function describe(a) {
    var what = { clients: 'client', memberships: 'team member', agencies: 'agency', membership_access: 'access', people: 'person' }[a.entity] || a.entity;
    var area = (AREAS.find(function (x) { return x[0] === a.module; }) || [0, a.module])[1];
    if (a.entity === 'membership_access') return 'Set ' + (a.label ? a.label + '\u2019s ' : '') + area + ' access to ' + a.level;
    if (a.entity === 'memberships' && a.action === 'insert') return 'Added ' + (a.label || 'a person') + (a.title ? ' as ' + a.title : '');
    if (a.action === 'insert') return 'Added ' + what + (a.label ? ': ' + a.label : '');
    if (a.action === 'delete') return 'Removed ' + what + (a.label ? ': ' + a.label : '');
    return 'Changed ' + what + (a.label ? ' ' + a.label : '') + (a.changed && a.changed.length ? ' (' + a.changed.join(', ').replace(/_/g, ' ') + ')' : '');
  }

  // Open a client from any table row.
  document.addEventListener('click', function (e) {
    var row = e.target.closest('[data-open]');
    if (row) { route.page = 'client'; route.client = row.dataset.open; route.tab = row.dataset.openTab || 'seo'; render(); window.scrollTo(0, 0); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Enter' && e.target.dataset && e.target.dataset.open) e.target.click(); });
  // "Connected accounts" and "Reconnect the account" in any message on a client's page become links to that client's
  // Connected accounts tab (for people who can see it), wherever the message came from (app text or a server error).
  var ACC_RE = /Connected accounts|Reconnect the account/g, accBusy = false;
  function linkAccounts() {
    if (accBusy || route.page !== 'client' || !can('accounts', 'view') || route.tab === 'accounts') return;
    accBusy = true;
    try {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: function (n) {
        if (!ACC_RE.test(n.nodeValue)) return NodeFilter.FILTER_REJECT; ACC_RE.lastIndex = 0;
        return n.parentNode.closest('a, button, label, option, textarea, h1, h2, nav, [role="tab"], [data-go-accounts]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      } }), found = [], n;
      while ((n = walker.nextNode())) found.push(n);
      found.forEach(function (t) {
        var frag = document.createDocumentFragment(), text = t.nodeValue, last = 0, m;
        ACC_RE.lastIndex = 0;
        while ((m = ACC_RE.exec(text))) {
          frag.appendChild(document.createTextNode(text.slice(last, m.index)));
          var a = document.createElement('a'); a.href = '#'; a.setAttribute('data-go-accounts', ''); a.textContent = m[0]; frag.appendChild(a);
          last = m.index + m[0].length;
        }
        frag.appendChild(document.createTextNode(text.slice(last)));
        t.parentNode.replaceChild(frag, t);
      });
    } finally { accBusy = false; }
  }
  new MutationObserver(function () { linkAccounts(); }).observe(root, { childList: true, subtree: true });
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('[data-go-accounts]');
    if (!a) return;
    e.preventDefault();
    var tab = root.querySelector('[data-tab="accounts"]');
    if (tab) tab.click(); else { route.tab = 'accounts'; render(); }
    window.scrollTo(0, 0);
  });

  // Start
  api('GET', '/auth/me').then(function (r) { if (r.status !== 200) return showSignIn(); afterSignIn(r.data); });
})();
