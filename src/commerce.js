import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  allowed, cities, constraints, dishes, dishById, dishView, eta, normalize,
  profileSchema, restaurants, restaurantById
} from './catalog.js';

const scrypt = promisify(scryptCallback);
const digest = value => createHash('sha256').update(value).digest('hex');
export class Problem extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const limits = {
  ...constraints,
  min_spice: z.number().int().min(1).max(5).optional(),
  max_spice: z.number().int().min(1).max(5).optional(),
  max_price: z.number().positive().optional(),
  veg: z.boolean().optional()
};
const id = z.string().min(1).max(100);
const dietPriority = ['nonveg', 'eggetarian', 'veg', 'jain'];
function mergeRules(saved, requested, newCart = false) {
  const diet = dietPriority.findLast(value => value === saved.diet || value === requested.diet);
  const cap = field => {
    if (newCart && requested[field] !== undefined) return requested[field];
    if (saved[field] === undefined) return requested[field];
    return Math.min(saved[field], requested[field] ?? Infinity);
  };
  return { diet, allergens: [...new Set([...(saved.allergens ?? []), ...(requested.allergens ?? [])])],
    max_total: cap('max_total'), max_eta: cap('max_eta') };
}
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const restaurantSchema = z.object({
  id, name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(),
  lat: z.number(), lng: z.number(), is_open: z.boolean(), open_hours: z.string(), price_band: z.number()
});
const dishSchema = z.object({
  id, restaurant_id: id, name: z.string(), price: z.number(), rating: z.number(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(), spice_level: z.number(),
  allergens: z.array(z.string()), prep_minutes: z.number(), eta_minutes: z.number()
});
const cartFields = {
  items: z.array(dishSchema.extend({ quantity: z.number().int() })),
  total: z.number(), eta_minutes: z.number(), revision: z.number()
};
const orderFields = {
  ...cartFields, order_id: id, status: z.enum([...stages, 'CANCELLED']),
  placed_at: z.number(), address: z.string()
};
export const tools = {
  search_restaurants: {
    description: 'Find restaurants and matching dishes. An optional city is for browsing; orders still require the account’s delivery city.',
    input: { ...limits, city: z.enum(cities).optional(), query: z.string().max(160).optional(), cuisine: z.string().optional(),
      restaurant: z.string().optional(), min_rating: z.number().min(0).max(5).optional(),
      open_only: z.boolean().default(true), limit: z.number().int().min(1).max(20).default(10) },
    output: { restaurants: z.array(restaurantSchema.extend({ dishes: z.array(dishSchema), eta_minutes: z.number() })) }
  },
  get_menu: {
    description: 'Get a restaurant menu filtered by your diet and allergies.',
    input: { restaurant_id: id, ...limits }, output: { restaurant: restaurantSchema, dishes: z.array(dishSchema) }
  },
  add_to_cart: {
    description: 'Add a dish. Use mode set to change quantity, or replace_dish_id to swap atomically. Quantity 0 removes a dish in set mode. Cart limits persist until the cart is emptied. Use replace_cart with a new explicit limit to start a new cart with different price or ETA limits.',
    input: { dish_id: id, quantity: z.number().int().min(0).max(50).default(1),
      mode: z.enum(['add', 'set', 'replace_cart']).default('add'), replace_dish_id: id.optional(), ...constraints },
    output: cartFields
  },
  view_cart: { description: 'Read your current cart.', input: {}, output: cartFields },
  preview_order: {
    description: 'Review the cart and get a short-lived confirmation ID. Show the preview to the user and ask for explicit approval.',
    input: { ...constraints }, output: { ...cartFields, confirmation_id: id,
      expires_at: z.number(), requires_high_total_confirmation: z.boolean() }
  },
  place_order: {
    description: 'Only call after explicit user approval of the preview. Above ₹2,000, ask again separately before setting confirm_high_total.',
    input: { confirmation_id: id, confirm_high_total: z.boolean().default(false) }, output: orderFields
  },
  track_order: {
    description: 'Read your latest or specified order. Set usual to look up a favorite dish from your own delivered orders.',
    input: { order_id: id.optional(), usual: z.boolean().default(false) },
    output: { ...orderFields, usual_item: cartFields.items.element.optional() }
  },
  cancel_order: {
    description: 'Cancel your latest or specified order before it goes out for delivery.',
    input: { order_id: id.optional() }, output: orderFields
  }
};

export function createCommerce({ dbPath = process.env.DB_PATH || '.local/twiggy.sqlite',
  now = Date.now, stageMs = 30000, confirmationMs = 300000 } = {}) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, salt TEXT, password TEXT, profile TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id), lines TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS previews (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), revision INTEGER NOT NULL,
      expires INTEGER NOT NULL, rules TEXT NOT NULL, challenged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), placed INTEGER NOT NULL,
      snapshot TEXT NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS orders_owner_time ON orders(user_id, placed);
  `);
  const get = (sql, ...values) => db.prepare(sql).get(...values);
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function issue(userId, ttl) {
    const token = randomBytes(32).toString('base64url');
    run('INSERT INTO sessions VALUES (?, ?, ?)', digest(token), userId, now() + ttl);
    return { token };
  }
  const sessionMs = 7 * 86400000;
  const credentials = z.object({ email: z.email().max(254).transform(v => v.toLowerCase()),
    password: z.string().min(8).max(128) });
  async function signup(body) {
    const { email, password } = credentials.parse(body);
    const profile = profileSchema.parse(body.profile);
    if (!profile.address) throw new Problem('Enter your delivery address.');
    const salt = randomBytes(16).toString('hex');
    const key = await scrypt(password, salt, 64);
    return transaction(() => {
      if (get('SELECT id FROM users WHERE email = ?', email)) throw new Problem('Email already registered.', 409);
      const userId = randomUUID();
      run('INSERT INTO users VALUES (?, ?, ?, ?, ?)', userId, email, salt, key.toString('hex'), JSON.stringify(profile));
      return { ...issue(userId, sessionMs), profile };
    });
  }
  async function login(body) {
    const { email, password } = credentials.parse(body);
    const user = get('SELECT * FROM users WHERE email = ?', email);
    const key = await scrypt(password, user?.salt ?? 'twiggy-login-fallback', 64);
    if (!user || !timingSafeEqual(key, Buffer.from(user.password, 'hex'))) throw new Problem('Invalid credentials.', 401);
    return { ...issue(user.id, sessionMs), profile: JSON.parse(user.profile) };
  }
  function evalToken(body) {
    const profile = profileSchema.parse(body);
    return transaction(() => {
      const id = randomUUID();
      run('INSERT INTO users (id, profile) VALUES (?, ?)', id, JSON.stringify(profile));
      return issue(id, 86400000);
    });
  }
  function authenticate(token) {
    const user = token && get(`SELECT users.id, users.profile FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE token_hash = ? AND expires > ?`, digest(token), now());
    if (!user) throw new Problem('A valid bearer token is required.', 401);
    return { id: user.id, profile: JSON.parse(user.profile) };
  }
  function cartRow(user) {
    const row = get('SELECT lines, revision FROM carts WHERE user_id = ?', user.id);
    if (!row) return { lines: [], rules: {}, revision: 0 };
    const data = JSON.parse(row.lines);
    return Array.isArray(data) ? { lines: data, rules: {}, revision: row.revision }
      : { ...data, revision: row.revision };
  }
  function cartView(user, row = cartRow(user)) {
    const items = row.lines.map(({ id, quantity }) => {
      const dish = dishById.get(id);
      return { ...dishView(dish, restaurantById.get(dish.restaurant_id), user.profile), quantity };
    });
    return { items, total: items.reduce((sum, item) => sum + item.price * item.quantity, 0),
      eta_minutes: Math.max(0, ...items.map(item => item.eta_minutes)), revision: row.revision };
  }
  function saveCart(user, row) {
    run(`INSERT INTO carts VALUES (?, ?, ?) ON CONFLICT(user_id)
      DO UPDATE SET lines = excluded.lines, revision = excluded.revision`,
    user.id, JSON.stringify({ lines: row.lines, rules: row.rules ?? {} }), row.revision);
    run('DELETE FROM previews WHERE user_id = ?', user.id);
  }
  function validateCart(user, cart, rules) {
    for (const item of cart.items) {
      const restaurant = restaurantById.get(item.restaurant_id);
      if (!restaurant.is_open || restaurant.city !== user.profile.city) throw new Problem('Restaurant cannot deliver this order.');
      if (!allowed(item, user.profile, rules)) throw new Problem('This dish conflicts with your diet or allergens.');
    }
    if (rules.max_total && cart.total > rules.max_total) throw new Problem('Cart exceeds the requested budget.');
    if (rules.max_eta && cart.eta_minutes > rules.max_eta) throw new Problem('Cart exceeds the requested delivery time.');
  }
  function matches(d, r, user, args) {
    return allowed(d, user.profile, args) && (!args.veg || d.veg_type === 'veg') &&
      d.price <= Math.min(args.max_price ?? Infinity, args.max_total ?? Infinity) &&
      d.spice_level >= (args.min_spice ?? 1) && d.spice_level <= (args.max_spice ?? 5) &&
      (!args.max_eta || eta(d, r, user.profile) <= args.max_eta);
  }
  function order(user, orderId) {
    const row = orderId ? get('SELECT * FROM orders WHERE user_id = ? AND id = ?', user.id, orderId)
      : get('SELECT * FROM orders WHERE user_id = ? ORDER BY placed DESC, rowid DESC LIMIT 1', user.id);
    if (!row) throw new Problem('Order not found.', 404);
    return { ...JSON.parse(row.snapshot), order_id: row.id, placed_at: row.placed,
      status: row.cancelled ? 'CANCELLED' : stages[Math.min(stages.length - 1, Math.floor((now() - row.placed) / stageMs))] };
  }
  function usualOrder(user) {
    const rows = db.prepare(`SELECT id, snapshot FROM orders WHERE user_id = ? AND cancelled = 0 AND placed <= ?
      ORDER BY placed DESC, rowid DESC LIMIT 30`).all(user.id, now() - stageMs * (stages.length - 1));
    const counts = new Map();
    for (const row of rows) {
      for (const item of JSON.parse(row.snapshot).items) {
        const dish = dishById.get(item.id);
        const restaurant = dish && restaurantById.get(dish.restaurant_id);
        if (!restaurant?.is_open || restaurant.city !== user.profile.city || !allowed(dish, user.profile)) continue;
        const candidate = counts.get(item.id) ?? { count: 0, orderId: row.id, item };
        candidate.count++;
        counts.set(item.id, candidate);
      }
    }
    const favorite = [...counts.values()].sort((a, b) => b.count - a.count)[0];
    if (!favorite) throw new Problem('No available favorites from delivered orders.', 404);
    return { ...order(user, favorite.orderId), usual_item: favorite.item };
  }
  const actions = {
    search_restaurants(user, args) {
      const city = args.city ?? user.profile.city;
      const shopper = city === user.profile.city ? user : {
        ...user, profile: { ...user.profile, city, coordinates: undefined }
      };
      const found = restaurants.filter(r => r.city === city && (!args.open_only || r.is_open) &&
        r.rating >= (args.min_rating ?? 0) && (!args.cuisine || normalize(r.cuisine).includes(normalize(args.cuisine))) &&
        (!args.restaurant || normalize(r.name).includes(normalize(args.restaurant))))
        .map(r => {
          const menu = dishes.filter(d => d.restaurant_id === r.id && matches(d, r, shopper, args) &&
            (!args.query || normalize(r.name).includes(normalize(args.query)) ||
             normalize(d.name).includes(normalize(args.query))))
            .map(d => dishView(d, r, shopper.profile)).sort((a, b) => b.rating - a.rating || a.price - b.price);
          return { ...r, dishes: menu, eta_minutes: menu.length ? Math.min(...menu.map(d => d.eta_minutes)) : 0 };
        }).filter(r => r.dishes.length).sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
      return { restaurants: found.slice(0, args.limit) };
    },
    get_menu(user, args) {
      const restaurant = restaurantById.get(args.restaurant_id);
      if (!restaurant) throw new Problem('Restaurant not found.', 404);
      return { restaurant, dishes: dishes.filter(d => d.restaurant_id === restaurant.id && matches(d, restaurant, user, args))
        .map(d => dishView(d, restaurant, user.profile)) };
    },
    view_cart: cartView,
    add_to_cart(user, args) {
      return transaction(() => {
        if (!dishById.has(args.dish_id)) throw new Problem('Dish not found.', 404);
        const row = cartRow(user);
        const old = row.lines.find(line => line.id === args.dish_id)?.quantity ?? 0;
        if (args.mode !== 'set' && args.quantity === 0) throw new Problem('Use set mode to remove a dish.');
        const quantity = args.mode === 'add' && !args.replace_dish_id ? old + args.quantity : args.quantity;
        if (quantity > 50) throw new Problem('Maximum quantity per dish is 50.');
        if (args.replace_dish_id && !row.lines.some(line => line.id === args.replace_dish_id)) throw new Problem('Dish to replace is not in your cart.');
        row.lines = args.mode === 'replace_cart' ? [] : row.lines.filter(line =>
          line.id !== args.dish_id && line.id !== args.replace_dish_id);
        if (quantity) row.lines.push({ id: args.dish_id, quantity });
        row.revision++;
        row.rules = row.lines.length ? mergeRules(row.rules, args, args.mode === 'replace_cart') : {};
        const cart = cartView(user, row);
        validateCart(user, cart, row.rules);
        saveCart(user, row);
        return cart;
      });
    },
    preview_order(user, args) {
      return transaction(() => {
        const row = cartRow(user);
        const cart = cartView(user, row);
        if (!cart.items.length) throw new Problem('Your cart is empty.');
        row.rules = mergeRules(row.rules, args);
        validateCart(user, cart, row.rules);
        const confirmation_id = randomUUID();
        const expires_at = now() + confirmationMs;
        saveCart(user, row);
        run('INSERT INTO previews (id, user_id, revision, expires, rules) VALUES (?, ?, ?, ?, ?)',
          confirmation_id, user.id, cart.revision, expires_at, JSON.stringify(row.rules));
        return { ...cart, confirmation_id, expires_at, requires_high_total_confirmation: cart.total > 2000 };
      });
    },
    place_order(user, args) {
      const result = transaction(() => {
        const preview = get('SELECT * FROM previews WHERE id = ? AND user_id = ?', args.confirmation_id, user.id);
        const row = cartRow(user);
        const cart = cartView(user, row);
        if (!preview || now() >= preview.expires || preview.revision !== cart.revision) {
          throw new Problem('A fresh confirmation ID from preview_order is required.', 409);
        }
        validateCart(user, cart, mergeRules(row.rules, JSON.parse(preview.rules)));
        if (cart.total > 2000 && (!args.confirm_high_total || !preview.challenged)) {
          run('UPDATE previews SET challenged = 1 WHERE id = ?', preview.id);
          return null;
        }
        const orderId = randomUUID();
        run('INSERT INTO orders (id, user_id, placed, snapshot) VALUES (?, ?, ?, ?)',
          orderId, user.id, now(), JSON.stringify({ ...cart, address: user.profile.address }));
        saveCart(user, { lines: [], revision: cart.revision + 1 });
        return order(user, orderId);
      });
      if (!result) throw new Problem('Total exceeds ₹2,000. Ask the user to confirm again, then set confirm_high_total to true.', 409);
      return result;
    },
    track_order: (user, args) => args.usual && !args.order_id ? usualOrder(user) : order(user, args.order_id),
    cancel_order(user, args) {
      return transaction(() => {
        const current = order(user, args.order_id);
        if (['OUT_FOR_DELIVERY', 'DELIVERED'].includes(current.status)) throw new Problem('Order is too far along to cancel.', 409);
        run('UPDATE orders SET cancelled = 1 WHERE id = ? AND user_id = ?', current.order_id, user.id);
        return order(user, current.order_id);
      });
    }
  };
  function call(user, name, input) {
    if (!Object.hasOwn(tools, name)) throw new Problem('Unknown tool.', 404);
    const args = z.object(tools[name].input).parse(input);
    return name === 'view_cart' ? cartView(user) : actions[name](user, args);
  }
  return { signup, login, evalToken, authenticate, call, close: () => db.close() };
}
