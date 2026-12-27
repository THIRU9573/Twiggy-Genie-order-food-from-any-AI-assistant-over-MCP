const $ = selector => document.querySelector(selector);
const ui = {
  dialog: $('#auth'), authForm: $('#auth-form'), message: $('#prompt'), send: $('#send'),
  messages: $('#messages'), welcome: $('#welcome'), account: $('#account')
};
let token = sessionStorage.getItem('twiggyToken');
let profile;
let queued;
let mode;
let activeTrack;
const money = value => `₹${value.toLocaleString('en-IN')}`;
const labels = {
  search_restaurants: 'Search restaurants', get_menu: 'Read menu', add_to_cart: 'Update cart',
  view_cart: 'Read cart', preview_order: 'Preview order', place_order: 'Check order confirmation',
  track_order: 'Track order', cancel_order: 'Cancel order'
};
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
async function api(path, body, init = {}) {
  const response = await fetch(path, {
    ...init, method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) throw new Error((await response.json()).error ?? 'Request failed.');
  return response;
}
async function stream(response, onEvent) {
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let boundary;
    while ((boundary = pending.indexOf('\n\n')) !== -1) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      if (frame.startsWith('data: ')) onEvent(JSON.parse(frame.slice(6)));
    }
  }
}
function renderCart(cart) {
  $('#count').textContent = `${cart.items.length} ${cart.items.length === 1 ? 'item' : 'items'}`;
  $('#total').textContent = money(cart.total);
  $('#estimate').textContent = cart.items.length ? `Estimated delivery · ${cart.eta_minutes} min` :
    'Delivery time appears after you add a dish.';
  const container = $('#cart');
  container.replaceChildren();
  if (!cart.items.length) {
    const empty = element('div', undefined, 'empty');
    const icon = element('span', '♧');
    icon.setAttribute('aria-hidden', 'true');
    empty.append(icon, element('strong', 'Your cart is empty'), element('p', 'Meals you add with Genie will appear here.'));
    container.append(empty);
    return;
  }
  for (const item of cart.items) {
    const line = element('div', undefined, 'cart-line');
    const detail = element('div', item.name);
    detail.append(element('small', `Quantity ${item.quantity}`));
    line.append(detail, element('strong', money(item.price * item.quantity)));
    container.append(line);
  }
}
function renderOrder(order) {
  const box = $('#orders');
  box.hidden = false;
  const status = order.status.toLowerCase().replaceAll('_', ' ');
  box.replaceChildren(element('strong', 'Order status'), element('div', status[0].toUpperCase() + status.slice(1)));
}
async function follow(order, bubble) {
  activeTrack?.abort();
  const controller = new AbortController();
  activeTrack = controller;
  try {
    let previous = order.status;
    await stream(await api(`/api/orders/${order.order_id}/live`, undefined, { signal: controller.signal }), current => {
      renderOrder(current);
      if (current.status !== previous) {
        bubble?.append(element('div', `Order update · ${current.status.toLowerCase().replaceAll('_', ' ')}`, 'trace'));
      }
      previous = current.status;
    });
  } catch (error) {
    if (error.name !== 'AbortError') $('#orders').append(element('div', 'Live updates disconnected. Ask Genie to track your order.'));
  }
}
function turn(text, type) {
  const node = element('div', undefined, `turn ${type}`);
  const bubble = element('p', text, 'bubble');
  node.append(bubble);
  ui.messages.append(node);
  return { node, bubble };
}
function scroll() {
  if (document.activeElement === ui.message) ui.message.scrollIntoView({ block: 'nearest' });
  else ui.messages.lastElementChild?.scrollIntoView({ block: 'nearest' });
}
async function send(message) {
  if (!message || ui.send.disabled) return;
  if (!token) { queued = message; openAuth(options.demo ? 'demo' : 'login'); return; }
  ui.message.value = '';
  ui.send.disabled = true;
  ui.welcome.hidden = true;
  ui.messages.querySelectorAll('.quick-actions, .quick').forEach(action => action.remove());
  turn(message, 'user');
  const { node, bubble } = turn('Working on it…', 'genie');
  const trace = element('details', undefined, 'trace');
  const list = element('ul');
  trace.append(element('summary', 'Tool activity'), list);
  node.append(trace);
  trace.hidden = true;
  let streamed = '';
  let lastTool;
  try {
    await stream(await api('/api/chat', { message }), event => {
      if (event.type === 'tool') {
        trace.hidden = false;
        if (event.state === 'running') {
          lastTool = element('li', `${labels[event.name] ?? event.name} · running`);
          list.append(lastTool);
        } else if (lastTool) lastTool.textContent = `${labels[event.name] ?? event.name} · ${event.state === 'done' ? 'done' : 'needs attention'}`;
      }
      if (event.type === 'cart') renderCart(event.cart);
      if (event.type === 'delta') { streamed += event.text; bubble.textContent = streamed; }
      if (event.type === 'reply') {
        bubble.textContent = event.text;
        if (event.choices?.length) {
          const actions = element('div', undefined, 'quick-actions');
          for (const choice of event.choices) {
            const button = element('button', `Preview option ${choice.number}`, 'quick');
            button.setAttribute('aria-label', `Preview option ${choice.number}: ${choice.dish}`);
            button.addEventListener('click', () => send(`order option ${choice.number}`));
            actions.append(button);
          }
          node.append(actions);
        }
        if (['preview', 'high_total'].includes(event.kind)) {
          const button = element('button', event.kind === 'high_total' ? 'Yes, approve this total' : 'Yes, confirm', 'quick');
          button.addEventListener('click', () => send('yes'));
          node.append(button);
        }
        if (event.order) {
          renderOrder(event.order);
          if (event.kind === 'cancelled') activeTrack?.abort();
          else void follow(event.order, node);
        }
      }
    });
  } catch (error) { bubble.textContent = error.message; }
  finally { ui.send.disabled = false; scroll(); }
}
const options = await (await api('/api/options')).json();
const fields = ui.authForm.elements;
for (const city of options.cities) fields.city.append(element('option', city));
for (const allergen of options.allergens) {
  const label = element('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.name = 'allergen';
  checkbox.value = allergen;
  label.append(checkbox, allergen.replace('_', ' '));
  $('#allergens').append(label);
}
function openAuth(nextMode) {
  mode = nextMode;
  $('#auth-error').textContent = '';
  const signedIn = mode === 'profile';
  $('#auth-heading').textContent = ({ login: 'Sign in', signup: 'Create an account', demo: 'Start a demo', profile: 'Your profile' })[mode];
  ui.authForm.hidden = signedIn;
  $('#credentials').hidden = mode === 'demo';
  $('#profile-fields').hidden = mode === 'login';
  $('#address-field').hidden = mode !== 'signup';
  fields.email.required = fields.password.required = ['login', 'signup'].includes(mode);
  fields.address.required = mode === 'signup';
  $('#auth-submit').textContent = ({ login: 'Sign in', signup: 'Create account', demo: 'Start chat' })[mode] ?? '';
  const actions = $('#auth-actions');
  actions.replaceChildren();
  if (signedIn) {
    const detail = element('p', [profile.city, profile.address, profile.diet, money(profile.budget),
      profile.allergens.map(a => a.replace('_', ' ')).join(', ')].filter(Boolean).join(' · '));
    actions.append(detail);
  }
  const choices = signedIn ? [['Sign out', 'logout']] :
    [['Sign in', 'login'], ['Create account', 'signup'], ...(options.demo ? [['Try demo', 'demo']] : [])];
  for (const [label, value] of choices.filter(([, value]) => value !== mode)) {
    const button = element('button', label, 'outline');
    button.addEventListener('click', () => {
      if (value === 'logout') {
        sessionStorage.removeItem('twiggyToken');
        location.reload();
      } else openAuth(value);
    });
    actions.append(button);
  }
  if (!ui.dialog.open) ui.dialog.showModal();
}
async function restore() {
  profile = await (await api('/api/profile')).json();
  ui.account.textContent = 'Profile';
  $('#location').hidden = false;
  $('#location').textContent = profile.city;
  renderCart(await (await api('/api/cart')).json());
}
ui.authForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = $('#auth-submit');
  submit.disabled = true;
  const data = new FormData(ui.authForm);
  const profile = { city: data.get('city'), diet: data.get('diet'), budget: Number(data.get('budget')),
    address: mode === 'signup' ? data.get('address') : '', allergens: data.getAll('allergen') };
  const input = { email: data.get('email'), password: data.get('password'), profile };
  try {
    const path = mode === 'demo' ? '/api/eval/token' : `/api/${mode}`;
    ({ token } = await (await api(path, mode === 'demo' ? profile : input)).json());
    sessionStorage.setItem('twiggyToken', token);
    await restore();
    ui.dialog.close();
    if (queued) { const prompt = queued; queued = undefined; void send(prompt); }
  } catch (error) { $('#auth-error').textContent = error.message; }
  finally { submit.disabled = false; }
});
ui.account.addEventListener('click', () => openAuth(profile ? 'profile' : 'login'));
$('#close-auth').addEventListener('click', () => ui.dialog.close());
$('#composer').addEventListener('submit', event => { event.preventDefault(); void send(ui.message.value.trim()); });
for (const button of document.querySelectorAll('[data-prompt]')) {
  button.addEventListener('click', () => send(button.dataset.prompt));
}
if (token) {
  try { await restore(); }
  catch { token = undefined; sessionStorage.removeItem('twiggyToken'); }
}
