// GeminiDock-Win Worker Content Script (v1.2.0)
// Hard Lock #1 & #54: Zero action on user's personal chat tabs — activates ONLY when background.js verifies tabId in workerPool!
// Hard Lock #2: Single-shot "允许一次" confirmation gatekeeper (auto-denies desktop/browser/external tools)
// Hard Lock #5: Zero-clipboard Quill .ql-editor prompt injection + Task/Chat mode & Carbon/Neon/Hydrogen/Thinking selector
(() => {
  'use strict';

  let workerHooksStarted = false;

  const NATIVE_CARD_SEL = 'remy-confirmation-card-v2, gem-banner.remy-confirmation-card-v2';
  const DSY_IDENTITY_RE = /(?:动手鸭|dongshouya|dsy_request|dsy_tool|device_status|runtime_version)/i;
  const FORBIDDEN_WORKER_TOOL_RE = /(?:desktop_autopilot|browser_autopilot|media_qa|media_director|flow_pro|capture_screen|desktop_action|Gmail|Google\s*Calendar|Google\s*Drive|Google\s*Pay|WhatsApp|GitHub|发送邮件|删除邮件|付款|支付|结账)/i;
  const ALLOW_ONCE_RE = /^(?:允许一次|允許一次|仅允许一次|本次允许|仅本次允许|Allow\s*once|Allow\s*this\s*time)$/i;
  const ALLOW_FALLBACK_RE = /^(?:允许|允許|Allow)$/i;
  const DENY_BTN_RE = /^(?:不允许|不允許|拒绝|拒絕|取消|Don['’]t\s*allow|Do\s*not\s*allow|Deny|Decline|Cancel)$/i;
  const CHOICE_BTN_RE = /^(?:不允许|不允許|拒绝|拒絕|取消|始终允许|始終允許|允许一次|允許一次|在此对话中允许|允许|允許|Don['’]t\s*allow|Deny|Cancel|Always\s*allow|Allow\s*once|Allow\s*for\s*this\s*chat|Allow)$/i;

  const handledButtons = new WeakSet();
  const expandedDisclosures = new WeakSet();
  let lastCardActionAt = 0;
  let lastDeniedTool = null;

  function stampWorkerTitle() {
    const raw = String(document.title || 'Gemini').replace(/^(?:🤖副手\s*·\s*|[🔴🟢⚪]\d*\s*|\[\d+\]\s*)+/u, '').trim();
    const target = `🤖副手 · ${raw || 'Gemini'}`;
    if (document.title !== target) document.title = target;
  }

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  }

  function fireRealClick(el) {
    if (!el) return;
    for (const evtName of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try {
        el.dispatchEvent(new MouseEvent(evtName, { bubbles: true, cancelable: true, composed: true, view: window }));
      } catch {}
    }
  }

  function extractNonIconText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'MAT-ICON' || tag === 'SVG' || tag === 'SCRIPT' || tag === 'STYLE') return '';
    const cls = typeof node.className === 'string' ? node.className : '';
    if (/(?:\bmat-icon\b|google-symbols|material-icons|material-symbols)/i.test(cls)) return '';
    if (
      node.getAttribute?.('aria-hidden') === 'true' &&
      (!node.children || node.children.length === 0) &&
      /^[a-z0-9_]+$/i.test((node.textContent || '').trim())
    ) {
      return '';
    }
    let out = '';
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      out += extractNonIconText(children[i]);
    }
    return out;
  }

  function cleanButtonLabel(btn) {
    const span = btn.querySelector?.('.mdc-button__label, .mat-mdc-menu-item-text');
    const raw = span ? extractNonIconText(span) : extractNonIconText(btn);
    let txt = String(raw || '')
      .replace(/\s+/g, ' ')
      .replace(/^[▾▼▸►•·]+|[▾▼▸►•·]+$/g, '')
      .trim();
    if (!txt) {
      txt = String(btn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
    }
    return txt;
  }

  function collectButtonsDeep(root, out = [], depth = 0) {
    if (!root || depth > 6) return out;
    const list = root.querySelectorAll ? root.querySelectorAll('button, [role="button"]') : [];
    for (const b of list) {
      if (!b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && isVisible(b)) {
        out.push(b);
      }
    }
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) collectButtonsDeep(el.shadowRoot, out, depth + 1);
    }
    return out;
  }

  function getParentAcrossShadow(el) {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode?.();
    return root && root.host ? root.host : null;
  }

  function isContainedWithin(container, target) {
    let cur = target;
    for (let i = 0; i < 16 && cur; i++) {
      if (cur === container) return true;
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function buildCardSignature(el) {
    if (!el) return '';
    const parts = [el.innerText || el.textContent || ''];
    if (el.querySelectorAll) {
      el.querySelectorAll('[aria-label], [title], img[alt]').forEach((n) => {
        const v = n.getAttribute('aria-label') || n.getAttribute('alt') || n.getAttribute('title');
        if (v) parts.push(v);
      });
    }
    return parts.join(' ');
  }

  // Hard Lock #2: Single-shot confirmation card gatekeeper (NEVER clicks session-wide allow!)
  function processWorkerConfirmationCards() {
    if (!document.body) return false;

    document.querySelectorAll(NATIVE_CARD_SEL).forEach((card) => {
      card.querySelectorAll('[aria-expanded="false"]').forEach((tr) => {
        if (!expandedDisclosures.has(tr) && !tr.disabled) {
          expandedDisclosures.add(tr);
          try { tr.click(); } catch {}
        }
      });
    });

    const allBtns = collectButtonsDeep(document);
    if (!allBtns.length) return false;

    const btnMeta = allBtns.map((btn) => {
      const label = cleanButtonLabel(btn);
      return {
        btn,
        label,
        isChoice: CHOICE_BTN_RE.test(label),
        isAllowOnce: ALLOW_ONCE_RE.test(label),
        isAllowFallback: ALLOW_FALLBACK_RE.test(label),
        isDeny: DENY_BTN_RE.test(label),
      };
    });

    const choiceCandidates = btnMeta.filter(m => m.isChoice && !handledButtons.has(m.btn));
    if (!choiceCandidates.length) return false;

    const cardGroups = new Map();
    for (const cand of choiceCandidates) {
      let matchedCard = typeof cand.btn.closest === 'function' ? cand.btn.closest(NATIVE_CARD_SEL) : null;
      if (!matchedCard) {
        let cur = getParentAcrossShadow(cand.btn);
        for (let hop = 0; hop < 10 && cur; hop++) {
          const tag = (cur.tagName || '').toUpperCase();
          if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN' || tag === 'CHAT-WINDOW') break;
          if (tag === 'REMY-CONFIRMATION-CARD-V2') { matchedCard = cur; break; }
          if ((cur.textContent || '').length > 2400) break;
          const hasSibling = btnMeta.some(o => o.btn !== cand.btn && o.isChoice && isContainedWithin(cur, o.btn));
          if (hasSibling) { matchedCard = cur; break; }
          cur = getParentAcrossShadow(cur);
        }
      }
      if (!matchedCard) continue;
      const list = cardGroups.get(matchedCard) || [];
      list.push(cand);
      cardGroups.set(matchedCard, list);
    }

    let hasUnhandled = false;
    for (const [cardEl, group] of cardGroups.entries()) {
      let sig = buildCardSignature(cardEl);
      let isDsy = DSY_IDENTITY_RE.test(sig);
      if (!isDsy) {
        let wrap = cardEl;
        for (let k = 0; k < 5 && wrap; k++) {
          const wTag = (wrap.tagName || '').toUpperCase();
          if (wTag === 'BODY' || wTag === 'MAIN' || wTag === 'CHAT-WINDOW') break;
          const wSig = buildCardSignature(wrap);
          if (wSig.length > 4200) break;
          if (DSY_IDENTITY_RE.test(wSig)) {
            isDsy = true;
            sig += ' ' + wSig;
            break;
          }
          wrap = getParentAcrossShadow(wrap);
        }
      }

      const forbiddenMatch = sig.match(FORBIDDEN_WORKER_TOOL_RE);
      if (forbiddenMatch) {
        const deny = group.find(x => x.isDeny);
        if (deny) {
          handledButtons.add(deny.btn);
          lastDeniedTool = forbiddenMatch[0];
          queueMicrotask(() => { try { deny.btn.click(); } catch {} });
          continue;
        }
      }

      if (isDsy && !forbiddenMatch) {
        const chosen = group.find(x => x.isAllowOnce) || group.find(x => x.isAllowFallback);
        if (chosen) {
          handledButtons.add(chosen.btn);
          lastCardActionAt = Date.now();
          queueMicrotask(() => { try { chosen.btn.click(); } catch {} });
          continue;
        }
      }

      hasUnhandled = true;
    }

    return hasUnhandled;
  }

  function detectGenerating() {
    if (Date.now() - lastCardActionAt < 3200) return true;
    const stopSelectors = [
      '.input-area-container .stop-icon',
      '.send-button-container .stop-icon',
      'button.send-button[aria-label*="Stop" i]',
      'button.send-button[aria-label*="停止"]',
      'button[aria-label*="停止回答"]',
      'button[aria-label*="停止生成"]',
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop generating" i]',
      'mat-icon[fonticon="stop"]',
      'mat-icon[data-mat-icon-name="stop"]',
      'model-response .thinking-indicator',
      'model-response .loading-indicator',
      'model-response mat-progress-bar',
    ];
    for (const sel of stopSelectors) {
      const nodes = document.querySelectorAll(sel);
      for (const n of nodes) {
        if (!isVisible(n)) continue;
        const parentBtn = n.closest('button');
        if (parentBtn && !isVisible(parentBtn)) continue;
        return true;
      }
    }
    return false;
  }

  function getModelTurnNodes() {
    const topTurns = Array.from(document.querySelectorAll('model-response'));
    if (topTurns.length > 0) return topTurns;
    const selectors = [
      '.model-response-text',
      '.markdown-main-panel',
      'message-content',
    ];
    for (const sel of selectors) {
      const list = Array.from(document.querySelectorAll(sel));
      if (list.length > 0) return list;
    }
    return [];
  }

  const BLOCK_TAGS = new Set(['P', 'DIV', 'PRE', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'CODE-BLOCK']);

  function walkFormattedText(node, hiddenSet) {
    if (!node || hiddenSet.has(node)) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'BR') return '\n';
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'MAT-ICON' || tag === 'BUTTON') return '';
    let acc = '';
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      acc += walkFormattedText(kids[i], hiddenSet);
    }
    if (BLOCK_TAGS.has(tag) && !acc.endsWith('\n')) {
      acc += '\n';
    }
    return acc;
  }

  function extractLatestReply() {
    const turns = getModelTurnNodes();
    if (!turns.length) return { turn_count: 0, latest_reply: '', thoughts_len: 0 };
    const last = turns[turns.length - 1];
    const thoughtEls = last.querySelectorAll
      ? Array.from(last.querySelectorAll('model-thoughts, .thoughts-container, .thinking-panel'))
      : [];
    let thoughtsLen = 0;
    for (const tEl of thoughtEls) {
      thoughtsLen += String(tEl.textContent || '').length;
    }

    const noiseEls = last.querySelectorAll
      ? Array.from(last.querySelectorAll('model-thoughts, .thoughts-container, .thinking-panel, remy-confirmation-card-v2, .code-block-decoration, .code-block-header, .cdk-visually-hidden, .sr-only, message-actions, response-container-footer, button, mat-icon, style, script'))
      : [];
    const hiddenSet = new Set(noiseEls);
    const savedDisplay = noiseEls.map(el => el.style.display);
    let txt = '';
    try {
      for (const el of noiseEls) el.style.display = 'none';
      txt = String(last.innerText || '').trim();
    } finally {
      for (let i = 0; i < noiseEls.length; i++) {
        noiseEls[i].style.display = savedDisplay[i];
      }
    }
    const fallbackTxt = walkFormattedText(last, hiddenSet).replace(/\n{3,}/g, '\n\n').trim();
    if (fallbackTxt.length > txt.length * 1.25) {
      txt = fallbackTxt;
    }
    txt = txt.replace(/^(?:Gemini\s*说|Gemini\s*said)\s*\r?\n+/i, '').trim();
    return { turn_count: turns.length, latest_reply: txt, thoughts_len: thoughtsLen };
  }

  function findComposerBox() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '.input-area-container [contenteditable="true"]',
      'textarea[aria-label*="提示"]',
      'textarea[aria-label*="prompt" i]',
      'textarea',
    ];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (els.length > 0) return els[els.length - 1];
    }
    return null;
  }

  function findSendButton() {
    const selectors = [
      'button.send-button:not([disabled])',
      '.send-button-container button:not([disabled])',
      'button[aria-label*="发送"]:not([disabled])',
      'button[aria-label*="Send" i]:not([disabled])',
    ];
    for (const sel of selectors) {
      const btns = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      for (const b of btns) {
        const lbl = String(b.getAttribute('aria-label') || b.textContent || '').toLowerCase();
        if (lbl.includes('stop') || lbl.includes('停止') || lbl.includes('mic') || lbl.includes('麦克风')) continue;
        return b;
      }
    }
    return null;
  }

  function findModelPickerButton() {
    const byTestId = document.querySelector('[data-test-id="bard-mode-menu-button"] button');
    if (byTestId) return byTestId;
    return Array.from(document.querySelectorAll('button, [role="button"]')).find(b =>
      /(?:模式选择器|mode\s*selector|mode\s*picker|Gemini\s*(?:Carbon|Hydrogen|Neon|Argon|Pro|Auto|Flash))/i.test(
        `${b.getAttribute('aria-label') || ''} ${b.textContent || ''}`
      )
    ) || null;
  }

  function readCurrentModelName(pickerBtn) {
    if (!pickerBtn) return null;
    const aria = String(pickerBtn.getAttribute('aria-label') || '');
    const m = /[“"']([^”"']+)[”"']/.exec(aria);
    if (m) return m[1].trim();
    const raw = String(pickerBtn.textContent || '').replace(/\s+/g, ' ').trim();
    return raw || null;
  }

  function buildModelPriorityMatchers(requestedModel) {
    const norm = String(requestedModel || 'carbon').trim().toLowerCase();
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!norm || norm === 'carbon' || norm === 'deep' || norm === 'max' || norm === 'ultra') {
      return [/carbon/i, /neon|argon/i, /\bpro\b/i, /hydrogen|flash/i, /自动|\bauto\b/i];
    }
    if (norm === 'neon' || norm === 'argon' || norm === 'pro' || norm === 'balanced') {
      return [/neon|argon/i, /\bpro\b/i, /carbon/i, /hydrogen|flash/i, /自动|\bauto\b/i];
    }
    if (norm === 'hydrogen' || norm === 'fast' || norm === 'flash' || norm === 'lite') {
      return [/hydrogen|flash/i, /自动|\bauto\b/i, /neon|argon/i];
    }
    if (norm === 'auto' || norm === '自动') {
      return [/^(?:自动|auto)\b|根据需求调整/i, /hydrogen|flash/i];
    }
    return [new RegExp(esc(norm), 'i'), /carbon/i, /neon|argon/i, /hydrogen|flash/i];
  }

  function matchThinkingRegex(level) {
    const norm = String(level || '').trim().toLowerCase();
    if (norm === 'low' || norm === '低') return /(?:^|\s)(?:低|Low|极速|Fast)(?:\s|$)/i;
    if (norm === 'medium' || norm === 'med' || norm === '中') return /(?:^|\s)(?:中|标准|均衡|Medium)(?:\s|$)/i;
    if (norm === 'high' || norm === '高') return /(?:^|\s)(?:高|深入|High)(?:\s|$)/i;
    if (norm === 'xhigh' || norm === '极高') return /(?:极高|超高|Extra\s*High|xhigh)/i;
    return null;
  }

  async function closeCdkOverlays() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, composed: true }));
    const bd = document.querySelector('.cdk-overlay-backdrop');
    if (bd) try { bd.click(); } catch {}
    await new Promise(r => setTimeout(r, 150));
  }

  // Best-effort zero-focus switcher for Web Mode (任务 Task vs 对话 Chat), Model (Carbon/Neon/Hydrogen/Auto), and Thinking intensity
  async function configureWebModeAndModel({
    webMode = 'task',
    model = 'carbon',
    thinking = '',
    skipModeSwitch = false,
  } = {}) {
    let actualWebMode = webMode;
    let actualThinking = thinking ? String(thinking).toLowerCase() : null;

    // Wait up to 3.6s for Angular to hydrate both mode segmented buttons (对话/任务) and model picker after fresh page load
    let pickerBtn = null;
    for (let w = 0; w < 20; w++) {
      pickerBtn = findModelPickerButton();
      const hasSeg = skipModeSwitch || document.querySelector('button.gem-segmented-button-action, button[role="tab"]');
      if (pickerBtn && hasSeg) break;
      await new Promise(r => setTimeout(r, 180));
    }

    // 1. Switch 对话 (Chat) vs 任务 (Task) segmented button on blank chat
    if (!skipModeSwitch) {
      const segBtns = Array.from(document.querySelectorAll('button.gem-segmented-button-action, button[role="tab"], mat-button-toggle button'));
      const wantTask = String(webMode || 'task').toLowerCase() !== 'chat';
      const targetRe = wantTask ? /^(?:任务|Tasks?)$/i : /^(?:对话|聊天|Chats?)$/i;
      const modeBtn = segBtns.find(b => targetRe.test(String(b.textContent || '').replace(/\s+/g, ' ').trim()));
      if (modeBtn) {
        if (modeBtn.getAttribute('aria-pressed') !== 'true') {
          fireRealClick(modeBtn);
          await new Promise(r => setTimeout(r, 340));
        }
        actualWebMode = modeBtn.getAttribute('aria-pressed') === 'true' ? (wantTask ? 'task' : 'chat') : actualWebMode;
      }
    }

    // 2. Select Model from bard-mode-menu-button (with graceful tier fallback for non-Ultra accounts)
    pickerBtn = findModelPickerButton() || pickerBtn;
    if (!pickerBtn) {
      return { actual_web_mode: actualWebMode, actual_model: null, actual_thinking: null };
    }

    const matchers = buildModelPriorityMatchers(model);
    const currentLabel = `${pickerBtn.getAttribute('aria-label') || ''} ${pickerBtn.textContent || ''}`;
    const needThinkingClick = Boolean(thinking && actualWebMode === 'chat' && matchThinkingRegex(thinking));

    // Fast-path 0ms skip if primary requested model is already active and no manual Chat thinking level change is requested
    if (matchers[0].test(currentLabel) && !needThinkingClick) {
      return {
        actual_web_mode: actualWebMode,
        actual_model: readCurrentModelName(pickerBtn),
        actual_thinking: actualWebMode === 'task' ? 'task_auto' : (actualThinking || 'default'),
      };
    }

    let chosenModelFallback = null;
    try {
      fireRealClick(pickerBtn);
      let radioItems = [];
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 90));
        radioItems = Array.from(
          document.querySelectorAll('.cdk-overlay-container gem-menu-item[role="menuitemradio"], [data-test-id="bard-mode-popover-menu"] [role="menuitemradio"]')
        );
        if (radioItems.length > 0) break;
      }

      if (radioItems.length > 0) {
        let chosenItem = null;
        for (const rx of matchers) {
          chosenItem = radioItems.find(item => rx.test(String(item.textContent || '').replace(/\s+/g, ' ').trim()));
          if (chosenItem) break;
        }
        if (chosenItem) {
          const subTxt = String(chosenItem.querySelector('.sublabel')?.textContent || '').trim();
          const mainTxt = String(chosenItem.querySelector('.label')?.textContent || chosenItem.textContent || '').replace(/\s+/g, ' ').trim();
          chosenModelFallback = subTxt || mainTxt || null;
          if (chosenItem.getAttribute('aria-checked') !== 'true') {
            fireRealClick(chosenItem);
            const innerBtn = chosenItem.querySelector('button');
            if (innerBtn) fireRealClick(innerBtn);
            await new Promise(r => setTimeout(r, 320));
          }
        }
      }

      // 3. Optional Thinking Intensity in Chat mode ("思考等级" -> 低 / 中 / 高)
      if (needThinkingClick) {
        const thinkRx = matchThinkingRegex(thinking);
        if (!document.querySelector('[data-test-id="bard-mode-popover-menu"]')) {
          const p2 = findModelPickerButton();
          if (p2) {
            fireRealClick(p2);
            await new Promise(r => setTimeout(r, 280));
          }
        }
        const expandItem = Array.from(
          document.querySelectorAll('.cdk-overlay-container gem-menu-item.expandable, .cdk-overlay-container [role="menuitem"]')
        ).find(el => /(?:思考等级|思考级别|Thinking\s*level)/i.test(String(el.textContent || '')));
        if (expandItem && thinkRx) {
          expandItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, composed: true }));
          fireRealClick(expandItem);
          await new Promise(r => setTimeout(r, 280));
          const levelItems = Array.from(
            document.querySelectorAll('.cdk-overlay-container gem-menu-item, .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container button')
          );
          const matchedLevel = levelItems.find(el => thinkRx.test(String(el.textContent || '').replace(/\s+/g, ' ').trim()));
          if (matchedLevel) {
            fireRealClick(matchedLevel);
            await new Promise(r => setTimeout(r, 220));
          }
        }
      }
    } catch {
      // Best-effort: never abort user task if Google changes menu markup
    } finally {
      await closeCdkOverlays();
    }

    let liveModelName = null;
    for (let i = 0; i < 5; i++) {
      const updatedPicker = findModelPickerButton();
      liveModelName = readCurrentModelName(updatedPicker);
      if (liveModelName) break;
      await new Promise(r => setTimeout(r, 90));
    }
    return {
      actual_web_mode: actualWebMode,
      actual_model: liveModelName || chosenModelFallback || readCurrentModelName(pickerBtn),
      actual_thinking: actualWebMode === 'task' ? 'task_auto' : (actualThinking || 'default'),
    };
  }

  function findDongshouyaMentionOption() {
    const roots = document.querySelectorAll(
      '.cdk-overlay-container, [role="listbox"], .mat-mdc-autocomplete-panel, mat-autocomplete-panel'
    );
    for (const root of roots) {
      const items = root.querySelectorAll('[role="option"], mat-option, .mat-mdc-option, button, li');
      for (const item of items) {
        if (!isVisible(item)) continue;
        const txt = String(item.innerText || item.textContent || '').trim();
        if (/(?:动手鸭|dongshouya)/i.test(txt)) return item;
      }
    }
    return null;
  }

  async function tryAttachDongshouyaMentionChip(el) {
    el.focus();
    el.replaceChildren();
    const p0 = document.createElement('p');
    p0.appendChild(document.createElement('br'));
    el.appendChild(p0);
    el.classList.remove('ql-blank');

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.setStart(p0, 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, '@动手鸭');
    } catch {
      return false;
    }

    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: '@动手鸭' }));

    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 120));
      const opt = findDongshouyaMentionOption();
      if (opt) {
        opt.click();
        await new Promise(r => setTimeout(r, 220));
        return true;
      }
    }
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, composed: true }));
    await new Promise(r => setTimeout(r, 120));
    return false;
  }

  // Hard Lock #5: Zero-clipboard, Trusted-Types-safe, multi-line-safe insertion into Quill (.ql-editor)
  async function injectPromptZeroClipboard(el, text, mode = 'local_relay') {
    const cleanText = String(text || '');
    el.focus();
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const full = mode === 'dongshouya' ? `@动手鸭 ${cleanText}` : cleanText;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, full);
      else el.value = full;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: full }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, mention_attached: false };
    }

    let mentionAttached = false;
    if (mode === 'dongshouya') {
      mentionAttached = await tryAttachDongshouyaMentionChip(el);
    }

    const frag = document.createDocumentFragment();
    const lines = cleanText.replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      if (line.length > 0) {
        p.textContent = line;
      } else {
        p.appendChild(document.createElement('br'));
      }
      frag.appendChild(p);
    }

    if (mentionAttached) {
      el.appendChild(frag);
    } else {
      el.replaceChildren(frag);
    }
    el.classList.remove('ql-blank');

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, ' ');
    } catch {}

    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: cleanText }));
    return { ok: true, mention_attached: mentionAttached };
  }

  async function injectAndClickSend(promptText, opts = {}) {
    const mode = String(opts.mode || 'local_relay');
    lastDeniedTool = null;
    let box = null;
    for (let i = 0; i < 60; i++) {
      box = findComposerBox();
      if (box) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (!box) throw new Error('Gemini 输入框未就绪（请确认浏览器已登录 gemini.google.com）');

    const uiSelection = await configureWebModeAndModel({
      webMode: opts.web_mode || 'task',
      model: opts.model || 'carbon',
      thinking: opts.thinking || '',
      skipModeSwitch: Boolean(opts.skip_mode_switch),
    });

    // Re-locate composer box in case switching 对话 <-> 任务 re-mounted rich-textarea
    box = findComposerBox() || box;

    const baselineTurns = getModelTurnNodes().length;
    const inj = await injectPromptZeroClipboard(box, promptText, mode);

    let sendBtn = null;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 120));
      sendBtn = findSendButton();
      if (sendBtn) break;
    }
    if (!sendBtn) {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, composed: true }));
    } else {
      sendBtn.click();
    }

    const didSubmit = () => {
      if (detectGenerating() || getModelTurnNodes().length > baselineTurns) return true;
      const curBox = findComposerBox();
      if (!curBox) return false;
      if (curBox.classList?.contains('ql-blank')) return true;
      return String(curBox.textContent || '').trim().length === 0;
    };

    for (let check = 0; check < 10; check++) {
      await new Promise(r => setTimeout(r, 180));
      if (didSubmit()) {
        return {
          ok: true,
          baseline_turn_count: baselineTurns,
          mention_attached: inj.mention_attached,
          ...uiSelection,
        };
      }
      if (check === 4) {
        const retryBtn = findSendButton();
        if (retryBtn) retryBtn.click();
        else box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, composed: true }));
      }
    }
    throw new Error('后台输入框点击发送未触发提交，将自动刷新打工页重试');
  }

  function enableWorkerMode() {
    if (document.documentElement) {
      document.documentElement.dataset.dsyWorker = '1';
    }
    stampWorkerTitle();
    if (workerHooksStarted) return;
    workerHooksStarted = true;
    const obs = new MutationObserver(() => {
      stampWorkerTitle();
      processWorkerConfirmationCards();
    });
    if (document.documentElement) {
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
    setInterval(() => {
      stampWorkerTitle();
      processWorkerConfirmationCards();
    }, 500);
  }

  if (!window.__GWD_LISTENER_READY__) {
    window.__GWD_LISTENER_READY__ = true;
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;

      if (msg.type === 'GWD_MARK_WORKER') {
        enableWorkerMode();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'GWD_INJECT_AND_SEND') {
        enableWorkerMode();
        injectAndClickSend(String(msg.prompt || ''), msg)
          .then(res => sendResponse(res))
          .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        return true;
      }

      if (msg.type === 'GWD_POLL_STATE') {
        enableWorkerMode();
        const hasUnhandled = processWorkerConfirmationCards();
        const generating = detectGenerating();
        const { turn_count, latest_reply, thoughts_len } = extractLatestReply();
        sendResponse({
          ok: true,
          generating,
          has_unhandled_confirm_card: hasUnhandled,
          denied_forbidden_tool: lastDeniedTool,
          turn_count,
          latest_reply,
          thoughts_len,
        });
        return false;
      }

      return false;
    });
  }

  // Hardened #54: ask background.js whether sender.tab.id is genuinely in workerPool (never trust URL params alone!)
  try {
    chrome.runtime.sendMessage({ type: 'GWD_CHECK_IS_WORKER' }, (res) => {
      if (!chrome.runtime.lastError && res?.is_worker) {
        enableWorkerMode();
      }
    });
  } catch {}
})();
