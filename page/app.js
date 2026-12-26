(() => {
  const $ = (id) => document.getElementById(id);
  let visible = true;
  let timer = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(5, 19);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
  }

  function fmtBytes(n) {
    if (!n) return '0';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function categoryTag(cat, status) {
    if (cat === 'context') return el('span', 'tag err', '上下文过长');
    if (cat === 'context_near') return el('span', 'tag warn', '接近上下文上限');
    if (cat === 'session_context') return el('span', 'tag err', '需新开会话');
    if (cat === 'turns') return el('span', 'tag err', '历史轮数超限');
    if (cat === 'timeout') return el('span', 'tag err', '504 超时');
    if (cat === 'response_failed') return el('span', 'tag err', '响应失败');
    if (cat === 'unconfirmed') return el('span', 'tag warn', '未确认完成');
    if (cat === 'stream_failed') return el('span', 'tag err', '流式失败');
    if (cat === 'incomplete') return el('span', 'tag warn', '未完成');
    if (cat === 'interrupted') return el('span', 'tag warn', '流式中断');
    if (cat === 'ok') return el('span', 'tag ok', `${status} 正常`);
    if (cat === 'session_100' || cat === 'call_limit') return el('span', 'tag err', '累计调用上限');
    if (cat === 'sensitive_blocked') return el('span', 'tag err', '敏感内容拦截');
    if (cat === 'image_blocked') return el('span', 'tag err', '400 图片拦截');
    if (cat === 'no_subscription') return el('span', 'tag warn', '403 无订阅');
    if (cat === 'cancelled') return el('span', 'tag warn', '499 已取消');
    return el('span', 'tag err', `${status || 'err'} 异常`);
  }

  function render(data) {
    const cfg = data.config || {};
    const relay = data.relay || {};
    const routing = data.routing || {};
    const sessions = data.sessions || { total: 0, maxCount: 0, items: [] };
    const media = data.mediaCache || { count: 0, totalKB: 0 };
    const usage = data.usage || { counts: {}, recent: [] };
    const uc = usage.counts || {};

    const relayPill = $('relayPill');
    relayPill.textContent = relay.ready ? `中继运行中 :${relay.port}` : '中继未就绪';
    relayPill.className = `pill ${relay.ready ? 'on' : 'off'}`;

    const providers = routing.providers || [];
    const active = providers.filter(p => p.configured);
    const connected = active.filter(p => p.routedToRelay && p.upstreamReady && p.loaded);
    const routePill = $('routePill');
    routePill.textContent = routing.routedToRelay == null ? '路由状态未知' :
      active.length ? '已接入 ' + connected.length + ' / ' + active.length : '尚未配置供应商';
    routePill.className = 'pill ' + (routing.routedToRelay ? 'on' : 'warn');
    const mode = relay.summaryMode === 'local';
    const policy = mode ? '本地摘要 · 保留近期 ' + (cfg.maxRetainedTurns ?? 14) + ' 轮' :
      '本地摘要关闭';
    $('subtitle').textContent = policy + ' · 中继 ' + (relay.version || '—') + ' · 更新于 ' + fmtTime(data.generatedAt);

    const warnings = [];
    if (!relay.ready) warnings.push('本地中继尚未就绪。');
    if (!providers.length) warnings.push('没有启用的供应商。');
    if (cfg.invalidProviders) warnings.push('已忽略 ' + cfg.invalidProviders + ' 个重复或无效的供应商 ID。');
    if (cfg.invalidUpstreams) warnings.push('请检查 providerUpstreams 里的 ' + cfg.invalidUpstreams + ' 个无效或未启用的上游配置。');
    if (cfg.invalidTerms || cfg.invalidPatterns) warnings.push('已忽略 ' + (cfg.invalidTerms || 0) + ' 条无效词条和 ' + (cfg.invalidPatterns || 0) + ' 条无效正则。');
    const routes = $('providerList');
    routes.textContent = '';
    for (const p of providers) {
      const row = el('div', 'provider-row');
      const ready = p.routedToRelay && p.upstreamReady && p.loaded;
      const state = !p.configured ? (p.routedToRelay === null ? '状态未知' : '未添加') :
        !p.upstreamReady ? '上游未配置或地址无效' : !p.loaded ? '中继未加载' : !p.routedToRelay ? '未指向中继' : '已接入';
      row.appendChild(el('strong', 'mono', p.id));
      row.appendChild(el('span', 'tag ' + (ready ? 'ok' : p.configured ? 'warn' : ''), state));
      row.appendChild(el('span', 'mono route-url', p.expected));
      routes.appendChild(row);
      if (p.configured && !p.upstreamReady) warnings.push('请检查 ' + p.id + ' 的上游地址。');
      else if (p.configured && !p.loaded) warnings.push('当前中继尚未加载 ' + p.id + '，请核对中继版本和配置。');
      else if (p.configured && !p.routedToRelay) warnings.push(p.id + ' 的本地摘要尚未接入。');
    }
    const notice = $('noticeBanner');
    notice.hidden = !warnings.length;
    notice.textContent = warnings.join(' ');
    $('kpiRedaction').textContent = String(relay.redactionHits ?? 0);
    $('kpiRedactionMeta').textContent = '涉及 ' + (relay.redactedRequests ?? 0) + ' 个请求 · ' +
      (cfg.termCount ?? 0) + ' 条词条 · ' + (cfg.patternCount ?? 0) + ' 条正则';

    $('kpiSession').textContent = String(sessions.maxCount ?? 0);
    $('kpiSessionMeta').textContent = `持久化会话 ${sessions.total ?? 0} 个 · 当前并发 ${relay.active ?? 0}`;

    $('kpiRelay').textContent = `${relay.requests ?? 0} / ${relay.retries ?? 0}`;
    $('kpiRelayMeta').textContent = `识别超限 ${relay.limitsDetected ?? 0} · 取消 ${relay.cancelled ?? 0} · 失败 ${relay.failed ?? 0}（超时 ${relay.timeouts ?? 0}） · 尝试 ${relay.attempts ?? 0}`;

    $('kpiMedia').textContent = `${media.count ?? 0} 项 · ${media.totalKB ?? 0} KB`;
    $('kpiMediaMeta').textContent =
      `转换 ${relay.imagesConverted ?? 0} · 命中 ${relay.imagesCacheHits ?? 0} · 跳过 ${relay.imagesSkipped ?? 0} · 失败 ${relay.imagesFailed ?? 0}`;

    $('kpiUsage').textContent = `${uc.ok ?? 0} / ${uc.total ?? 0}`;
    $('kpiUsageMeta').textContent =
      `历史轮数 ${uc.turns ?? 0} · 超长 ${uc.context ?? 0} · 接近上限 ${uc.contextNear ?? 0} · 需新开会话 ${uc.sessionContext ?? 0} · 累计调用上限 ${uc.session100 ?? 0} · 敏感内容拦截 ${uc.sensitiveBlocked ?? 0} · 图片拦截 ${uc.imageBlocked ?? 0} · 403 ${uc.noSub403 ?? 0} · 取消 ${uc.cancelled ?? 0}`;

    const sessionList = $('sessionList');
    sessionList.textContent = '';
    const sItems = Array.isArray(sessions.items) ? sessions.items : [];
    $('sessionEmpty').hidden = sItems.length > 0;
    for (const s of sItems) {
      const row = el('div', 'session-row');
      const top = el('div', 'session-top');
      top.appendChild(el('span', 'mono', `#${s.idShort}`));
      top.appendChild(el('span', 'mono', s.count + ' 次'));
      row.appendChild(top);
      sessionList.appendChild(row);
    }

    $('relayEventMeta').textContent =
      `原生压缩 ${relay.nativeCompactions ?? 0} · 超限摘要 ${relay.localSummaries} · 复用 ${relay.summaryCacheHits} · 重试成功 ${relay.retrySucceeded ?? 0} · 重试失败 ${relay.retryFailed ?? 0} · 重试取消 ${relay.retryCancelled ?? 0}`;
    const sources = { native: '原生压缩', local: '本地', cache: '复用' };
    const rBody = $('relayEventBody');
    rBody.textContent = '';
    const rEvents = Array.isArray(data.recentRelayEvents) ? data.recentRelayEvents : [];
    $('relayEventEmpty').hidden = rEvents.length > 0;
    for (const ev of rEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      tr.appendChild(el('td', 'mono', ev.provider || 'pirten'));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category || (ev.status < 300 ? 'ok' : 'other_err'), ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', ev.retried ? '1' : '0'));
      const saving = ev.beforeBytes ? ` −${Math.round(100 * (1 - ev.afterBytes / ev.beforeBytes))}%` : '';
      tr.appendChild(el('td', 'mono', (sources[ev.summarySource] || '—') + saving));
      tr.appendChild(el('td', 'mono', String(ev.redactionHits ?? 0)));
      tr.appendChild(el('td', 'mono', ev.imagesConverted ? `+${ev.imagesConverted}` : ev.imagesFailed ? `失${ev.imagesFailed}` : '0'));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      rBody.appendChild(tr);
    }

    const uBody = $('usageBody');
    uBody.textContent = '';
    const uEvents = Array.isArray(usage.recent) ? usage.recent : [];
    $('usageEmpty').hidden = uEvents.length > 0;
    for (const ev of uEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      tr.appendChild(el('td', 'mono', ev.provider || 'pirten'));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category, ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', fmtBytes(ev.imageBytes)));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      uBody.appendChild(tr);
    }

    $('cfgMeta').textContent = data.relayReused ? '已复用现有中继进程' : '由 Magpie 插件宿主托管';
    const grid = $('cfgGrid');
    grid.textContent = '';
    const pairs = [
      ['中继版本', relay.version || '未知'],
      ['供应商白名单', (cfg.providerIds || []).join('、') || '无'],
      ['有效词条 / 正则', (cfg.termCount ?? 0) + ' / ' + (cfg.patternCount ?? 0)],
      ['忽略词条 / 正则', (cfg.invalidTerms ?? 0) + ' / ' + (cfg.invalidPatterns ?? 0)],
      ['常见密钥脱敏', cfg.redactSecrets ? '开启' : '关闭'],
      ['图片预处理模式', cfg.visionMode || 'cache'],
    ];
    for (const [k, v] of pairs) {
      const item = el('div', 'kv-item');
      item.appendChild(el('span', 'kv-k', k));
      item.appendChild(el('span', 'mono', v));
      grid.appendChild(item);
    }
  }

  function reloadDataScript() {
    return new Promise((resolve) => {
      try {
        const old = document.getElementById('pc-data-reload');
        if (old) old.remove();
        const s = document.createElement('script');
        s.id = 'pc-data-reload';
        s.src = `data.js?t=${Date.now()}`;
        s.onload = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        s.onerror = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        document.head.appendChild(s);
      } catch {
        resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
      }
    });
  }

  async function refresh() {
    const snap = await reloadDataScript();
    if (snap && snap.service === 'magpie-pirten-continuation') {
      render(snap);
    }
  }

  $('refreshBtn').addEventListener('click', refresh);

  const boot = async () => {
    if (globalThis.__PIRTEN_CONT_DATA__?.service === 'magpie-pirten-continuation') {
      render(globalThis.__PIRTEN_CONT_DATA__);
    }
    if (globalThis.magpie) {
      if (globalThis.magpie.ready) {
        try { await globalThis.magpie.ready; } catch {}
      }
      if (typeof globalThis.magpie.onVisibility === 'function') {
        globalThis.magpie.onVisibility((vis) => {
          visible = Boolean(vis);
          if (visible) refresh();
        });
      }
    }
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (visible) refresh();
    }, 3000);
  };

  boot();
})();
