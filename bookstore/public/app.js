(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const egp = (n) => `${n.toLocaleString('ar-EG')} ج.م`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  let catalog = null;
  let cart = store.get('cart', []);
  let promoCode = '';
  let quote = null;

  // ---------- rendering helpers ----------
  const COUNT = { 1: 'كتاب واحد', 2: 'كتابان', 3: 'ثلاثة كتب', 4: 'أربعة كتب', 5: 'خمسة كتب', 6: 'ستة كتب', 7: 'سبعة كتب', 8: 'ثمانية كتب', 9: 'تسعة كتب', 10: 'عشرة كتب' };
  const PARTS_N = { 1: 'جزء واحد', 2: 'جزءان', 3: 'ثلاثة أجزاء', 4: 'أربعة أجزاء', 5: 'خمسة أجزاء', 6: 'ستة أجزاء', 7: 'سبعة أجزاء' };
  const isSoon = (b) => b && b.status === 'soon';
  // "≈ $9" under an EGP price, from the server's daily exchange rate (hidden if unavailable).
  const usdAmount = (egpValue) => {
    const v = egpValue / catalog.usd.egpPerUsd;
    return v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
  };
  const usdTag = (egpValue) => (catalog?.usd && egpValue > 0 ? `<small class="usd"><bdi dir="ltr">≈ $${usdAmount(egpValue)}</bdi></small>` : '');
  const partLabel = (b) => b.part || '';
  const coverHtml = (b, lazy = true) =>
    `<div class="cover"><img src="${esc(b.cover || '')}" alt="غلاف ${esc(b.title)}"${lazy ? ' loading="lazy"' : ''}></div>`;
  // Quranic text between ﴿ ﴾ is set in the Quran typeface.
  const rich = (t) => esc(t).replace(/﴿[^﴾]*﴾/g, (m) => `<span class="q">${m}</span>`);

  const product = (id) =>
    catalog.books.find((b) => b.id === id) || catalog.bundles.find((b) => b.id === id);
  // Cart keys: "book1" is the PDF, "book1:print" the printed copy (free shipping in Egypt).
  const parseKey = (key) => { const [id, f] = String(key).split(':'); return { id, print: f === 'print' }; };
  const printOn = (p) => !!(catalog.printEnabled && p && p.printPrice > 0 && !p.printSoldOut);
  // Printed copy on sale but none left in Bosta's warehouse right now.
  const printOut = (p) => !!(catalog.printEnabled && p && p.printPrice > 0 && p.printSoldOut);
  const soldOutOpt = () => `<div class="fmt-opt sold-out" aria-disabled="true"><b>نسخة مطبوعة</b><span class="fmt-price">نفدت مؤقتًا</span><small>متاحة قريبًا</small></div>`;
  const itemOf = (key) => {
    const { id, print } = parseKey(key);
    const p = product(id);
    return p && { p, print, price: print ? p.printPrice : p.price, label: print ? 'نسخة مطبوعة' : 'نسخة PDF' };
  };

  // ---------- page ----------
  function renderHero() {
    const available = catalog.books.filter((b) => !isSoon(b));
    $('#availableChip').textContent = COUNT[available.length] ? `${COUNT[available.length]} متاحة الآن` : 'متاح الآن';
    // Fan of covers: the first part of each series, then the next parts, three in all.
    const firsts = (catalog.series || []).map((s) => available.find((b) => b.series === s.id)).filter(Boolean);
    const fan = [...new Set([...firsts, ...available])].slice(0, 3);
    $('#fan').innerHTML = fan.map((b) => coverHtml(b, false)).join('');
    if (catalog.books.some(printOn)) {
      $('#formatNote').textContent = 'نسخة PDF تُحمَّل فورًا من أي مكان، أو نسخة مطبوعة تصلك مع بوسطة داخل مصر';
      $('#shipBadge').hidden = false;
    }
    const series = catalog.series || [];
    if (series.length > 1) {
      $('#heroTitle').innerHTML = series.map((s, i) => `<span class="${i ? 'h1-small' : ''}">${esc(s.title)}</span>`).join('');
      $('#heroLead').textContent = `${series.map((s) => `${s.title} في ${PARTS_N[catalog.books.filter((b) => b.series === s.id).length] || ''}`).join('، و')}. اختر كتابًا لتقرأ نبذة عنه، أو احصل على مجموعة بسعر خاص.`;
    }
    $('#heroBundle').hidden = !catalog.bundles.length;
  }

  // Part label on the right, page count in small grey on the far left of the same line.
  const DL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';
  const dlCount = (b) => (b.downloadCount ? `<p class="dlc">${DL_ICON}${b.downloadCount.toLocaleString('ar-EG')} تحميل</p>` : '');
  const partUrl = (b) => `/part-${catalog.books.indexOf(b) + 1}`;
  const cardTop = (b) => `<div class="card-top"><span class="chip">${partLabel(b)}</span>${b.pages ? `<span class="pages">${b.pages.toLocaleString('ar-EG')} صفحة</span>` : ''}</div>`;

  // Books grouped by series (title + grid); each card sits in a wrapper so the download count goes underneath.
  function renderBooks() {
    const groups = (catalog.series || []).length
      ? catalog.series.map((s) => ({ s, books: catalog.books.filter((b) => b.series === s.id) })).filter((g) => g.books.length)
      : [{ s: null, books: catalog.books }];
    $('#booksGrid').innerHTML = groups.map(({ s, books }) => `
      ${s ? `<div class="series-head"><h3>${esc(s.title)}</h3><span>${PARTS_N[books.length] || ''}</span></div>` : ''}
      <div class="grid">${books.map(card).join('')}</div>`).join('');
  }
  function card(b) {
    return `<div class="card-wrap">${isSoon(b)
      ? `<div class="card soon">${coverHtml(b)}${cardTop(b)}
          <h3>${esc(b.title)}</h3><p class="sub">${esc(b.subtitle)}</p>
          <div class="row"><span class="soon-tag">قريبًا</span></div></div>`
      : `<button class="card" data-book="${esc(b.id)}" type="button">${coverHtml(b)}
          ${cardTop(b)}
          <h3>${esc(b.title)}</h3><p class="sub">${esc(b.subtitle)}</p>
          <div class="prices">
            <span class="price">${egp(b.price)}<small class="fmt">PDF</small>${usdTag(b.price)}</span>
            ${printOn(b) ? `<span class="price">${egp(b.printPrice)}<small class="fmt">مطبوع</small>${usdTag(b.printPrice)}</span>` : ''}
          </div>
          <span class="hint more">تفاصيل الكتاب ←</span></button>`}${isSoon(b) ? '' : dlCount(b)}</div>`;
  }

  // The bundles, side by side: "المجموعة ١ · إسراءيل", "المجموعة ٢ · …", "المجموعة ٣ · المكتبة الكاملة".
  function renderBundle() {
    if (!catalog.bundles.length) { $('#bundle').hidden = true; return; }
    const biggest = Math.max(...catalog.bundles.map((x) => x.bookIds.length));
    $('#bundleCards').innerHTML = catalog.bundles.map((bundle) => {
      const books = bundle.bookIds.map(product).filter(Boolean);
      const full = books.reduce((t, b) => t + b.price, 0);
      const save = full - bundle.price;
      const fullPrint = books.reduce((t, b) => t + (b.printPrice || 0), 0);
      const best = catalog.bundles.length > 1 && bundle.bookIds.length === biggest;
      return `<article class="bundle-card${best ? ' best' : ''}">
        ${best ? '<span class="best-tag">الأوفر</span>' : ''}
        <div class="stack">${books.slice(0, 4).map((b) => `<img src="${esc(b.cover)}" alt="" loading="lazy">`).join('')}</div>
        <span class="chip">${esc(bundle.name || '')}</span>
        <h3>${esc(bundle.label || bundle.title)}</h3>
        <p class="sub">${esc(bundle.subtitle)}</p>
        <div class="b-price">
          <span class="big">${egp(bundle.price)}</span>
          ${save > 0 ? `<span class="strike">${egp(full)}</span>` : ''}
          <small class="fmt">PDF</small>${usdTag(bundle.price)}
        </div>
        ${save > 0 ? `<span class="save">وفّر ${egp(save)}</span>` : ''}
        <div class="bundle-buy">
          <button class="btn dark" type="button" data-add="${esc(bundle.id)}">أضف PDF للسلة</button>
          ${printOn(bundle) ? `<button class="btn" type="button" data-add="${esc(bundle.id)}:print">مطبوعة · ${egp(bundle.printPrice)}${fullPrint > bundle.printPrice ? ` <s>${egp(fullPrint)}</s>` : ''}</button>`
            : printOut(bundle) ? '<span class="hint">النسخة المطبوعة نفدت مؤقتًا</span>' : ''}
        </div>
      </article>`;
    }).join('');
  }

  // Two choices side by side: the PDF and (if on sale) the printed copy.
  function formatChoice(b) {
    const opt = (key, name, price, note) => `<button class="fmt-opt${cart.includes(key) ? ' in-cart' : ''}" type="button" data-add="${esc(key)}">
        <b>${name}</b><span class="fmt-price">${egp(price)}${usdTag(price)}</span><small>${cart.includes(key) ? 'في السلة ✓' : note}</small></button>`;
    return `<div class="formats">${opt(b.id, 'نسخة PDF', b.price, 'تحميل فوري بعد الدفع')}${printOn(b) ? opt(`${b.id}:print`, 'نسخة مطبوعة', b.printPrice, 'شحن مجاني لكل محافظات مصر · داخل مصر فقط') : printOut(b) ? soldOutOpt() : ''}</div>`;
  }

  function openBook(id) {
    const b = catalog.books.find((x) => x.id === id);
    if (!b || isSoon(b)) return; // nothing to show or buy yet
    $('#bookDetail').innerHTML = `
      ${coverHtml(b, false)}
      <div>
        <span class="chip">${partLabel(b)}</span>
        <h2>${esc(b.title)}</h2>
        <p class="subtitle">${esc(b.subtitle)}</p>
        <p class="meta">${b.pages ? `${b.pages.toLocaleString('ar-EG')} صفحة · ` : ''}${printOn(b) ? 'PDF أو نسخة مطبوعة' : 'نسخة PDF'}</p>
        <p>${rich(b.teaser)}</p>
        ${b.quote ? `<div class="callout">«${esc(b.quote)}»</div>` : ''}
        ${b.highlights?.length ? `<strong class="h">ماذا ستجد في الكتاب؟</strong><ul>${b.highlights.map((h) => `<li>${rich(h)}</li>`).join('')}</ul>` : ''}
        ${formatChoice(b)}
        <a class="sample-link" href="${partUrl(b)}">تصفّح عينة من الكتاب وصفحته الكاملة ←</a>
      </div>`;
    $('#bookDialog').showModal();
  }

  function renderLibrary() {
    const orders = store.get('myOrders', []);
    if (!orders.length) return;
    const el = $('#myLibrary');
    el.hidden = false;
    el.innerHTML = `لديك ${orders.length === 1 ? 'طلب سابق' : `${orders.length.toLocaleString('ar-EG')} طلبات سابقة`} على هذا الجهاز: ` +
      orders.map((o, i) => `<a href="${esc(o.link)}">الطلب ${(i + 1).toLocaleString('ar-EG')}</a>`).join(' · ');
  }

  // ---------- cart ----------
  function addToCart(key) {
    const it = itemOf(key);
    if (!it || isSoon(it.p) || (it.print && !printOn(it.p))) return;
    const sameFormat = (k) => parseKey(k).print === it.print;
    const booksOf = (p) => p.bookIds || [p.id];
    const isBundle = (p) => catalog.bundles.includes(p);
    // a bundle in the cart (same format) that already holds everything in this item
    const coveredBy = cart.find((k) => {
      const o = itemOf(k);
      return o && k !== key && sameFormat(k) && isBundle(o.p) && booksOf(it.p).every((id) => o.p.bookIds.includes(id));
    });
    if (isBundle(it.p) && !coveredBy) {
      // a bundle replaces the single books and smaller bundles it contains, in the same format
      cart = cart.filter((k) => { const o = itemOf(k); return !(o && sameFormat(k) && booksOf(o.p).every((id) => it.p.bookIds.includes(id))); });
    } else if (coveredBy) {
      if ($('#bookDialog').open) $('#bookDialog').close();
      openDrawer();
      return; // already covered by the bundle
    }
    if (!cart.includes(key)) cart.push(key);
    saveCart();
    if ($('#bookDialog').open) $('#bookDialog').close();
    openDrawer();
  }

  function removeFromCart(id) {
    cart = cart.filter((x) => x !== id);
    saveCart();
  }

  function saveCart() {
    store.set('cart', cart);
    $('#cartCount').textContent = cart.length.toLocaleString('ar-EG');
    refreshQuote();
  }

  async function refreshQuote() {
    const lines = $('#cartLines');
    if (!cart.length) {
      $('#usdNote').hidden = true;
      quote = null;
      lines.innerHTML = '<p class="empty">السلة فارغة</p>';
      $('#totals').innerHTML = '';
      $('#payBtn').disabled = true;
      toggleShipping(false);
      return;
    }
    lines.innerHTML = cart.map((key) => {
      const it = itemOf(key);
      return `<div class="cart-line"><div><strong>${esc(it.p.title)}</strong><br>
                <span class="fmt-tag${it.print ? ' print' : ''}">${it.label}</span> <span class="hint">${egp(it.price)}</span></div>
              <button type="button" data-remove="${esc(key)}">إزالة</button></div>`;
    }).join('');

    const res = await fetch('/api/quote', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: cart, promoCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (promoCode) { // drop invalid promo, keep cart
        setMsg('#promoMsg', data.error, 'err');
        promoCode = '';
        return refreshQuote();
      }
      setMsg('#checkoutMsg', data.error, 'err');
      return;
    }
    quote = data;
    toggleShipping(data.needsShipping);
    $('#totals').innerHTML = `
      <dt>المجموع</dt><dd>${egp(data.subtotal)}</dd>
      ${data.discount ? `<dt class="disc">خصم (${esc(data.promoCode)})</dt><dd class="disc">− ${egp(data.discount)}</dd>` : ''}
      <dt class="grand">الإجمالي</dt><dd class="grand">${data.total === 0 ? 'مجانًا' : egp(data.total)}${usdTag(data.total)}</dd>`;
    const note = $('#usdNote');
    note.hidden = !(catalog.usd && data.total > 0);
    if (!note.hidden) {
      const a = catalog.usd.attribution;
      note.innerHTML = `السعر بالدولار تقريبي حسب سعر الصرف اليوم. الدفع يتم بالجنيه المصري، وبنكك يحوّله لعملتك تلقائيًا.${a ? ` <a href="${esc(a.href)}" target="_blank" rel="noopener">${esc(a.text)}</a>` : ''}`;
    }
    $('#payBtn').disabled = false;
    $('#payBtn').textContent = data.total === 0 ? 'احصل على الكتب مجانًا' : `ادفع ${egp(data.total)}`;
  }

  // ---------- shipping address (only when printed copies are in the cart) ----------
  let citiesLoaded = false;
  let zones = [];
  const fillSelect = (sel, items, placeholder) => {
    $(sel).innerHTML = `<option value="">${placeholder}</option>` + items.map((x) => `<option value="${esc(x.id)}">${esc(x.nameAr)}</option>`).join('');
  };
  async function toggleShipping(on) {
    $('#shipFields').hidden = !on;
    ['#shipCity', '#shipZone', '#shipLine'].forEach((s) => { $(s).required = !!on; });
    $('#shipDistrict').required = !!on && !$('#shipDistrictWrap').hidden;
    if (on && !citiesLoaded) {
      citiesLoaded = true;
      try { fillSelect('#shipCity', await (await fetch('/api/shipping/cities')).json(), 'اختر المحافظة'); } catch { citiesLoaded = false; }
    }
  }
  $('#shipCity').addEventListener('change', async () => {
    zones = [];
    fillSelect('#shipZone', [], 'اختر المنطقة');
    $('#shipZone').disabled = true;
    $('#shipDistrictWrap').hidden = true;
    if (!$('#shipCity').value) return;
    zones = await (await fetch(`/api/shipping/cities/${encodeURIComponent($('#shipCity').value)}/zones`)).json();
    fillSelect('#shipZone', zones, 'اختر المنطقة');
    $('#shipZone').disabled = false;
  });
  $('#shipZone').addEventListener('change', () => {
    const z = zones.find((x) => x.id === $('#shipZone').value);
    const many = !!z && z.districts.length > 1;
    $('#shipDistrictWrap').hidden = !many;
    $('#shipDistrict').required = many;
    fillSelect('#shipDistrict', many ? z.districts : [], 'اختر الحي');
  });
  const shippingAddress = () => {
    const z = zones.find((x) => x.id === $('#shipZone').value);
    return {
      cityId: $('#shipCity').value, zoneId: $('#shipZone').value,
      districtId: $('#shipDistrict').value || (z && z.districts.length === 1 ? z.districts[0].id : ''),
      firstLine: $('#shipLine').value, buildingNumber: $('#shipBuilding').value, floor: $('#shipFloor').value,
      apartment: $('#shipApartment').value, secondLine: $('#shipLandmark').value,
    };
  };

  function setMsg(sel, text, kind) {
    const el = $(sel);
    delete el.dataset.kind;
    el.textContent = text || '';
    el.className = `msg ${kind || ''}`;
  }

  function openDrawer() {
    $('#drawer').classList.add('open');
    $('#drawer').setAttribute('aria-hidden', 'false');
    $('#scrim').classList.add('show');
  }
  function closeDrawer() {
    $('#drawer').classList.remove('open');
    $('#drawer').setAttribute('aria-hidden', 'true');
    $('#scrim').classList.remove('show');
  }

  // ---------- events ----------
  document.addEventListener('click', (e) => {
    const add = e.target.closest('[data-add]');
    if (add) return addToCart(add.dataset.add);
    const rm = e.target.closest('[data-remove]');
    if (rm) return removeFromCart(rm.dataset.remove);
    const card = e.target.closest('[data-book]');
    if (card) return openBook(card.dataset.book);
    if (e.target.closest('[data-close]')) $('#bookDialog').close();
  });
  $('#bookDialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  $('#cartBtn').addEventListener('click', openDrawer);
  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

  $('#promoForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    promoCode = $('#promoInput').value.trim();
    setMsg('#promoMsg', '');
    await refreshQuote();
    if (promoCode && quote?.discount) setMsg('#promoMsg', `تم تطبيق الكود — وفّرت ${egp(quote.discount)}`, 'ok');
  });

  // Typing the email twice catches typos before payment.
  const sameEmail = () => {
    const a = $('#email').value.trim().toLowerCase();
    const b = $('#emailConfirm').value.trim().toLowerCase();
    return !b || a === b;
  };
  ['#email', '#emailConfirm'].forEach((sel) => $(sel).addEventListener('input', () => {
    $('#emailConfirm').setCustomValidity(sameEmail() ? '' : 'البريد الإلكتروني غير متطابق');
    if (sameEmail() && $('#checkoutMsg').dataset.kind === 'email') setMsg('#checkoutMsg', '');
  }));

  $('#checkoutForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!sameEmail() || !$('#emailConfirm').value.trim()) {
      setMsg('#checkoutMsg', 'البريد الإلكتروني غير متطابق في الخانتين، راجعه من فضلك', 'err');
      $('#checkoutMsg').dataset.kind = 'email';
      $('#emailConfirm').focus();
      return;
    }
    const btn = $('#payBtn');
    btn.disabled = true;
    setMsg('#checkoutMsg', 'جارٍ تحويلك لبوابة الدفع…');
    const f = new FormData(e.target);
    try {
      const res = await fetch('/api/checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: cart, promoCode,
          customer: { name: f.get('name'), email: f.get('email'), emailConfirm: f.get('emailConfirm'), phone: f.get('phone') },
          shipping: quote && quote.needsShipping ? shippingAddress() : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'حدث خطأ');
      // Remember the order link on this device so the buyer can come back to download.
      store.set('myOrders', [...store.get('myOrders', []), { id: data.orderId, link: data.orderLink }]);
      cart = [];
      store.set('cart', cart);
      location.href = data.redirect;
    } catch (err) {
      setMsg('#checkoutMsg', err.message, 'err');
      btn.disabled = false;
    }
  });

  // ---------- boot ----------
  $('#year').textContent = new Date().getFullYear();
  fetch('/api/catalog').then((r) => r.json()).then((c) => {
    catalog = c;
    if (c.emailEnabled) $('.field-note').textContent = 'سنرسل لك رابط التحميل على هذا البريد، فاكتبه بدقة. وهو يُطبع أيضًا على نسختك من الكتاب.';
    cart = cart.filter((k) => { const it = itemOf(k); return it && !isSoon(it.p) && (!it.print || printOn(it.p)); });
    renderHero();
    renderBooks();
    renderBundle();
    renderLibrary();
    saveCart();
    // Links from a part's page: /?add=book1 puts it in the cart, /?cart=1 opens the cart.
    const q = new URLSearchParams(location.search);
    if (q.get('add')) addToCart(q.get('add'));
    else if (q.get('cart')) openDrawer();
    if (q.get('add') || q.get('cart')) history.replaceState(null, '', '/');
    if (new URLSearchParams(location.search).get('payment') === 'unknown') {
      const el = $('#myLibrary');
      el.hidden = false;
      el.textContent = 'لم نتمكن من العثور على الطلب. إذا تم خصم المبلغ تواصل معنا عبر واتساب أو البريد في أسفل الصفحة.';
    }
  });
})();
