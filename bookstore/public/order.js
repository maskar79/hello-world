(() => {
  const $ = (s) => document.querySelector(s);
  const egp = (n) => `${n.toLocaleString('ar-EG')} ج.م`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  const t = params.get('t');
  let tries = 0;

  const STATUS = {
    pending: 'في انتظار تأكيد الدفع من البوابة… ستتفعّل أزرار التحميل تلقائيًا.',
    paid: 'تم تأكيد الدفع بنجاح 🎉 يمكنك تحميل كتبك الآن.',
    failed: 'لم تتم عملية الدفع. لم يتم خصم أي مبلغ — يمكنك المحاولة مرة أخرى من الصفحة الرئيسية.',
  };

  function render(o) {
    $('#status').className = `status ${o.status}`;
    $('#statusText').textContent = STATUS[o.status] || o.status;
    const hasPdf = o.downloads.length > 0;
    $('#pdfSection').hidden = !hasPdf;
    if (o.status === 'paid' && o.shipping) {
      $('#statusText').textContent = hasPdf
        ? 'تم تأكيد الدفع بنجاح. يمكنك تحميل نسخ PDF الآن، والنسخ المطبوعة في طريقها إليك مع بوسطة.'
        : 'تم تأكيد الدفع بنجاح. سنشحن نسخك المطبوعة مع بوسطة، وتقدر تتابع الشحنة من هنا.';
    }
    renderShipping(o);

    $('#downloads').innerHTML = o.downloads.map((d) => `
      <div class="dl">
        <div class="cover"><img src="${esc(d.cover || '')}" alt=""></div>
        <div><h4>${esc(d.title)}</h4>
          <small>${o.status === 'paid' ? `متبقٍ ${d.remaining.toLocaleString('ar-EG')} مرات تحميل` : 'متاح بعد تأكيد الدفع'}</small></div>
        ${d.url
          ? `<a class="btn primary small" href="${esc(d.url)}">تحميل PDF</a>`
          : `<button class="btn primary small" disabled title="يتفعّل بعد الدفع">تحميل PDF</button>`}
      </div>`).join('');

    $('#totals').innerHTML = `
      <dt>المجموع</dt><dd>${egp(o.subtotal)}</dd>
      ${o.discount ? `<dt class="disc">خصم (${esc(o.promoCode)})</dt><dd class="disc">− ${egp(o.discount)}</dd>` : ''}
      <dt class="grand">المدفوع</dt><dd class="grand">${o.total === 0 ? 'مجانًا' : egp(o.total)}</dd>`;

    if (o.status === 'paid') {
      $('#keep').hidden = false;
      $('#linkInput').value = location.href;
      if (o.emailTo) {
        $('#emailNote').hidden = false;
        $('#emailNote').innerHTML = `أرسلنا ${hasPdf ? 'رابط التحميل' : 'تفاصيل طلبك ورقم التتبع'} أيضًا إلى بريدك <bdi dir="ltr">${esc(o.emailTo)}</bdi>. إذا لم تجده خلال دقائق، راجع مجلد الرسائل غير المرغوب فيها (Spam).`;
      }
    }
  }

  // Printed copies: address, Bosta status, tracking number and history.
  function renderShipping(o) {
    const s = o.shipping;
    $('#shipSection').hidden = !s;
    if (!s) return;
    $('#shipItems').innerHTML = s.items.map((t) => `<li>${esc(t)} <span class="fmt-tag print">مطبوع</span></li>`).join('');
    $('#shipAddr').innerHTML = s.address ? `<strong>يُشحن مجانًا إلى:</strong> ${esc(s.address)}` : '';
    const state = o.status !== 'paid' ? 'يُشحن بعد تأكيد الدفع.'
      : s.label || (s.status === 'failed' ? 'جارٍ تسجيل الشحنة مع بوسطة، وسنتابعها بأنفسنا' : 'جارٍ إرسال طلبك لمخزن بوسطة…');
    $('#shipState').className = `ship-state${s.delivered ? ' done' : ''}`;
    $('#shipState').textContent = state;
    $('#shipTrack').hidden = !s.trackingNumber;
    if (!s.trackingNumber && s.label) {
      $('#shipTrack').hidden = false;
      $('#shipTrack').textContent = 'سيظهر رقم التتبع هنا فور خروج الشحنة من مخزن بوسطة.';
    } else if (s.trackingNumber) {
      $('#shipTrack').innerHTML = `رقم التتبع: <bdi dir="ltr">${esc(s.trackingNumber)}</bdi> · <a href="${esc(s.trackingUrl)}" target="_blank" rel="noopener">تتبّع الشحنة على موقع بوسطة ←</a>`;
    }
    $('#shipHistory').innerHTML = s.history.slice().reverse().map((h) =>
      `<li><span>${esc(h.label)}</span><time>${esc(new Date(h.at).toLocaleString('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }))}</time></li>`).join('');
  }

  async function poll() {
    const res = await fetch(`/api/orders/${encodeURIComponent(id)}?t=${encodeURIComponent(t)}`);
    if (!res.ok) {
      $('#status').className = 'status failed';
      $('#statusText').textContent = 'الطلب غير موجود. تأكد من الرابط.';
      return;
    }
    const o = await res.json();
    render(o);
    // Paymob's server callback may land a few seconds after the redirect.
    if (o.status === 'pending' && tries++ < 60) setTimeout(poll, tries < 10 ? 2000 : 5000);
    // Right after payment the order is being sent to Bosta: check again shortly.
    else if (o.status === 'paid' && o.shipping && o.shipping.status === 'preparing' && tries++ < 20) setTimeout(poll, 3000);
  }

  $('#copyBtn').addEventListener('click', () => {
    navigator.clipboard?.writeText($('#linkInput').value);
    $('#copyBtn').textContent = 'تم النسخ ✓';
  });

  if (!id || !t) {
    $('#statusText').textContent = 'رابط غير صحيح.';
  } else {
    poll();
  }
})();
