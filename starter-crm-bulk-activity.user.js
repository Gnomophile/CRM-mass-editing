// ==UserScript==
// @name         Starter CRM — массовые изменения точек
// @namespace    starter-crm-bulk-activity
// @version      3.1
// @description  Массовое управление точками в Starter CRM: активность (Включена / Временно закрыта / Отключена), СТОП Доставка, СТОП Приём заказов, график работы, сборка заказа, сервисы доставки, время поиска курьера, автовызов курьера и слоты предзаказа — с историей изменений и откатом. v3.1: слоты предзаказа можно менять точечно — галочками в шапке выбираются только нужные поля (интервал / шаг / лимит), остальные настройки и режим каждой точки остаются как есть. v3.0: новый интерфейс в тёплой палитре (гайд modal-style-guide) + массовое изменение «Настройки слотов» предзаказа (режим «Общая» / «По способу получения», интервал, шаг между слотами, лимит заказов; при необходимости — включение/выключение самого предзаказа), с откатом к прежним настройкам. v2.7: исправлены СТОП Доставка и СТОП Приём заказов — id операций теперь определяются по названиям на лету и кэшируются на проект (в разных проектах они разные). v2.6: массовое включение/выключение «Автовызов курьера». v2.5: «Через сколько минут искать курьера». v2.4: копирование вкладок «Сборка заказа» и «Сервисы доставки» с точки-источника. v2.3: копирование графика работы. v2.2: исправлен переход из "Отключена" в "Включена"/"Временно закрыта" (status и isClosed — независимые поля).
// @author       you
// @match        https://crm.starterapp.ru/*/admin/shops-management/shops*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @updateURL    https://raw.githubusercontent.com/Gnomophile/CRM-mass-editing/main/starter-crm-bulk-activity.user.js
// @downloadURL  https://raw.githubusercontent.com/Gnomophile/CRM-mass-editing/main/starter-crm-bulk-activity.user.js
// ==/UserScript==

(function () {
  'use strict';

  // --- Определяем "слаг" проекта из адреса, например sushistore ---
  // URL вида: https://crm.starterapp.ru/<project>/admin/shops-management/shops
  const pathParts = location.pathname.split('/').filter(Boolean);
  const PROJECT = pathParts[0];
  const API_BASE = `${location.origin}/${PROJECT}/api/v1/frontend`;

  if (!PROJECT) return;

  // ID операций "СТОП Доставка" / "СТОП Приём заказов" в панели управления
  // загрузкой (/admin/shops-management/time-management?shop=ID).
  //
  // ВАЖНО: id — это конфигурация ПРОЕКТА, в каждом проекте свои UUID.
  // В shaurmafood (10.12.2026) они оказались другими, чем в проекте, где
  // скрипт писался, из-за чего:
  //   - ни одна точка не показывала статус СТОП (бейджи «—», см.
  //     fetchShopOperations — операция не находилась в списке);
  //   - применение «СТОП Приём заказов» падало с HTTP 400 и кодом
  //     operation_mode_not_found («Не найден режим работы»).
  // Поэтому id больше не захардкожены: они вытаскиваются из ответа
  // operation_groups по названию операции и кэшируются в GM-хранилище
  // отдельно для каждого проекта (ключ содержит название проекта).
  const STOP_OPERATION_TITLES = {
    // Сравнение идёт по normalizeOpTitle(): нижний регистр, «ё» → «е»,
    // схлопнутые пробелы — поэтому здесь тоже без «ё».
    stop_delivery: 'стоп доставка',
    stop_orders: 'стоп прием заказов',
  };

  const OP_IDS_KEY = `bulk-act-opids-${PROJECT}`;

  // Текущие id операций проекта; null — ещё не определены.
  let operationIds = { stop_delivery: null, stop_orders: null };

  function normalizeOpTitle(title) {
    return String(title || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
  }

  function readCachedOperationIds() {
    try {
      const raw = GM_getValue(OP_IDS_KEY, '');
      if (!raw) return null;
      const ids = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (ids && ids.stop_delivery && ids.stop_orders) return ids;
    } catch (e) {
      // битый кэш — просто перезапросим id
    }
    return null;
  }

  function saveCachedOperationIds(ids) {
    try {
      GM_setValue(OP_IDS_KEY, JSON.stringify(ids));
    } catch (e) {
      // если хранилище недоступно — не страшно, определим id заново при следующем открытии
    }
  }

  // Ищем операции по названию во ВСЕХ группах: группа «СТОП» в разных
  // проектах может называться по-разному (в shaurmafood у неё title === null,
  // в других проектах — своё название).
  function extractOperationIdsFromGroups(data) {
    const ids = { stop_delivery: null, stop_orders: null };
    const groups = (data && data.groups) || [];
    groups.forEach((group) => {
      (group.operations || []).forEach((op) => {
        const title = normalizeOpTitle(op.title);
        Object.keys(STOP_OPERATION_TITLES).forEach((key) => {
          if (!ids[key] && title === STOP_OPERATION_TITLES[key]) ids[key] = op.id;
        });
      });
    });
    return ids;
  }

  // Определяет id операций для текущего проекта: сначала из кэша, при
  // force = true (или если кэша нет) — запросом operation_groups по любой
  // точке проекта. Бросает исключение, если операции не нашлись.
  async function resolveOperationIds(force) {
    if (!force) {
      const cached = readCachedOperationIds();
      if (cached) {
        operationIds = cached;
        return operationIds;
      }
    }

    const shopId = shops[0] && shops[0].id;
    if (!shopId) throw new Error('список точек ещё не загружен');

    const res = await fetch(`${API_BASE}/operations/pad/${shopId}/operation_groups`, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const ids = extractOperationIdsFromGroups(await res.json());
    if (!ids.stop_delivery || !ids.stop_orders) {
      throw new Error('в проекте не найдены операции «СТОП Доставка» / «СТОП Приём заказов»');
    }
    operationIds = ids;
    saveCachedOperationIds(ids);
    return ids;
  }

  // Пауза между запросами при массовом применении. Поднята с 250 до 600 мс:
  // при параллельной обработке сразу нескольких точек бэкенд периодически
  // отдавал 503 на PATCH .../closed и .../status при более короткой паузе.
  const REQUEST_DELAY_MS = 600;

  // --- Стили ---
  // Тёплая палитра и компоненты — по гайду modal-style-guide (Codex/modal-style-guide):
  // токены в одном месте, переключатели на CSS-соседях, анимация только transform.
  const style = document.createElement('style');
  style.textContent = `
    /* ===================================================================
       Токены — тёплая палитра из modal-style-guide (prefix --ba-).
       Переменные висят на оверлее и на кнопке запуска, чтобы не пачкать
       страницу CRM (у неё своя палитра и свои --переменные).
       =================================================================== */
    #bulk-act-fab, #bulk-act-overlay {
      --ba-accent: #bd5b34;
      --ba-accent-hover: #9c4a29;
      --ba-accent-shadow: rgba(189, 91, 52, .35);
      --ba-accent-soft-bg: #f3e3da;
      --ba-accent-soft-border: #e0b89e;
      --ba-accent-soft-text: #7a3c1e;
      --ba-bg-page: #fbf9f5;
      --ba-bg-panel: #fffdfa;
      --ba-bg-subtle: #f2ede2;
      --ba-bg-selected: #f8f0e9;
      --ba-border: #e6dfd0;
      --ba-border-soft: #ece6d9;
      --ba-text: #2b2620;
      --ba-text2: #857e6f;
      --ba-text3: #a89f8c;
      --ba-ok: #2f7d4f;
      --ba-ok-bg: #e3efe4;
      --ba-warn: #9a6516;
      --ba-warn-bg: #f6ecd6;
      --ba-err: #b3261e;
      --ba-err-bg: #f7e5e2;
    }

    /* Сброс UA-стилей форм-контролов внутри модалки: без него у button свой
       padding (1px 6px), а у input/select — свой font-size.
       :where() даёт нулевую специфичность — иначе сброс по id перебивал бы
       оформление кнопок, заданное классами. */
    :where(#bulk-act-overlay, #bulk-act-overlay *) { box-sizing: border-box; }
    :where(#bulk-act-overlay button) {
      margin: 0; padding: 0; font: inherit; color: inherit;
      background: none; border: none; cursor: pointer;
    }
    #bulk-act-overlay input, #bulk-act-overlay select { font: inherit; font-size: 13px; color: var(--ba-text); }

    /* --- Кнопка запуска в шапке списка точек --- */
    #bulk-act-fab-wrap {
      position: absolute; right: 0; top: 50%; transform: translateY(-50%);
      display: flex; justify-content: flex-end; align-items: center;
      width: max-content; z-index: 5;
    }
    #bulk-act-fab {
      display: inline-flex; align-items: center; gap: 7px;
      height: 34px; padding: 0 13px; border: none; border-radius: 8px;
      background: var(--ba-accent); color: #fff;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      cursor: pointer; white-space: nowrap;
      box-shadow: 0 2px 8px var(--ba-accent-shadow);
      transition: background-color .12s;
    }
    #bulk-act-fab:hover { background: var(--ba-accent-hover); }
    #bulk-act-fab svg { width: 15px; height: 15px; display: block; }

    /* --- Оверлей и корпус модалки --- */
    #bulk-act-overlay {
      position: fixed; inset: 0; background: rgba(23, 20, 14, .5);
      z-index: 99999; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px; line-height: 1.4; color: var(--ba-text);
      padding: 16px;
    }
    #bulk-act-modal {
      background: var(--ba-bg-page); width: min(1160px, 96vw); height: min(88vh, 960px);
      border-radius: 14px; box-shadow: 0 24px 70px rgba(0, 0, 0, .28);
      display: flex; flex-direction: column; overflow: hidden;
    }

    /* --- Шапка --- */
    #bulk-act-header {
      display: flex; align-items: center; gap: 11px; padding: 13px 18px;
      background: var(--ba-bg-panel); border-bottom: 1px solid var(--ba-border);
      flex-shrink: 0;
    }
    .bulk-act-brand {
      width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0;
      background: var(--ba-accent); color: #fff;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .bulk-act-brand svg { width: 17px; height: 17px; display: block; }
    #bulk-act-header h2 { font-size: 15.5px; margin: 0; font-weight: 650; color: var(--ba-text); }
    .bulk-act-proj {
      font-size: 12px; color: var(--ba-text2); background: var(--ba-bg-subtle);
      border: 1px solid var(--ba-border-soft); border-radius: 6px; padding: 3px 8px;
      white-space: nowrap;
    }
    .bulk-act-header-spacer { flex: 1; }
    .bulk-act-icon-btn {
      width: 32px; height: 32px; border-radius: 8px; flex-shrink: 0;
      border: 1px solid var(--ba-border); background: var(--ba-bg-panel);
      color: var(--ba-text2); display: inline-flex; align-items: center; justify-content: center;
      transition: border-color .12s, color .12s;
    }
    .bulk-act-icon-btn:hover { border-color: var(--ba-accent); color: var(--ba-accent); }
    .bulk-act-icon-btn svg { width: 14px; height: 14px; display: block; }

    /* --- Вкладки --- */
    #bulk-act-tabs {
      display: flex; gap: 22px; padding: 0 18px; flex-shrink: 0;
      background: var(--ba-bg-panel); border-bottom: 1px solid var(--ba-border);
    }
    .bulk-act-tab {
      padding: 11px 0 10px; margin-bottom: -1px; font-size: 13.5px; font-weight: 600;
      color: var(--ba-text2); border-bottom: 2px solid transparent;
      transition: color .12s, border-color .12s;
    }
    .bulk-act-tab:hover { color: var(--ba-text); }
    .bulk-act-tab.active { color: var(--ba-accent); border-bottom-color: var(--ba-accent); }

    #bulk-act-tab-shops { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }

    /* --- Тулбар над списком --- */
    #bulk-act-toolbar {
      display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
      padding: 11px 18px; background: var(--ba-bg-page);
      border-bottom: 1px solid var(--ba-border-soft); flex-shrink: 0;
    }
    .bulk-act-input, .bulk-act-select {
      height: 34px; padding: 0 11px; border: 1px solid var(--ba-border); border-radius: 8px;
      background: var(--ba-bg-panel); color: var(--ba-text);
      outline: none; transition: border-color .12s, box-shadow .12s;
    }
    .bulk-act-input:focus, .bulk-act-select:focus {
      border-color: var(--ba-accent); box-shadow: 0 0 0 3px var(--ba-accent-shadow);
    }
    #bulk-act-search { flex: 1 1 220px; min-width: 160px; max-width: 340px; }
    #bulk-act-city { max-width: 210px; }
    #bulk-act-action { max-width: 250px; }
    .bulk-act-toolbar-spacer { flex: 1; }
    .bulk-act-btn {
      height: 34px; padding: 0 12px; border: 1px solid var(--ba-border); border-radius: 8px;
      background: var(--ba-bg-panel); color: var(--ba-text); font-size: 13px; font-weight: 500;
      white-space: nowrap; transition: border-color .12s, color .12s;
    }
    .bulk-act-btn:hover { border-color: var(--ba-accent); color: var(--ba-accent); }
    .bulk-act-btn-square { width: 34px; padding: 0; display: inline-flex; align-items: center; justify-content: center; color: var(--ba-text2); }
    .bulk-act-btn-square svg { width: 15px; height: 15px; display: block; }
    .bulk-act-btn.sm { height: 28px; padding: 0 10px; font-size: 12px; border-radius: 7px; }

    /* --- Список точек --- */
    #bulk-act-list { overflow-y: auto; flex: 1; min-height: 0; padding: 2px 0 6px; }
    .bulk-act-note {
      margin: 8px 18px 4px; padding: 8px 11px; font-size: 12px; line-height: 1.5;
      color: var(--ba-warn); background: var(--ba-warn-bg);
      border: 1px solid #eadcc0; border-radius: 8px;
    }
    .bulk-act-empty { padding: 34px 18px; text-align: center; color: var(--ba-text3); font-size: 13px; }
    .bulk-act-row {
      display: flex; align-items: center; gap: 9px; padding: 9px 18px; flex-wrap: wrap;
      border-bottom: 1px solid var(--ba-border-soft); cursor: pointer;
      transition: background-color .1s;
    }
    .bulk-act-row:hover { background: var(--ba-bg-subtle); }
    .bulk-act-row-wrap:has(input[type=checkbox]:checked) > .bulk-act-row { background: var(--ba-bg-selected); }
    .bulk-act-row input[type=checkbox] {
      width: 16px; height: 16px; margin: 0; flex-shrink: 0;
      accent-color: var(--ba-accent); cursor: pointer;
    }
    .bulk-act-row .name {
      flex: 1 1 220px; min-width: 150px; display: flex; align-items: center; gap: 8px;
      font-size: 13.5px; font-weight: 500; color: var(--ba-text);
    }
    .bulk-act-row .name .missing-label { color: var(--ba-err); font-style: italic; font-weight: 400; }
    .bulk-act-row .city {
      width: 128px; flex-shrink: 0; font-size: 12px; color: var(--ba-text3);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .bulk-act-fix-link {
      font-size: 11px; font-weight: 600; color: var(--ba-accent); text-decoration: none;
      background: var(--ba-accent-soft-bg); border: 1px solid var(--ba-accent-soft-border);
      border-radius: 999px; padding: 2px 7px; white-space: nowrap;
    }
    .bulk-act-fix-link:hover { background: #eed6c8; }
    .bulk-act-hist-btn {
      width: 26px; height: 26px; flex-shrink: 0; border-radius: 6px;
      color: var(--ba-text3); display: inline-flex; align-items: center; justify-content: center;
    }
    .bulk-act-hist-btn:hover { background: var(--ba-bg-subtle); color: var(--ba-accent); }
    .bulk-act-hist-btn svg { width: 15px; height: 15px; display: block; }
    .bulk-act-row-history {
      display: none; flex-basis: 100%; font-size: 12px; line-height: 1.6;
      color: var(--ba-text2); padding: 8px 18px 12px 43px; background: var(--ba-bg-subtle);
    }
    .bulk-act-row-history.open { display: block; }
    .bulk-act-row-history b { color: var(--ba-text); }

    /* --- Бейджи статусов --- */
    .bulk-act-badge {
      font-size: 11px; font-weight: 600; line-height: 1.6; padding: 2px 8px;
      border-radius: 6px; white-space: nowrap;
    }
    .bulk-badge-active { background: var(--ba-ok-bg); color: var(--ba-ok); }
    .bulk-badge-temp { background: var(--ba-warn-bg); color: var(--ba-warn); }
    .bulk-badge-off { background: var(--ba-bg-subtle); color: var(--ba-text2); }
    .bulk-badge-ok { background: var(--ba-ok-bg); color: var(--ba-ok); }
    .bulk-badge-stop { background: var(--ba-err-bg); color: var(--ba-err); }
    .bulk-badge-unknown { background: var(--ba-bg-subtle); color: var(--ba-text3); }

    /* --- Нижний док: действие + настройки --- */
    #bulk-act-dock {
      flex-shrink: 0; display: flex; flex-direction: column; gap: 10px;
      padding: 12px 18px 14px; background: var(--ba-bg-panel);
      border-top: 1px solid var(--ba-border);
      box-shadow: 0 -10px 18px -14px rgba(43, 38, 32, .45);
    }
    #bulk-act-panel { display: none; flex-direction: column; gap: 10px; }
    #bulk-act-panel.open { display: flex; }
    .bulk-act-panel-box {
      display: flex; flex-direction: column; gap: 9px;
      padding: 11px 13px; border: 1px solid var(--ba-border-soft); border-radius: 10px;
      background: var(--ba-bg-page);
    }
    .bulk-act-panel-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
    .bulk-act-panel-title { font-size: 13px; font-weight: 700; color: var(--ba-text); }
    .bulk-act-panel-sub { font-size: 12px; color: var(--ba-text3); }
    #bulk-act-dock-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    #bulk-act-count { font-size: 13px; color: var(--ba-text2); }
    #bulk-act-count b { color: var(--ba-text); }
    .bulk-act-dock-spacer { flex: 1; }
    .bulk-act-field { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--ba-text2); }
    #bulk-act-apply {
      height: 36px; padding: 0 18px; border-radius: 8px; border: 1px solid var(--ba-accent);
      background: var(--ba-accent); color: #fff; font-size: 13px; font-weight: 600;
      transition: background-color .12s, opacity .12s;
    }
    #bulk-act-apply:hover:not(:disabled) { background: var(--ba-accent-hover); }
    #bulk-act-apply:disabled { opacity: .45; cursor: not-allowed; }

    /* --- Поля слотов: сетка «подпись + 3 числовых поля» --- */
    .bulk-act-grid {
      display: grid; grid-template-columns: 132px repeat(3, minmax(110px, 1fr));
      gap: 8px 10px; align-items: center;
    }
    .bulk-act-gh { font-size: 11.5px; color: var(--ba-text3); }
    .bulk-act-gh-check {
      display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
      font-size: 11.5px; color: var(--ba-text2); cursor: pointer;
      transition: color .12s;
    }
    .bulk-act-gh-check:hover { color: var(--ba-text); }
    .bulk-act-gh-check input {
      width: 14px; height: 14px; margin: 0; flex-shrink: 0;
      accent-color: var(--ba-accent); cursor: pointer;
    }
    .bulk-act-g-label { font-size: 12.5px; font-weight: 600; color: var(--ba-text); }
    .bulk-act-num { position: relative; display: flex; align-items: center; min-width: 0; }
    .bulk-act-num input {
      width: 100%; height: 34px; padding: 0 42px 0 10px;
      border: 1px solid var(--ba-border); border-radius: 8px; background: var(--ba-bg-panel);
      color: var(--ba-text); outline: none; transition: border-color .12s, box-shadow .12s;
    }
    .bulk-act-num input:focus { border-color: var(--ba-accent); box-shadow: 0 0 0 3px var(--ba-accent-shadow); }
    .bulk-act-num input.invalid { border-color: var(--ba-err); }
    .bulk-act-num input:disabled {
      background: var(--ba-bg-subtle); border-color: var(--ba-border-soft);
      color: var(--ba-text3); cursor: not-allowed;
    }
    .bulk-act-num input::placeholder { color: var(--ba-text3); }
    .bulk-act-num .suffix {
      position: absolute; right: 10px; pointer-events: none;
      font-size: 11.5px; color: var(--ba-text3);
    }
    .bulk-act-num-sm { max-width: 190px; }
    .bulk-act-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .bulk-act-check {
      display: inline-flex; align-items: center; gap: 7px;
      font-size: 12.5px; color: var(--ba-text2); cursor: pointer;
    }
    .bulk-act-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--ba-accent); cursor: pointer; }
    .bulk-act-check[hidden] { display: none; }
    .bulk-act-hint { font-size: 12px; color: var(--ba-text3); }
    #bulk-act-panel-error {
      display: none; font-size: 12px; line-height: 1.5; color: var(--ba-err);
      background: var(--ba-err-bg); border: 1px solid #e9c3bd; border-radius: 8px; padding: 7px 10px;
    }
    #bulk-act-panel-error.show { display: block; }

    /* --- Сегментированный переключатель (компонент №3 из гайда) --- */
    .bulk-act-seg {
      position: relative; display: inline-flex; flex-shrink: 0;
      border: 1px solid var(--ba-border); border-radius: 8px; overflow: hidden;
      background: var(--ba-bg-panel);
    }
    .bulk-act-seg input { position: absolute; width: 0; height: 0; opacity: 0; }
    .bulk-act-seg label {
      position: relative; overflow: hidden; padding: 6px 12px; font-size: 12.5px;
      color: var(--ba-text2); cursor: pointer; white-space: nowrap;
      transition: color .15s;
    }
    .bulk-act-seg label + input + label { border-left: 1px solid var(--ba-border); }
    .bulk-act-seg .seg-fill {
      position: absolute; inset: 0; background: var(--ba-accent);
      transform: translateY(-100%); z-index: 1;
      transition: transform .45s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .bulk-act-seg .seg-text { position: relative; z-index: 2; }
    .bulk-act-seg input:checked + label .seg-fill { transform: translateY(0); }
    .bulk-act-seg input:checked + label .seg-text { color: #fff; }

    /* --- Лог выполнения --- */
    #bulk-act-log {
      display: none; max-height: 126px; overflow-y: auto; padding: 8px 18px;
      font-size: 12px; line-height: 1.6; background: var(--ba-bg-subtle);
      border-top: 1px solid var(--ba-border-soft);
    }
    #bulk-act-log div { padding: 1px 0; }
    .bulk-log-ok { color: var(--ba-ok); }
    .bulk-log-err { color: var(--ba-err); }

    /* --- История и откат --- */
    #bulk-act-history {
      overflow-y: auto; flex: 1; min-height: 0; padding: 14px 18px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .bulk-hist-batch {
      background: var(--ba-bg-panel); border: 1px solid var(--ba-border-soft);
      border-radius: 10px; padding: 11px 13px;
    }
    .bulk-hist-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .bulk-hist-date { font-size: 12px; color: var(--ba-text3); }
    .bulk-hist-target { font-size: 13px; font-weight: 600; color: var(--ba-text); }
    .bulk-hist-count { font-size: 12px; color: var(--ba-text2); }
    .bulk-hist-rolledback { font-size: 12px; font-style: italic; color: var(--ba-text3); }
    .bulk-hist-toggle, .bulk-hist-rollback {
      height: 28px; padding: 0 10px; border: 1px solid var(--ba-border); border-radius: 7px;
      background: var(--ba-bg-panel); color: var(--ba-text2); font-size: 12px; font-weight: 500;
      transition: border-color .12s, color .12s;
    }
    .bulk-hist-toggle { margin-left: auto; }
    .bulk-hist-toggle:hover { border-color: var(--ba-accent); color: var(--ba-accent); }
    .bulk-hist-rollback { border-color: var(--ba-accent-soft-border); color: var(--ba-accent); }
    .bulk-hist-rollback:hover:not(:disabled) { border-color: var(--ba-accent); color: var(--ba-accent); }
    .bulk-hist-rollback:disabled { color: var(--ba-text3); border-color: var(--ba-border); cursor: not-allowed; }
    .bulk-hist-items { margin-top: 8px; font-size: 12px; line-height: 1.6; color: var(--ba-text2); display: none; }
    .bulk-hist-items div { padding: 1px 0; }
    .bulk-hist-log { margin-top: 8px; font-size: 12px; line-height: 1.6; }
    #bulk-act-history-empty { padding: 44px 18px; text-align: center; color: var(--ba-text3); font-size: 13px; }

    /* --- Скроллбары в тёплой гамме (только webkit) --- */
    #bulk-act-list::-webkit-scrollbar, #bulk-act-history::-webkit-scrollbar,
    #bulk-act-log::-webkit-scrollbar, .bulk-act-row-history::-webkit-scrollbar { width: 10px; }
    #bulk-act-list::-webkit-scrollbar-thumb, #bulk-act-history::-webkit-scrollbar-thumb,
    #bulk-act-log::-webkit-scrollbar-thumb, .bulk-act-row-history::-webkit-scrollbar-thumb {
      background: #ded4c2; border-radius: 5px; border: 3px solid transparent; background-clip: content-box;
    }
  `;
  document.head.appendChild(style);

  // --- Иконки (всегда currentColor, размер задаётся CSS) ---
  // Источник — Feather-стиль, viewBox по фигуре, чтобы не ловить смещение
  // на 1px при рендере мельче 24px (см. modal-style-guide/icons.md).
  const ICON = {
    bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 3l0 7l6 0l-8 11l0 -7l-6 0l8 -11"/></svg>',
    close: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M2 2l10 10M12 2L2 12"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  };

  // --- Кнопка запуска: вставляем справа от заголовка "Точки продаж" ---
  let shops = [];
  let overlay = null;
  // Предупреждение над списком точек (например, «статусы СТОП не получены»).
  let stopStatusNote = null;

  // Показываем кнопку только на странице СПИСКА точек, а не на карточке
  // конкретной точки (там тот же CSS-селектор заголовка, но путь длиннее:
  // /{project}/admin/shops-management/shops/{id})
  function isListPage() {
    const parts = location.pathname.split('/').filter(Boolean);
    return (
      parts.length === 4 &&
      parts[1] === 'admin' &&
      parts[2] === 'shops-management' &&
      parts[3] === 'shops'
    );
  }

  function removeButton() {
    const wrap = document.getElementById('bulk-act-fab-wrap');
    if (wrap) wrap.remove();
    if (overlay) closeModal();
  }

  function mountButton() {
    if (!isListPage()) { removeButton(); return; }
    if (document.getElementById('bulk-act-fab')) return; // уже вставлена

    const titleEl = document.querySelector('h2.page-title.nested-page-title .nested-page-title-text');
    if (!titleEl) return;

    // h2 -> col (title, растянута на всю ширину строки flex: 1 0 0%) -> row (nested-header-row)
    const row = titleEl.closest('h2').parentElement.parentElement;
    if (!row || !row.classList.contains('nested-header-row')) return;

    // Заголовочная колонка растягивается на всю строку и не сжимается (flex-shrink: 0),
    // поэтому обычный flex-сосед уезжает на новую строку. Ставим кнопку абсолютным
    // позиционированием поверх строки — так она всегда остаётся на одной линии с заголовком.
    if (getComputedStyle(row).position === 'static') {
      row.style.position = 'relative';
    }

    const wrap = document.createElement('div');
    wrap.id = 'bulk-act-fab-wrap';
    const fab = document.createElement('button');
    fab.id = 'bulk-act-fab';
    fab.type = 'button';
    fab.innerHTML = `${ICON.bolt}<span>Массовые изменения</span>`;
    fab.addEventListener('click', openModal);
    wrap.appendChild(fab);
    row.appendChild(wrap);
  }

  // Страница — SPA (Vue), маршрут меняется без перезагрузки документа.
  // Перехватывать history.pushState/replaceState рискованно — это может
  // конфликтовать с внутренней навигацией Vue Router и подвешивать страницу,
  // поэтому просто следим за DOM (при смене маршрута Vue активно
  // перерисовывает разметку, и это гарантированно вызывает мутации).
  const headerObserver = new MutationObserver(mountButton);
  headerObserver.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', mountButton);

  mountButton();

  async function fetchShops() {
    const res = await fetch(`${API_BASE}/shops?offset=0&limit=1000`, { credentials: 'include' });
    if (!res.ok) throw new Error('Не удалось получить список точек: ' + res.status);
    return res.json();
  }

  // Живой статус СТОП Доставка / СТОП Приём заказов для одной точки.
  // true = остановлено, false = работает, null = не удалось определить
  // (у точки нет такой группы операций, ошибка запроса и т.п.).
  // Ошибку больше не проглатываем молча: она возвращается в поле error
  // и выводится в списке точек, иначе непонятно, почему вместо статуса «—».
  async function fetchShopOperations(id) {
    if (!operationIds.stop_delivery || !operationIds.stop_orders) {
      return { stopDelivery: null, stopOrders: null, error: 'операции СТОП не определены' };
    }
    try {
      const res = await fetch(`${API_BASE}/operations/pad/${id}/operation_groups`, { credentials: 'include' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      // Операции ищем по id во всех группах: группа «СТОП» не всегда
      // называется одинаково (бывает и title === null).
      const allOps = (data.groups || []).reduce((acc, g) => acc.concat(g.operations || []), []);
      const isSelected = (opId) => {
        const op = allOps.find(o => o.id === opId);
        return op ? !!op.isSelected : null;
      };
      return {
        stopDelivery: isSelected(operationIds.stop_delivery),
        stopOrders: isSelected(operationIds.stop_orders),
        error: null,
      };
    } catch (e) {
      return { stopDelivery: null, stopOrders: null, error: e.message };
    }
  }

  // График работы точки. Формат ровно тот, что отдаёт и принимает сама CRM
  // (проверено эмпирически): GET возвращает { isClosed, schedule: { default,
  // indoor, pickup, courier } }, PATCH принимает то же самое обратно —
  // включая одинаковую вложенность и формат времени с секундами, так что
  // снимок из GET можно отправлять в PATCH без какой-либо трансформации.
  // isClosed относится к статусу "временно закрыта" и НЕ является частью
  // самого графика — при копировании графика на другую точку он намеренно
  // не трогается (берём isClosed целевой точки, а не источника).
  async function fetchShopSchedule(id) {
    const res = await fetch(`${API_BASE}/shop/${id}/schedule`, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function patchShopSchedule(id, schedule, isClosed) {
    return fetch(`${API_BASE}/shop/${id}/schedule`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule, isClosed }),
    });
  }

  // Вкладки «Сборка заказа» и «Сервисы доставки» — это не отдельные ресурсы,
  // а поля основного объекта точки. Карточка точки сохраняет их через
  // PUT /shop/{id} с фиксированным набором полей формы (SHOP_FORM_KEYS) —
  // именно этот набор реально уходит на сервер при нажатии «Сохранить
  // изменения», независимо от того, какая вкладка сейчас открыта (проверено
  // эмпирически перехватом запроса). Поэтому при копировании отдельных полей
  // нельзя просто отправить их одни — нужно сначала забрать ТЕКУЩИЙ полный
  // набор этих полей у точки-получателя (buildShopFormBody), и поверх него
  // подставить скопированные значения — иначе можно случайно затереть данные
  // с других вкладок (контакты, активность, предзаказ и т.д.) их пустыми
  // значениями.
  const SHOP_FORM_KEYS = [
    'legalTitle', 'street', 'legalAddress', 'phone', 'emergencyPhone',
    'yandexDeliveryToken', 'telegramChatId', 'maxChatId',
    'autoCallDelivery', 'kuperWalkingCourier', 'kuperMotoCourier', 'kuperAutoCourier',
    'onlyCarsCourier', 'courierDelay', 'status', 'sendApplications', 'id', 'isMain',
    'cityMainShop', 'canSetCityMainShop', 'delivery', 'whiteCabsKey',
    'kuperClientId', 'kuperClientSecret', 'locationId', 'comment',
    'retailCrmSite', 'retailCrmWarehouseCode', 'yandexTariff', 'isThermoBagNeeded',
    'whiteCabsCourierType', 'autoCallDeliveryAllZones', 'cookingMinutes',
    'isPreorderAvailable', 'closedShopPreorderEnabled', 'closedReason', 'preorderSlots',
    'activeStatus', 'oneSyncClientId', 'oneSyncUserId', 'oneSyncClientSecret',
    'oneSyncCostCenterId', 'oneSyncCourierType',
  ];

  // Поля вкладки «Сборка заказа»
  const ORDER_ASSEMBLY_FIELDS = ['cookingMinutes'];

  // Поля вкладки «Сервисы доставки». «comment» («Комментарий для курьера»)
  // сюда намеренно НЕ включён — по прямому требованию: этот текст у каждой
  // точки свой («как найти точку») и при массовом копировании не переносится.
  const DELIVERY_SERVICES_FIELDS = [
    'delivery', 'yandexDeliveryToken', 'yandexTariff', 'onlyCarsCourier', 'isThermoBagNeeded',
    'courierDelay', 'autoCallDelivery', 'autoCallDeliveryAllZones', 'sendApplications',
    'whiteCabsKey', 'locationId', 'whiteCabsCourierType',
    'retailCrmSite', 'retailCrmWarehouseCode',
    'kuperClientId', 'kuperClientSecret', 'kuperAutoCourier', 'kuperMotoCourier', 'kuperWalkingCourier',
    'oneSyncClientId', 'oneSyncUserId', 'oneSyncClientSecret', 'oneSyncCostCenterId', 'oneSyncCourierType',
  ];

  // «Автовызов курьера» — одно поле точки (autoCallDelivery), но переключатель
  // в карточке показывается только для этих сервисов доставки (поле delivery).
  // У White Cabs, RetailCRM и «Нет» автовызова нет — такие точки пропускаем,
  // иначе в базе поменяется значение, которое в CRM нигде не видно.
  const AUTO_CALL_SERVICES = {
    yandex: 'Яндекс Доставка',
    one_sync: 'OneSync',
    kuper: 'Купер',
  };
  const OTHER_SERVICE_LABELS = {
    white_cabs: 'White Cabs',
    retail_crm: 'RetailCRM',
  };

  function deliveryServiceLabel(delivery) {
    return AUTO_CALL_SERVICES[delivery] || OTHER_SERVICE_LABELS[delivery] || (delivery ? delivery : 'Нет');
  }

  async function fetchShopFull(id) {
    const res = await fetch(`${API_BASE}/shop/${id}`, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function putShopFull(id, body) {
    return fetch(`${API_BASE}/shop/${id}`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function buildShopFormBody(shop) {
    const body = {};
    SHOP_FORM_KEYS.forEach((k) => { body[k] = shop[k]; });
    return body;
  }

  // Параллельно, но с ограничением одновременных запросов, чтобы не
  // заддосить бэкенд при большом числе точек.
  async function mapWithConcurrency(items, limit, fn) {
    let idx = 0;
    async function worker() {
      while (idx < items.length) {
        const cur = idx++;
        await fn(items[cur], cur);
      }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
  }

  function statusLabel(activeStatus) {
    if (activeStatus === 'active') return { text: 'Включена', cls: 'bulk-badge-active' };
    if (activeStatus === 'temporary_closed') return { text: 'Временно закрыта', cls: 'bulk-badge-temp' };
    if (activeStatus === 'not_active') return { text: 'Отключена', cls: 'bulk-badge-off' };
    return { text: activeStatus || '—', cls: 'bulk-badge-off' };
  }

  function stopBadgeHtml(label, state, error) {
    if (state === true) return `<span class="bulk-act-badge bulk-badge-stop" title="${label}: остановлено">${label}: СТОП</span>`;
    if (state === false) return `<span class="bulk-act-badge bulk-badge-ok" title="${label}: работает">${label}: ОК</span>`;
    const reason = error ? ` (${error})` : '';
    return `<span class="bulk-act-badge bulk-badge-unknown" title="${label}: не удалось определить${reason}">${label}: —</span>`;
  }

  function autoCallBadgeHtml(shop) {
    const service = deliveryServiceLabel(shop.delivery);
    if (!AUTO_CALL_SERVICES[shop.delivery]) {
      return `<span class="bulk-act-badge bulk-badge-unknown" title="Сервис доставки: ${service} — автовызова нет">Автовызов: —</span>`;
    }
    if (shop.autoCallDelivery && !shop.autoCallDeliveryAllZones) {
      return `<span class="bulk-act-badge bulk-badge-ok" title="${service}: автовызов включён в выбранных зонах">Автовызов: вкл (зоны)</span>`;
    }
    return shop.autoCallDelivery
      ? `<span class="bulk-act-badge bulk-badge-ok" title="${service}: автовызов включён во всех зонах">Автовызов: вкл</span>`
      : `<span class="bulk-act-badge bulk-badge-off" title="${service}: автовызов выключен">Автовызов: выкл</span>`;
  }

  // city у точки приходит объектом { name, country }, а не строкой
  function cityName(shop) {
    return (shop.city && shop.city.name || '').trim();
  }

  // legalTitle бывает null у точек, где название ещё не заполнили.
  // Используется в сортировке и отображении — вынесено отдельно, чтобы
  // не потерять null-проверку где-нибудь ещё в будущем.
  function shopTitle(shop) {
    return shop.legalTitle || '';
  }

  function shopEditUrl(shop) {
    return `${location.origin}/${PROJECT}/admin/shops-management/shops/${shop.id}?tab=activity`;
  }

  // --- Типы массового действия ---
  // У активности и обоих "стопов" — свой набор целевых значений для селекта
  // внизу модалки (применяются ко всем отмеченным точкам одинаково). У графика
  // работы, сборки заказа и сервисов доставки такого набора нет — вместо этого
  // нужно выбрать КОНКРЕТНУЮ точку-источник, чьи значения будут скопированы на
  // все отмеченные точки. Флаг isCopySource включает блок «Точка-источник»
  // (#bulk-act-source, см. renderActionControls), а applyBulk по нему уходит в
  // отдельную ветку логики копирования (applyScheduleBulk для графика,
  // applyShopFieldsBulk — для остальных двух, они используют общий набор полей
  // на точке, см. ORDER_ASSEMBLY_FIELDS / DELIVERY_SERVICES_FIELDS).
  // Числовые/сервисные/редакторные действия помечены isNumber, hasServiceFilter
  // и hasPreorderEditor — для них в доке показывается своя панель настроек.
  const ACTIONS = {
    activity: {
      label: 'Активность точки',
      targets: [
        { value: 'active', label: 'Включена' },
        { value: 'temporary_closed', label: 'Временно закрыта' },
        { value: 'not_active', label: 'Отключена' },
      ],
    },
    stop_delivery: {
      label: 'СТОП Доставка',
      targets: [
        { value: 'select', label: 'Остановить' },
        { value: 'unselect', label: 'Возобновить' },
      ],
    },
    stop_orders: {
      label: 'СТОП Приём заказов',
      targets: [
        { value: 'select', label: 'Остановить' },
        { value: 'unselect', label: 'Возобновить' },
      ],
    },
    schedule: {
      label: 'График работы',
      isCopySource: true,
    },
    order_assembly: {
      label: 'Сборка заказа',
      isCopySource: true,
      copyFields: ORDER_ASSEMBLY_FIELDS,
    },
    delivery_services: {
      label: 'Сервисы доставки',
      isCopySource: true,
      copyFields: DELIVERY_SERVICES_FIELDS,
    },
    // «Через сколько минут искать курьера» (вкладка «Сервисы доставки»).
    // Значение вводится числом вручную (#bulk-act-number), а не выбирается из
    // списка; пустое поле = очистить (тогда CRM ищет курьера через время
    // готовки). См. renderActionControls / applyCourierDelayBulk.
    courier_delay: {
      label: 'Время поиска курьера',
      isNumber: true,
    },
    // «Автовызов курьера» (вкладка «Сервисы доставки»). Дополнительно можно
    // выбрать, к точкам какого сервиса применять (#bulk-act-service) — точки
    // с другим сервисом или без автовызова пропускаются. См. applyAutoCallBulk.
    auto_call: {
      label: 'Автовызов курьера',
      hasServiceFilter: true,
      targets: [
        { value: 'on', label: 'Включить' },
        { value: 'off', label: 'Выключить' },
      ],
    },
    // «Настройка слотов» предзаказа (вкладка «Предзаказ» карточки точки) —
    // единственное действие не с фиксированным набором значений, а с целым
    // редактором: режим (общий / по способу получения) + интервал, шаг и лимит
    // заказов. Редактор рендерит renderPreorderEditor, применение —
    // applyPreorderBulk. Полезное поле точки: preorderSlots.
    preorder_slots: {
      label: 'Слоты предзаказа',
      hasPreorderEditor: true,
    },
  };

  const ACTIVITY_TARGET_LABELS = {
    active: 'Включена',
    temporary_closed: 'Временно закрыта',
    not_active: 'Отключена',
  };

  const STOP_TARGET_LABELS = {
    select: 'Остановлено',
    unselect: 'Работает',
  };

  function targetLabelFor(action, value) {
    if (action === 'activity') return ACTIVITY_TARGET_LABELS[value] || value;
    return STOP_TARGET_LABELS[value] || value;
  }

  // --- История изменений (для отката) ---
  // Храним последние HISTORY_LIMIT партий изменений через GM_setValue —
  // это переживает перезагрузку страницы и закрытие браузера (в отличие от
  // обычной переменной в памяти).
  const HISTORY_KEY = 'bulk-act-history';
  const HISTORY_LIMIT = 30;

  function loadHistory() {
    try {
      return JSON.parse(GM_getValue(HISTORY_KEY, '[]'));
    } catch (e) {
      return [];
    }
  }

  function saveHistory(batches) {
    GM_setValue(HISTORY_KEY, JSON.stringify(batches.slice(-HISTORY_LIMIT)));
  }

  function formatDate(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // --- Модалка ---
  // Внешний вид — по гайду modal-style-guide: тёплая палитра, акцент терракота,
  // один док действий внизу, настройки действия выезжают над ним.
  const PREORDER_METHOD_LABELS = {
    default: 'Все способы',
    courier: 'Доставка',
    pickup: 'Самовывоз',
    indoor: 'Зал',
  };
  const PREORDER_PER_KEYS = ['courier', 'pickup', 'indoor'];

  // Поля «Настройки слотов» в CRM: Интервал / Шаг между слотами / Заказов на слот.
  // accuracy = Интервал, step = Шаг, orderLimit = лимит заказов (null — без лимита).
  const PREORDER_FIELDS = [
    { key: 'accuracy', label: 'Интервал', unit: 'мин', min: 0, step: 5 },
    { key: 'step', label: 'Шаг между слотами', unit: 'мин', min: 10, step: 5 },
    { key: 'orderLimit', label: 'Заказов на слот', unit: 'зак.', min: 1, step: 1 },
  ];
  const PREORDER_DEFAULTS = { accuracy: '15', step: '15', orderLimit: '5' };

  // Значения редактора храним отдельно от DOM, чтобы они не терялись при
  // переключении режима слотов (редактор перерисовывается целиком).
  let preorderState = null;

  function createPreorderState() {
    const common = { ...PREORDER_DEFAULTS };
    const per = {};
    PREORDER_PER_KEYS.forEach((k) => { per[k] = { ...common }; });
    return {
      // keep — «ничего не менять, править только отмеченные поля»
      mode: 'keep',
      common,
      per,
      perTouched: false,
      // Какие поля записывать в режиме keep. Галочки в шапке таблицы.
      fields: { accuracy: true, step: true, orderLimit: true },
      preorder: 'keep',
      closed: false,
    };
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  async function openModal() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.id = 'bulk-act-overlay';
    overlay.innerHTML = `
      <div id="bulk-act-modal">
        <div id="bulk-act-header">
          <span class="bulk-act-brand">${ICON.bolt}</span>
          <h2>Массовые изменения</h2>
          <span class="bulk-act-proj">${escapeHtml(PROJECT)}</span>
          <span class="bulk-act-header-spacer"></span>
          <button id="bulk-act-close" class="bulk-act-icon-btn" type="button" title="Закрыть">${ICON.close}</button>
        </div>
        <div id="bulk-act-tabs">
          <button class="bulk-act-tab active" type="button" data-tab="shops">Точки и действия</button>
          <button class="bulk-act-tab" type="button" data-tab="history">История и откат</button>
        </div>
        <div id="bulk-act-tab-shops">
          <div id="bulk-act-toolbar">
            <input id="bulk-act-search" class="bulk-act-input" type="text" placeholder="Поиск по названию или городу">
            <select id="bulk-act-city" class="bulk-act-select"><option value="">Все города</option></select>
            <span class="bulk-act-toolbar-spacer"></span>
            <button id="bulk-act-select-all" class="bulk-act-btn" type="button">Выбрать видимые</button>
            <button id="bulk-act-select-none" class="bulk-act-btn" type="button">Снять выбор</button>
            <button id="bulk-act-refresh" class="bulk-act-btn bulk-act-btn-square" type="button" title="Обновить список точек">${ICON.refresh}</button>
          </div>
          <div id="bulk-act-list">Загрузка…</div>
          <div id="bulk-act-log"></div>
          <div id="bulk-act-dock">
            <div id="bulk-act-panel">
              <div class="bulk-act-panel-box" id="bulk-act-panel-source" style="display:none">
                <div class="bulk-act-panel-head">
                  <span class="bulk-act-panel-title">Точка-источник</span>
                  <span class="bulk-act-panel-sub">значения этой точки скопируются на выбранные</span>
                </div>
                <select id="bulk-act-source" class="bulk-act-select"></select>
              </div>
              <div class="bulk-act-panel-box" id="bulk-act-panel-number" style="display:none">
                <div class="bulk-act-panel-head">
                  <span class="bulk-act-panel-title">Через сколько минут искать курьера</span>
                  <span class="bulk-act-panel-sub">пустое поле — очистить (искать через время готовки)</span>
                </div>
                <span class="bulk-act-num bulk-act-num-sm">
                  <input type="number" id="bulk-act-number" min="0" step="1" placeholder="например, 15">
                  <span class="suffix">мин</span>
                </span>
              </div>
              <div class="bulk-act-panel-box" id="bulk-act-panel-service" style="display:none">
                <div class="bulk-act-panel-head">
                  <span class="bulk-act-panel-title">Сервис доставки</span>
                  <span class="bulk-act-panel-sub">у точек с другим сервисом автовызова нет — они пропускаются</span>
                </div>
                <select id="bulk-act-service" class="bulk-act-select">
                  <option value="">Все сервисы с автовызовом</option>
                  ${Object.entries(AUTO_CALL_SERVICES).map(([v, l]) => `<option value="${v}">Только ${l}</option>`).join('')}
                </select>
              </div>
              <div class="bulk-act-panel-box" id="bulk-act-panel-preorder" style="display:none">
                <div class="bulk-act-panel-head">
                  <span class="bulk-act-panel-title">Слоты предзаказа</span>
                  <span class="bulk-act-panel-sub">точка → «Предзаказ» → «Настройка слотов»</span>
                </div>
                <div id="bulk-act-preorder-body" style="display:flex;flex-direction:column;gap:9px"></div>
                <div id="bulk-act-panel-error"></div>
              </div>
            </div>
            <div id="bulk-act-dock-row">
              <span id="bulk-act-count">Выбрано: 0</span>
              <span class="bulk-act-dock-spacer"></span>
              <label class="bulk-act-field">Действие
                <select id="bulk-act-action" class="bulk-act-select">
                  <option value="activity">Активность точки</option>
                  <option value="stop_delivery">СТОП Доставка</option>
                  <option value="stop_orders">СТОП Приём заказов</option>
                  <option value="schedule">График работы</option>
                  <option value="order_assembly">Сборка заказа</option>
                  <option value="delivery_services">Сервисы доставки</option>
                  <option value="courier_delay">Время поиска курьера</option>
                  <option value="auto_call">Автовызов курьера</option>
                  <option value="preorder_slots">Слоты предзаказа</option>
                </select>
              </label>
              <select id="bulk-act-target" class="bulk-act-select"></select>
              <button id="bulk-act-apply" type="button" disabled>Применить</button>
            </div>
          </div>
        </div>
        <div id="bulk-act-history" style="display:none"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelectorAll('.bulk-act-tab').forEach(tab => {
      tab.onclick = () => switchTab(tab.dataset.tab);
    });

    overlay.querySelector('#bulk-act-close').onclick = closeModal;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    overlay.querySelector('#bulk-act-city').addEventListener('change', renderList);
    overlay.querySelector('#bulk-act-search').addEventListener('input', renderList);
    overlay.querySelector('#bulk-act-select-all').onclick = () => selectVisible(true);
    overlay.querySelector('#bulk-act-select-none').onclick = () => selectVisible(false);
    overlay.querySelector('#bulk-act-refresh').onclick = loadShops;
    overlay.querySelector('#bulk-act-apply').onclick = applyBulk;
    overlay.querySelector('#bulk-act-action').addEventListener('change', renderActionControls);

    // Редактор слотов перерисовывается целиком при смене режима, поэтому
    // события ловим на постоянном контейнере, а не на самих полях.
    const preorderBody = overlay.querySelector('#bulk-act-preorder-body');
    preorderBody.addEventListener('change', onPreorderChange);
    preorderBody.addEventListener('input', (e) => {
      if (e.target.closest('.bulk-act-num')) e.target.classList.remove('invalid');
      hidePanelError();
    });

    renderActionControls();
    await loadShops();
  }

  // Показывает ровно те контролы, которые нужны выбранному действию:
  // селект целевого значения / точку-источник / число / сервис / редактор слотов.
  function renderActionControls() {
    const action = overlay.querySelector('#bulk-act-action').value;
    const def = ACTIONS[action];

    const targetSelect = overlay.querySelector('#bulk-act-target');
    targetSelect.style.display = def.targets ? '' : 'none';
    if (def.targets) {
      const prev = targetSelect.value;
      targetSelect.innerHTML = def.targets
        .map(t => `<option value="${t.value}">${t.label}</option>`)
        .join('');
      if ([...targetSelect.options].some(o => o.value === prev)) targetSelect.value = prev;
    }

    const showBox = (id, on) => { overlay.querySelector('#' + id).style.display = on ? '' : 'none'; };
    showBox('bulk-act-panel-source', !!def.isCopySource);
    showBox('bulk-act-panel-number', !!def.isNumber);
    showBox('bulk-act-panel-service', !!def.hasServiceFilter);
    showBox('bulk-act-panel-preorder', action === 'preorder_slots');

    const panelOpen = !!(def.isCopySource || def.isNumber || def.hasServiceFilter || action === 'preorder_slots');
    overlay.querySelector('#bulk-act-panel').classList.toggle('open', panelOpen);

    if (def.isCopySource) fillSourceSelect();
    if (action === 'preorder_slots') renderPreorderEditor();
    hidePanelError();
  }

  // Точка-источник для копирования графика / сборки / сервисов доставки.
  function fillSourceSelect() {
    const sel = overlay.querySelector('#bulk-act-source');
    const prev = sel.value;
    const sorted = [...shops].sort((a, b) => shopTitle(a).localeCompare(shopTitle(b), 'ru'));
    sel.innerHTML = '<option value="">— выберите точку-источник —</option>' +
      sorted.map(s => `<option value="${s.id}">${escapeHtml(shopTitle(s) || ('#' + s.id))}</option>`).join('');
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  }

  // --- Редактор слотов предзаказа ---
  // Три режима: «Не менять» (по умолчанию) — правим только отмеченные поля,
  // остальное у каждой точки остаётся как есть; «Общая» и «По способу
  // получения» — меняют саму структуру слотов и записывают все поля.
  function renderPreorderEditor() {
    if (!preorderState) preorderState = createPreorderState();
    const st = preorderState;
    const body = overlay.querySelector('#bulk-act-preorder-body');
    if (!body) return;

    const isKeep = st.mode === 'keep';
    const methodKeys = st.mode === 'per' ? PREORDER_PER_KEYS : ['default'];

    const rows = methodKeys.map((key) => {
      const values = key === 'default' ? st.common : st.per[key];
      const fields = PREORDER_FIELDS.map((f) => {
        const disabled = isKeep && !st.fields[f.key];
        return `
        <span class="bulk-act-num">
          <input type="number" inputmode="numeric" data-method="${key}" data-slot="${f.key}"
                 min="${f.min}" step="${f.step}" value="${escapeHtml(values[f.key] ?? '')}"
                 placeholder="${f.key === 'orderLimit' ? 'без лимита' : ''}" ${disabled ? 'disabled' : ''}>
          <span class="suffix">${f.unit}</span>
        </span>`;
      }).join('');
      const rowLabel = isKeep ? 'Значение' : PREORDER_METHOD_LABELS[key];
      return `<div class="bulk-act-grid"><span class="bulk-act-g-label">${rowLabel}</span>${fields}</div>`;
    }).join('');

    const head = `<div class="bulk-act-grid"><span></span>${
      PREORDER_FIELDS.map((f) => (isKeep
        ? `<label class="bulk-act-gh-check" title="Записывать это поле">
             <input type="checkbox" data-field="${f.key}" ${st.fields[f.key] ? 'checked' : ''}>
             <span>${f.label}</span>
           </label>`
        : `<span class="bulk-act-gh">${f.label}</span>`)).join('')
    }</div>`;

    const modeLine = `
      <div class="bulk-act-line">
        <span class="bulk-act-g-label">Режим слотов</span>
        <span class="bulk-act-seg">
          <input type="radio" name="bulk-act-mode" id="bulk-act-mode-keep" value="keep" ${st.mode === 'keep' ? 'checked' : ''}>
          <label for="bulk-act-mode-keep"><span class="seg-fill"></span><span class="seg-text">Не менять</span></label>
          <input type="radio" name="bulk-act-mode" id="bulk-act-mode-common" value="common" ${st.mode === 'common' ? 'checked' : ''}>
          <label for="bulk-act-mode-common"><span class="seg-fill"></span><span class="seg-text">Общая</span></label>
          <input type="radio" name="bulk-act-mode" id="bulk-act-mode-per" value="per" ${st.mode === 'per' ? 'checked' : ''}>
          <label for="bulk-act-mode-per"><span class="seg-fill"></span><span class="seg-text">По способу получения</span></label>
        </span>
      </div>`;

    const preorderLine = `
      <div class="bulk-act-line">
        <span class="bulk-act-g-label">Можно делать предзаказ</span>
        <span class="bulk-act-seg">
          <input type="radio" name="bulk-act-preorder" id="bulk-act-preorder-keep" value="keep" ${st.preorder === 'keep' ? 'checked' : ''}>
          <label for="bulk-act-preorder-keep"><span class="seg-fill"></span><span class="seg-text">Не менять</span></label>
          <input type="radio" name="bulk-act-preorder" id="bulk-act-preorder-on" value="on" ${st.preorder === 'on' ? 'checked' : ''}>
          <label for="bulk-act-preorder-on"><span class="seg-fill"></span><span class="seg-text">Включить</span></label>
          <input type="radio" name="bulk-act-preorder" id="bulk-act-preorder-off" value="off" ${st.preorder === 'off' ? 'checked' : ''}>
          <label for="bulk-act-preorder-off"><span class="seg-fill"></span><span class="seg-text">Выключить</span></label>
        </span>
        <label class="bulk-act-check" ${st.preorder === 'on' ? '' : 'hidden'}>
          <input type="checkbox" id="bulk-act-preorder-closed" ${st.closed ? 'checked' : ''}> в нерабочее время точки
        </label>
      </div>`;

    const hints = (isKeep
      ? [
        'Пишутся только отмеченные поля — остальные настройки и режим у каждой точки остаются как есть. Интервал 0 — точное время, пустой лимит — без ограничений.',
        'В режиме «по способу получения» значение применяется ко всем трём способам.',
        st.preorder === 'keep' ? 'Если у точки предзаказ выключен, слоты сохранятся, но гости их не увидят.' : '',
      ]
      : [
        `Смена режима записывает все поля.${st.mode === 'per' ? ' Слоты задаются отдельно для каждого способа.' : ''}`,
        'Интервал 0 — точное время, пустой лимит — без ограничений.',
        st.preorder === 'keep' ? 'Если у точки предзаказ выключен, слоты сохранятся, но гости их не увидят.' : '',
      ]).filter(Boolean);

    body.innerHTML = `
      ${modeLine}
      ${head}
      ${rows}
      ${hints.map((h) => `<div class="bulk-act-hint">${h}</div>`).join('')}
      ${preorderLine}
    `;
  }

  // Переносит значения из полей в состояние (перед перерисовкой редактора).
  function readPreorderInputs() {
    const st = preorderState;
    if (!st) return;
    overlay.querySelectorAll('#bulk-act-preorder-body input[data-slot]').forEach((input) => {
      const key = input.dataset.method;
      const bucket = key === 'default' ? st.common : st.per[key];
      if (!bucket) return;
      bucket[input.dataset.slot] = input.value.trim();
      if (key !== 'default') st.perTouched = true;
    });
  }

  function onPreorderChange(e) {
    const t = e.target;
    if (!preorderState) return;

    if (t.dataset && t.dataset.field) {
      readPreorderInputs();
      preorderState.fields[t.dataset.field] = t.checked;
      hidePanelError();
      renderPreorderEditor();
      return;
    }
    if (t.name === 'bulk-act-mode') {
      readPreorderInputs();
      const nextMode = t.value;
      // Переход в «по способу получения» — подставляем значения из строки
      // «Значение», чтобы не набирать то же самое три раза.
      if (nextMode === 'per' && !preorderState.perTouched) {
        PREORDER_PER_KEYS.forEach((k) => { preorderState.per[k] = { ...preorderState.common }; });
      }
      preorderState.mode = nextMode;
      hidePanelError();
      renderPreorderEditor();
      return;
    }
    if (t.name === 'bulk-act-preorder') {
      readPreorderInputs();
      preorderState.preorder = t.value;
      renderPreorderEditor();
      return;
    }
    if (t.id === 'bulk-act-preorder-closed') {
      preorderState.closed = t.checked;
    }
  }

  function showPanelError(message) {
    const box = overlay.querySelector('#bulk-act-panel-error');
    if (!box) return;
    box.textContent = message;
    box.classList.add('show');
  }

  function hidePanelError() {
    const box = overlay.querySelector('#bulk-act-panel-error');
    if (!box) return;
    box.classList.remove('show');
    box.textContent = '';
  }

  // Проверка значений по правилам самой CRM: интервал — 0 (точное время) или
  // от 10 мин кратно 5; шаг — от 10 мин кратно 5; лимит — от 5 заказов в общем
  // режиме и от 1 в режиме «по способу получения», пусто — без ограничений.
  // fields — какие поля проверять; в режиме «не менять» проверяются только они.
  function validateSlotSet(raw, mode, fields) {
    const check = fields || { accuracy: true, step: true, orderLimit: true };
    const out = {};

    if (check.accuracy) {
      const accuracyText = String(raw.accuracy ?? '').trim();
      if (!/^\d+$/.test(accuracyText)) throw new Error('«Интервал» — целое число минут: 0 или от 10 кратно 5.');
      const accuracy = Number(accuracyText);
      if (accuracy !== 0 && (accuracy < 10 || accuracy % 5 !== 0)) {
        throw new Error('«Интервал» — 0 (точное время) или от 10 минут и кратно 5.');
      }
      out.accuracy = accuracy;
    }

    if (check.step) {
      const stepText = String(raw.step ?? '').trim();
      if (!/^\d+$/.test(stepText)) throw new Error('«Шаг между слотами» — целое число минут.');
      const step = Number(stepText);
      if (step < 10 || step % 5 !== 0) throw new Error('«Шаг между слотами» — от 10 минут и кратно 5.');
      out.step = step;
    }

    if (check.orderLimit) {
      const limitText = String(raw.orderLimit ?? '').trim();
      let orderLimit = null;
      if (limitText !== '') {
        if (!/^\d+$/.test(limitText)) throw new Error('«Заказов на слот» — целое число или пусто (без ограничений).');
        orderLimit = Number(limitText);
        const minOrders = mode === 'common' ? 5 : 1;
        if (orderLimit < minOrders) throw new Error(`«Заказов на слот» — не менее ${minOrders}.`);
      }
      out.orderLimit = orderLimit;
    }
    return out;
  }

  // Собирает проверенную конфигурацию слотов из состояния редактора.
  function readPreorderConfig() {
    if (!preorderState) preorderState = createPreorderState();
    readPreorderInputs();
    const st = preorderState;

    if (st.mode === 'keep') {
      if (!st.fields.accuracy && !st.fields.step && !st.fields.orderLimit) {
        throw new Error('Отметь хотя бы одно поле, которое нужно изменить.');
      }
      let values;
      try {
        values = validateSlotSet(st.common, 'keep', st.fields);
      } catch (e) {
        markInvalidSlotFields(['default']);
        throw e;
      }
      return {
        mode: 'keep',
        fields: { ...st.fields },
        values,
        preorder: st.preorder,
        closed: st.closed,
      };
    }

    if (st.mode === 'common') {
      let values;
      try {
        values = validateSlotSet(st.common, 'common');
      } catch (e) {
        markInvalidSlotFields(['default']);
        throw e;
      }
      return { mode: 'common', values: { default: values }, preorder: st.preorder, closed: st.closed };
    }

    const values = {};
    const invalid = [];
    let firstError = null;
    PREORDER_PER_KEYS.forEach((k) => {
      try {
        values[k] = validateSlotSet(st.per[k], 'per');
      } catch (e) {
        invalid.push(k);
        if (!firstError) firstError = `${PREORDER_METHOD_LABELS[k]}: ${e.message}`;
      }
    });
    if (invalid.length) {
      markInvalidSlotFields(invalid);
      throw new Error(firstError);
    }
    return { mode: 'per', values, preorder: st.preorder, closed: st.closed };
  }

  // Подсвечивает поля способа, значения которого не прошли проверку.
  function markInvalidSlotFields(methods) {
    overlay.querySelectorAll('#bulk-act-preorder-body input[data-slot]').forEach((input) => {
      input.classList.toggle('invalid', methods.includes(input.dataset.method));
    });
  }

  // Частичное изменение: дописываем только отмеченные поля в ту структуру
  // слотов, которая уже есть у точки (общий режим или по способам).
  // Исходный объект копируется целиком, поэтому незнакомые/служебные ключи
  // (например, isSlotsByDeliveryTypeEqual) не теряются.
  // Возвращает null, если у точки нет настроек слотов — тогда нужен режим.
  function mergeSlotsForKeep(current, fields, values) {
    if (!current) return null;
    const cur = normalizeSlots(current);
    const hasPer = PREORDER_PER_KEYS.some((k) => !!cur[k]);
    if (!cur.setDefault && !hasPer) return null;

    const applySet = (set) => ({
      accuracy: fields.accuracy ? values.accuracy : (set ? set.accuracy : null),
      step: fields.step ? values.step : (set ? set.step : null),
      orderLimit: fields.orderLimit ? values.orderLimit : (set ? set.orderLimit : null),
    });

    const out = { ...current };
    if (cur.setDefault) {
      out.setDefault = true;
      out.default = applySet(cur.default);
    } else {
      out.setDefault = false;
      out.default = null;
      PREORDER_PER_KEYS.forEach((k) => {
        out[k] = cur[k] ? applySet(cur[k]) : null;
      });
    }
    return out;
  }

  // Тело preorderSlots в том виде, в каком его отправляет сама CRM:
  // «Общая» — один объект default + setDefault: true; «по способу» — null в
  // default и по объекту на courier / pickup / indoor.
  function buildPreorderPayload(cfg) {
    if (cfg.mode === 'common') {
      return { default: { ...cfg.values.default }, setDefault: true };
    }
    return {
      default: null,
      courier: { ...cfg.values.courier },
      pickup: { ...cfg.values.pickup },
      indoor: { ...cfg.values.indoor },
      setDefault: false,
    };
  }

  function describeSlotsSet(set) {
    const acc = set.accuracy === 0 ? 'точное время' : `${set.accuracy} мин`;
    const limit = set.orderLimit == null ? '∞' : set.orderLimit;
    return `интервал ${acc}, шаг ${set.step} мин, лимит ${limit}`;
  }

  function describeFieldValue(field, value) {
    if (value == null) return 'без лимита';
    if (field.key === 'accuracy' && value === 0) return 'точное время';
    return `${value} ${field.unit}`;
  }

  function describePreorderConfig(cfg) {
    let details;
    if (cfg.mode === 'keep') {
      const parts = PREORDER_FIELDS
        .filter((f) => cfg.fields[f.key])
        .map((f) => `${f.label.toLowerCase()} ${describeFieldValue(f, cfg.values[f.key])}`);
      details = `режим не менять — ${parts.join(', ')}`;
    } else if (cfg.mode === 'common') {
      details = `общая — ${describeSlotsSet(cfg.values.default)}`;
    } else {
      details = `по способу получения — ${PREORDER_PER_KEYS
        .map((k) => `${PREORDER_METHOD_LABELS[k].toLowerCase()} ${describeSlotsSet(cfg.values[k])}`)
        .join('; ')}`;
    }
    const preorderText = cfg.preorder === 'keep'
      ? ''
      : cfg.preorder === 'on'
        ? `; предзаказ вкл${cfg.closed ? ' (в т.ч. в нерабочее время)' : ''}`
        : '; предзаказ выкл';
    return `${details}${preorderText}`;
  }

  function closeModal() {
    if (overlay) overlay.remove();
    overlay = null;
  }

  function switchTab(tab) {
    overlay.querySelectorAll('.bulk-act-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    overlay.querySelector('#bulk-act-tab-shops').style.display = tab === 'shops' ? '' : 'none';
    overlay.querySelector('#bulk-act-history').style.display = tab === 'history' ? '' : 'none';
    if (tab === 'history') renderHistory();
  }

  async function loadShops() {
    const list = overlay.querySelector('#bulk-act-list');
    list.textContent = 'Загрузка…';
    try {
      // Точки без названия (legalTitle === null) не должны ронять сортировку —
      // shopTitle() подставляет '' вместо null.
      shops = (await fetchShops()).sort((a, b) => shopTitle(a).localeCompare(shopTitle(b), 'ru'));
    } catch (e) {
      list.textContent = 'Ошибка загрузки: ' + e.message;
      return;
    }

    const citySelect = overlay.querySelector('#bulk-act-city');
    const cityMap = new Map(); // cityId -> name
    shops.forEach(s => {
      const name = cityName(s);
      if (s.cityId != null && name) cityMap.set(s.cityId, name);
    });
    const cities = [...cityMap.entries()].sort((a, b) => a[1].localeCompare(b[1], 'ru'));
    const prevValue = citySelect.value;
    citySelect.innerHTML = '<option value="">Все города</option>' +
      cities.map(([id, name]) => `<option value="${id}">${name}</option>`).join('');
    if ([...citySelect.options].some(o => o.value === prevValue)) citySelect.value = prevValue;

    // Живой статус СТОП по каждой точке — отдельные запросы, ограниченные
    // по параллельности, чтобы не заддосить бэкенд списком из полусотни точек.
    // Сначала нужны id операций СТОП этого проекта (кэш или один запрос).
    list.textContent = 'Загрузка статусов СТОП…';
    let opIdsError = null;
    try {
      await resolveOperationIds(false);
    } catch (e) {
      opIdsError = e.message;
    }

    let statusErrors = await loadStopStatuses();

    // Если статусы не получились ни у одной точки — возможно, в кэше лежат
    // устаревшие id (конфигурацию операций в проекте поменяли). Перезапрашиваем
    // id и пробуем ещё раз.
    if (!opIdsError && shops.length && statusErrors === shops.length) {
      try {
        await resolveOperationIds(true);
        statusErrors = await loadStopStatuses();
      } catch (e) {
        opIdsError = e.message;
      }
    }

    if (opIdsError) {
      stopStatusNote = `Не удалось определить операции «СТОП»: ${opIdsError}. Статусы СТОП показаны как «—».`;
    } else if (statusErrors) {
      stopStatusNote = `Статусы СТОП не получены у ${statusErrors} из ${shops.length} точек — у них показано «—».`;
    } else {
      stopStatusNote = null;
    }

    // Точки могли удалить/добавить между обновлениями — выкидываем из выбора
    // те id, которых в новом списке уже нет.
    [...selectedShopIds].forEach((id) => {
      if (!shops.some((s) => s.id === id)) selectedShopIds.delete(id);
    });

    renderList();
    renderActionControls(); // список точек мог измениться — обновляем и точку-источник
  }

  // Статусы СТОП по всем точкам. Возвращает число точек, у которых статус
  // получить не удалось (для предупреждения над списком).
  async function loadStopStatuses() {
    let errors = 0;
    await mapWithConcurrency(shops, 6, async (s) => {
      const ops = await fetchShopOperations(s.id);
      s.stopDelivery = ops.stopDelivery;
      s.stopOrders = ops.stopOrders;
      s.stopStatusError = ops.error || null;
      if (ops.error) errors++;
    });
    return errors;
  }

  // Точки, отфильтрованные поиском и городом — то, что реально видно в списке.
  function getFilteredShops() {
    const city = overlay.querySelector('#bulk-act-city').value;
    const query = (overlay.querySelector('#bulk-act-search').value || '').trim().toLowerCase();
    return shops.filter((s) => {
      if (city && String(s.cityId) !== city) return false;
      if (!query) return true;
      const hay = `${shopTitle(s)} ${cityName(s)} ${s.street || ''}`.toLowerCase();
      return hay.includes(query);
    });
  }

  function renderList() {
    const list = overlay.querySelector('#bulk-act-list');
    const filtered = getFilteredShops();

    const noteHtml = stopStatusNote ? `<div class="bulk-act-note">${escapeHtml(stopStatusNote)}</div>` : '';

    if (!filtered.length) {
      list.innerHTML = noteHtml + '<div class="bulk-act-empty">Точки не найдены</div>';
      updateCount();
      return;
    }

    list.innerHTML = noteHtml + filtered.map((s) => {
      const st = statusLabel(s.activeStatus);
      const checked = selectedShopIds.has(s.id) ? 'checked' : '';
      const nameHtml = s.legalTitle
        ? escapeHtml(s.legalTitle)
        : `<span class="missing-label">Без названия (#${s.id})</span>` +
          `<a class="bulk-act-fix-link" href="${shopEditUrl(s)}" target="_blank" rel="noopener" ` +
          `title="Открыть настройки этой точки, чтобы задать название">заполнить →</a>`;
      return `
        <div class="bulk-act-row-wrap" data-shop-id="${s.id}">
          <div class="bulk-act-row">
            <input type="checkbox" data-id="${s.id}" ${checked}>
            <span class="name">${nameHtml}</span>
            <span class="city">${escapeHtml(cityName(s))}</span>
            <span class="bulk-act-badge ${st.cls}">${st.text}</span>
            ${stopBadgeHtml('Дост.', s.stopDelivery, s.stopStatusError)}
            ${stopBadgeHtml('Приём', s.stopOrders, s.stopStatusError)}
            ${autoCallBadgeHtml(s)}
            <button type="button" class="bulk-act-hist-btn" title="История изменений этой точки (из CRM)">${ICON.clock}</button>
          </div>
          <div class="bulk-act-row-history"></div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.id);
        if (cb.checked) selectedShopIds.add(id);
        else selectedShopIds.delete(id);
        updateCount();
      });
    });
    list.querySelectorAll('.bulk-act-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.closest('.bulk-act-hist-btn') || e.target.closest('.bulk-act-fix-link')) return;
        const cb = row.querySelector('input[type=checkbox]');
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change'));
      });
    });
    list.querySelectorAll('.bulk-act-hist-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wrap = btn.closest('.bulk-act-row-wrap');
        toggleShopHistory(Number(wrap.dataset.shopId), wrap.querySelector('.bulk-act-row-history'));
      });
    });
    updateCount();
  }

  // Настоящая, серверная история изменений точки (эндпоинт самой CRM) —
  // видна всем, у кого есть доступ к CRM, независимо от браузера.
  // Показывает изменения активности (закрыта/открыта); изменения СТОП
  // Доставка / Приём заказов через этот эндпоинт не приходят — это отдельная
  // лента событий на стороне CRM, которую скрипт не запрашивает.
  const shopHistoryCache = new Map();

  async function fetchShopHistory(id) {
    if (shopHistoryCache.has(id)) return shopHistoryCache.get(id);
    const res = await fetch(`${API_BASE}/shop/${id}/history?historyLimit=8&historyPage=1`, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    shopHistoryCache.set(id, data.history || []);
    return data.history || [];
  }

  function describeHistoryEntry(entry) {
    if (entry.event === 'update_shop_status') {
      return ACTIVITY_TARGET_LABELS[entry.data.status] || entry.data.status;
    }
    if (entry.event === 'update_shop_closed') {
      return entry.data.isClosed ? 'Временно закрыта' : 'Включена';
    }
    return entry.event;
  }

  async function toggleShopHistory(id, container) {
    const showing = container.classList.contains('open');
    if (showing) {
      container.classList.remove('open');
      container.innerHTML = '';
      return;
    }
    container.classList.add('open');
    container.textContent = 'Загрузка истории…';
    try {
      const history = await fetchShopHistory(id);
      if (!history.length) {
        container.textContent = 'Изменений пока не было';
        return;
      }
      container.innerHTML = history.map(h => {
        const d = new Date(h.at);
        const pad = (n) => String(n).padStart(2, '0');
        const dateStr = `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        return `<div>${dateStr} — <b>${h.username}</b> → «${describeHistoryEntry(h)}»</div>`;
      }).join('');
    } catch (e) {
      container.textContent = 'Не удалось загрузить историю: ' + e.message;
    }
  }

  // Выбранные точки — в Set, а не в DOM: список фильтруется поиском/городом,
  // и раньше при перерисовке выбранные «за кадром» точки молча терялись.
  const selectedShopIds = new Set();

  function getSelectedIds() {
    return [...selectedShopIds];
  }

  function selectVisible(state) {
    if (!state) selectedShopIds.clear();
    if (state) getFilteredShops().forEach((s) => selectedShopIds.add(s.id));
    renderList();
  }

  function updateCount() {
    const n = selectedShopIds.size;
    const total = shops.length;
    const countEl = overlay.querySelector('#bulk-act-count');
    if (countEl) {
      countEl.innerHTML = total ? `Выбрано: <b>${n}</b> из <b>${total}</b>` : 'Выбрано: 0';
    }
    const apply = overlay.querySelector('#bulk-act-apply');
    if (apply) apply.disabled = n === 0;
  }

  // Активность точки — тот же способ, которым сама CRM переключает статус.
  //
  // На бэкенде это ДВА независимых поля:
  //   status      — 'active' | 'not_active' (Отключена — это всегда status=not_active)
  //   isClosed    — true | false (работает только пока status='active'; определяет
  //                 Включена (false) / Временно закрыта (true))
  //
  // Раньше при target === 'active' скрипт дёргал только .../closed?isClosed=false.
  // Это верно, если точка была "Временно закрыта" (status уже 'active'), но если
  // точка была "Отключена" (status='not_active'), запрос ничего не менял в status —
  // PATCH отвечал 200/204 (выглядело как успех), а точка так и оставалась отключена.
  //
  // Фикс: для target 'active' и 'temporary_closed' сначала гарантированно переводим
  // status в 'active' (если точка уже активна — это просто лишний, но безвредный
  // запрос), и только потом переключаем isClosed.
  async function patchStatus(id, target) {
    if (target === 'not_active') {
      return fetch(`${API_BASE}/shop/${id}/status?shop_status=not_active`, { method: 'PATCH', credentials: 'include' });
    }

    // target === 'active' | 'temporary_closed' — сначала убеждаемся, что точка
    // не "Отключена" на уровне status, иначе следующий шаг ни на что не повлияет.
    const statusRes = await fetch(`${API_BASE}/shop/${id}/status?shop_status=active`, { method: 'PATCH', credentials: 'include' });
    if (!statusRes.ok) return statusRes;

    // Небольшая пауза между двумя последовательными запросами для одной точки,
    // чтобы не бить по бэкенду двумя PATCH почти одновременно.
    await new Promise(r => setTimeout(r, 150));

    if (target === 'temporary_closed') {
      return fetch(`${API_BASE}/shop/${id}/closed?isClosed=true`, { method: 'PATCH', credentials: 'include' });
    }
    // target === 'active'
    return fetch(`${API_BASE}/shop/${id}/closed?isClosed=false`, { method: 'PATCH', credentials: 'include' });
  }

  // СТОП Доставка / СТОП Приём заказов — тот же способ, которым панель
  // управления загрузкой (time-management) переключает эти кнопки.
  // target: 'select' (включить СТОП) | 'unselect' (снять СТОП)
  //
  // id операции берётся из operationIds (определяются по названию и кэшируются
  // на проект — см. resolveOperationIds). Если бэкенд ответил 400 с кодом
  // operation_mode_not_found (id успел устареть), один раз перезапрашиваем id
  // и повторяем запрос.
  async function patchOperation(id, action, target) {
    const send = (opId) => fetch(`${API_BASE}/operations/pad/${id}/${opId}/${target}`, {
      method: 'POST',
      credentials: 'include',
    });

    if (!operationIds[action]) await resolveOperationIds(true); // бросит ошибку, если операции нет

    let res = await send(operationIds[action]);
    if (res.status === 400 || res.status === 404) {
      let body = '';
      try {
        body = await res.clone().text();
      } catch (e) {
        // тело ответа не нужно — решаем по статусу
      }
      if (res.status === 404 || /operation_mode_not_found|Не найден режим/i.test(body)) {
        await resolveOperationIds(true);
        res = await send(operationIds[action]);
      }
    }
    return res;
  }

  async function applyAction(action, id, target) {
    if (action === 'activity') return patchStatus(id, target);
    return patchOperation(id, action, target);
  }

  async function applyBulk() {
    const ids = getSelectedIds();
    const action = overlay.querySelector('#bulk-act-action').value;
    const actionDef = ACTIONS[action];

    if (action === 'schedule') return applyScheduleBulk(ids);
    if (action === 'order_assembly' || action === 'delivery_services') return applyShopFieldsBulk(ids, action);
    if (action === 'courier_delay') return applyCourierDelayBulk(ids);
    if (action === 'auto_call') return applyAutoCallBulk(ids);
    if (action === 'preorder_slots') return applyPreorderBulk(ids);

    // Перед СТОП-действиями убеждаемся, что операция в проекте вообще есть —
    // иначе вместо пачки красных «HTTP 400» покажем одну понятную ошибку.
    if ((action === 'stop_delivery' || action === 'stop_orders') && !operationIds[action]) {
      try {
        await resolveOperationIds(true);
      } catch (e) {
        alert(`Не удалось определить операцию «${actionDef.label}» в этом проекте: ${e.message}`);
        return;
      }
    }

    const target = overlay.querySelector('#bulk-act-target').value;
    const targetLabel = actionDef.targets.find(t => t.value === target).label;

    if (!confirm(`${targetLabel} — «${actionDef.label}» для ${ids.length} точек(и)?`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    // Снимок состояния "до" — только для тех точек, где смена реально удалась
    // И где известно исходное состояние, чтобы потом можно было откатить
    // именно партию изменений. Для СТОП-действий "исходное состояние" — это
    // просто противоположное значение select/unselect.
    const changedItems = [];

    for (const id of ids) {
      const shop = shops.find(s => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      let prevValue = null;
      if (shop) {
        if (action === 'activity') {
          prevValue = shop.activeStatus;
        } else {
          const cur = action === 'stop_delivery' ? shop.stopDelivery : shop.stopOrders;
          prevValue = cur === true ? 'select' : cur === false ? 'unselect' : null;
        }
      }

      try {
        const res = await applyAction(action, id, target);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        addLine(`✓ ${name}`, 'bulk-log-ok');
        if (prevValue !== null && prevValue !== target) {
          changedItems.push({
            id,
            name,
            prevValue,
            prevLabel: targetLabelFor(action, prevValue),
          });
        }
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS)); // пауза между точками
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: action,
        actionLabel: actionDef.label,
        target,
        targetLabel,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = 'Готово. Обновляю список…';
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  // Копирование графика работы: в отличие от остальных действий, здесь нет
  // единого "целевого значения" — есть точка-источник (#bulk-act-target) и
  // набор точек-получателей (отмеченные чекбоксы). Если источник оказался
  // среди отмеченных точек, он просто пропускается как получатель (копировать
  // график точки саму на себя бессмысленно, но и ошибкой это не считаем).
  //
  // Для каждой точки-получателя перед PATCH делаем отдельный GET, чтобы:
  //  а) сохранить её isClosed ("временно закрыта") нетронутым — копируется
  //     только расписание, а не статус закрытия;
  //  б) сохранить её прежний график в истории для отката.
  async function applyScheduleBulk(ids) {
    const sourceSelect = overlay.querySelector('#bulk-act-source');
    const sourceId = Number(sourceSelect.value);
    if (!sourceId) { alert('Выберите точку-источник графика в блоке «Точка-источник»'); return; }

    const targetIds = ids.filter(id => id !== sourceId);
    if (!targetIds.length) {
      alert('Среди отмеченных точек нет ни одной, отличной от источника графика');
      return;
    }

    const sourceShop = shops.find(s => s.id === sourceId);
    const sourceLabel = sourceShop ? (sourceShop.legalTitle || `#${sourceId}`) : String(sourceId);

    if (!confirm(`Скопировать сохранённый график точки «${sourceLabel}» на ${targetIds.length} точек(и)?`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    let source;
    try {
      source = await fetchShopSchedule(sourceId);
    } catch (e) {
      addLine(`✗ Не удалось получить график источника «${sourceLabel}»: ${e.message}`, 'bulk-log-err');
      overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
      return;
    }

    const changedItems = [];

    for (const id of targetIds) {
      const shop = shops.find(s => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      try {
        const before = await fetchShopSchedule(id);
        await new Promise(r => setTimeout(r, 150)); // пауза между GET и PATCH для одной точки, как и в patchStatus
        const res = await patchShopSchedule(id, source.schedule, before.isClosed);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        addLine(`✓ ${name}`, 'bulk-log-ok');
        changedItems.push({
          id,
          name,
          prevValue: before.schedule,       // полный снимок графика точки до изменения — нужен для отката
          prevLabel: 'прежний график',
          isClosedAtChange: before.isClosed, // чтобы при откате тоже не трогать статус "временно закрыта"
        });
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: 'schedule',
        actionLabel: ACTIONS.schedule.label,
        target: sourceId,
        targetLabel: sourceLabel,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = 'Готово. Обновляю список…';
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  // Копирование «Сборка заказа» / «Сервисы доставки»: механика та же, что и
  // у графика (точка-источник + отмеченные точки-получатели), но данные —
  // не отдельный ресурс, а подмножество полей основного объекта точки
  // (см. SHOP_FORM_KEYS выше). Поэтому для каждого получателя перед PUT
  // забираем его текущий полный набор этих полей (buildShopFormBody) и
  // подставляем в него только нужное подмножество (actionDef.copyFields) —
  // остальные вкладки точки-получателя остаются нетронутыми.
  async function applyShopFieldsBulk(ids, actionKey) {
    const actionDef = ACTIONS[actionKey];
    const sourceSelect = overlay.querySelector('#bulk-act-source');
    const sourceId = Number(sourceSelect.value);
    if (!sourceId) { alert('Выберите точку-источник в блоке «Точка-источник»'); return; }

    const targetIds = ids.filter(id => id !== sourceId);
    if (!targetIds.length) {
      alert('Среди отмеченных точек нет ни одной, отличной от источника');
      return;
    }

    const sourceShop = shops.find(s => s.id === sourceId);
    const sourceLabel = sourceShop ? (sourceShop.legalTitle || `#${sourceId}`) : String(sourceId);

    if (!confirm(`Скопировать «${actionDef.label}» точки «${sourceLabel}» на ${targetIds.length} точек(и)?`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    let source;
    try {
      source = await fetchShopFull(sourceId);
    } catch (e) {
      addLine(`✗ Не удалось получить данные источника «${sourceLabel}»: ${e.message}`, 'bulk-log-err');
      overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
      return;
    }

    const changedItems = [];

    for (const id of targetIds) {
      const shop = shops.find(s => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      try {
        const before = await fetchShopFull(id);
        const body = buildShopFormBody(before);
        const prevSnapshot = {};
        actionDef.copyFields.forEach((k) => {
          prevSnapshot[k] = before[k];
          body[k] = source[k];
        });
        await new Promise(r => setTimeout(r, 150)); // пауза между GET и PUT для одной точки, как и в patchStatus
        const res = await putShopFull(id, body);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        addLine(`✓ ${name}`, 'bulk-log-ok');
        changedItems.push({
          id,
          name,
          prevValue: prevSnapshot, // прежние значения именно скопированных полей — для отката
          prevLabel: 'прежние значения',
        });
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: actionKey,
        actionLabel: actionDef.label,
        target: sourceId,
        targetLabel: sourceLabel,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = 'Готово. Обновляю список…';
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  // Массовая установка «Через сколько минут искать курьера». Значение одно
  // на все отмеченные точки. Поле хранится в основном объекте точки, поэтому
  // схема та же, что у applyShopFieldsBulk: забираем текущий набор полей
  // формы получателя, меняем только courierDelay и отправляем PUT.
  // Точки, у которых уже стоит это значение, пропускаем (без лишней записи).
  async function applyCourierDelayBulk(ids) {
    const raw = overlay.querySelector('#bulk-act-number').value.trim();
    let value = null; // пусто = очистить поле
    if (raw !== '') {
      value = Number(raw);
      if (!Number.isInteger(value) || value < 0) { alert('Введите целое число минут (0 или больше) либо оставьте поле пустым'); return; }
    }
    const valueLabel = value === null ? 'не задано' : `${value} мин`;

    if (!confirm(`Установить «Через сколько минут искать курьера» = ${valueLabel} для ${ids.length} точек(и)?`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    const changedItems = [];

    for (const id of ids) {
      const shop = shops.find(s => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      try {
        const before = await fetchShopFull(id);
        const prev = before.courierDelay === undefined ? null : before.courierDelay;
        if (prev === value) {
          addLine(`= ${name}: уже ${valueLabel}`, 'bulk-log-ok');
          continue;
        }
        const body = buildShopFormBody(before);
        body.courierDelay = value;
        await new Promise(r => setTimeout(r, 150)); // пауза между GET и PUT для одной точки
        const res = await putShopFull(id, body);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        addLine(`✓ ${name}`, 'bulk-log-ok');
        changedItems.push({
          id,
          name,
          prevValue: { courierDelay: prev }, // для отката (тот же формат, что у applyShopFieldsBulk)
          prevLabel: prev === null ? 'не задано' : `${prev} мин`,
        });
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: 'courier_delay',
        actionLabel: ACTIONS.courier_delay.label,
        target: value,
        targetLabel: valueLabel,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = 'Готово. Обновляю список…';
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  // Массовое включение/выключение «Автовызов курьера». Схема как у
  // applyCourierDelayBulk (GET полного объекта → PUT с одним изменённым полем),
  // но сервис доставки проверяется по свежим данным точки: если у неё сервис
  // без автовызова или не тот, что выбран в фильтре, — точка пропускается.
  // При включении зоны автовызова переводятся на «Во всех»
  // (autoCallDeliveryAllZones = true), при выключении — не трогаются.
  async function applyAutoCallBulk(ids) {
    const target = overlay.querySelector('#bulk-act-target').value;
    const value = target === 'on';
    const serviceFilter = overlay.querySelector('#bulk-act-service').value; // '' = все сервисы с автовызовом
    const actionLabel = ACTIONS.auto_call.label;
    const valueLabel = value ? 'включён' : 'выключен';
    const scopeLabel = serviceFilter ? `только ${AUTO_CALL_SERVICES[serviceFilter]}` : 'все сервисы с автовызовом';
    const targetLabel = `${valueLabel} (${scopeLabel})`;

    if (!confirm(`${value ? 'Включить' : 'Выключить'} «${actionLabel}» для ${ids.length} точек(и)? Сервисы: ${scopeLabel}. Точки с другим сервисом доставки будут пропущены.`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    const changedItems = [];
    let skipped = 0;

    for (const id of ids) {
      const shop = shops.find(s => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      try {
        const before = await fetchShopFull(id);
        const service = deliveryServiceLabel(before.delivery);
        if (!AUTO_CALL_SERVICES[before.delivery]) {
          addLine(`— ${name}: пропущена, сервис «${service}» без автовызова`, 'bulk-log-err');
          skipped++;
          continue;
        }
        if (serviceFilter && before.delivery !== serviceFilter) {
          addLine(`— ${name}: пропущена, сервис «${service}»`, 'bulk-log-err');
          skipped++;
          continue;
        }
        const prev = !!before.autoCallDelivery;
        const prevAllZones = !!before.autoCallDeliveryAllZones;
        if (prev === value) {
          // Уже включённый автовызов с выбранными зонами не трогаем —
          // зоны могли выбрать для этой точки намеренно.
          const zonesNote = value && !prevAllZones ? ', в выбранных зонах' : '';
          addLine(`= ${name}: уже ${valueLabel}${zonesNote} (${service})`, 'bulk-log-ok');
          continue;
        }
        const body = buildShopFormBody(before);
        body.autoCallDelivery = value;
        // При включении CRM по умолчанию ставит «Выбрать» зоны, а зоны у
        // каждой точки свои — для массового включения переводим на «Во всех».
        if (value) body.autoCallDeliveryAllZones = true;
        await new Promise(r => setTimeout(r, 150)); // пауза между GET и PUT для одной точки
        const res = await putShopFull(id, body);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        addLine(`✓ ${name} (${service})`, 'bulk-log-ok');
        changedItems.push({
          id,
          name,
          prevValue: { autoCallDelivery: prev, autoCallDeliveryAllZones: before.autoCallDeliveryAllZones }, // для отката (тот же формат, что у applyShopFieldsBulk)
          prevLabel: prev ? 'включён' : 'выключен',
        });
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: 'auto_call',
        actionLabel,
        target: value,
        targetLabel,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = `Готово${skipped ? `, пропущено: ${skipped}` : ''}. Обновляю список…`;
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  // --- Массовое изменение слотов предзаказа ---
  // Структура preorderSlots (сверено с бандлом CRM, компонент «Настройка слотов»):
  //   режим «Общая»          → { setDefault: true,  default: {accuracy, step, orderLimit} }
  //   режим «По способу»     → { setDefault: false, default: null,
  //                              courier: {...}, pickup: {...}, indoor: {...} }
  // accuracy = Интервал, step = Шаг между слотами, orderLimit = лимит заказов
  // (null — без ограничений). courier = Доставка, pickup = Самовывоз, indoor = Зал.
  // Пишется тем же PUT /shop/{id}, которым сохраняет карточка точки, поэтому
  // прежние настройки можно вернуть откатом из истории.
  function normalizeSlots(slots) {
    const pick = (obj) => (obj
      ? { accuracy: obj.accuracy ?? null, step: obj.step ?? null, orderLimit: obj.orderLimit ?? null }
      : null);
    if (!slots) return { setDefault: false, default: null, courier: null, pickup: null, indoor: null };
    if (slots.setDefault) {
      return { setDefault: true, default: pick(slots.default), courier: null, pickup: null, indoor: null };
    }
    return {
      setDefault: false,
      default: null,
      courier: pick(slots.courier),
      pickup: pick(slots.pickup),
      indoor: pick(slots.indoor),
    };
  }

  // Текущие настройки точки словами — для лога и для истории отката.
  function describeShopSlots(shop) {
    const slots = normalizeSlots(shop.preorderSlots);
    const fmt = (set) => (set ? describeSlotsSet(set) : 'не задано');
    const slotsText = slots.setDefault
      ? fmt(slots.default)
      : PREORDER_PER_KEYS.map((k) => `${PREORDER_METHOD_LABELS[k].toLowerCase()}: ${fmt(slots[k])}`).join('; ');
    const preorderText = shop.isPreorderAvailable
      ? `предзаказ вкл${shop.closedShopPreorderEnabled ? ' (в нерабочее время)' : ''}`
      : 'предзаказ выкл';
    return `${preorderText}; слоты — ${slotsText}`;
  }

  async function applyPreorderBulk(ids) {
    let cfg;
    try {
      cfg = readPreorderConfig();
    } catch (e) {
      showPanelError(e.message);
      return;
    }
    hidePanelError();

    const summary = describePreorderConfig(cfg);
    const preorderMode = cfg.preorder; // keep | on | off

    const preorderNote = preorderMode === 'on'
      ? `\nПредзаказ будет включён${cfg.closed ? ' (в том числе в нерабочее время точки)' : ''}.`
      : preorderMode === 'off'
        ? '\nПредзаказ будет выключен у выбранных точек.'
        : '';

    if (!confirm(`Слоты предзаказа: ${summary}${preorderNote}\n\nПрименить к ${ids.length} точкам(и)? Прежние настройки сохранятся в истории, их можно будет откатить.`)) return;

    const log = overlay.querySelector('#bulk-act-log');
    log.style.display = 'block';
    log.innerHTML = '';
    overlay.querySelector('#bulk-act-apply').disabled = true;

    const addLine = (text, cls) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    };

    const changedItems = [];
    let skipped = 0;

    for (const id of ids) {
      const shop = shops.find((s) => s.id === id);
      const name = shop ? (shop.legalTitle || `#${id} (без названия)`) : id;

      try {
        const before = await fetchShopFull(id);

        // В режиме «не менять» структура слотов у каждой точки своя, поэтому
        // итоговый preorderSlots собирается на основе текущих значений точки.
        const payload = cfg.mode === 'keep'
          ? mergeSlotsForKeep(before.preorderSlots, cfg.fields, cfg.values)
          : buildPreorderPayload(cfg);

        if (!payload) {
          addLine(`— ${name}: нет настроек слотов — выбери режим «Общая» или «По способу получения»`, 'bulk-log-err');
          skipped += 1;
          continue;
        }

        // В общем режиме CRM не даёт поставить лимит меньше 5 — проверяем это
        // на точке, потому что в режиме «не менять» её режим заранее неизвестен.
        if (cfg.mode === 'keep' && cfg.fields.orderLimit
          && payload.setDefault && payload.default && payload.default.orderLimit != null
          && payload.default.orderLimit < 5) {
          addLine(`✗ ${name}: у точки общий режим, лимит должен быть не меньше 5`, 'bulk-log-err');
          skipped += 1;
          continue;
        }

        // Если у точки уже ровно то, что задаём, — не пишем её зря.
        const slotsEqual = JSON.stringify(normalizeSlots(before.preorderSlots)) === JSON.stringify(normalizeSlots(payload));
        const preorderEqual = preorderMode === 'keep'
          ? true
          : !!before.isPreorderAvailable === (preorderMode === 'on');
        const closedEqual = preorderMode !== 'on'
          ? true
          : !!before.closedShopPreorderEnabled === !!cfg.closed;
        if (slotsEqual && preorderEqual && closedEqual) {
          addLine(`= ${name}: уже так`, 'bulk-log-ok');
          skipped += 1;
          continue;
        }

        const prevValue = {
          preorderSlots: before.preorderSlots ?? null,
          isPreorderAvailable: before.isPreorderAvailable ?? null,
          closedShopPreorderEnabled: before.closedShopPreorderEnabled ?? null,
        };
        const prevLabel = describeShopSlots(before);

        const body = buildShopFormBody(before);
        body.preorderSlots = payload;
        if (preorderMode === 'on') {
          body.isPreorderAvailable = true;
          body.closedShopPreorderEnabled = !!cfg.closed;
        } else if (preorderMode === 'off') {
          body.isPreorderAvailable = false;
          body.closedShopPreorderEnabled = false;
        }

        await new Promise((r) => setTimeout(r, 150)); // пауза между GET и PUT, как в остальных действиях
        const res = await putShopFull(id, body);
        if (!res.ok) throw new Error('HTTP ' + res.status);

        addLine(
          body.isPreorderAvailable
            ? `✓ ${name}`
            : `✓ ${name}: слоты записаны, но предзаказ у точки выключен — гости их не увидят`,
          'bulk-log-ok',
        );
        changedItems.push({ id, name, prevValue, prevLabel });
      } catch (e) {
        addLine(`✗ ${name}: ${e.message}`, 'bulk-log-err');
      }
      await new Promise((r) => setTimeout(r, REQUEST_DELAY_MS));
    }

    if (changedItems.length) {
      const history = loadHistory();
      history.push({
        ts: Date.now(),
        kind: 'preorder_slots',
        actionLabel: ACTIONS.preorder_slots.label,
        target: cfg.mode,
        targetLabel: summary,
        items: changedItems,
        rolledBack: false,
      });
      saveHistory(history);
    }

    const done = document.createElement('div');
    done.style.marginTop = '6px';
    done.style.fontWeight = '600';
    done.textContent = `Готово${skipped ? `. Без изменений: ${skipped}` : ''}. Обновляю список…`;
    log.appendChild(done);

    await loadShops();
    overlay.querySelector('#bulk-act-apply').disabled = getSelectedIds().length === 0;
  }

  function renderHistory() {
    const box = overlay.querySelector('#bulk-act-history');
    const history = loadHistory();

    if (!history.length) {
      box.innerHTML = '<div id="bulk-act-history-empty">Пока нет ни одного массового изменения</div>';
      return;
    }

    box.innerHTML = [...history].reverse().map(batch => `
      <div class="bulk-hist-batch" data-ts="${batch.ts}">
        <div class="bulk-hist-head">
          <span class="bulk-hist-date">${formatDate(batch.ts)}</span>
          <span class="bulk-hist-target">${escapeHtml(batch.actionLabel)} → ${escapeHtml(batch.targetLabel)}</span>
          <span class="bulk-hist-count">${batch.items.length} точек(и)</span>
          ${batch.rolledBack ? '<span class="bulk-hist-rolledback">откачено</span>' : ''}
          <button class="bulk-hist-toggle" type="button">Показать точки</button>
          <button class="bulk-hist-rollback" type="button" ${batch.rolledBack ? 'disabled' : ''}>Откатить</button>
        </div>
        <div class="bulk-hist-items">
          ${batch.items.map(it => `<div>${escapeHtml(it.name)}: было «${escapeHtml(it.prevLabel)}» → стало «${escapeHtml(batch.targetLabel)}»</div>`).join('')}
        </div>
        <div class="bulk-hist-log" style="display:none"></div>
      </div>
    `).join('');

    box.querySelectorAll('.bulk-hist-toggle').forEach(btn => {
      btn.onclick = () => {
        const itemsEl = btn.closest('.bulk-hist-batch').querySelector('.bulk-hist-items');
        const showing = itemsEl.style.display === 'block';
        itemsEl.style.display = showing ? 'none' : 'block';
        btn.textContent = showing ? 'Показать точки' : 'Скрыть точки';
      };
    });
    box.querySelectorAll('.bulk-hist-rollback').forEach(btn => {
      btn.onclick = () => rollbackBatch(Number(btn.closest('.bulk-hist-batch').dataset.ts));
    });
  }

  async function rollbackBatch(ts) {
    const history = loadHistory();
    const batch = history.find(b => b.ts === ts);
    if (!batch || batch.rolledBack) return;

    if (!confirm(`Откатить ${batch.items.length} точек(и) к состоянию до изменения «${batch.actionLabel} → ${batch.targetLabel}» (${formatDate(batch.ts)})?`)) return;

    const batchEl = overlay.querySelector(`.bulk-hist-batch[data-ts="${ts}"]`);
    const logEl = batchEl.querySelector('.bulk-hist-log');
    logEl.style.display = 'block';
    logEl.innerHTML = '';
    batchEl.querySelector('.bulk-hist-rollback').disabled = true;

    for (const item of batch.items) {
      const line = document.createElement('div');
      try {
        let res, okText;
        if (batch.kind === 'schedule') {
          // Прежнее значение — целый объект расписания, откат идёт через
          // тот же PATCH .../schedule напрямую, в обход applyAction/ACTIONS.
          res = await patchShopSchedule(item.id, item.prevValue, item.isClosedAtChange);
          okText = `✓ ${item.name} → график восстановлен`;
        } else if (batch.kind === 'order_assembly' || batch.kind === 'delivery_services' || batch.kind === 'courier_delay' || batch.kind === 'auto_call' || batch.kind === 'preorder_slots') {
          // Прежние значения — подмножество полей объекта точки. Берём
          // ТЕКУЩИЙ полный набор (мог измениться другими правками с момента
          // копирования) и поверх него подставляем сохранённые старые
          // значения только скопированных полей.
          const current = await fetchShopFull(item.id);
          const body = buildShopFormBody(current);
          Object.assign(body, item.prevValue);
          // У точки могло не быть настроек слотов вообще (preorderSlots: null).
          // null в PUT не отправляем: пишем ту же «пустую» структуру, которую
          // в этом случае сохраняет сама карточка точки.
          if (batch.kind === 'preorder_slots' && (body.preorderSlots === null || body.preorderSlots === undefined)) {
            body.preorderSlots = {
              default: null, courier: null, pickup: null, indoor: null, setDefault: false,
            };
          }
          res = await putShopFull(item.id, body);
          okText = `✓ ${item.name} → прежние значения восстановлены`;
        } else {
          res = await applyAction(batch.kind, item.id, item.prevValue);
          okText = `✓ ${item.name} → «${item.prevLabel}»`;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        line.className = 'bulk-log-ok';
        line.textContent = okText;
      } catch (e) {
        line.className = 'bulk-log-err';
        line.textContent = `✗ ${item.name}: ${e.message}`;
      }
      logEl.appendChild(line);
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    batch.rolledBack = true;
    saveHistory(history);
    renderHistory();
    await loadShops();
  }
})();
