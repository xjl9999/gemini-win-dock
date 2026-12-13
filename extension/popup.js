(() => {
  'use strict';

  const DEFAULT_PORTAL = 'https://dsy-103-146-125-132.nip.io';
  let portalUrl = DEFAULT_PORTAL;

  const connPill = document.getElementById('connPill');
  const statsText = document.getElementById('statsText');
  const modeFree = document.getElementById('modeFree');
  const modeDsy = document.getElementById('modeDsy');
  const tagFree = document.getElementById('tagFree');
  const tagDsy = document.getElementById('tagDsy');
  const openPortalBtn = document.getElementById('openPortalBtn');
  const promoBar = document.getElementById('promoBar');
  const promoLink = document.getElementById('promoLink');
  const dismissBtn = document.getElementById('dismissBtn');

  function render(res) {
    const connected = Boolean(res?.connected);
    connPill.textContent = connected ? `在线 · 打工页 ${res.worker_tabs || 0}/2` : '守护未启动';
    connPill.classList.toggle('on', connected);

    const hub = res?.hub || {};
    if (hub.portal_url) portalUrl = hub.portal_url;
    const st = hub.stats || {};
    statsText.textContent = `已省 ${st.weekly_turns_saved || 0} 轮主力额度 · 完工 ${st.weekly_tasks_completed || 0} 单`;

    const isDsy = hub.mode === 'dongshouya';
    modeFree.classList.toggle('active', !isDsy);
    modeDsy.classList.toggle('active', isDsy);
    tagFree.textContent = !isDsy ? '当前启用' : '点击切换';
    tagDsy.textContent = isDsy ? '当前启用' : '10秒升配';

    if (hub.dismissed_promo) {
      promoBar.style.display = 'none';
    }
  }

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
