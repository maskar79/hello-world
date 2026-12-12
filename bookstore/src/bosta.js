// Shipping printed copies with Bosta (https://docs.bosta.co).
//  - Delivery areas: Bosta's public city/district list, refreshed daily, with a saved copy as fallback.
//  - After an order with printed copies is paid, a "Deliver" (type 10) shipment is created, prepaid (cod 0).
//  - Bosta then POSTs every status change to /api/bosta/webhook.
// SHIPPING_PROVIDER: "bosta" (needs BOSTA_API_KEY), "mock" (local testing), or "off" (printed copies hidden).
const fs = require('fs');
const path = require('path');

const API = () => (process.env.BOSTA_BASE_URL || 'https://app.bosta.co/api/v2').replace(/\/$/, '');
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
const stateLabel = (code) => STATES[code] || 'جارٍ تحديث حالة الشحنة';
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
    webhookUrl: `${baseUrl}/api/bosta/webhook`,
    ...(process.env.BOSTA_WEBHOOK_SECRET ? { webhookCustomHeaders: { Authorization: process.env.BOSTA_WEBHOOK_SECRET } } : {}),
    ...(process.env.BOSTA_BUSINESS_LOCATION_ID ? { businessLocationId: process.env.BOSTA_BUSINESS_LOCATION_ID } : {}),
  };
}

/** Creates the Bosta shipment. Returns { trackingNumber, bostaId }. */
async function createShipment(order, ctx) {
  if (provider() === 'mock') {
    return { trackingNumber: String(Math.floor(10000000 + Math.random() * 89999999)), bostaId: `mock_${order.id}`, mock: true };
  }
  if (provider() !== 'bosta' || !process.env.BOSTA_API_KEY) throw new Error('Bosta is not configured (BOSTA_API_KEY)');
  const res = await fetch(`${API()}/deliveries?apiVersion=1`, {
    method: 'POST',
    headers: { Authorization: process.env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(shipmentBody(order, ctx)),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  const d = data.data || data;
  if (!res.ok || data.success === false || !d.trackingNumber) {
    throw new Error(`Bosta ${res.status}${data.errorCode ? ` (${data.errorCode})` : ''}: ${data.message || JSON.stringify(data).slice(0, 300)}`);
  }
  return { trackingNumber: String(d.trackingNumber), bostaId: d._id || null };
}

module.exports = {
  provider, enabled, refreshLocations, cities, zonesOf, resolveAddress, addressText,
  createShipment, shipmentBody, stateLabel, trackingUrl, STATES,
};
