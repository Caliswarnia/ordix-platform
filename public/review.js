// The client approval page (/review/<token>): no sign-in; the token in the address is the access. Shows the posts
// waiting for approval and sends Approve or Ask for changes, with the reviewer's name (remembered in this browser).
(function () {
  'use strict';
  var token = location.pathname.split('/').pop();
  var box = document.getElementById('rv');
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); };
  var api = function (method, path, body) {
    return fetch('/api/review/' + token + path, { method: method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d }; }); });
  };
  var when = function (t) { return t ? new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'As soon as it’s approved'; };
  var nameKey = 'review-name';
  var savedName = function () { try { return localStorage.getItem(nameKey) || ''; } catch (e) { return ''; } };

  function load() {
    api('GET', '').then(function (r) {
      if (r.status !== 200) { box.innerHTML = '<div class="card"><div class="card-b"><h1>Posts to approve</h1><p>' + esc(r.data.error || 'This link doesn’t work.') + '</p></div></div>'; return; }
      var d = r.data;
      document.title = 'Posts to approve · ' + d.client;
      var html = '<header class="review-h"><h1>' + esc(d.client) + ': posts to approve</h1><p class="muted">Shared by ' + esc(d.agency) + '. Approve each post, or ask for changes and say what to change. Approved posts go out at the time shown.</p>' +
        '<div class="field"><label for="rv-name">Your name</label><input id="rv-name" maxlength="100" value="' + esc(savedName()) + '" placeholder="So the team knows who answered"></div></header>';
      if (!d.posts.length) html += '<div class="card"><div class="card-b"><p><b>Nothing is waiting for approval right now.</b></p><p class="muted small">New posts show here when the team sends them for approval. Keep this link to come back.</p></div></div>';
      html += d.posts.map(function (p) {
        var same = function (u) { return u && (u.indexOf(location.origin + '/') === 0); };
        return '<div class="card" id="p-' + p.id + '"><div class="card-h"><h3>' + esc(p.networks.join(', ')) + '</h3><span class="small muted">' + esc(when(p.scheduledAt)) + '</span></div><div class="card-b">' +
          (p.youtubeTitle ? '<p><b>' + esc(p.youtubeTitle) + '</b></p>' : '') +
          '<p class="review-text">' + esc(p.message) + '</p>' +
          (p.link ? '<p class="small"><a href="' + esc(p.link) + '" target="_blank" rel="noopener noreferrer">' + esc(p.link) + '</a></p>' : '') +
          [p.image].concat(p.moreImages || []).filter(Boolean).map(function (u, i, all) { var alt = (p.imageAlts || [])[i] || (all.length > 1 ? 'Image ' + (i + 1) + ' of ' + all.length : 'The post’s image');
            return same(u) ? '<img class="review-media" src="' + esc(u) + '" alt="' + esc(alt) + '">' : '<p class="small">' + (all.length > 1 ? 'Image ' + (i + 1) : 'Image') + ': <a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + '</a></p>'; }).join('') +
          (p.video ? '<video class="review-media" src="' + esc(p.video) + '" controls preload="metadata"></video>' : '') +
          (p.firstComment ? '<p class="small muted">First comment: ' + esc(p.firstComment) + '</p>' : '') +
          '<div class="field" hidden data-cbox="' + p.id + '"><label for="c-' + p.id + '">What should change?</label><textarea id="c-' + p.id + '" rows="3" maxlength="2000"></textarea></div>' +
          '<p class="err" data-err="' + p.id + '"></p><div class="row"><button class="btn btn-p" data-ok="' + p.id + '">Approve</button><button class="btn" data-ch="' + p.id + '">Ask for changes</button></div></div></div>';
      }).join('');
      if (d.recent.length) html += '<div class="card"><div class="card-h"><h3>Answered with this link</h3></div><div class="card-b">' + d.recent.map(function (x) {
        return '<p class="small"><b>' + (x.decision === 'approved' ? 'Approved' : 'Changes asked') + '</b> by ' + esc(x.reviewer) + ' · ' + esc(when(x.at)) + '<br><span class="muted">' + esc(x.message) + (x.comment ? ' · “' + esc(x.comment) + '”' : '') + '</span></p>';
      }).join('') + '</div></div>';
      box.innerHTML = html;
      var name = document.getElementById('rv-name');
      name.addEventListener('change', function () { try { localStorage.setItem(nameKey, name.value.trim()); } catch (e) { /* private mode */ } });
      var send = function (id, decision) {
        var err = box.querySelector('[data-err="' + id + '"]'); err.textContent = '';
        if (!name.value.trim()) { err.textContent = 'Enter your name at the top first.'; name.focus(); return; }
        var c = document.getElementById('c-' + id);
        box.querySelectorAll('#p-' + id + ' button').forEach(function (b) { b.disabled = true; });
        api('POST', '/posts/' + id, { decision: decision, name: name.value, comment: c.value }).then(function (r) {
          if (r.status !== 200) { err.textContent = r.data.error; box.querySelectorAll('#p-' + id + ' button').forEach(function (b) { b.disabled = false; }); return; }
          try { localStorage.setItem(nameKey, name.value.trim()); } catch (e) { /* private mode */ }
          var card = document.getElementById('p-' + id);
          card.querySelector('.card-b').innerHTML = '<p><b>' + (decision === 'approved' ? (r.data.status === 'scheduled' ? 'Approved. It will go out at the time shown.' : r.data.status === 'failed' ? 'Approved, but publishing failed. The team has been told.' : 'Approved and published.') : 'Sent back to the team with your comment.') + '</b></p>';
        });
      };
      box.querySelectorAll('[data-ok]').forEach(function (b) { b.addEventListener('click', function () { send(b.dataset.ok, 'approved'); }); });
      box.querySelectorAll('[data-ch]').forEach(function (b) {
        b.addEventListener('click', function () {
          var f = box.querySelector('[data-cbox="' + b.dataset.ch + '"]');
          if (f.hidden) { f.hidden = false; b.textContent = 'Send to the team'; document.getElementById('c-' + b.dataset.ch).focus(); return; }
          send(b.dataset.ch, 'changes');
        });
      });
    });
  }
  load();
})();
