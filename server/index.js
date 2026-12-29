import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createAccess } from './access.js';
import { answer, hasApiKey, modelId, providerName } from './provider.js';

const port = Number(process.env.PORT ?? 43127);
const host = process.env.PORT ? '0.0.0.0' : '127.0.0.1';
const access = createAccess({
  adminToken: process.env.STUDY_ADMIN_TOKEN,
  reviewCode: process.env.STUDY_REVIEW_CODE,
  temporaryAccess: process.env.STUDY_TEMP_ACCESS,
  sharedAccess: process.env.STUDY_SHARED_ACCESS,
  database: process.env.STUDY_DB_PATH,
  dailyLimit: Number(process.env.STUDY_DAILY_LIMIT ?? 100)
});

async function input(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error('Слишком большой запрос.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function validate(q) {
  if (!q || typeof q.text !== 'string' || q.text.length > 20000) throw Error('Проверьте длину задания (до 20 000 символов).');
  if (q.image && (typeof q.image !== 'string' || q.image.length > 7_000_000 ||
    !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(q.image))) {
    throw Error('Нужен файл PNG, JPEG или WebP до 5 МБ.');
  }
  if (!q.text.trim() && !q.image) throw Error('Добавьте текст или изображение.');
}

const privacy = readFileSync(new URL('./privacy.html', import.meta.url));
const extensionPaths = new Set(['/pair', '/session/revoke', '/analyze']);
const adminPaths = new Set(['/admin/pair', '/admin/revoke']);
const answerFormat = [
  'Пиши ответ обычным текстом без LaTeX, Markdown и блоков формул. Для вычислений используй знаки ×, ÷ и =.',
  'Если задание просит заполнить поля, выведи по одной строке на поле в порядке на странице.',
  'Для нескольких полей с именами или подписями используй вид «имя или подпись = значение». Сохраняй требуемую точность.',
  'Если требуется одно число, выведи только число. В вопросе с вариантами укажи обозначение и текст выбранного варианта.',
  'Добавляй рассуждение после ответов только когда оно явно требуется в задании. Если нужен программный код, сохрани отступы.'
].join(' ');

const server = http.createServer(async (req, res) => {
  const reply = (status, data) => {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(data));
  };

  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET' && req.url === '/health') return reply(200, {ok:true});
  if (req.method === 'GET' && req.url === '/privacy') {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff'});
    return res.end(privacy);
  }

  const origin = req.headers.origin;
  const isAdminPath = adminPaths.has(req.url);
  if (!isAdminPath && !extensionPaths.has(req.url)) return reply(404, {error:'Нет такого маршрута.'});
  if (origin && (isAdminPath || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin))) {
    return reply(403, {error:'Недопустимый источник запроса.'});
  }

  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS' && !isAdminPath) {
    res.writeHead(204, {'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Authorization, Content-Type'});
    return res.end();
  }
  if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
    return reply(400, {error:'Ожидается POST с JSON.'});
  }

  const secret = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? '';
  try {
    if (isAdminPath) {
      if (!access.isAdmin(secret)) return reply(401, {error:'Неверный ключ администратора.'});
      if (req.url === '/admin/pair') return reply(201, access.issue());
      const payload = await input(req, 1024);
      if (!/^[\w-]{16}$/.test(payload?.id ?? '')) return reply(400, {error:'Укажите идентификатор устройства.'});
      access.revoke(payload.id);
      return reply(200, {ok:true});
    }

    if (req.url === '/pair') {
      const payload = await input(req, 1024);
      if (typeof payload?.code !== 'string' || !/^[\w-]{24}$/.test(payload.code)) {
        return reply(400, {error:'Проверьте код подключения.'});
      }
      const session = access.pair(payload.code);
      if (!session) return reply(401, {error:'Код уже использован, просрочен или неверен.'});
      return reply(200, session);
    }

    const session = access.session(secret);
    const temporaryRequest = req.url === '/analyze' && access.allowsTemporaryRequest(secret);
    if (!session && !temporaryRequest) return reply(401, {error:'Подключите расширение заново в настройках.'});
    if (req.url === '/session/revoke') {
      access.revoke(session.id);
      return reply(200, {ok:true});
    }
    if (!hasApiKey) return reply(503, {error:'На сервере не настроен ключ провайдера модели.'});

    const q = await input(req, 7_100_000);
    validate(q);
    if (!access.reserveRequest()) return reply(429, {error:'Достигнут суточный лимит запросов сервера.'});

    const content = [];
    if (q.text.trim()) content.push({type:'input_text',text:q.text});
    if (q.image) content.push({type:'input_image',image_url:q.image});
    const body = {model:modelId,instructions:answerFormat,input:[{role:'user',content}],stream:true};

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new DOMException(
      providerName + ' не завершил ответ за 60 секунд.', 'TimeoutError'
    )), 60000);
    res.once('close', () => controller.abort());
    const event = data => res.write(JSON.stringify(data) + '\n');

    try {
      res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
      res.flushHeaders();
      await answer(body, controller.signal, delta => event({delta}));
      event({done:true});
      res.end();
    } catch (error) {
      if (res.destroyed) return;
      event({error:controller.signal.aborted ? controller.signal.reason.message : error.message});
      res.end();
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    if (!res.destroyed) reply(400, {error:error.message});
  }
});

server.on('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => console.log('Study Assistant · ' + host + ':' + port + ' · ' + providerName + ' · ' + modelId));
