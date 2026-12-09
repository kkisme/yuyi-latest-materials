const API = 'https://s1.z100.vip:23100/api/materials';
const CACHE_KEY = 'yuyiLatestMaterialsV1';
const STALE_MS = 15 * 60 * 1000;
const TABS = ['water-1', 'water-2', 'asphalt'];
const text = value => String(value ?? '').trim().slice(0, 300);
const escapeHTML = value => text(value).replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));

export function beijingDate(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function validatePayload(raw, today = beijingDate()) {
  if (raw?.success !== true || !Number.isFinite(Date.parse(raw.readAt))) throw Error('原材数据格式异常');
  const clean = (rows, asphalt) => {
    if (!Array.isArray(rows) || rows.length > (asphalt ? 11 : 12)) throw Error('最新批次数据不完整');
    const seen = new Set();
    return rows.map(row => {
      if (!row || !Number.isInteger(row.material) || row.material < 0 || row.material >= (asphalt ? 11 : 6) || !asphalt && ![0, 1].includes(row.station) || typeof row.quantity !== 'number' || !Number.isFinite(row.quantity) || row.quantity <= 0 || row.unit !== 't') throw Error('最新批次数据异常');
      const referenceDate = asphalt ? row.referenceDate : row.arrivalDate;
      if (!validDate(referenceDate) || asphalt && (!['进场日期', '委托日期'].includes(row.dateBasis) || row.dateBasis === '进场日期' && row.arrivalDate !== referenceDate || row.dateBasis === '委托日期' && row.arrivalDate !== '')) throw Error('批次日期异常');
      if (row.testDate != null && row.testDate !== '' && !validDate(row.testDate)) throw Error('试验日期异常');
      const key = asphalt ? row.material : `${row.station}:${row.material}`;
      if (seen.has(key)) throw Error('原材批次重复');
      seen.add(key);
      return {material: row.material, ...(asphalt ? {} : {station: row.station}), quantity: row.quantity, unit: 't', referenceDate,
        ...Object.fromEntries(['sampleName', 'sampleNo', 'model', 'manufacturer', 'factoryNo', 'arrivalDate', 'dateBasis', 'testDate', 'usage'].map(key => [key, text(row[key])]))};
    }).filter(row => row.referenceDate <= today).sort((a, b) => a.material - b.material);
  };
  // 只保留本页字段，旧缓存和备用快照同样排除未来日期。
  return {success: true, readAt: new Date(raw.readAt).toISOString(), latestBatches: clean(raw.latestBatches, false), latestAsphaltBatches: clean(raw.latestAsphaltBatchesV2 ?? raw.latestAsphaltBatches, true)};
}

function card(row) {
  const quantity = row.quantity.toLocaleString('zh-CN', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  const dateLabel = row.dateBasis === '委托日期' ? '委托日期' : '进场日期';
  const batchLabel = row.material === 0 && row.station !== undefined ? '出厂编号' : '批号';
  return `<article class="material-card"><div class="card-heading"><h2>${escapeHTML(row.sampleName) || '原材'}</h2><span class="model">${escapeHTML(row.model) || '—'}</span></div>
    <dl class="metrics"><div class="metric"><dt>${dateLabel}</dt><dd><time datetime="${row.referenceDate}">${row.referenceDate}</time></dd></div><div class="metric"><dt>试验日期</dt><dd>${row.testDate ? `<time datetime="${row.testDate}">${row.testDate}</time>` : '<span class="missing-date">—</span>'}</dd></div></dl>
    <dl class="details"><div class="detail quantity"><dt>代表数量</dt><dd>${quantity}<small>t</small></dd></div><div class="detail usage"><dt>使用部位</dt><dd>${escapeHTML(row.usage) || '—'}</dd></div><div class="detail"><dt>生产厂家</dt><dd>${escapeHTML(row.manufacturer) || '—'}</dd></div>${row.factoryNo && row.factoryNo !== '—' && row.factoryNo !== '/' ? `<div class="detail"><dt>${batchLabel}</dt><dd>${escapeHTML(row.factoryNo)}</dd></div>` : ''}<div class="detail sample"><dt>样品编号</dt><dd>${escapeHTML(row.sampleNo) || '—'}</dd></div></dl></article>`;
}

if (typeof document !== 'undefined') mount();

function mount() {
  const life = new AbortController();
  const $ = selector => document.querySelector(selector);
  const panel = $('#materials'), readTime = $('#read-time'), notice = $('#notice');
  const app = $('.app'), refreshMask = $('#refresh-mask');
  const pullIndicator = $('#pull-indicator'), pullMessage = $('#pull-message');
  const tabButtons = [...document.querySelectorAll('[role=tab]')];
  let data = null, active = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : TABS[0];
  let request = null, task = null, lastAttempt = 0, source = '', failed = false, suspended = false;
  const PULL_THRESHOLD = 88;
  const returnAnimations = new Set();
  let pullStart = null, pullDistance = 0, pullOffset = 0;
  let suppressClickUntil = 0;
  let previousFocus = null;
  const listen = (target, type, handler, options = {}) => target.addEventListener(type, handler, {...options, signal: life.signal});

  function setRefreshing(visible) {
    // 蒙版节点只创建一次；结束、失败或离开页面时统一解除交互锁并释放焦点引用。
    if (visible) {
      if (pullStart) resetPull(true);
      if (refreshMask.hidden) previousFocus = app.contains(document.activeElement) ? document.activeElement : null;
      refreshMask.hidden = false;
      app.inert = true;
      document.body.classList.add('is-refreshing');
      refreshMask.focus({preventScroll: true});
    } else {
      refreshMask.hidden = true;
      app.inert = false;
      document.body.classList.remove('is-refreshing');
      if (previousFocus?.isConnected && !suspended && !document.hidden) previousFocus.focus({preventScroll: true});
      previousFocus = null;
    }
  }

  function status(message = '', error = false) {
    notice.textContent = message;
    notice.hidden = !message;
    notice.classList.toggle('error', error);
  }

  function freshness() {
    if (!data) return;
    const stale = Date.now() - Date.parse(data.readAt) > STALE_MS;
    const stamp = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false}).format(new Date(data.readAt));
    $('#read-time').textContent = `${source === 'cache' ? '上次数据' : source === 'snapshot' ? '最近快照' : '数据读取'} · ${stamp}`;
    const updating = readTime.getAttribute('aria-busy') === 'true' && source !== 'live';
    if (failed) status('暂时无法连接，已保留上次数据，请稍后刷新。', true);
    else if (stale) status(updating ? '这份数据已超过 15 分钟，正在读取最新批次…' : '这份数据已超过 15 分钟，请刷新后查看。');
    else if (source !== 'live') status(updating ? '已先显示最近数据，正在读取最新批次…' : '正在显示上次读取的数据，下拉可获取最新批次。');
    else status();
  }

  function render() {
    tabButtons.forEach(button => {
      const selected = button.dataset.tab === active;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    panel.setAttribute('aria-labelledby', `tab-${active}`);
    const today = beijingDate();
    $('#date-limit').textContent = today;
    if (!data) return;
    const rows = (active === 'asphalt' ? data.latestAsphaltBatches : data.latestBatches.filter(row => row.station === (active === 'water-1' ? 0 : 1))).filter(row => row.referenceDate <= today);
    $('#material-count').textContent = `${rows.length} 类原材`;
    if (!rows.length) {
      panel.innerHTML = '<div class="empty"><h2>暂无有效进场记录</h2><p>有新批次后，在这里刷新查看。</p></div>';
    } else if (active === 'asphalt') {
      const surface = [0, 10, 1, 2].map(material => rows.find(row => row.material === material)).filter(Boolean);
      panel.innerHTML = [{title: '透层 · 粘层 · 封层', rows: surface}, {title: '下面层', rows: rows.filter(row => row.material >= 3 && row.material < 10)}].filter(group => group.rows.length).map(group => `<section class="group"><h2 class="group-title">${group.title}<span>${group.rows.length} 类原材</span></h2><div class="cards">${group.rows.map(card).join('')}</div></section>`).join('');
    } else panel.innerHTML = `<div class="cards">${rows.map(card).join('')}</div>`;
    freshness();
  }

  function changeTab(next, focus = false) {
    if (!TABS.includes(next)) return;
    resetPull(true);
    active = next;
    history.replaceState(null, '', `#${next}`);
    render();
    window.scrollTo({top: 0, behavior: 'instant'});
    if (focus) tabButtons.find(button => button.dataset.tab === next).focus();
  }

  function adopt(next, origin) {
    if (suspended || data && Date.parse(next.readAt) < Date.parse(data.readAt)) return;
    data = next;
    source = origin;
    failed = false;
    render();
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(next)); } catch { /* 无痕或存储已满仍可正常读取。 */ }
  }

  async function fetchData(url, signal) {
    const response = await fetch(url, {cache: 'no-store', credentials: 'omit', signal, headers: {Accept: 'application/json'}});
    if (!response.ok) throw Error('读取失败');
    return validatePayload(await response.json());
  }

  function refresh({initial = false} = {}) {
    if (suspended || document.hidden) return task;
    if (task) {
      // 首屏后台读取期间，主动下拉加入同一任务并显示蒙版，不重复请求台账。
      if (!initial) setRefreshing(true);
      return task;
    }
    lastAttempt = Date.now();
    request = new AbortController();
    const current = request;
    const timeout = setTimeout(() => current.abort(), 45000);
    setRefreshing(!initial);
    readTime.setAttribute('aria-busy', 'true');
    panel.setAttribute('aria-busy', 'true');
    status(data ? '正在读取最新批次…' : '正在连接台账…');
    // 首次访问同时读取同站快照，不等慢接口失败再回退；已有数据先显示并保持可操作。
    const snapshotTask = initial ? fetchData('data.json', current.signal).then(next => {
      if (request === current && !suspended) adopt(next, 'snapshot');
    }).catch(() => {}) : null;
    task = (async () => {
      try {
        adopt(await fetchData(API, current.signal), 'live');
      } catch {
        if (suspended || document.hidden) return;
        // 首屏复用并行快照；主动刷新失败时再读取快照，避免重复下载。
        try {
          if (initial) await snapshotTask;
          else {
            if (current.signal.aborted) throw Error('读取超时');
            adopt(await fetchData('data.json', current.signal), 'snapshot');
          }
          failed = true;
        } catch { failed = true; }
        if (data) freshness();
        else {
          readTime.textContent = '尚未取得数据';
          panel.innerHTML = '<div class="empty"><h2>暂时无法读取原材</h2><p>请检查网络，下拉刷新重试。</p></div>';
          status('连接未成功，尚未取得原材数据。', true);
        }
      } finally {
        clearTimeout(timeout);
        current.abort();
        if (request === current) {
          request = null;
          task = null;
          readTime.removeAttribute('aria-busy');
          panel.setAttribute('aria-busy', 'false');
          setRefreshing(false);
          if (!suspended && !document.hidden) freshness();
        }
      }
    })();
    return task;
  }

  tabButtons.forEach((button, index) => {
    listen(button, 'click', () => changeTab(button.dataset.tab));
    listen(button, 'keydown', event => {
      let next;
      if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
      if (event.key === 'ArrowLeft') next = (index + TABS.length - 1) % TABS.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = TABS.length - 1;
      if (next !== undefined) { event.preventDefault(); changeTab(TABS[next], true); }
    });
  });
  listen(window, 'hashchange', () => changeTab(location.hash.slice(1)));
  listen(document, 'visibilitychange', () => {
    if (document.hidden) { resetPull(true); if (request) { lastAttempt = 0; request.abort(); } return; }
    render();
    if (Date.now() - lastAttempt > 30000) void refresh();
  });
  listen(window, 'online', () => void refresh());
  listen(window, 'pageshow', event => { suspended = false; if (event.persisted) { render(); void refresh(); } });
  // 关闭/离开页面中断请求；正常销毁释放监听，往返缓存恢复时复用原实例。
  listen(window, 'pagehide', event => { suspended = true; setRefreshing(false); request?.abort(); resetPull(true); if (!event.persisted) life.abort(); });
  listen(refreshMask, 'touchmove', event => event.preventDefault(), {passive: false});
  listen(refreshMask, 'wheel', event => event.preventDefault(), {passive: false});

  function resetPull(immediate = false) {
    // 回弹只在松手后运行一次；新手势、切换或离开取消动画，不保留计时器和完成回调。
    for (const animation of returnAnimations) { animation.onfinish = animation.oncancel = null; animation.cancel(); }
    returnAnimations.clear();
    const offset = pullOffset, opacity = Math.min(1, offset / 32), indicatorTop = getComputedStyle(pullIndicator).top;
    pullStart = null; pullDistance = 0; pullOffset = 0;
    document.body.classList.remove('is-pulling', 'is-pull-ready');
    for (const property of ['--pull-offset', '--pull-progress', '--pull-opacity', '--pull-top']) document.body.style.removeProperty(property);
    if (!immediate && offset > 0 && !suspended && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      for (const [element, frames] of [[app, [{transform: `translate3d(0,${offset}px,0)`}, {transform: 'translate3d(0,0,0)'}]], [pullIndicator, [{opacity, top: indicatorTop, transform: 'translateY(0)'}, {opacity: 0, top: getComputedStyle(pullIndicator).top, transform: 'translateY(-8px)'}]]]) {
        const animation = element.animate(frames, {duration: 260, easing: 'cubic-bezier(.22,.75,.25,1)'});
        returnAnimations.add(animation);
        animation.onfinish = animation.oncancel = () => { returnAnimations.delete(animation); animation.onfinish = animation.oncancel = null; };
      }
    }
  }
  function beginPull(x, y, kind) {
    suppressClickUntil = 0;
    resetPull(true);
    if (scrollY <= 1 && refreshMask.hidden && !suspended && !document.hidden) pullStart = {x, y, kind};
  }
  function movePull(x, y, event) {
    if (!pullStart) return;
    const dx = Math.abs(x - pullStart.x), dy = y - pullStart.y;
    if (scrollY > 1 || dy < 0 || dx > 12 && dx > dy) { resetPull(); return; }
    if (dy <= 0 || dy < dx) return;
    // 第一个向下移动即接管，不能等达到刷新阈值后才阻止原生滚动。
    if (event.cancelable) event.preventDefault();
    pullDistance = Math.min(dy, 260);
    // 前段跟手，过阈值后阻力增加；环形进度与实际触发距离一致。
    pullOffset = pullDistance <= PULL_THRESHOLD ? pullDistance * .65 : PULL_THRESHOLD * .65 + (pullDistance - PULL_THRESHOLD) * .22;
    document.body.style.setProperty('--pull-offset', `${pullOffset}px`);
    document.body.style.setProperty('--pull-top', `${Math.min(12, pullOffset - 32)}px`);
    document.body.style.setProperty('--pull-progress', String(100 * (1 - Math.min(1, pullDistance / PULL_THRESHOLD))));
    document.body.style.setProperty('--pull-opacity', String(Math.min(1, pullOffset / 32)));
    document.body.classList.add('is-pulling');
    document.body.classList.toggle('is-pull-ready', pullDistance >= PULL_THRESHOLD);
    pullMessage.textContent = pullDistance >= PULL_THRESHOLD ? '松开刷新' : '下拉刷新';
  }
  function endPull() {
    const shouldRefresh = pullDistance >= PULL_THRESHOLD;
    if (pullDistance > 12) suppressClickUntil = performance.now() + 400;
    resetPull();
    if (shouldRefresh) void refresh();
  }
  listen(document, 'touchstart', event => {
    if (event.touches.length !== 1) { resetPull(); return; }
    beginPull(event.touches[0].clientX, event.touches[0].clientY, 'touch');
  }, {passive: true});
  listen(document, 'touchmove', event => {
    if (event.touches.length !== 1) { resetPull(); return; }
    if (pullStart?.kind === 'touch') movePull(event.touches[0].clientX, event.touches[0].clientY, event);
  }, {passive: false});
  listen(document, 'touchend', () => { if (pullStart?.kind === 'touch') endPull(); }, {passive: true});
  listen(document, 'touchcancel', () => resetPull(), {passive: true});
  // 内嵌浏览器/桌面窄屏常发送鼠标输入，复用同一状态机，不另建刷新链路。
  listen(document, 'mousedown', event => { if (event.button === 0) beginPull(event.clientX, event.clientY, 'mouse'); });
  listen(document, 'mousemove', event => {
    if (pullStart?.kind !== 'mouse') return;
    if (!(event.buttons & 1)) { resetPull(); return; }
    movePull(event.clientX, event.clientY, event);
  });
  listen(document, 'mouseup', event => { if (event.button === 0 && pullStart?.kind === 'mouse') endPull(); });
  listen(window, 'blur', () => resetPull(true));
  listen(document, 'click', event => {
    if (event.detail > 0 && performance.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, {capture: true});

  try { const cached = localStorage.getItem(CACHE_KEY); if (cached) adopt(validatePayload(JSON.parse(cached)), 'cache'); } catch { try { localStorage.removeItem(CACHE_KEY); } catch {} }
  render();
  void refresh({initial: true});
}
