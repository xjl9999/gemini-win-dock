(() => {
  'use strict';

  const DEFAULT_PORTAL = 'https://dsy-103-146-125-132.nip.io';
  let portalUrl = DEFAULT_PORTAL;

  const connPill = document.getElementById('connPill');
  const statsText = document.getElementById('statsText');
  const lifetimeText = document.getElementById('lifetimeText');
  const pausedCard = document.getElementById('pausedCard');
  const pausedReason = document.getElementById('pausedReason');
  const resumeBtn = document.getElementById('resumeBtn');
  const webModeSel = document.getElementById('webModeSel');
  const modelSel = document.getElementById('modelSel');
  const modeFree = document.getElementById('modeFree');
  const modeDsy = document.getElementById('modeDsy');
  const tagFree = document.getElementById('tagFree');
  const tagDsy = document.getElementById('tagDsy');
  const openPortalBtn = document.getElementById('openPortalBtn');
  const promoBar = document.getElementById('promoBar');
  const promoLink = document.getElementById('promoLink');
  const dismissBtn = document.getElementById('dismissBtn');

  function render(res) {
    const hub = res?.hub || {};
    const connected = Boolean(res?.connected);
    const qSuffix = hub.queued_count > 0 ? ` · 排队 ${hub.queued_count}` : '';
    connPill.textContent = connected ? `在线 · 打工页 ${res.worker_tabs || 0}/2${qSuffix}` : '守护未启动';
    connPill.classList.toggle('on', connected);
    if (hub.portal_url) portalUrl = hub.portal_url;
    const st = hub.stats || {};
    statsText.textContent = `已省 ${st.weekly_turns_saved || 0} 轮主力额度 · 完工 ${st.weekly_tasks_completed || 0} 单`;
    const lifeTasks = st.lifetime_tasks_completed ?? st.weekly_tasks_completed ?? 0;
    const lifeTurns = st.lifetime_turns_saved ?? st.weekly_turns_saved ?? 0;
    lifetimeText.textContent = `累计完工 ${lifeTasks} 单 · 累计省 ${lifeTurns} 轮（${st.week_key || '本周'}）`;

    if (hub.default_web_mode) webModeSel.value = hub.default_web_mode;
    if (hub.default_model) modelSel.value = hub.default_model;

    const isPaused = Boolean(st.pool_paused);
    pausedCard.classList.toggle('show', isPaused);
    if (isPaused) {
      pausedReason.textContent = st.paused_reason || '连续任务异常，已自动触发护号熔断暂停派单。';
    }

    const isDsy = hub.mode === 'dongshouya';
    modeFree.classList.toggle('active', !isDsy);
    modeDsy.classList.toggle('active', isDsy);
    tagFree.textContent = !isDsy ? '当前启用' : '点击切换';
    tagDsy.textContent = isDsy ? '当前启用' : '10秒升配';

    if (hub.dismissed_promo) {
      promoBar.style.display = 'none';
    }
  }

  webModeSel.addEventListener('change', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_SET_MODE', payload: { defaultWebMode: webModeSel.value } }, () => {
      chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
    });
  });

  modelSel.addEventListener('change', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_SET_MODE', payload: { defaultModel: modelSel.value } }, () => {
      chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
    });
  });

  modeFree.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_SET_MODE', payload: { mode: 'local_relay' } }, () => {
      chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
    });
  });

  modeDsy.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_SET_MODE', payload: { mode: 'dongshouya' } }, () => {
      chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
    });
  });

  resumeBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_RESUME_POOL' }, () => {
      chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
    });
  });

  openPortalBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    chrome.tabs.create({ url: portalUrl });
  });

  promoLink.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: portalUrl });
  });

  dismissBtn.addEventListener('click', () => {
    promoBar.style.display = 'none';
    chrome.runtime.sendMessage({ type: 'POPUP_SET_MODE', payload: { dismissedPromo: true } });
  });

  chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, render);
})();
