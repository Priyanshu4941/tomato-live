const $ = (id) => document.getElementById(id);
const steps = [...document.querySelectorAll('#steps li')];
const questions = [...document.querySelectorAll('.questions button')];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const journey = [
  [92, 366],
  [176, 366],
  [176, 286],
  [268, 286],
  [388, 286],
  [388, 203],
  [525, 203],
  [574, 154],
  [698, 154]
];
const pickup = { lat: 12.97, lng: 77.598 };
const scale = 0.000041;
function gps([x, y]) {
  return { lat: pickup.lat + (286 - y) * scale, lng: pickup.lng + (x - 268) * scale };
}

let order,
  customer,
  feed,
  zoom = 1,
  eventCount = 0,
  latest = -1;
const statusLabel = ['Placed', 'Paid', 'Preparing', 'Ready', 'Assigned', 'On the way', 'Delivered'];

function showError(message) {
  $('error').textContent = message;
  $('error').hidden = !message;
}
function step(index) {
  if (index <= latest) return;
  latest = index;
  steps.forEach((item, i) => {
    item.className = i <= index ? 'done' : i === index + 1 ? 'current' : '';
    if (i === index) item.querySelector('time').textContent = new Date().toLocaleTimeString('en-GB');
  });
  $('state').textContent = statusLabel[index];
  $('state').className = index === 6 ? 'badge done' : 'badge active';
}

async function request(path, account, data, headers = {}) {
  const result = await fetch(path === 'health' ? '/health' : '/api/' + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      ...(data && { 'Content-Type': 'application/json' }),
      ...(account && { Authorization: 'Bearer ' + account.token }),
      ...headers
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(30000)
  });
  const json = await result.json();
  if (!result.ok) throw new Error(json.error?.message ?? 'Could not reach the service.');
  return json;
}

function display(data) {
  if (data.id !== order?.id) return;
  $('eventCount').textContent = ++eventCount + (eventCount === 1 ? ' event' : ' events');
  $('events').textContent = JSON.stringify(data, null, 2) + '\n\n' + $('events').textContent;
  if (data.status === 'DELIVERED') return;
  if (data.rider_location && latest < 6) {
    const { lat, lng } = data.rider_location;
    $('bike').style.left = (268 + (lng - pickup.lng) / scale) / 8.4 + '%';
    $('bike').style.top = (286 - (lat - pickup.lat) / scale) / 4.92 + '%';
    $('rider').textContent = '#' + data.rider_id.slice(0, 6);
    $('eta').textContent = data.eta_seconds === 0 ? 'At door' : data.eta_minutes + ' min';
  }
}

async function track(id, signal) {
  while (!signal.aborted) {
    try {
      const response = await fetch('/api/orders/' + id + '/track', {
        headers: { Authorization: 'Bearer ' + customer.token },
        signal
      });
      if (!response.ok) throw new Error('Tracking not available');
      $('stream').textContent = 'Connected';
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        const frames = (buffer + value).split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
          const line = frame.split('\n').find((text) => text.startsWith('data: '));
          if (line) display(JSON.parse(line.slice(6)));
        }
      }
    } catch {
      if (signal.aborted) return;
    }
    if (!signal.aborted) {
      $('stream').textContent = 'Retrying';
      await wait(1500);
    }
  }
}

async function run() {
  $('run').disabled = true;
  $('run').querySelector('span').textContent = 'Delivery in progress';
  showError('');
  latest = -1;
  eventCount = 0;
  order = undefined;
  $('order').textContent = 'Rasa Kitchen';
  $('hint').textContent = 'Creating a new test order…';
  $('eventCount').textContent = '0 events';
  $('events').textContent = '';
  $('bike').removeAttribute('style');
  $('state').textContent = 'Starting';
  $('state').className = 'badge';
  $('rider').textContent = 'Unassigned';
  $('eta').textContent = '—';
  $('stream').textContent = 'Standby';
  $('answer').hidden = true;
  questions.forEach((q) => (q.disabled = true));
  steps.forEach((item) => {
    item.className = '';
    item.querySelector('time').textContent = '';
  });
  feed = new AbortController();
  try {
    const actors = await request('demo/session', null, {});
    customer = actors.customers[0];
    const rider = actors.riders[0];
    const kitchen = actors.restaurants[0];
    const riderPath = 'riders/' + rider.id;
    const ping = (point) => request(riderPath + '/location', rider, gps(point));
    await ping(journey[0]);
    order = await request(
      'orders',
      customer,
      {
        restaurant_id: kitchen.id,
        items: [{ name: 'Masala dosa', qty: 2, price: 120 }],
        delivery_location: gps(journey.at(-1))
      },
      { 'Idempotency-Key': crypto.randomUUID() }
    );
    const update = (actor, status) => request('orders/' + order.id + '/status', actor, { status });
    $('order').textContent = 'Order #' + order.id.slice(0, 8);
    step(0);
    void track(order.id, feed.signal);
    questions.forEach((q) => (q.disabled = false));
    $('hint').textContent = 'Answers use this order’s current status and location.';
    await wait(1000);
    await request('demo/pay/' + order.id, customer, {});
    step(1);
    await wait(1000);
    await update(kitchen, 'ACCEPTED');
    step(2);
    await wait(1600);
    await update(kitchen, 'READY');
    step(3);
    let offer;
    for (let attempt = 0; attempt < 30 && !offer; attempt++) {
      await wait(500);
      const data = await request(riderPath + '/offers', rider);
      offer = data.offers.find((o) => o.order_id === order.id);
    }
    if (!offer) throw new Error('No rider offer received within 15 seconds.');
    await request(riderPath + '/offers/' + offer.offer_id + '/accept', rider, {});
    step(4);
    for (let i = 1; i < journey.length; i++) {
      await wait(1700);
      await ping(journey[i]);
      if (i === 3) {
        await wait(1100);
        await update(rider, 'PICKED_UP');
        step(5);
      }
    }
    await wait(1500);
    await update(rider, 'DELIVERED');
    step(6);
    $('rider').textContent = 'Released';
    $('eta').textContent = 'Delivered';
    await wait(700);
    $('stream').textContent = 'Complete';
  } catch (error) {
    showError(error.message);
    $('stream').textContent = 'Stopped';
    $('hint').textContent = 'Start another delivery to retry.';
  } finally {
    feed.abort();
    $('run').disabled = false;
    $('run').querySelector('span').textContent = 'Run again';
  }
}

questions.forEach((button) =>
  button.addEventListener('click', async () => {
    const id = order.id;
    const answer = $('answer');
    answer.hidden = false;
    answer.textContent = 'Checking your order…';
    try {
      const data = await request('support/ask', customer, {
        order_id: id,
        question: button.textContent
      });
      if (id === order?.id) answer.textContent = data.answer;
    } catch (error) {
      answer.textContent = error.message;
    }
  })
);

function changeZoom(delta) {
  zoom = Math.min(1.6, Math.max(1, +(zoom + delta).toFixed(1)));
  $('scene').style.transform = 'scale(' + zoom + ')';
  $('plus').disabled = zoom >= 1.6;
  $('minus').disabled = zoom <= 1;
}
$('plus').onclick = () => changeZoom(0.2);
$('minus').onclick = () => changeZoom(-0.2);
$('run').onclick = run;
try {
  const health = await request('health');
  $('health').textContent = 'API online';
  $('health').classList.add('ok');
  if (health.evaluation) $('run').disabled = false;
  else showError('The demo is disabled on this service. See API docs for available endpoints.');
} catch {
  $('health').textContent = 'Unavailable';
  showError('Service unavailable. Reload the page to check again.');
}
