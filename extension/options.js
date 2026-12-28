import { apiRequest, getConnection, serverOrigin } from './connection.js';

const form = document.querySelector('#pairing');
const connected = document.querySelector('#connected');
const details = document.querySelector('#connection-details');
const server = document.querySelector('#server');
const code = document.querySelector('#code');
const submit = form.querySelector('button');
const disconnect = document.querySelector('#disconnect');
const status = document.querySelector('#status');

function message(text, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
}

async function render() {
  const connection = await getConnection();
  const { lastServer } = await chrome.storage.local.get('lastServer');
  connected.hidden = !connection;
  form.hidden = Boolean(connection);
  if (connection) {
    details.textContent = new URL(connection.origin).host + ' · доступ до ' +
      new Date(connection.expiresAt).toLocaleDateString('ru-RU');
  } else {
    server.value = lastServer ?? '';
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  submit.disabled = true;
  try {
    const origin = serverOrigin(server.value);
    const pairingCode = code.value.trim();
    if (!/^[\w-]{24}$/.test(pairingCode)) throw Error('Вставьте одноразовый код целиком.');

    const granted = origin.startsWith('http:') ||
      await chrome.permissions.request({origins:[origin + '/*']});
    if (!granted) throw Error('Разрешите расширению подключаться к указанному серверу.');
    message('Подключаемся к серверу…');
    const response = await apiRequest(origin, '/pair', {
      body: JSON.stringify({code:pairingCode}), signal: AbortSignal.timeout(120000)
    });
    const { token, expiresAt } = await response.json();
    if (typeof token !== 'string' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      throw Error('Сервер вернул некорректную сессию.');
    }
    await chrome.storage.local.set({connection:{origin,token,expiresAt},lastServer:origin});
    code.value = '';
    message('Расширение подключено.');
    await render();
  } catch (error) {
    message(error.message, true);
  } finally {
    submit.disabled = false;
  }
});

disconnect.addEventListener('click', async () => {
  disconnect.disabled = true;
  try {
    const connection = await getConnection();
    if (connection) {
      await apiRequest(connection.origin, '/session/revoke', {
        token: connection.token, body: '{}', signal: AbortSignal.timeout(120000)
      }).catch(error => {
        if (error.status !== 401) throw error;
      });
    }
    await chrome.storage.local.remove('connection');
    await chrome.storage.session.clear();
    await render();
    message('Устройство отключено.');
  } catch (error) {
    message(error.message, true);
  } finally {
    disconnect.disabled = false;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.rejectedConnectionToken) {
    void render().catch(error => message(error.message, true));
    message('Сессия закончилась. Вставьте новый код подключения.');
  }
});

await render();
