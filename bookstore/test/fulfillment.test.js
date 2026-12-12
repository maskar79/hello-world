const test = require('node:test');
const assert = require('node:assert');
const { setupEnv, start, customer } = require('./helpers');

// Default mode: the printed books are stored in Bosta's warehouse (Bosta Fulfillment).
setupEnv({
  PAYMENT_PROVIDER: 'mock', SHIPPING_PROVIDER: 'bosta', BOSTA_API_KEY: 'bosta_f_key',
  BOSTA_WEBHOOK_SECRET: 'hook-secret', BASE_URL: 'https://shop.example',
});
const app = require('../server');
const bosta = require('../src/bosta');
const locations = require('../data/bosta-locations.json').cities;

// Simulated Bosta Fulfillment: records orders, serves stock per SKU, can fail once.
const realFetch = global.fetch;
const FAPI = 'https://api-fulfillment.bosta.co/api/v1';
const orders = [];
const stock = { 'ISRAEEL-PART-1': 20, 'ISRAEEL-PART-2': 5, 'ISRAEEL-PART-3': 0 };
let failNext = false;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u === `${FAPI}/orders` && opts.method === 'POST') {
    if (failNext) { failNext = false; return new Response(JSON.stringify({ success: false, message: 'Invalid City ID' }), { status: 400 }); }
    orders.push({ headers: opts.headers, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ success: true, message: 'Order created', data: { order: { id: `F${orders.length}` } } }), { status: 201 });
  }
  if (u.startsWith(`${FAPI}/inventory/products/`)) {
    const sku = decodeURIComponent(u.split('/').pop());
    if (!(sku in stock)) return new Response(JSON.stringify({ success: false, message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify({ success: true, data: { skuCode: sku, availableQuantity: stock[sku], quantityOnHand: stock[sku] + 1 } }));
  }
  if (u.startsWith('https://app.bosta.co/') || u.startsWith(FAPI)) return new Response('offline in tests', { status: 503 });
  return realFetch(url, opts);
};
const settle = () => Promise.all([...app.emailJobs]);

const cairo = locations.find((c) => c.name === 'Cairo');
const zone = cairo.zones.find((z) => z.districts.length > 1);
const address = { cityId: cairo.id, zoneId: zone.id, districtId: zone.districts[0].id, firstLine: '12 شارع التحرير', buildingNumber: '12', floor: '3', apartment: '7' };

test('printed copies shipped from Bosta\'s warehouse (fulfillment)', async (t) => {
  const { server, req } = await start(app);
  t.after(() => server.close());
  const buy = (items) => req('POST', '/api/checkout', { items, customer, shipping: address });
  const link = (c) => { const l = new URL(c.json.orderLink, 'http://x'); return { id: l.searchParams.get('id'), tok: l.searchParams.get('t') }; };
  const pay = async (o) => { await req('POST', '/api/mock/complete', { id: o.id, t: o.tok, result: 'success' }); await settle(); };

  await t.test('warehouse stock: sold-out printed copy is flagged and cannot be ordered', async () => {
    assert.equal(bosta.mode(), 'fulfillment');
    const c = (await req('GET', '/api/catalog')).json;
    const b = Object.fromEntries(c.books.map((x) => [x.id, x]));
    assert.equal(b.book1.printSoldOut, undefined);
    assert.equal(b.book3.printSoldOut, true);
    assert.equal(b.book1.sku, undefined); // SKUs stay on the server
    assert.equal(c.bundles[0].printSoldOut, true); // the bundle includes part 3
    const r = await buy(['book3:print']);
    assert.equal(r.status, 400);
    assert.match(r.json.error, /نفدت/);
    assert.equal((await req('POST', '/api/checkout', { items: ['book3'], customer })).status, 200); // the PDF still sells
  });

  await t.test('promo codes: PDF only unless the code has its own print rule', async () => {
    const quote = (items, promoCode) => req('POST', '/api/quote', { items, promoCode });
    let q = (await quote(['book1', 'book2:print'], 'HALF50')).json;
    assert.equal(q.discount, 225); // 50% of the 450 PDF; the 550 printed copy is full price
    assert.equal(q.total, 225 + 550);
    q = await quote(['book2:print'], 'GIFT100');
    assert.equal(q.status, 400);
    assert.match(q.json.error, /PDF فقط/);
    q = (await quote(['bundle-all', 'bundle-all:print'], 'MIX')).json; // 100% on PDF, 10% on print
    assert.equal(q.discount, 1000 + 150);
    assert.equal(q.total, 1350);
    q = (await quote(['book1:print'], 'PRINT50')).json;
    assert.equal(q.total, 600);
  });

  let order;
  await t.test('after payment one prepaid warehouse order is sent with the book SKUs', async () => {
    const c = await buy(['book1:print', 'book2:print', 'book3']);
    assert.equal(c.status, 200, c.text);
    order = link(c);
    await settle();
    assert.equal(orders.length, 0); // nothing before payment
    await pay(order);
    await pay(order); // a repeated payment callback doesn't send a second order
    assert.equal(orders.length, 1);
    const { headers, body } = orders[0];
    assert.equal(headers.Authorization, 'bosta_f_key');
    assert.equal(body.type, 'FORWARD');
    assert.equal(body.uniqueOrderReference, order.id);
    assert.equal(body.orderAlias, order.id);
    assert.deepEqual(body.items, [{ skuCode: 'ISRAEEL-PART-1', quantity: 1, price: 650 }, { skuCode: 'ISRAEEL-PART-2', quantity: 1, price: 550 }]);
    assert.equal(body.shipment.codAmount, 0);
    assert.equal(body.shippingAddress.cityId, cairo.id);
    assert.equal(body.shippingAddress.cityName, 'Cairo');
    assert.equal(body.shippingAddress.districtId, address.districtId);
    assert.match(body.shippingAddress.firstLine, /12 شارع التحرير، عقار 12، دور 3، شقة 7/);
    assert.equal(body.customer.mobile, customer.phone);
    assert.deepEqual(body.externalPlatform, { platform: 'custom_api', webhookUrl: 'https://shop.example/api/bosta/webhook?key=hook-secret' });

    const o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.status, 'created');
    assert.equal(o.shipping.trackingNumber, null); // comes later, when the parcel leaves the warehouse
    assert.match(o.shipping.label, /مخزن بوسطة/);
    assert.deepEqual(o.downloads.map((d) => d.bookId), ['book3']);
  });

  await t.test('a bundle sends each part as its own SKU', async () => {
    stock['ISRAEEL-PART-3'] = 4;
    bosta.resetStockCache();
    const c = await buy(['bundle-all:print']);
    assert.equal(c.status, 200, c.text);
    await pay(link(c));
    assert.deepEqual(orders.at(-1).body.items.map((i) => [i.skuCode, i.quantity]),
      [['ISRAEEL-PART-1', 1], ['ISRAEEL-PART-2', 1], ['ISRAEEL-PART-3', 1]]);
  });

  await t.test('status updates: secret in the URL, word statuses, tracking number arrives later', async () => {
    const hook = (body, key = 'hook-secret') => req('POST', `/api/bosta/webhook?key=${key}`, body);
    assert.equal((await hook({ id: 'F1', orderAlias: order.id, status: 'PICKUP_REQUESTED' }, 'wrong')).status, 401);
    assert.equal((await req('POST', '/api/bosta/webhook', { orderAlias: order.id, status: 'DELIVERED' })).status, 401);
    await hook({ id: 'F1', orderAlias: order.id, status: 'PICKUP_REQUESTED', type: 'FORWARD', trackingNumber: '78675911' });
    let o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.trackingNumber, '78675911');
    assert.match(o.shipping.trackingUrl, /78675911/);
    assert.match(o.shipping.label, /المندوب/);
    await hook({ id: 'F1', orderAlias: order.id, status: 'PICKUP_REQUESTED' }); // repeated: no new history line
    await hook({ id: 'F1', trackingNumber: '78675911', status: 'DELIVERED' }); // found by tracking number
    o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.delivered, true);
    assert.match(o.shipping.label, /تم توصيل/);
    assert.equal(o.shipping.history.length, 3);
    await hook({ id: 'R1', orderAlias: order.id, status: 'NEW_ORDER', type: 'RETURN' }); // a return order is ignored
    o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.delivered, true);
    assert.equal((await hook({ orderAlias: 'nope', status: 'DELIVERED' })).status, 200);
  });

  await t.test('a failed order is recorded and can be sent again from admin', async () => {
    failNext = true;
    const c = await buy(['book2:print']);
    const o = link(c);
    await pay(o);
    const auth = { Authorization: 'Bearer secret-admin' };
    let row = (await req('GET', '/api/admin/orders', null, auth)).json.find((x) => x.id === o.id);
    assert.equal(row.shipping.status, 'failed');
    assert.match(row.shipping.error, /Invalid City ID/);
    const r = await req('POST', `/api/admin/orders/${o.id}/ship`, null, auth);
    assert.equal(r.json.shipment.status, 'created');
    row = (await req('GET', '/api/admin/orders', null, auth)).json.find((x) => x.id === o.id);
    assert.equal(row.shipping.status, 'created');
    assert.ok(row.shipping.bostaId);
  });
});
