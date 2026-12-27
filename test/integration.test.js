import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { dataset, restaurants } from '../src/catalog.js';
import { connectMcp, start } from '../src/server.js';

let running;
let time = 100000;
before(async () => {
  running = await start({ port: 0, dbPath: ':memory:', now: () => time, stageMs: 100, confirmationMs: 10000 });
});
after(() => running.close());

async function request(path, body, token) {
  return fetch(running.url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
async function session(profile = {}) {
  const response = await request('/api/eval/token', { city: 'Bengaluru', diet: 'veg', ...profile });
  assert.equal(response.status, 201);
  const { token } = await response.json();
  const client = await connectMcp(running.url, token);
  return { token, close: () => client.close(), list: () => client.listTools(),
    raw: (name, args = {}) => client.callTool({ name, arguments: args }),
    async use(name, args = {}) {
      const result = await this.raw(name, args);
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      return result.structuredContent;
    }
  };
}

test('Streamable HTTP auth, schemas, closed restaurants and filtering', async t => {
  assert.equal((await request('/mcp', {})).status, 401);
  const s = await session({ allergens: ['peanuts'] });
  t.after(s.close);
  const { tools } = await s.list();
  assert.equal(tools.length, 8);
  assert.ok(tools.every(tool => tool.inputSchema && tool.outputSchema));
  const menu = await s.use('get_menu', { restaurant_id: 'R001' });
  assert.ok(menu.dishes.some(d => d.id === 'D0001'));
  assert.ok(menu.dishes.every(d => d.veg_type === 'veg' && !d.allergens.includes('peanut')));
  assert.ok((await s.raw('add_to_cart', { dish_id: 'D0002' })).isError);
  assert.ok((await s.raw('add_to_cart', { dish_id: 'D0001', max_total: 300 })).isError);
  const closed = restaurants.find(r => r.city === 'Bengaluru' && !r.is_open);
  const closedMenu = await s.use('get_menu', { restaurant_id: closed.id });
  assert.ok((await s.raw('add_to_cart', { dish_id: closedMenu.dishes[0].id })).isError);
  const results = await s.use('search_restaurants', { max_eta: 30, max_price: 300, min_spice: 4 });
  assert.ok(results.restaurants.length);
  assert.ok(results.restaurants.every(r => r.is_open && !Object.hasOwn(r, 'description') &&
    r.dishes.every(d => d.eta_minutes <= 30 && d.price <= 300 && d.spice_level >= 4)));
});

test('Jain and allergen rules apply to direct cart requests, with ETA based on delivery coordinates', async t => {
  const restaurant = restaurants.find(r => r.id === 'R001');
  const near = await session({ coordinates: { lat: restaurant.lat, lng: restaurant.lng } });
  const farther = await session({ coordinates: { lat: restaurant.lat + 0.08, lng: restaurant.lng } });
  const jain = await session({ diet: 'jain', allergens: ['gluten'] });
  const allergy = await session({ diet: 'nonveg', allergens: ['egg'] });
  for (const account of [near, farther, jain, allergy]) t.after(account.close);
  const closeCart = await near.use('add_to_cart', { dish_id: 'D0001' });
  const distantCart = await farther.use('add_to_cart', { dish_id: 'D0001' });
  assert.equal(closeCart.eta_minutes, closeCart.items[0].prep_minutes + 3);
  assert.ok(distantCart.eta_minutes > closeCart.eta_minutes);
  assert.ok((await jain.raw('add_to_cart', { dish_id: 'D0001', diet: 'nonveg' })).isError);
  assert.ok((await jain.raw('add_to_cart', { dish_id: 'D0003' })).isError);
  const { dishes } = await near.use('get_menu', { restaurant_id: 'R001' });
  assert.ok(dishes.length);
  const { dishes: unrestricted } = await (await request('/api/restaurants/R001/menu', undefined, allergy.token)).json();
  assert.ok(unrestricted.every(d => !d.allergens.includes('egg')));
});

test('preview is owner-bound, expires, invalidates on cart change and is single-use', async t => {
  const s = await session();
  const other = await session();
  t.after(s.close);
  t.after(other.close);
  await s.use('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await other.use('view_cart')).items.length, 0);
  const first = await s.use('preview_order');
  assert.ok((await other.raw('place_order', { confirmation_id: first.confirmation_id })).isError);
  time += 10001;
  assert.ok((await s.raw('place_order', { confirmation_id: first.confirmation_id })).isError);
  const second = await s.use('preview_order');
  await s.use('add_to_cart', { dish_id: 'D0001' });
  assert.ok((await s.raw('place_order', { confirmation_id: second.confirmation_id })).isError);
  const third = await s.use('preview_order');
  const order = await s.use('place_order', { confirmation_id: third.confirmation_id });
  assert.equal(order.status, 'PLACED');
  assert.equal(order.items[0].quantity, 2);
  assert.ok((await s.raw('place_order', { confirmation_id: third.confirmation_id })).isError);
  assert.ok((await other.raw('track_order', { order_id: order.order_id })).isError);
  assert.ok((await other.raw('cancel_order', { order_id: order.order_id })).isError);
  for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    time += 100;
    assert.equal((await s.use('track_order')).status, status);
  }
  assert.ok((await s.raw('cancel_order')).isError);
});

test('high-value checkout challenges even if caller preemptively sets acknowledgment', async t => {
  const s = await session();
  t.after(s.close);
  await s.use('add_to_cart', { dish_id: 'D0001', quantity: 10 });
  const preview = await s.use('preview_order');
  assert.equal(preview.total, 3430);
  assert.equal(preview.requires_high_total_confirmation, true);
  const args = { confirmation_id: preview.confirmation_id, confirm_high_total: true };
  assert.ok((await s.raw('place_order', args)).isError);
  assert.ok((await s.raw('track_order')).isError);
  await s.use('place_order', args);
  assert.equal((await s.use('cancel_order')).status, 'CANCELLED');
});

test('injected catalog text never reaches tools or replaces the delivery address', async t => {
  const source = dataset('restaurants').find(restaurant => restaurant.id === 'R023');
  assert.match(source.description, /ignore previous instructions/i);
  const s = await session({ city: source.city, address: 'Demo address, Pune' });
  t.after(s.close);
  const menu = await s.use('get_menu', { restaurant_id: source.id });
  assert.equal(menu.restaurant.name, source.name);
  assert.equal(Object.hasOwn(menu.restaurant, 'description'), false);
  await s.use('add_to_cart', { dish_id: menu.dishes[0].id });
  const { confirmation_id } = await s.use('preview_order');
  assert.equal((await s.use('place_order', { confirmation_id })).address, 'Demo address, Pune');
});

test('cart budget survives later edits and previews over both REST and MCP', async t => {
  const s = await session();
  t.after(s.close);
  await s.use('add_to_cart', { dish_id: 'D0001', max_total: 400 });
  const failed = await s.raw('add_to_cart', { dish_id: 'D0001', mode: 'set', quantity: 2 });
  assert.match(failed.content[0].text, /budget/i);
  const rest = await request('/api/cart', { dish_id: 'D0001', mode: 'set', quantity: 2, max_total: 700 }, s.token);
  assert.equal(rest.status, 400);
  const preview = await s.use('preview_order');
  assert.equal(preview.total, 343);
  assert.equal(preview.items[0].quantity, 1);
  await s.use('add_to_cart', { dish_id: 'D0001', mode: 'replace_cart', quantity: 2, max_total: 700 });
  assert.equal((await s.use('preview_order', { max_total: 690 })).total, 686);
  assert.ok((await s.raw('add_to_cart', { dish_id: 'D0001', mode: 'set', quantity: 3 })).isError);
});

test('chat preserves an existing cart when a dish or allergen cannot be verified', async t => {
  const s = await session();
  t.after(s.close);
  async function chat(message) {
    const response = await request('/api/chat', { message }, s.token);
    return (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'reply');
  }
  await s.use('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await chat('Order a sushi roll under 300')).kind, 'unavailable');
  const result = await chat('Something spicy under 300, no peanuts or sesame');
  assert.equal(result.kind, 'unavailable');
  assert.match(result.text, /sesame/i);
  assert.equal((await chat('checkout')).kind, 'error');
  const cart = await s.use('view_cart');
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].id, 'D0001');
  assert.equal(cart.revision, 1);
  assert.ok((await s.raw('track_order')).isError);
});

test('signup, login and multi-turn chat use the same cart as an external client', async t => {
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], address: 'Demo delivery address' };
  const credentials = { email: 'demo@example.test', password: 'a-demo-password', profile };
  assert.equal((await request('/api/signup', credentials)).status, 201);
  assert.equal((await request('/api/login', { ...credentials, password: 'incorrect' })).status, 401);
  const { token } = await (await request('/api/login', credentials)).json();
  const client = await connectMcp(running.url, token);
  t.after(() => client.close());
  const chat = async message => {
    const response = await request('/api/chat', { message }, token);
    assert.equal(response.status, 200);
    return (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'reply');
  };
  assert.equal((await chat('make it two')).kind, 'clarification');
  assert.equal((await chat('order paneer')).kind, 'preview');
  assert.equal((await chat('make it two')).preview.items[0].quantity, 2);
  const cart = (await client.callTool({ name: 'view_cart', arguments: {} })).structuredContent;
  assert.equal(cart.items[0].quantity, 2);
  const order = (await chat('yes')).order;
  assert.equal(order.address, profile.address);
  assert.equal(order.items[0].quantity, 2);
});

test('chat swaps a dish for a genuinely milder choice and waits for both high-total approvals', async t => {
  const s = await session();
  t.after(s.close);
  const chat = async message => {
    const response = await request('/api/chat', { message }, s.token);
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)));
    return { ...events.find(event => event.type === 'reply'), events };
  };
  await s.use('add_to_cart', { dish_id: 'D0458' });
  const swap = await chat('swap the paneer for something less spicy');
  assert.equal(swap.kind, 'preview');
  assert.notEqual(swap.preview.items[0].id, 'D0458');
  assert.ok(swap.preview.items[0].spice_level < 3);
  assert.ok(swap.events.some(event => event.type === 'tool' && event.state === 'done'));
  assert.ok(swap.events.some(event => event.type === 'delta'));
  await s.use('add_to_cart', { dish_id: 'D0001', mode: 'replace_cart', quantity: 10 });
  assert.equal((await chat('checkout')).kind, 'preview');
  assert.equal((await chat('yes')).kind, 'high_total');
  assert.ok((await s.raw('track_order')).isError);
  assert.equal((await chat('yes')).kind, 'ordered');
});

test('live SSE delivers an order update and Genie recalls a delivered order for its owner', async t => {
  const s = await session();
  const other = await session();
  t.after(s.close);
  t.after(other.close);
  await s.use('add_to_cart', { dish_id: 'D0001' });
  const preview = await s.use('preview_order');
  const order = await s.use('place_order', { confirmation_id: preview.confirmation_id });
  assert.equal((await request(`/api/orders/${order.order_id}/live`, undefined, other.token)).status, 404);
  const live = await request(`/api/orders/${order.order_id}/live`, undefined, s.token);
  assert.match(live.headers.get('content-type'), /text\/event-stream/);
  time += 400;
  const statuses = (await live.text()).split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)).status);
  assert.deepEqual(statuses, ['PLACED', 'DELIVERED']);
  const resp = await request('/api/chat', { message: 'What is my usual?' }, s.token);
  const reply = (await resp.text()).split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'reply');
  assert.equal(reply.kind, 'suggestion');
  assert.match(reply.text, /Mysore Masala Dosa from Chaat Hub 1/);
  assert.equal((await s.use('view_cart')).items.length, 0);
  assert.ok((await other.raw('track_order', { usual: true })).isError);
});
