// Shipping printed copies with Bosta.
// Two ways to work with Bosta (BOSTA_MODE):
//  - "fulfillment" (default): the books are stored in Bosta's warehouse. After payment we send Bosta an
//    order with the SKU of each book (https://docs-fulfillment.bosta.co); Bosta picks, packs and delivers
//    it from their stock. We also read the stock so a sold-out book can't be ordered.
//  - "delivery": the books are with us; Bosta picks each parcel up from us (https://docs.bosta.co, type 10).
// Either way: delivery areas come from Bosta's public city/district list (refreshed daily, saved copy as
// fallback), payment is online (cod 0), and Bosta POSTs status changes to /api/bosta/webhook.
// SHIPPING_PROVIDER: "bosta" (needs BOSTA_API_KEY), "mock" (local testing), or "off" (printed copies hidden).
const fs = require('fs');
const path = require('path');

const API = () => (process.env.BOSTA_BASE_URL || 'https://app.bosta.co/api/v2').replace(/\/$/, '');
const FAPI = () => (process.env.BOSTA_FULFILLMENT_URL || 'https://api-fulfillment.bosta.co/api/v1').replace(/\/$/, '');
const mode = () => (process.env.BOSTA_MODE || 'fulfillment').toLowerCase() === 'delivery' ? 'delivery' : 'fulfillment';
const EGYPT_ID = '60e4482c7cb7d4bc4849c4d5';
const SNAPSHOT = path.join(__dirname, '..', 'data', 'bosta-locations.json');

function provider() {
  const p = process.env.SHIPPING_PROVIDER;
  if (p) return p;
  if (process.env.BOSTA_API_KEY) return 'bosta';
  return process.env.NODE_ENV === 'production' ? 'off' : 'mock';
}
const enabled = () => provider() !== 'off';

// ---------- delivery areas ----------
let locations = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')).cities;
let locationsAt = 0;

function shapeLocations(all, sectors) {
  return all
    .filter((c) => c.dropOffAvailability !== false)
    .map((c) => {
      const zones = {};
      for (const d of c.districts || []) {
        if (!d.dropOffAvailability) continue;
        const z = (zones[d.zoneId] ||= { id: d.zoneId, name: d.zoneName, nameAr: d.zoneOtherName || d.zoneName, districts: [] });
        z.districts.push({ id: d.districtId, name: d.districtName, nameAr: d.districtOtherName || d.districtName });
      }
      return {
        id: c.cityId, name: c.cityName, nameAr: c.cityOtherName || c.cityName, code: c.cityCode, sector: sectors[c.cityId] ?? null,
        zones: Object.values(zones).sort((a, b) => a.nameAr.localeCompare(b.nameAr, 'ar')),
      };
    })
    .filter((c) => c.zones.length)
    .sort((a, b) => (a.sector ?? 9) - (b.sector ?? 9) || a.nameAr.localeCompare(b.nameAr, 'ar'));
}

// Refresh from Bosta at most once a day; keep the saved list if Bosta is unreachable.
async function refreshLocations() {
  if (Date.now() - locationsAt < 24 * 3600 * 1000) return;
  locationsAt = Date.now();
  try {
    const get = async (u) => {
      const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).data;
    };
    const [all, cities] = await Promise.all([
      get(`${API()}/cities/getAllDistricts?countryId=${EGYPT_ID}`),
      get(`${API()}/cities?countryId=${EGYPT_ID}`),
    ]);
    const list = Array.isArray(cities) ? cities : cities.list;
    const fresh = shapeLocations(all, Object.fromEntries(list.map((c) => [c._id, c.sector])));
    if (fresh.length > 10) locations = fresh;
  } catch (e) {
    console.warn(`[bosta] could not refresh delivery areas, using saved list: ${e.message}`);
  }
}

const cities = () => locations.map(({ id, nameAr, name }) => ({ id, nameAr, name }));
const zonesOf = (cityId) => {
  const c = locations.find((x) => x.id === cityId);
  return c ? c.zones.map((z) => ({ id: z.id, nameAr: z.nameAr, districts: z.districts.map(({ id, nameAr }) => ({ id, nameAr })) })) : null;
};

/** Checks a checkout address against Bosta's areas. Returns the cleaned address or throws a message for the buyer. */
function resolveAddress(a = {}) {
  const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const city = locations.find((c) => c.id === a.cityId);
  if (!city) throw new Error('اختر المحافظة');
  const zone = city.zones.find((z) => z.id === a.zoneId);
  if (!zone) throw new Error('اختر المنطقة');
  const district = zone.districts.find((d) => d.id === a.districtId) || (zone.districts.length === 1 ? zone.districts[0] : null);
  if (!district) throw new Error('اختر الحي');
  const firstLine = clean(a.firstLine, 200);
  if (firstLine.length < 6) throw new Error('اكتب العنوان بالتفصيل (اسم الشارع ورقم العقار)');
  return {
    cityId: city.id, city: city.name, cityAr: city.nameAr,
    zoneId: zone.id, zoneAr: zone.nameAr,
    districtId: district.id, districtAr: district.nameAr,
    firstLine,
    buildingNumber: clean(a.buildingNumber, 20), floor: clean(a.floor, 10), apartment: clean(a.apartment, 10),
    secondLine: clean(a.secondLine, 200),
  };
}

const addressText = (s) => [
  s.firstLine,
  s.buildingNumber && `عقار ${s.buildingNumber}`, s.floor && `دور ${s.floor}`, s.apartment && `شقة ${s.apartment}`,
  s.districtAr, s.zoneAr !== s.districtAr && s.zoneAr, s.cityAr,
].filter(Boolean).join('، ');

// ---------- shipments ----------
// What the buyer sees for each Bosta state code (from Bosta's webhook documentation).
const STATES = {
  10: 'تم تسجيل الشحنة، وفي انتظار استلامها من المكتبة',
  11: 'جارٍ تجهيز الشحنة',
  20: 'جارٍ تجهيز الشحنة',
  21: 'استلمت بوسطة الشحنة من المكتبة',
  24: 'الشحنة في مخزن بوسطة',
  30: 'الشحنة في الطريق إلى مدينتك',
  41: 'الشحنة خرجت للتوصيل إليك',
  45: 'تم توصيل الشحنة',
  46: 'أُعيدت الشحنة إلى المكتبة',
  47: 'تأخر التوصيل، وستعيد بوسطة المحاولة',
  48: 'توقفت الشحنة، تواصل معنا',
  49: 'أُلغيت الشحنة، تواصل معنا',
  100: 'حدثت مشكلة في الشحنة، تواصل معنا',
  101: 'حدثت مشكلة في الشحنة، تواصل معنا',
  102: 'الشحنة قيد المراجعة لدى بوسطة',
  103: 'الشحنة في انتظار إجراء منا',
  104: 'الشحنة مؤرشفة لدى بوسطة',
  105: 'الشحنة معلّقة مؤقتًا',
};
// Fulfillment orders report a status word instead of a number. Bosta documents only a few of them
// (NEW_ORDER, CANCELLED…), so unknown words are matched by their meaning.
const FSTATES = {
  NEW_ORDER: 'وصل طلبك لمخزن بوسطة، وجارٍ تجهيزه',
  PENDING: 'وصل طلبك لمخزن بوسطة، وجارٍ تجهيزه',
  CONFIRMED: 'وصل طلبك لمخزن بوسطة، وجارٍ تجهيزه',
  PICKUP_REQUESTED: 'تم تغليف الكتب، وفي انتظار المندوب',
  CANCELLED: 'أُلغيت الشحنة، تواصل معنا',
  CANCELED: 'أُلغيت الشحنة، تواصل معنا',
};
function stateLabel(state) {
  if (typeof state === 'number') return STATES[state] || 'جارٍ تحديث حالة الشحنة';
  const s = String(state || '').toUpperCase();
  if (FSTATES[s]) return FSTATES[s];
  if (/RETURN/.test(s)) return 'أُعيدت الشحنة، تواصل معنا';
  if (/DELIVERED|COMPLETED/.test(s)) return 'تم توصيل الشحنة';
  if (/OUT_FOR_DELIVERY/.test(s)) return 'الشحنة خرجت للتوصيل إليك';
  if (/FAIL|EXCEPTION|LOST|DAMAGED|OUT_OF_STOCK|REJECT/.test(s)) return 'تأخر تجهيز أو توصيل الشحنة، وسنتابع مع بوسطة';
  if (/SHIP|TRANSIT|FULFILLED|DISPATCH|PICKED_UP/.test(s)) return 'خرجت الشحنة من مخزن بوسطة في الطريق إليك';
  if (/PICK|PACK|READY|PROCESS|ALLOCAT/.test(s)) return 'جارٍ تجهيز وتغليف الكتب في مخزن بوسطة';
  return 'جارٍ تحديث حالة الشحنة';
}
const isDelivered = (state) => state === 45 || (typeof state === 'string' && /DELIVERED|COMPLETED/i.test(state) && !/RETURN/i.test(state));
const isProblem = (state) => [47, 48, 49, 100, 101].includes(state) ||
  (typeof state === 'string' && /FAIL|EXCEPTION|CANCEL|RETURN|LOST|DAMAGED|OUT_OF_STOCK|REJECT/i.test(state));
const trackingUrl = (n) => `https://bosta.co/en-eg/tracking-shipments?shipment-number=${encodeURIComponent(n)}`;

function shipmentBody(order, { baseUrl, catalog }) {
  const s = order.shipping;
  const titles = order.printBookIds.map((id) => (catalog.books.find((b) => b.id === id) || { title: id }).title);
  const [firstName, ...rest] = order.customer.name.trim().split(/\s+/);
  const value = order.lines.filter((l) => l.format === 'print').reduce((t, l) => t + l.price, 0);
  return {
    type: 10, // Deliver
    cod: 0, // already paid online through Paymob
    specs: {
      packageType: 'Parcel',
      size: titles.length > 2 ? 'LARGE' : titles.length === 2 ? 'MEDIUM' : 'SMALL',
      packageDetails: { itemsCount: titles.length, description: `كتب مطبوعة: ${titles.join(' + ')}`.slice(0, 250) },
    },
    goodsInfo: { amount: value }, // item value, used by Bosta for insurance
    notes: 'كتب مطبوعة، مدفوعة مسبقًا. لا يُحصَّل أي مبلغ من العميل.',
    dropOffAddress: {
      city: s.city, districtId: s.districtId, zoneId: s.zoneId,
      firstLine: s.firstLine, secondLine: s.secondLine || undefined,
      buildingNumber: s.buildingNumber || undefined, floor: s.floor || undefined, apartment: s.apartment || undefined,
    },
    receiver: { firstName, lastName: rest.join(' ') || firstName, phone: order.customer.phone, email: order.customer.email },
    businessReference: order.id,
    uniqueBusinessReference: order.id, // Bosta refuses a second shipment for the same order
    allowToOpenPackage: false,
    webhookUrl: webhookUrl(baseUrl),
    ...(process.env.BOSTA_WEBHOOK_SECRET ? { webhookCustomHeaders: { Authorization: process.env.BOSTA_WEBHOOK_SECRET } } : {}),
    ...(process.env.BOSTA_BUSINESS_LOCATION_ID ? { businessLocationId: process.env.BOSTA_BUSINESS_LOCATION_ID } : {}),
  };
}

const webhookUrl = (baseUrl) => {
  const secret = process.env.BOSTA_WEBHOOK_SECRET;
  // Fulfillment webhooks can't carry a custom header, so the secret travels in the URL.
  return `${baseUrl}/api/bosta/webhook${secret && mode() === 'fulfillment' ? `?key=${encodeURIComponent(secret)}` : ''}`;
};

// The printed books of an order as warehouse items: [{ skuCode, quantity, price, title }].
function orderItems(order, catalog) {
  const items = {};
  for (const id of order.printBookIds) {
    const b = catalog.books.find((x) => x.id === id);
    if (!b || !b.sku) throw new Error(`no SKU for ${id} in catalog.json`);
    const it = (items[b.sku] ||= { skuCode: b.sku, quantity: 0, price: b.printPrice || 0, title: b.title });
    it.quantity += 1;
  }
  return Object.values(items);
}

function fulfillmentBody(order, { baseUrl, catalog }) {
  const s = order.shipping;
  const [firstName, ...rest] = order.customer.name.trim().split(/\s+/);
  const items = orderItems(order, catalog);
  const line = [s.firstLine, s.buildingNumber && `عقار ${s.buildingNumber}`, s.floor && `دور ${s.floor}`, s.apartment && `شقة ${s.apartment}`]
    .filter(Boolean).join('، ');
  return {
    orderAlias: order.id,
    uniqueOrderReference: order.id, // Bosta refuses a second order for the same reference
    type: 'FORWARD',
    items: items.map(({ skuCode, quantity, price }) => ({ skuCode, quantity, price })),
    shippingAddress: {
      firstLine: line.slice(0, 250), secondLine: s.secondLine || undefined,
      cityName: s.city, cityId: s.cityId, zoneId: s.zoneId, districtId: s.districtId,
    },
    shipment: {
      codAmount: 0, // already paid online through Paymob
      note: `كتب مطبوعة مدفوعة مسبقًا، لا يُحصَّل أي مبلغ. ${items.map((i) => `${i.title} ×${i.quantity}`).join(' + ')}`.slice(0, 250),
      allowToOpenPackage: false,
    },
    customer: { firstName, lastName: rest.join(' ') || firstName, mobile: order.customer.phone, email: order.customer.email },
    externalPlatform: { platform: 'custom_api', webhookUrl: webhookUrl(baseUrl) },
  };
}

async function bostaFetch(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: process.env.BOSTA_API_KEY, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false || data.success === 'false') {
    const msg = data.message || (Array.isArray(data.errors) && data.errors.join('; ')) || JSON.stringify(data).slice(0, 300);
    throw new Error(`Bosta ${res.status}${data.errorCode ? ` (${data.errorCode})` : ''}: ${msg}`);
  }
  return data;
}

/**
 * Sends the printed copies to Bosta.
 * Returns { bostaId, trackingNumber, state }. In fulfillment mode the tracking number comes later, by webhook.
 */
async function createShipment(order, ctx) {
  if (provider() === 'mock') {
    if (mode() === 'fulfillment') { orderItems(order, ctx.catalog); return { bostaId: `mock_${order.id}`, trackingNumber: null, state: 'NEW_ORDER', mock: true }; }
    return { trackingNumber: String(Math.floor(10000000 + Math.random() * 89999999)), bostaId: `mock_${order.id}`, state: 10, mock: true };
  }
  if (provider() !== 'bosta' || !process.env.BOSTA_API_KEY) throw new Error('Bosta is not configured (BOSTA_API_KEY)');
  if (mode() === 'fulfillment') {
    const data = await bostaFetch(`${FAPI()}/orders`, { method: 'POST', body: fulfillmentBody(order, ctx) });
    const d = data.data || {};
    const id = (d.order && d.order.id) || d.id;
    if (!id) throw new Error(`Bosta: no order id in reply: ${JSON.stringify(data).slice(0, 300)}`);
    return { bostaId: String(id), trackingNumber: d.trackingNumber ? String(d.trackingNumber) : null, state: d.status || 'NEW_ORDER' };
  }
  const data = await bostaFetch(`${API()}/deliveries?apiVersion=1`, { method: 'POST', body: shipmentBody(order, ctx) });
  const d = data.data || data;
  if (!d.trackingNumber) throw new Error(`Bosta: no tracking number in reply: ${JSON.stringify(data).slice(0, 300)}`);
  return { trackingNumber: String(d.trackingNumber), bostaId: d._id || null, state: 10 };
}

// ---------- warehouse stock (fulfillment mode) ----------
// { [bookId]: availableQuantity } for books with a SKU; a book is missing when its stock is unknown.
let stockCache = { at: 0, data: {} };
async function stock(catalog) {
  if (provider() !== 'bosta' || mode() !== 'fulfillment' || !process.env.BOSTA_API_KEY) return {};
  if (Date.now() - stockCache.at < 5 * 60 * 1000) return stockCache.data;
  stockCache.at = Date.now();
  const books = catalog.books.filter((b) => b.sku && b.printPrice > 0 && b.status !== 'soon');
  const data = {};
  await Promise.all(books.map(async (b) => {
    try {
      const r = await bostaFetch(`${FAPI()}/inventory/products/${encodeURIComponent(b.sku)}`);
      const q = Number(r.data && r.data.availableQuantity);
      if (Number.isFinite(q)) data[b.id] = q;
    } catch (e) {
      console.warn(`[bosta] stock of ${b.sku} unknown: ${e.message}`); // unknown stock never blocks a sale
    }
  }));
  stockCache.data = data;
  return data;
}
const resetStockCache = () => { stockCache = { at: 0, data: {} }; };

module.exports = {
  provider, mode, enabled, refreshLocations, cities, zonesOf, resolveAddress, addressText,
  createShipment, shipmentBody, fulfillmentBody, orderItems, stock, resetStockCache,
  stateLabel, isDelivered, isProblem, trackingUrl, STATES,
};
