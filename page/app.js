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
    if (cat === 'session_context') return el('span', 'tag err', '需新开会话');
    if (cat === 'turns') return el('span', 'tag err', '历史轮数超限');
    if (cat === 'timeout') return el('span', 'tag err', '504 超时');
    if (cat === 'response_failed') return el('span', 'tag err', '响应失败');
    if (cat === 'unconfirmed') return el('span', 'tag warn', '未确认完成');
    if (cat === 'stream_failed') return el('span', 'tag err', '流式失败');
    if (cat === 'incomplete') return el('span', 'tag warn', '未完成');
    if (cat === 'interrupted') return el('span', 'tag warn', '流式中断');
    if (cat === 'ok') return el('span', 'tag ok', `${status} 正常`);
    if (cat === 'session_100') return el('span', 'tag err', '400 100次上限');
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

    const routePill = $('routePill');
    if (routing.routedToRelay === true) {
      routePill.textContent = 'pirten 已接入中继';
      routePill.className = 'pill on';
    } else if (routing.routedToRelay === false) {
      routePill.textContent = 'pirten 未指向中继';
      routePill.className = 'pill warn';
    } else {
      routePill.textContent = '路由状态未知';
      routePill.className = 'pill';
    }

    const mode = relay.summaryMode === 'local' ? '仅本地摘要' : '';
    const policy = mode ? `${mode} · 保留近期 ${cfg.maxRetainedTurns ?? 14} 轮` : `折叠阈值 ${cfg.triggerTurns ?? 90}→${cfg.maxRetainedTurns ?? 14}`;
    $('subtitle').textContent =
      `${policy} · 轮换阈值 ${cfg.rotateEvery ?? 90} · 图片策略 ${cfg.visionMode || 'cache'} · 更新于 ${fmtTime(data.generatedAt)}`;

    const notice = $('noticeBanner');
    if (routing.routedToRelay === false) {
      notice.hidden = false;
      notice.textContent = `当前 pirten 供应商指向 ${routing.endpointLabel || '非本地地址'}，尚未切到 http://127.0.0.1:${relay.port || 18886}/v1。`;
    } else if (!relay.ready) {
      notice.hidden = false;
      notice.textContent = '本地中继尚未处于就绪状态；可在 Magpie 插件列表重启本插件或查看日志。';
    } else {
      notice.hidden = true;
      notice.textContent = '';
    }

    $('kpiSession').textContent = `${sessions.maxCount ?? 0} / ${cfg.rotateEvery ?? 90}`;
    $('kpiSessionMeta').textContent = `持久化会话 ${sessions.total ?? 0} 个 · 当前并发 ${relay.active ?? 0}`;

    $('kpiRelay').textContent = `${relay.requests ?? 0} / ${relay.rotations ?? 0}`;
    $('kpiRelayMeta').textContent = `上限重试 ${relay.retries ?? 0} · 取消 ${relay.cancelled ?? 0} · 失败 ${relay.failed ?? 0}（超时 ${relay.timeouts ?? 0}） · 尝试 ${relay.attempts ?? 0}`;

    $('kpiMedia').textContent = `${media.count ?? 0} 项 · ${media.totalKB ?? 0} KB`;
    $('kpiMediaMeta').textContent =
      `转换 ${relay.imagesConverted ?? 0} · 命中 ${relay.imagesCacheHits ?? 0} · 跳过 ${relay.imagesSkipped ?? 0} · 失败 ${relay.imagesFailed ?? 0}`;

    $('kpiUsage').textContent = `${uc.ok ?? 0} / ${uc.total ?? 0}`;
    $('kpiUsageMeta').textContent =
      `需新开会话 ${uc.sessionContext ?? 0} · 100次上限 ${uc.session100 ?? 0} · 敏感内容拦截 ${uc.sensitiveBlocked ?? 0} · 图片拦截 ${uc.imageBlocked ?? 0} · 403 ${uc.noSub403 ?? 0} · 取消 ${uc.cancelled ?? 0}`;

    const sessionList = $('sessionList');
    sessionList.textContent = '';
    const sItems = Array.isArray(sessions.items) ? sessions.items : [];
    $('sessionEmpty').hidden = sItems.length > 0;
    for (const s of sItems) {
      const row = el('div', 'session-row');
      const top = el('div', 'session-top');
      top.appendChild(el('span', 'mono', `#${s.idShort}`));
      top.appendChild(el('span', 'mono', `${s.count} / ${s.rotateEvery}（余 ${s.remaining}）`));
      const track = el('div', 'bar-track');
      const fill = el('div', `bar-fill ${s.state === 'rotate' ? 'rotate' : s.state === 'near' ? 'near' : ''}`);
      fill.style.width = `${Math.min(100, Math.round((s.ratio || 0) * 100))}%`;
      track.appendChild(fill);
      row.appendChild(top);
      row.appendChild(track);
      sessionList.appendChild(row);
    }

    $('relayEventMeta').textContent = mode ?
      `原生压缩 ${relay.nativeCompactions ?? 0} · 超限摘要 ${relay.localSummaries} · 复用 ${relay.summaryCacheHits} · 新会话重试 ${relay.sessionContextRetries ?? 0} · 续接成功 ${relay.continued}` : '最近 15 条';
    const sources = { native: '原生压缩', local: '本地', cache: '复用' };
    const rBody = $('relayEventBody');
    rBody.textContent = '';
    const rEvents = Array.isArray(data.recentRelayEvents) ? data.recentRelayEvents : [];
    $('relayEventEmpty').hidden = rEvents.length > 0;
    for (const ev of rEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category || (ev.status < 300 ? 'ok' : 'other_err'), ev.status));
      tr.appendChild(stTd);
      const session = ev.trigger === 'session_context' && ev.retried ? '新会话' : ev.rotated ? '轮换' : '保持';
      tr.appendChild(el('td', 'mono', `${session} / ${ev.retried ? '重试1' : '0'}`));
      const saving = ev.beforeBytes ? ` −${Math.round(100 * (1 - ev.afterBytes / ev.beforeBytes))}%` : '';
      tr.appendChild(el('td', 'mono', (sources[ev.summarySource] || '—') + saving));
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
      ['上游地址', cfg.upstreamLabel || '—'],
      ['监听地址', `http://127.0.0.1:${relay.port || cfg.port || 18886}/v1`],
      ['当前 pirten 地址', routing.endpointLabel || '—'],
      ['常见密钥脱敏', cfg.redactSecrets ? '开启' : '关闭'],
      ['图片预处理模式', cfg.visionMode || 'cache'],
      ['stripContinuationFields', String(Boolean(cfg.stripContinuationFields))],
      ['rotatePromptCacheKey', String(Boolean(cfg.rotatePromptCacheKey))],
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
