// ==UserScript==
// @name         Starter CRM — массовое управление активностью точек
// @namespace    starter-crm-bulk-activity
// @version      2.7
// @description  Массовое управление точками в Starter CRM: активность (Включена / Временно закрыта / Отключена), СТОП Доставка, СТОП Приём заказов, график работы, сборка заказа, сервисы доставки, время поиска курьера и автовызов курьера — с историей изменений и откатом. v2.7: исправлены СТОП Доставка и СТОП Приём заказов — id операций теперь определяются по названиям на лету и кэшируются на проект (в разных проектах они разные; из-за хардкода в чужом проекте статусы СТОП не определялись, а применение падало с HTTP 400 «Не найден режим работы»), ошибки загрузки статусов больше не скрываются. v2.6: добавлено массовое включение/выключение «Автовызов курьера» (только для точек с Яндекс Доставкой, OneSync или Купером; можно ограничить одним сервисом; при включении зоны автовызова ставятся «Во всех»), статус автовызова виден в списке точек. v2.5: добавлена массовая установка «Через сколько минут искать курьера» (вкладка «Сервисы доставки»). v2.4: добавлено массовое копирование вкладок «Сборка заказа» и «Сервисы доставки» (с точки-источника на выбранные точки); поле «Комментарий для курьера» из копирования намеренно исключено. v2.3: добавлено массовое копирование графика работы (график одной точки-источника → на выбранные точки), с откатом каждой точки к её прежнему графику. v2.2: исправлен переход из "Отключена" в "Включена"/"Временно закрыта" (status и isClosed — независимые поля), увеличена пауза между запросами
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
  const style = document.createElement('style');
  style.textContent = `
    #bulk-act-fab {
      background: #1a73e8; color: #fff; border: none; border-radius: 8px;
      padding: 10px 16px; font: 600 14px/1.2 -apple-system, Segoe UI, Roboto, sans-serif;
      cursor: pointer; white-space: nowrap;
    }
    #bulk-act-fab:hover { background: #1558b0; }
    #bulk-act-fab-wrap {
      position: absolute; right: 0; top: 50%; transform: translateY(-50%);
      display: flex; justify-content: flex-end; align-items: center;
      width: max-content; z-index: 5;
    }
    #bulk-act-overlay {
      position: fixed; inset: 0; background: rgba(0,0,0,.45); z-index: 99999;
      display: flex; align-items: center; justify-content: center;
    }
    #bulk-act-modal {
      background: #fff; width: 780px; max-width: 94vw; max-height: 88vh;
      border-radius: 10px; display: flex; flex-direction: column;
      font: 14px/1.4 -apple-system, Segoe UI, Roboto, sans-serif; overflow: hidden;
    }
    #bulk-act-modal header {
      padding: 16px 20px; border-bottom: 1px solid #eee; display: flex;
      align-items: center; justify-content: space-between;
    }
    #bulk-act-modal header h2 { font-size: 16px; margin: 0; }
    #bulk-act-modal header button { background: none; border: none; font-size: 20px; cursor: pointer; color: #888; }
    #bulk-act-toolbar { padding: 12px 20px; display: flex; gap: 10px; border-bottom: 1px solid #eee; flex-wrap: wrap; }
    #bulk-act-toolbar input[type=text] { flex: 1; padding: 7px 10px; border: 1px solid #ddd; border-radius: 6px; min-width: 160px; }
    #bulk-act-toolbar select { padding: 7px 10px; border: 1px solid #ddd; border-radius: 6px; }
    #bulk-act-toolbar button { padding: 7px 12px; border: 1px solid #ddd; border-radius: 6px; background: #f7f7f8; cursor: pointer; }
    .bulk-act-note {
      padding: 8px 20px; font-size: 12px; color: #b96a00; background: #fff8e8;
      border-bottom: 1px solid #f1e4c9;
    }
    #bulk-act-list { overflow-y: auto; flex: 1; padding: 4px 0; }
    .bulk-act-row {
      display: flex; align-items: center; gap: 8px; padding: 8px 20px;
      border-bottom: 1px solid #f2f2f2; cursor: pointer; flex-wrap: wrap;
    }
    .bulk-act-row:hover { background: #f7f9fe; }
    .bulk-act-row .name { flex: 1 1 160px; display: flex; align-items: center; gap: 8px; min-width: 160px; }
    .bulk-act-row .name .missing-label { color: #c0392b; font-style: italic; }
    .bulk-act-row .city { color: #888; font-size: 12px; width: 100px; flex-shrink: 0; }
    .bulk-act-fix-link {
      font-size: 11px; color: #1a73e8; text-decoration: none; white-space: nowrap;
      border: 1px solid #1a73e8; border-radius: 999px; padding: 2px 8px;
    }
    .bulk-act-fix-link:hover { background: #eaf1fd; }
    .bulk-act-hist-btn {
      border: none; background: none; cursor: pointer; font-size: 14px; padding: 2px 4px;
      border-radius: 4px; line-height: 1;
    }
    .bulk-act-hist-btn:hover { background: #e8eefc; }
    .bulk-act-row-history {
      display: none; font-size: 12px; color: #555; padding: 6px 20px 10px 46px; background: #fafbff;
      flex-basis: 100%;
    }
    .bulk-act-row-history.open { display: block; }
    .bulk-act-row-history div { padding: 2px 0; }
    .bulk-act-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
    .bulk-badge-active { background: #e3f7e6; color: #1a8a3d; }
    .bulk-badge-temp   { background: #fdecd2; color: #b96a00; }
    .bulk-badge-off    { background: #eee; color: #777; }
    .bulk-badge-ok      { background: #e3f7e6; color: #1a8a3d; }
    .bulk-badge-stop    { background: #fdecea; color: #c0392b; }
    .bulk-badge-unknown { background: #f0f0f0; color: #999; }
    #bulk-act-footer {
      padding: 14px 20px; border-top: 1px solid #eee; display: flex;
      align-items: center; gap: 10px; flex-wrap: wrap;
    }
    #bulk-act-footer select { padding: 8px 10px; border: 1px solid #ddd; border-radius: 6px; }
    #bulk-act-footer input[type=number] { width: 150px; padding: 8px 10px; border: 1px solid #ddd; border-radius: 6px; }
    #bulk-act-apply {
      background: #1a73e8; color: #fff; border: none; border-radius: 6px;
      padding: 9px 16px; cursor: pointer; font-weight: 600;
    }
    #bulk-act-apply:disabled { background: #bbb; cursor: not-allowed; }
    #bulk-act-count { color: #555; }
    #bulk-act-log {
      max-height: 140px; overflow-y: auto; padding: 8px 20px; font-size: 12px;
      border-top: 1px solid #eee; display: none; background: #fafafa;
    }
    .bulk-log-ok  { color: #1a8a3d; }
    .bulk-log-err { color: #c0392b; }
    #bulk-act-tabs { display: flex; gap: 4px; padding: 10px 20px 0; border-bottom: 1px solid #eee; }
    .bulk-act-tab {
      padding: 8px 14px; border: none; background: none; cursor: pointer;
      font-weight: 600; color: #888; border-bottom: 2px solid transparent;
    }
    .bulk-act-tab.active { color: #1a73e8; border-bottom-color: #1a73e8; }
    #bulk-act-tab-shops { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    #bulk-act-history { overflow-y: auto; flex: 1; padding: 8px 20px; }
    .bulk-hist-batch { border: 1px solid #eee; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
    .bulk-hist-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .bulk-hist-date { color: #888; font-size: 12px; }
    .bulk-hist-target { font-weight: 600; }
    .bulk-hist-count { color: #555; font-size: 12px; }
    .bulk-hist-rolledback { color: #888; font-size: 12px; font-style: italic; }
    .bulk-hist-toggle, .bulk-hist-rollback {
      margin-left: auto; padding: 5px 10px; border: 1px solid #ddd; border-radius: 6px;
      background: #f7f7f8; cursor: pointer; font-size: 12px;
    }
    .bulk-hist-rollback { border-color: #1a73e8; color: #1a73e8; background: #fff; }
    .bulk-hist-rollback:disabled { color: #aaa; border-color: #ddd; cursor: not-allowed; }
    .bulk-hist-items { margin-top: 8px; font-size: 12px; color: #555; display: none; }
    .bulk-hist-items div { padding: 2px 0; }
    #bulk-act-history-empty { padding: 30px; text-align: center; color: #888; }
  `;
  document.head.appendChild(style);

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
    fab.textContent = '⚡ Массовые изменения';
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
  // Шесть независимых действий. У активности и обоих "стопов" — свой набор
  // целевых значений для выпадающего списка внизу модалки (применяются ко
  // всем отмеченным точкам одинаково). У графика работы, сборки заказа и
  // сервисов доставки такого набора нет — вместо этого нужно выбрать
  // КОНКРЕТНУЮ точку-источник, чьи значения будут скопированы на все
  // отмеченные точки. Флаг isCopySource переключает рендер #bulk-act-target
  // с обычного списка значений на выбор точки-источника (см.
  // renderTargetOptions), а applyBulk по нему уходит в отдельную ветку логики
  // копирования (applyScheduleBulk для графика, applyShopFieldsBulk — для
  // остальных двух, они используют общий набор полей на точке, см.
  // ORDER_ASSEMBLY_FIELDS / DELIVERY_SERVICES_FIELDS).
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
    // готовки). См. renderTargetOptions / applyCourierDelayBulk.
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

  async function openModal() {
    overlay = document.createElement('div');
    overlay.id = 'bulk-act-overlay';
    overlay.innerHTML = `
      <div id="bulk-act-modal">
        <header>
          <h2>Массовое управление активностью — ${PROJECT}</h2>
          <button id="bulk-act-close">✕</button>
        </header>
        <div id="bulk-act-tabs">
          <button class="bulk-act-tab active" data-tab="shops">Точки</button>
          <button class="bulk-act-tab" data-tab="history">История / Откат</button>
        </div>
        <div id="bulk-act-tab-shops">
          <div id="bulk-act-toolbar">
            <select id="bulk-act-city"><option value="">Все города</option></select>
            <span style="flex:1"></span>
            <button id="bulk-act-select-all">Выбрать все видимые</button>
            <button id="bulk-act-select-none">Снять выбор</button>
            <button id="bulk-act-refresh">↻ Обновить</button>
          </div>
          <div id="bulk-act-list">Загрузка…</div>
          <div id="bulk-act-log"></div>
          <div id="bulk-act-footer">
            <span id="bulk-act-count">Выбрано: 0</span>
            <span style="flex:1"></span>
            <span>Действие:</span>
            <select id="bulk-act-action">
              <option value="activity">Активность точки</option>
              <option value="stop_delivery">СТОП Доставка</option>
              <option value="stop_orders">СТОП Приём заказов</option>
              <option value="schedule">График работы</option>
              <option value="order_assembly">Сборка заказа</option>
              <option value="delivery_services">Сервисы доставки</option>
              <option value="courier_delay">Время поиска курьера</option>
              <option value="auto_call">Автовызов курьера</option>
            </select>
            <select id="bulk-act-service" style="display:none" title="К точкам какого сервиса доставки применять">
              <option value="">Все сервисы с автовызовом</option>
              ${Object.entries(AUTO_CALL_SERVICES).map(([v, l]) => `<option value="${v}">Только ${l}</option>`).join('')}
            </select>
            <select id="bulk-act-target"></select>
            <input type="number" id="bulk-act-number" min="0" step="1" placeholder="мин (пусто = очистить)" style="display:none">
            <button id="bulk-act-apply" disabled>Применить</button>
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
    overlay.querySelector('#bulk-act-select-all').onclick = () => toggleVisible(true);
    overlay.querySelector('#bulk-act-select-none').onclick = () => toggleVisible(false);
    overlay.querySelector('#bulk-act-refresh').onclick = loadShops;
    overlay.querySelector('#bulk-act-apply').onclick = applyBulk;
    overlay.querySelector('#bulk-act-action').addEventListener('change', renderTargetOptions);
    renderTargetOptions();

    await loadShops();
  }

  function renderTargetOptions() {
    const action = overlay.querySelector('#bulk-act-action').value;
    const targetSelect = overlay.querySelector('#bulk-act-target');
    const prevValue = targetSelect.value; // сохраняем выбор при перерисовке (например, после ↻ Обновить)

    // Для числового действия вместо выпадающего списка показываем поле ввода
    const numberInput = overlay.querySelector('#bulk-act-number');
    const isNumber = !!ACTIONS[action].isNumber;
    targetSelect.style.display = isNumber ? 'none' : '';
    numberInput.style.display = isNumber ? '' : 'none';
    overlay.querySelector('#bulk-act-service').style.display = ACTIONS[action].hasServiceFilter ? '' : 'none';
    if (isNumber) return;

    if (ACTIONS[action].isCopySource) {
      const sorted = [...shops].sort((a, b) => shopTitle(a).localeCompare(shopTitle(b), 'ru'));
      targetSelect.innerHTML = '<option value="">— точка-источник —</option>' +
        sorted.map(s => `<option value="${s.id}">${s.legalTitle || ('#' + s.id)}</option>`).join('');
    } else {
      targetSelect.innerHTML = ACTIONS[action].targets
        .map(t => `<option value="${t.value}">${t.label}</option>`)
        .join('');
    }

    if ([...targetSelect.options].some(o => o.value === prevValue)) targetSelect.value = prevValue;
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

    renderList();
    renderTargetOptions(); // список точек мог измениться/появиться — обновляем и селектор источника графика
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

  function renderList() {
    const list = overlay.querySelector('#bulk-act-list');
    const cityFilter = overlay.querySelector('#bulk-act-city').value; // строка с cityId либо ''

    const selectedIds = new Set(getSelectedIds());

    const filtered = shops.filter(s => {
      if (cityFilter && String(s.cityId) !== cityFilter) return false;
      return true;
    });

    const noteHtml = stopStatusNote ? `<div class="bulk-act-note">${stopStatusNote}</div>` : '';

    list.innerHTML = noteHtml + (filtered.map(s => {
      const st = statusLabel(s.activeStatus);
      const checked = selectedIds.has(s.id) ? 'checked' : '';
      const nameHtml = s.legalTitle
        ? s.legalTitle
        : `<span class="missing-label">Без названия (#${s.id})</span>` +
          `<a class="bulk-act-fix-link" href="${shopEditUrl(s)}" target="_blank" rel="noopener" ` +
          `title="Открыть настройки этой точки, чтобы задать название">заполнить →</a>`;
      return `
        <div class="bulk-act-row-wrap" data-shop-id="${s.id}">
          <div class="bulk-act-row">
            <input type="checkbox" data-id="${s.id}" ${checked}>
            <span class="name">${nameHtml}</span>
            <span class="city">${cityName(s)}</span>
            <span class="bulk-act-badge ${st.cls}">${st.text}</span>
            ${stopBadgeHtml('Дост.', s.stopDelivery, s.stopStatusError)}
            ${stopBadgeHtml('Приём', s.stopOrders, s.stopStatusError)}
            ${autoCallBadgeHtml(s)}
            <button type="button" class="bulk-act-hist-btn" title="История изменений этой точки (общая для всех, из CRM)">🕘</button>
          </div>
          <div class="bulk-act-row-history"></div>
        </div>
      `;
    }).join('') || '<div style="padding:20px;color:#888">Ничего не найдено</div>');

    list.querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.addEventListener('change', updateCount);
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

  function getSelectedIds() {
    if (!overlay) return [];
    return [...overlay.querySelectorAll('#bulk-act-list input[type=checkbox]:checked')]
      .map(cb => Number(cb.dataset.id));
  }

  function toggleVisible(state) {
    overlay.querySelectorAll('#bulk-act-list input[type=checkbox]').forEach(cb => { cb.checked = state; });
    updateCount();
  }

  function updateCount() {
    const n = getSelectedIds().length;
    overlay.querySelector('#bulk-act-count').textContent = `Выбрано: ${n}`;
    overlay.querySelector('#bulk-act-apply').disabled = n === 0;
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
    const sourceSelect = overlay.querySelector('#bulk-act-target');
    const sourceId = Number(sourceSelect.value);
    if (!sourceId) { alert('Выберите точку-источник графика в списке справа от действия'); return; }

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
    const sourceSelect = overlay.querySelector('#bulk-act-target');
    const sourceId = Number(sourceSelect.value);
    if (!sourceId) { alert('Выберите точку-источник в списке справа от действия'); return; }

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
          <span class="bulk-hist-target">${batch.actionLabel} → ${batch.targetLabel}</span>
          <span class="bulk-hist-count">${batch.items.length} точек(и)</span>
          ${batch.rolledBack ? '<span class="bulk-hist-rolledback">откачено</span>' : ''}
          <button class="bulk-hist-toggle" type="button">Показать точки</button>
          <button class="bulk-hist-rollback" type="button" ${batch.rolledBack ? 'disabled' : ''}>Откатить</button>
        </div>
        <div class="bulk-hist-items">
          ${batch.items.map(it => `<div>${it.name}: было «${it.prevLabel}» → стало «${batch.targetLabel}»</div>`).join('')}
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
        } else if (batch.kind === 'order_assembly' || batch.kind === 'delivery_services' || batch.kind === 'courier_delay' || batch.kind === 'auto_call') {
          // Прежние значения — подмножество полей объекта точки. Берём
          // ТЕКУЩИЙ полный набор (мог измениться другими правками с момента
          // копирования) и поверх него подставляем сохранённые старые
          // значения только скопированных полей.
          const current = await fetchShopFull(item.id);
          const body = buildShopFormBody(current);
          Object.assign(body, item.prevValue);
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
