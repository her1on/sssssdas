const key=process.env.OPENAI_API_KEY?.trim();
export const hasApiKey=Boolean(key);
export const modelId=process.env.OPENAI_MODEL?.trim() || 'claude-sonnet-5-5';
const base=new URL((process.env.OPENAI_BASE_URL?.trim() || 'https://nunaway.lol/v1').replace(/\/+$/,'')+'/');
if(base.protocol!=='https:' || base.username || base.password || base.search || base.hash) {
  throw Error('OPENAI_BASE_URL должен быть адресом HTTPS без логина, пароля и параметров.');
}
export const providerName=base.hostname;
const apiFormat=process.env.OPENAI_API_FORMAT?.trim() || 'chat';
if(!['chat','responses'].includes(apiFormat)) throw Error('OPENAI_API_FORMAT: укажите chat или responses.');
const connectFailures=new Set(['EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT']);

function canRetryConnection(error) {
  const cause=error.cause;
  if(cause?.errors?.length) return cause.errors.every(inner=>connectFailures.has(inner.code) && (!inner.syscall || ['getaddrinfo','connect'].includes(inner.syscall)));
  return connectFailures.has(cause?.code) && (!cause.syscall || ['getaddrinfo','connect'].includes(cause.syscall));
}

async function call(path,signal,body) {
  const options={
    signal,redirect:'error',method:'POST',
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify(body)
  };
  for(let attempt=0;;attempt++) {
    try {
      return await fetch(new URL(path,base),options);
    } catch(e) {
      if(signal.aborted) throw signal.reason;
      const beforeSend=canRetryConnection(e);
      if(beforeSend && attempt===0) continue;
      const code=e.cause?.code;
      if(code==='UND_ERR_CONNECT_TIMEOUT' || code==='ETIMEDOUT') throw Error(providerName+' не ответил при подключении.',{cause:e});
      if(code==='ENOTFOUND' || code==='EAI_AGAIN') throw Error('Не удалось определить адрес '+providerName+' (DNS).',{cause:e});
      if(code && /^(?:CERT_|ERR_TLS_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)/.test(code)) throw Error('Не удалось проверить сертификат '+providerName+'.',{cause:e});
      if(!beforeSend) throw Error('Соединение с '+providerName+' оборвалось. Неясно, получил ли сервис задание.',{cause:e});
      throw Error('Нет соединения с '+providerName+'. Повторите запрос.',{cause:e});
    }
  }
}
async function failure(res) {
  const detail=(await res.json().catch(()=>({}))).error?.message;
  const hints={401:'Проверьте ключ в .env и перезапустите сервер.',403:'Нет доступа к запрошенному ресурсу.',402:'Проверьте баланс у провайдера.',429:'Достигнут лимит запросов или баланса. Проверьте кабинет и повторите позже.'};
  return Error(providerName+' ('+res.status+'). '+(hints[res.status] || String(detail||'Проверьте модель и её возможности.').replaceAll(key,'[ключ]').slice(0,350)));
}
export async function readEvents(body,emit,format='responses') {
  let pending='',parts=[],received=false,done=false;
  function flush() {
    const data=parts.join('\n'); parts=[];
    if(!data) return;
    if(data==='[DONE]') {
      if(format==='chat') done=true;
      return;
    }
    const event=JSON.parse(data);
    if(event.error) throw Error('Провайдер прервал поток ответа.');
    if(format==='chat') {
      const choice=event.choices?.[0];
      const delta=choice?.delta?.content || choice?.delta?.refusal;
      if(typeof delta==='string' && delta) emit(delta);
      if(choice?.finish_reason==='length') throw Error('Ответ превысил лимит длины модели.');
      if(choice?.finish_reason) done=true;
      return;
    }
    if(['response.failed','response.incomplete','error'].includes(event.type)) throw Error('Ответ прерван провайдером. Проверьте лимиты и возможности модели.');
    if(['response.output_text.delta','response.refusal.delta'].includes(event.type) && event.delta) {emit(event.delta); received=true;}
    if(event.type==='response.completed') {
      if(!received) emit(output(event.response));
      done=true;
    }
  }
  for await(const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending+=chunk;
    let end;
    while((end=pending.indexOf('\n'))!==-1) {
      const line=pending.slice(0,end).replace(/\r$/,''); pending=pending.slice(end+1);
      if(!line) flush();
      else if(line.startsWith('data:')) parts.push(line.slice(5).trimStart());
    }
  }
  if(pending.startsWith('data:')) parts.push(pending.slice(5).trimStart());
  flush();
  if(!done) throw Error('Поток оборвался до завершения ответа.');
}
function output(response) {
  const text=response?.output_text || response?.output?.flatMap(x=>x.content||[]).map(c=>c.text||c.refusal||'').join('');
  if(!text || ['incomplete','failed'].includes(response?.status)) throw Error('Провайдер не вернул полный текст ответа.');
  return text;
}
function chatRequest(body) {
  const messages=body.input.map(({role,content})=>({
    role,
    content:content.map(part=>part.type==='input_image'
      ?{type:'image_url',image_url:{url:part.image_url}}
      :{type:'text',text:part.text})
  }));
  if(body.instructions) messages.unshift({role:'system',content:body.instructions});
  return {model:body.model,messages,stream:body.stream};
}

export async function answer(body,signal,emit) {
  const path=apiFormat==='chat'?'chat/completions':'responses';
  const request=apiFormat==='chat'?chatRequest(body):body;
  let r=await call(path,signal,request);
  if([400,422].includes(r.status)) {
    const msg=(await r.clone().json().catch(()=>({}))).error?.message || '';
    if(/stream/i.test(msg) && /support|allow|invalid/i.test(msg)) {
      await r.body?.cancel();
      r=await call(path,signal,{...request,stream:false});
    }
  }
  if(!r.ok) throw await failure(r);
  if(r.headers.get('content-type')?.includes('text/event-stream')) {
    await readEvents(r.body,emit,apiFormat);
    return;
  }
  const result=await r.json();
  if(apiFormat==='responses') {
    emit(output(result));
    return;
  }
  const choice=result.choices?.[0];
  const text=choice?.message?.content || choice?.message?.refusal;
  if(typeof text!=='string' || !text || choice.finish_reason==='length') throw Error('Провайдер не вернул полный текст ответа.');
  emit(text);
}
