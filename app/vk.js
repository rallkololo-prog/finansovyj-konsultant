/* VK Mini App: подключаем VK Bridge, инициализируем приложение и учитываем
   особенности webview ВКонтакте. Если приложение открыли в обычном браузере —
   ничего не происходит: внешний скрипт не грузится, лишних запросов нет. */
(function () {
  "use strict";

  var q = new URLSearchParams(location.search);
  var inVK = q.has("vk_app_id") || q.has("vk_user_id") || q.has("vk_platform");
  // VK Storage: ключи настроек для синхронизации между версиями (п. 2.3.8 правил)

  /* Платформа запуска: понадобится, если появятся платные функции.
     Правила VK Mini Apps (п. 5.4.1): оплата цифровых ценностей разрешена только
     в vk.ru и m.vk.ru; в мобильных приложениях для iOS и Android кнопок оплаты быть не должно. */
  var platform = q.get("vk_platform") || "web";
  window.VKCTX = {
    inVK: inVK,
    platform: platform,
    isMobileApp: /iphone|ipad|android/i.test(platform),
    isIOS: /iphone|ipad/i.test(platform)
  };
  var inFrame = (function () { try { return window.self !== window.top; } catch (e) { return true; } })();

  // Внутри ВК и Telegram страница живёт в webview: сообщаем CSS, что мы во фрейме
  if (inFrame || inVK) document.documentElement.classList.add("embedded");

  // Локальные адреса и файл с диска ВК не откроет, но защищаемся от случайной загрузки
  if (!inVK || !/^https?:$/.test(location.protocol)) {
    // всё равно сообщим ВК, что мы живы, если он нас запустил без параметров
    if (!inFrame) return;
  }

  var CDN = [
    "https://unpkg.com/@vkontakte/vk-bridge/dist/browser.min.js",
    "https://cdn.jsdelivr.net/npm/@vkontakte/vk-bridge/dist/browser.min.js"
  ];

  function loadBridge(done, i) {
    if (window.vkBridge) return done();
    i = i || 0;
    if (i >= CDN.length) return;            // без моста приложение продолжает работать
    var s = document.createElement("script");
    s.src = CDN[i];
    s.async = true;
    s.onload = done;
    s.onerror = function () { loadBridge(done, i + 1); };
    document.head.appendChild(s);
  }

  function applyTheme(cfg) {
    // ВК отдаёт цвета темы в webview: подстраиваем фон страницы под светлую/тёмную тему
    try {
      var scheme = (cfg && cfg.scheme) || "bright_light";
      var root = document.documentElement;
      root.dataset.vkScheme = scheme;
      if (scheme === "space_gray" || scheme === "vkcom_dark") {
        root.classList.add("vk-dark");
      } else {
        root.classList.remove("vk-dark");
      }
    } catch (e) { }
  }

  loadBridge(function () {
    if (!window.vkBridge) return;
    var vk = window.vkBridge;
    try {
      vk.send("VKWebAppInit", {}).catch(function () { });
      // тема ВК (светлая/тёмная) — чтобы фон не резал глаз
      vk.subscribe(function (e) {
        if (e && e.detail && e.detail.type === "VKWebAppUpdateConfig") applyTheme(e.detail.data);
        // возврат в приложение из другого окна — перерисовываем, если данные появились
        if (e && e.detail && e.detail.type === "VKWebAppViewRestore") {
          try { if (window.render) window.render(true); } catch (err) { }
        }
      });
      // сообщаем ВК, что можно показать кнопку «назад» в шапке
      vk.send("VKWebAppSetViewSettings", {
        status_bar_style: "dark",
        action_bar_color: "#f3f1ec",
        navigation_bar_color: "#f3f1ec"
      }).catch(function () { });
    } catch (e) { }
    initSync(vk);
  });

  /* ------------------------------------------------------------------
     Синхронизация настроек между версиями приложения (п. 2.3.8 правил ВК).
     В VK Storage кладём только настройки: правила категорий, «мои данные»,
     план, цели, разделение счёта. Сама выписка НЕ уходит никуда — она
     остаётся в localStorage устройства (обещание «файл не покидает браузер»).
     ------------------------------------------------------------------ */
  var SYNC_KEYS_MAX = 8;
  var SYNC_CHUNK = 3500;
  var applying = false;
  var saveTimer = null;

  function syncKeys() {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf("fin.") !== 0) continue;
        if (k === "fin.dataset.v1" || k.indexOf("fin.sync.") === 0) continue;
        out.push(k);
      }
    } catch (e) { }
    return out;
  }

  function packSettings() {
    var data = {};
    syncKeys().forEach(function (k) { try { data[k] = localStorage.getItem(k); } catch (e) { } });
    return JSON.stringify({ v: 1, t: Date.now(), d: data });
  }

  function chunk(str, size) {
    var parts = [];
    for (var i = 0; i < str.length; i += size) parts.push(str.slice(i, i + size));
    return parts.length ? parts : [""];
  }

  function initSync(vk) {
    var canStorage = false;
    try { canStorage = typeof vk.supports === "function" ? vk.supports("VKWebAppStorageSet") : true; } catch (e) { canStorage = true; }
    if (!canStorage) return;

    // 1. читаем то, что уже сохранено в ВК, и, если оно новее, применяем
    var keys = [];
    for (var i = 0; i < SYNC_KEYS_MAX; i++) keys.push("fin.sync." + i);
    vk.send("VKWebAppStorageGet", { keys: keys }).then(function (res) {
      var items = (res && res.keys) || [];
      var raw = "";
      items.forEach(function (it) { if (it && it.key && it.value) raw += it.value; });
      if (!raw) return;
      var payload = null;
      try { payload = JSON.parse(raw); } catch (e) { return; }
      if (!payload || !payload.d || !payload.t) return;
      var localT = Number(localStorage.getItem("fin.sync.t") || 0);
      if (payload.t <= localT) return;
      applying = true;
      try {
        Object.keys(payload.d).forEach(function (k) {
          if (k.indexOf("fin.sync.") === 0) return;
          if (typeof payload.d[k] === "string") localStorage.setItem(k, payload.d[k]);
        });
        localStorage.setItem("fin.sync.t", String(payload.t));
      } catch (e) { }
      applying = false;
      try { if (window.render) window.render(true); } catch (e) { }
    }).catch(function () { });

    // 2. сохраняем при любом изменении настроек — с задержкой, чтобы не дёргать ВК на каждый символ
    function flush() {
      if (applying) return;
      var str;
      try { str = packSettings(); } catch (e) { return; }
      var parts = chunk(str, SYNC_CHUNK).slice(0, SYNC_KEYS_MAX);
      parts.forEach(function (value, idx) {
        try { vk.send("VKWebAppStorageSet", { key: "fin.sync." + idx, value: value }).catch(function () { }); } catch (e) { }
      });
      // подчищаем лишние куски, если данных стало меньше
      for (var j = parts.length; j < SYNC_KEYS_MAX; j++) {
        try { vk.send("VKWebAppStorageSet", { key: "fin.sync." + j, value: "" }).catch(function () { }); } catch (e) { }
      }
      try { localStorage.setItem("fin.sync.t", String(Date.now())); } catch (e) { }
    }

    function schedule() {
      if (applying) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 1500);
    }

    try {
      var orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        orig.call(this, k, v);
        try {
          if (this === window.localStorage && typeof k === "string" &&
              k.indexOf("fin.") === 0 && k !== "fin.dataset.v1" && k.indexOf("fin.sync.") !== 0) schedule();
        } catch (e) { }
      };
    } catch (e) { }

    window.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") { clearTimeout(saveTimer); flush(); }
    });
    window.addEventListener("pagehide", function () { clearTimeout(saveTimer); flush(); });
  }

  // Аппаратная кнопка «назад» в Android-webview: сначала закрываем шторку/модалку,
  // а не выходим из приложения. Работает и в обычном браузере на телефоне.
  window.addEventListener("popstate", function () {
    try { if (window.__vkBack) window.__vkBack(); } catch (e) { }
  });
})();
