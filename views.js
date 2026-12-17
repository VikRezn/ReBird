// Views
// Puts the view count back on posts. X still sends it with every post,
// it just stopped showing it (the Grok button took its place).
// Runs in the page itself, because only there can it read X's post data.
(() => {
  'use strict';
  if (window.__fxViews) return;
  window.__fxViews = true;

  const ICON = 'M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z';

  // Like X: 1097 -> 1K, 15744 -> 15.7K, 828502 -> 828K
  function short(n) {
    if (n < 1000) return String(n);
    const [unit, size] = n < 1e6 ? ['K', 1e3] : n < 1e9 ? ['M', 1e6] : ['B', 1e9];
    const v = n / size;
    return (v < 100 ? Math.floor(v * 10) / 10 : Math.floor(v)) + unit;
  }

  function viewCount(article) {
    const key = Object.keys(article).find((k) => k.startsWith('__reactFiber$'));
    let f = key && article[key];
    for (let i = 0; f && i < 40; i++, f = f.return) {
      const t = f.memoizedProps && f.memoizedProps.tweet;
      if (!t) continue;
      const views = (t.retweeted_status || t).views;
      return views && views.count ? Number(views.count) : null;
    }
    return null;
  }

  function addViews(article) {
    const group = article.querySelector('[role="group"]');
    if (!group || group.querySelector('.fx-views')) return;
    if (article.querySelector('a[href*="/analytics"]')) return; // X still shows it here (an opened post)
    const reply = group.querySelector('[data-testid="reply"]');
    const like = group.querySelector('[data-testid="like"], [data-testid="unlike"]');
    const time = article.querySelector('a[href*="/status/"] time');
    if (!reply || !like || !time) return;
    const n = viewCount(article);
    if (n === null) return;

    let likeCell = like;
    while (likeCell.parentElement !== group) likeCell = likeCell.parentElement;
    let replyCell = reply;
    while (replyCell.parentElement !== group) replyCell = replyCell.parentElement;

    // Built from the reply button, so it matches X's look and grey colour.
    const cell = replyCell.cloneNode(false);
    cell.classList.add('fx-views');
    const link = document.createElement('a');
    link.className = reply.className;
    link.href = time.closest('a').getAttribute('href') + '/analytics';
    link.setAttribute('role', 'link');
    link.setAttribute('aria-label', n + ' views. View post analytics');
    const inner = reply.firstElementChild.cloneNode(true);
    const g = inner.querySelector('svg g') || inner.querySelector('svg');
    g.innerHTML = '<path d="' + ICON + '"></path>';
    const box = inner.querySelector('[data-testid="app-text-transition-container"]');
    if (box) {
      const sample = document.querySelector('[data-testid="reply"] [data-testid="app-text-transition-container"] > span > span');
      const text = sample ? sample.cloneNode(false) : document.createElement('span');
      text.textContent = short(n);
      const outer = box.firstElementChild || box;
      outer.replaceChildren(text);
    }
    link.appendChild(inner);
    // Open X's own analytics view without reloading the page.
    link.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      history.pushState({}, '', link.getAttribute('href'));
      dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    });
    cell.appendChild(link);
    likeCell.after(cell);
  }

  let queued = false;
  const scan = () => {
    queued = false;
    document.querySelectorAll('article[data-testid="tweet"]').forEach(addViews);
  };
  new MutationObserver(() => {
    if (!queued) { queued = true; requestAnimationFrame(scan); }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
