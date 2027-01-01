/* import.js — превращает PDF-выписку в данные приложения прямо в браузере.
   Пайплайн: PDFREAD.read() → строки/колонки → операции → CLASSIFY → FIN. */
(function (g) {
  "use strict";

  const CATS = ["Продукты", "Кофе и фастфуд", "Доставка еды", "Такси и каршеринг", "Кикшеринг",
    "Транспорт", "Путешествия", "Табак", "Маркетплейсы", "Одежда и обувь", "Дом и ремонт", "Питомцы",
    "Здоровье и аптеки", "Связь и интернет", "Подписки и сервисы", "Страхование",
    "Развлечения", "Ставки и азартные игры", "Красота и уход", "Образование",
    "Госуслуги и налоги", "Цветы и подарки", "Комиссии банка", "Снятие наличных",
    "Прочее", "Переводы людям", "Переводы в другие банки", "Между своими счетами",
    "Инвестиции и вклады", "Доходы и пополнения"];
  const NON_SPEND = ["Снятие наличных", "Переводы людям", "Переводы в другие банки",
    "Между своими счетами", "Инвестиции и вклады", "Доходы и пополнения"];
  const SPEND_CATS = CATS.filter(c => NON_SPEND.indexOf(c) < 0);
  const CONSUMPTION = SPEND_CATS.filter(c => c !== "Комиссии банка");

  const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
  const TIME_RE = /^\d{2}:\d{2}$/;

  // «01.02.2027» -> «2027-02-01» (для сравнения дат), «» если дата битая
  function isoDate(dmy) {
    const s = String(dmy == null ? "" : dmy);
    if (!DATE_RE.test(s)) return "";
    return s.slice(6, 10) + "-" + s.slice(3, 5) + "-" + s.slice(0, 2);
  }
  function isoDateOf(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  // ---------- разбор сумм ----------
  // Один разборщик на весь файл. Понимает «100,00 ₽», «1 234,56», «1 234 567,89»,
  // «-1 234,56», «+500,00», «100.00», «(100,00)», юникодный минус, неразрывные и
  // узкие пробелы, «руб.», кавычки. Даты вида 18.12.2027 суммами не считаются:
  // они вырезаются до разбора, иначе из «18.12.2027» получается 18.12.
  const AMT_RE = /([-+\u2212])?\s*(\(\s*)?(\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?|\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(\s*\))?/g;
  const MONEY_CLIP = /₽|руб\.?|р\.|RUB/gi;
  const DATE_CLIP = /\b\d{2}\.\d{2}\.\d{4}\b/g;

  // «1 234,56» / «1.234,56» / «1,234.56» / «100,00» -> число.
  // Десятичный разделитель — последний из встреченных, остальные считаются тысячными.
  function toNumber(raw) {
    let s = String(raw).replace(/[\s\u00a0\u202f\u2009]/g, "");
    const comma = s.lastIndexOf(","), dot = s.lastIndexOf(".");
    if (comma >= 0 && dot >= 0) {
      s = comma > dot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
    } else if (comma >= 0 || dot >= 0) {
      const sep = comma >= 0 ? "," : ".";
      const parts = s.split(sep);
      if (parts.length > 2) s = parts.join("");                                   // 1.234.567 — тысячи
      else if (parts[1].length === 3 && parts[0].length > 1) s = parts.join("");  // 1,234 — тысяча
      else s = parts.join(".");                                                   // 100,00 и 1,5
    }
    const v = parseFloat(s);
    return isFinite(v) ? v : null;
  }

  // { v, positive, negative, explicit } или null. Знак в тексте необязателен:
  // что значит сумма без знака — решает вызывающий код (в Сбере это расход).
  function moneyParts(s) {
    if (s == null) return null;
    let t = String(s).replace(/[\u2212\u2013\u2014]/g, "-");
    t = t.replace(DATE_CLIP, " ").replace(MONEY_CLIP, " ");
    AMT_RE.lastIndex = 0;
    let m;
    while ((m = AMT_RE.exec(t))) {
      // «10:30» — это время, а не сумма: пропускаем цифры вплотную к двоеточию
      const before = t.charAt(m.index - 1), after = t.charAt(m.index + m[0].length);
      if (before === ":" || after === ":") continue;
      const v = toNumber(m[3]);
      if (v == null) continue;
      const paren = !!m[2] || !!m[4];
      return {
        v: v,
        positive: m[1] === "+",
        negative: m[1] === "-" || (paren && m[1] !== "+"),
        explicit: !!(m[1] || paren),
      };
    }
    return null;
  }

  // сумма со знаком, как записана в тексте: «-100,00» -> -100, «100,00» -> 100
  function money(s) {
    const p = moneyParts(s);
    return p ? (p.negative ? -p.v : p.v) : null;
  }

  const num = money;

  // ---------- определение банка ----------
  // Банк определяется по шапке документа, а не по словам из описаний операций:
  // в выписке Т-Банка почти всегда есть «перевод на Сбербанк», и это не повод
  // считать её сберовской. Поэтому берём только текст выше первой строки-операции.
  // В JS \b считается по латинице, поэтому для кириллицы границы слова заданы явно.
  const TB_MARK = /т-?банк|тинькофф|tinkoff|tbank/;
  const SBER_MARK = /сбербанк|сбер(?![а-яё])/;
  const TB_TITLE = /справка о движении средств/;
  const SBER_TITLE = /выписка по сч[её]ту/;

  // y самой верхней строки-операции (слева дата, рядом время) или null
  function firstOpY(page) {
    const rows = new Map();
    for (const r of page.runs || []) {
      const y = Math.round(r.y * 10) / 10;
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push(r);
    }
    let cut = null;
    rows.forEach(list => {
      const sorted = list.slice().sort((a, b) => a.x - b.x);
      const first = sorted[0] ? String(sorted[0].t).trim() : "";
      if (!/^\d{2}\.\d{2}\.\d{4}/.test(first)) return;
      if (!sorted.some(r => r.x < 220 && TIME_RE.test(String(r.t).trim()))) return;
      const y = sorted[0].y;
      if (cut == null || y > cut) cut = y;
    });
    return cut;
  }

  function headerText(page) {
    const cut = firstOpY(page);
    const runs = page.runs || [];
    return (cut == null ? runs : runs.filter(r => r.y > cut + 1)).map(r => r.t).join(" ").toLowerCase();
  }

  function headerScores(text) {
    return {
      tb: (TB_TITLE.test(text) ? 3 : 0) + (TB_MARK.test(text) ? 2 : 0),
      sber: (SBER_TITLE.test(text) ? 3 : 0) + (SBER_MARK.test(text) ? 2 : 0),
    };
  }

  function detect(pages) {
    const list = pages || [];
    const head = headerText(list[0] || { runs: [] });
    let s = headerScores(head);
    // шапка первой страницы ничем не выдала банк — смотрим шапки первых трёх страниц,
    // по-прежнему без строк операций
    if (!s.tb && !s.sber) {
      for (const p of list.slice(1, 3)) {
        const x = headerScores(headerText(p));
        s = { tb: s.tb + x.tb, sber: s.sber + x.sber };
      }
    }
    if (s.tb > s.sber) return "tb";
    if (s.sber > s.tb) return "sber";
    // ничья: явный заголовок документа весит больше простых упоминаний
    if (TB_TITLE.test(head)) return "tb";
    if (SBER_TITLE.test(head)) return "sber";
    // последняя попытка: упоминания по всему документу, но только при явном перевесе,
    // иначе одно слово «Сбербанк» в описании операции снова перевернёт банк
    const all = list.slice(0, 4).map(p => (p.runs || []).map(r => r.t).join(" ")).join(" ").toLowerCase();
    const nTb = (all.match(/т-?банк|тинькофф|tinkoff|tbank/g) || []).length;
    const nSber = (all.match(/сбербанк|сбер(?![а-яё])/g) || []).length;
    if (nTb >= 2 && nTb > nSber * 2) return "tb";
    if (nSber >= 2 && nSber > nTb * 2) return "sber";
    return "unknown";
  }

  // ---------- Т-Банк ----------
  function parseTb(pages) {
    const bucket = x => (x < 120 ? 0 : x < 195 ? 1 : x < 290 ? 2 : x < 385 ? 3 : x < 495 ? 4 : 5);
    const txs = [];
    for (const page of pages) {
      const rows = new Map();
      for (const r of page.runs) {
        const y = Math.round(r.y * 10) / 10;
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push(r);
      }
      const ys = Array.from(rows.keys()).sort((a, b) => b - a);
      const lines = ys.map(y => {
        const cells = [[], [], [], [], [], []];
        rows.get(y).sort((a, b) => a.x - b.x).forEach(r => cells[bucket(r.x)].push(r.t));
        return { y, c: cells.map(v => v.join("").trim()) };
      });
      let cur = null;
      for (const { c } of lines) {
        const c0 = c[0];
        if (DATE_RE.test(c0)) {
          if (cur) txs.push(cur);
          cur = { op_date: c0, op_time: "", post_date: c[1], post_time: "", amount: c[2], amount_rub: c[3], desc: c[4], card: c[5] };
        } else if (cur) {
          if (TIME_RE.test(c0) && !cur.op_time) cur.op_time = c0;
          if (TIME_RE.test(c[1]) && !cur.post_time) cur.post_time = c[1];
          if (c[4]) cur.desc = (cur.desc + " " + c[4]).trim();
          if (c[2] && !cur.amount) cur.amount = c[2];
          if (c[3] && !cur.amount_rub) cur.amount_rub = c[3];
          if (c[5] && !cur.card) cur.card = c[5];
        }
      }
      if (cur) txs.push(cur);
    }
    return txs.map(t => {
      const a = num(t.amount_rub) != null ? num(t.amount_rub) : num(t.amount);
      return { op_date: t.op_date, op_time: t.op_time, amount: a, desc: t.desc, currency: t.amount_rub ? "rub" : "orig" };
    }).filter(t => t.amount != null && DATE_RE.test(t.op_date));
  }

  // ---------- Сбер ----------
  function parseSber(pages) {
    // Блок «Сведения о сертификате электронной подписи» идёт после таблицы операций.
    // Его строки (номер сертификата, «действителен с … по …», хеш) операциями не являются,
    // а даты оттуда не должны попадать ни в операции, ни в период выписки.
    const SIG = /сведения о сертификате|сертификат[а-я]* (?:электронной )?подпис|владелец сертификата|документ подписан|проверит[а-я]* подпис|электронн[а-я]* подпис|действител[а-я]* с/i;
    const ops = [];

    // фрагмент целиком является денежной суммой (может быть со знаком и «₽»)
    function runMoney(r) {
      const t = String(r.t == null ? "" : r.t).trim();
      if (!t) return null;
      const p = moneyParts(t);
      if (!p || p.v < 0.01) return null;
      const rest = t.replace(DATE_CLIP, " ")
        .replace(MONEY_CLIP, " ")
        .replace(/[+\-\u2212(),.«»"'`\d\s\u00a0\u202f]/g, "")
        .trim();
      if (rest) return null;                       // в фрагменте есть ещё текст — это не сумма
      // в Сбере сумма без знака — расход; «+» — поступление
      return p.positive ? p.v : -p.v;
    }

    function amountFrom(line) {
      // Сумма операции стоит левее остатка по счёту, поэтому смотрим два последних фрагмента
      // строки и берём самый левый денежный: остаток (если он есть) правее.
      const pool = line.slice(-2);
      for (const r of pool) {
        const v = runMoney(r);
        if (v != null) return v;
      }
      // если фрагмент оказался склеенным («100,00 ₽ -5 000,00»), разбираем текст целиком,
      // но берём самый левый денежный фрагмент — это сумма операции, а не остаток
      const text = pool.map(r => r.t).join(" ");
      const p = moneyParts(text);
      if (!p || p.v < 0.01) return null;
      return (p.positive ? 1 : -1) * p.v;
    }

    for (const page of pages) {
      const items = page.runs.filter(r => r.t.indexOf("Продолжение на следующей странице") < 0)
        .slice().sort((a, b) => b.y - a.y);
      const lines = [];
      let cur = [], cy = null;
      for (const r of items) {
        if (cy === null || Math.abs(r.y - cy) <= 3) {
          cur.push(r); if (cy === null) cy = r.y;
        } else {
          lines.push(cur.slice().sort((a, b) => a.x - b.x)); cur = [r]; cy = r.y;
        }
      }
      if (cur.length) lines.push(cur.slice().sort((a, b) => a.x - b.x));

      const pick = (line, lo, hi) => line.filter(r => r.x >= lo && r.x < hi).map(r => r.t).join(" ").trim();
      let op = null;
      let inSig = false;                     // внутри блока сертификата ЭП — это не операции
      for (const line of lines) {
        const lineText = line.map(r => r.t).join(" ");
        const d = pick(line, 40, 90), t = pick(line, 90, 140), cat = pick(line, 140, 455);
        const isOp = DATE_RE.test(d) && TIME_RE.test(t);
        if (isOp) {
          // снова пошла таблица операций: блок ЭП закончился
          inSig = false;
          const amount = amountFrom(line);
          if (amount == null) continue;
          op = { op_date: d, op_time: t, category_raw: cat, amount: Math.round(amount * 100) / 100, desc: "" };
          ops.push(op);
          continue;
        }
        if (SIG.test(lineText)) { inSig = true; continue; }
        if (inSig) continue;                 // номер сертификата, «с … по …», хеш — не операции
        // итоги и колонтитулы после таблицы не дописываем в описание последней операции
        if (/^\s*(итого|всего|остаток|страница)(?=\s|$|:)/i.test(lineText)) { op = null; continue; }
        if (op) {
          const desc = pick(line, 140, 620);
          if (desc) op.desc = (op.desc + " " + desc).trim();
        }
      }
    }
    // защита от мусорных дат: сертификат ЭП, опечатки, «2118» год и будущие периоды
    const futureIso = isoDateOf(new Date(Date.now() + 3 * 86400000));
    return ops.filter(o => {
      const iso = isoDate(o.op_date);
      if (!iso || iso < "2000-01-01") return false;
      // в выписке не может быть операций из будущего — это реквизиты сертификата
      if (iso > futureIso) return false;
      return true;
    }).map(o => {
      let d = o.desc.replace(/\s+/g, " ").trim();
      d = d.replace(/\s*В сумму операции включена комиссия [\d,\s]+руб\.?/g, "").trim();
      // хвост электронной подписи: хеш, срок действия сертификата, дата подписания
      d = d.replace(/\s*[0-9A-F]{24,}\s*/g, " ");
      d = d.replace(/\s+с\s+\d{2}\.\d{2}\.\d{4}\s+по\s+\d{2}\.\d{2}\.\d{4}.*$/i, "");
      d = d.replace(/\s+\d{2}\.\d{2}\.\d{4}\s*$/, "");
      d = d.replace(/\s+/g, " ").trim();
      return { op_date: o.op_date, op_time: o.op_time, amount: o.amount, desc: d, category_raw: o.category_raw };
    });
  }

  // ---------- сборка FIN ----------
  function toFin(rows, bank) {
    const C = g.CLASSIFY;
    const tx = [];
    for (const r of rows) {
      const info = bank === "sber" ? C.classifySber(r) : C.classifyTb(r);
      const ci = CATS.indexOf(info.c);
      const iso = r.op_date.slice(6, 10) + "-" + r.op_date.slice(3, 5) + "-" + r.op_date.slice(0, 2);
      const [hh, mm] = (r.op_time || "0:0").split(":").map(Number);
      tx.push([iso, hh || 0, mm || 0, Math.round(r.amount * 100) / 100, info.b, ci < 0 ? CATS.indexOf("Прочее") : ci, info.k, info.desc, bank === "sber" ? 1 : 0]);
    }
    tx.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : (a[1] * 60 + a[2]) < (b[1] * 60 + b[2]) ? 1 : -1));

    const years = {};
    for (const t of tx) {
      const y = t[0].slice(0, 4);
      const cat = CATS[t[5]], kind = t[6], amt = t[3];
      if (!years[y]) years[y] = { spend: 0, cnt: 0, income: 0, invest: 0, p2p: 0, cash: 0 };
      const isSpend = amt < 0 && (kind === "purchase" || kind === "fee");
      if (isSpend) { years[y].spend += -amt; years[y].cnt++; }
      if (amt > 0) years[y].income += amt;
    }
    Object.keys(years).forEach(y => { years[y].spend = Math.round(years[y].spend * 100) / 100; years[y].income = Math.round(years[y].income * 100) / 100; });

    const srcId = bank === "sber" ? "sber" : "tb";
    return rebuild(tx, [{ id: srcId, name: bank === "sber" ? "Сбер" : "Т-Банк", card: "" }]);
  }

  // Пересборка meta/years по готовому массиву операций (для объединения двух банков).
  // Период считается по самим операциям, а не по шапке документа: в шапке выписки
  // Сбера бывают даты сертификата ЭП, и они не должны растягивать период.
  function rebuild(tx, sources) {
    tx.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : (a[1] * 60 + a[2]) < (b[1] * 60 + b[2]) ? 1 : -1));
    const years = {};
    for (const t of tx) {
      const y = t[0].slice(0, 4), kind = t[6], amt = t[3];
      if (!years[y]) years[y] = { spend: 0, cnt: 0, income: 0, invest: 0, p2p: 0, cash: 0 };
      if (amt < 0 && (kind === "purchase" || kind === "fee")) { years[y].spend += -amt; years[y].cnt++; }
      if (amt > 0) years[y].income += amt;
    }
    Object.keys(years).forEach(y => {
      years[y].spend = Math.round(years[y].spend * 100) / 100;
      years[y].income = Math.round(years[y].income * 100) / 100;
    });
    const months = Array.from(new Set(tx.map(t => t[0].slice(0, 7)))).sort();
    const from = months.length ? months[0] + "-01" : "";
    let to = "";
    for (const t of tx) if (t[0] > to) to = t[0];
    const srcs = (sources || []).map(s => Object.assign({}, s, { count: tx.filter(t => t[8] === (s.id === "sber" ? 1 : 0)).length }));
    // активный период: последние 10 месяцев (как в демо), но не раньше начала данных
    const actIdx = Math.max(0, months.length - 10);
    const active = months.length ? [months[actIdx] + "-01", to] : ["", ""];
    return {
      meta: {
        categories: CATS, spend_cats: SPEND_CATS, consumption: CONSUMPTION,
        months_all: months, period: [from, to], active: active, sources: srcs,
        tx_count: tx.length, balance: null, imported: true, demo: false,
      },
      tx, years,
    };
  }

  // ---------- период, проверки и объединение наборов ----------
  function periodOf(fin) {
    const p = fin && fin.meta && fin.meta.period;
    if (!p || !p[0] || !p[1]) return null;
    return [p[0], p[1]];
  }

  function periodsOverlap(a, b) {
    if (!a || !b) return false;
    return a[0] <= b[1] && b[0] <= a[1];
  }

  // Понятная проверка периода вместо исключения из недр пересчёта: движок считает
  // дни и месяцы как разницу дат, и на перевёрнутом периоде выдаёт мусор или падает.
  function checkPeriod(from, to) {
    if (!from || !to) {
      return { ok: false, message: "Не выбран период: укажите дату начала и дату окончания." };
    }
    if (from > to) {
      return {
        ok: false,
        message: "Дата начала периода (" + from + ") позже даты окончания (" + to + "). Проставьте даты в правильном порядке.",
      };
    }
    return { ok: true, from: from, to: to };
  }

  // Быстрая проверка готового набора: её результат можно показать пользователю,
  // и по нему решить, заменять ли текущие данные (атомарность импорта).
  function finProblems(fin) {
    const out = [];
    if (!fin || !fin.meta || !Array.isArray(fin.tx)) return ["в файле нет операций"];
    const meta = fin.meta;
    const cats = meta.categories || [];
    if (!cats.length) out.push("не найден список категорий");
    const period = periodOf(fin);
    if (!period) out.push("не удалось определить период выписки");
    else if (period[0] > period[1]) out.push("дата начала периода позже даты окончания");
    let bad = 0;
    for (const t of fin.tx) {
      if (!Array.isArray(t) || t.length < 9) { bad++; continue; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t[0])) { bad++; continue; }
      if (!isFinite(t[3]) || Math.abs(t[3]) < 0.01) { bad++; continue; }
      if (!(t[5] >= 0 && t[5] < cats.length)) { bad++; continue; }
      if (period && (t[0] < period[0] || t[0] > period[1])) bad++;
    }
    if (bad) out.push("операций с ошибками: " + bad);
    return out;
  }

  // Ключ операции для поиска дублей: дата + время + сумма + вид + описание.
  function txKey(t) {
    const desc = String(t[7] == null ? "" : t[7]).toLowerCase()
      .replace(/ё/g, "е").replace(/[^0-9a-zа-я]+/g, " ").trim();
    return t[0] + "|" + t[1] + ":" + t[2] + "|" + (Math.round(t[3] * 100) / 100).toFixed(2) + "|" + t[6] + "|" + desc;
  }

  // Объединение без дублей. Внутри одного файла одинаковые операции сохраняются
  // (две честные покупки в одну минуту), а повторы между файлами отбрасываются.
  function mergeTx(base, add) {
    const out = (base || []).slice();
    const have = {};
    out.forEach(t => { const k = txKey(t); have[k] = (have[k] || 0) + 1; });
    const seen = {};
    (add || []).forEach(t => {
      const k = txKey(t);
      const n = seen[k] || 0;
      seen[k] = n + 1;
      if (n < (have[k] || 0)) return;      // такой дубль уже есть в текущих данных
      out.push(t);
    });
    return out;
  }

  // mode: "replace" — новые данные полностью вытесняют старые (в т.ч. демо),
  //       "merge"   — объединить два набора без дублей.
  function mergeFin(prev, next, mode) {
    if (mode !== "merge" || !prev) return next;
    const tx = mergeTx(prev.tx, next.tx);
    const sources = [];
    ((prev.meta && prev.meta.sources) || []).forEach(s => sources.push(Object.assign({}, s)));
    ((next.meta && next.meta.sources) || []).forEach(s => {
      if (!sources.filter(x => x.id === s.id).length) sources.push(Object.assign({}, s));
    });
    return rebuild(tx, sources);
  }

  // Демо-набор узнаётся по пометке meta.demo и по выдуманным операциям «… MOCK CITY»:
  // его нельзя подмешивать к настоящей выписке.
  function isDemoDataset(fin) {
    const meta = fin && fin.meta;
    if (!meta || !Array.isArray(fin.tx) || !fin.tx.length) return false;
    if (meta.demo === true) return true;
    let mock = 0;
    for (const t of fin.tx) if (/MOCK CITY/i.test(String(t[7] || ""))) mock++;
    return mock >= fin.tx.length * 0.9;
  }

  // Предупреждение для второго файла: пересекаются ли периоды и сколько операций совпадает.
  // Возвращает готовый текст, чтобы экран импорта мог спросить «заменить или объединить».
  function overlapNotice(prev, next) {
    const a = periodOf(prev), b = periodOf(next);
    const overlap = !!(a && b && periodsOverlap(a, b));
    let dup = 0;
    if (prev && next) {
      const have = {}, seen = {};
      for (const t of prev.tx) { const k = txKey(t); have[k] = (have[k] || 0) + 1; }
      for (const t of next.tx) {
        const k = txKey(t), n = seen[k] || 0;
        seen[k] = n + 1;
        if (n < (have[k] || 0)) dup++;
      }
    }
    const dm = (iso) => iso.slice(8, 10) + "." + iso.slice(5, 7) + "." + iso.slice(0, 4);
    let message = "";
    if (overlap) {
      message = "Периоды выписок пересекаются: " + dm(a[0]) + "–" + dm(a[1]) + " и " + dm(b[0]) + "–" + dm(b[1]) + ".";
      if (dup) message += " Совпадающих операций: " + dup + ".";
      message += " Заменить текущие данные или объединить без дублей?";
    } else if (dup) {
      message = "Нашлись те же операции, что уже загружены (" + dup + "). Заменить текущие данные или объединить без дублей?";
    }
    return { overlap, duplicates: dup, message };
  }

  async function importFile(arrayBuffer, onStep) {
    const step = onStep || (() => { });
    step("читаю PDF…");
    let pages;
    try {
      pages = await g.PDFREAD.read(arrayBuffer);
    } catch (e) {
      throw new Error("Не удалось прочитать PDF: " + ((e && e.message) || e) + ". Файл не изменён, прежние данные на месте.");
    }
    step("определяю банк…");
    const bank = detect(pages);
    if (bank === "unknown") {
      throw new Error("Это выписка другого банка. Сейчас поддерживаются только Т-Банк и Сбер. Файл не изменён, прежние данные на месте.");
    }
    step(bank === "sber" ? "разбираю выписку Сбера…" : "разбираю выписку Т-Банка…");
    const rows = bank === "sber" ? parseSber(pages) : parseTb(pages);
    if (!rows.length) {
      throw new Error("Файл прочитан, но ни одной операции не нашёл. Похоже, это не та выписка: сейчас работают только Т-Банк и Сбер. Прежние данные на месте.");
    }
    step("раскладываю по категориям…");
    const fin = toFin(rows, bank);
    // сначала проверяем результат целиком — и только потом отдаём его наружу,
    // чтобы вызывающий код мог заменить данные одной операцией
    const problems = finProblems(fin);
    if (problems.length) {
      throw new Error("В выписке что-то не так: " + problems.slice(0, 3).join("; ") + ". Файл не изменён, прежние данные на месте.");
    }
    return { bank, pages: pages.length, rows: rows.length, fin };
  }

  g.IMPORT = {
    importFile, detect, parseTb, parseSber, toFin, rebuild, CATS,
    money, moneyParts, toNumber, isoDate,
    checkPeriod, periodOf, periodsOverlap, overlapNotice, finProblems,
    txKey, mergeTx, mergeFin, isDemoDataset,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = g.IMPORT;
})(typeof globalThis !== "undefined" ? globalThis : this);
