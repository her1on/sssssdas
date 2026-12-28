export function serverOrigin(value) {
  const url = new URL(value.trim());
  const local = url.origin === 'http://127.0.0.1:43127';
  const render = url.protocol === 'https:' && !url.port &&
    /^[a-z0-9][a-z0-9-]*\.onrender\.com$/.test(url.hostname);

  if ((!local && !render) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Укажите адрес вида https://ваш-сервис.onrender.com или http://127.0.0.1:43127.');
  }
  return url.origin;
}

export async function getConnection() {
  const [{ connection }, { rejectedConnectionToken }] = await Promise.all([
    chrome.storage.local.get('connection'),
    chrome.storage.session.get('rejectedConnectionToken')
  ]);
  if (connection?.expiresAt > Date.now() && connection.token !== rejectedConnectionToken) return connection;
  return null;
}

export async function apiRequest(origin, path, { token, body, signal }) {
  const headers = {'Content-Type':'application/json'};
  if (token) headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    response = await fetch(origin + path, {method:'POST', headers, body, signal, credentials:'omit', redirect:'error'});
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    if (error.name === 'TimeoutError') throw Error('Сервер не ответил вовремя. Повторите попытку.');
    throw Error('Сервер Study Assistant недоступен. Проверьте адрес и соединение.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const error = Error(data?.error ?? ('Ошибка сервера (' + response.status + ').'));
    error.status = response.status;
    throw error;
  }
  return response;
}
