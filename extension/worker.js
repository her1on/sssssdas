import {capture} from './capture.js';
import {showOverlay} from './overlay.js';
import {apiRequest, getConnection} from './connection.js';

void chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'}).catch(console.error);

const running=new Map();
const tabActions=new Map();
const answerKey=tabId=>'visible-answer-v4:'+tabId;
const followKey=tabId=>'follow-task:'+tabId;
let nextScreenshotAt=0;

function enqueue(tabId,action) {
  const next=(tabActions.get(tabId) || Promise.resolve()).then(action).catch(console.error);
  tabActions.set(tabId,next);
  void next.then(()=>{
    if(tabActions.get(tabId)===next) tabActions.delete(tabId);
  });
  return next;
}

chrome.tabs.onRemoved.addListener(tabId=>{
  running.get(tabId)?.controller.abort();
  running.delete(tabId);
  void enqueue(tabId,()=>chrome.storage.session.remove([answerKey(tabId),followKey(tabId)]));
});
function toggleFromTab(tab,presentation='frame') {
  if(tab?.id==null) return;
  return enqueue(tab.id,async()=>{
    const activeTab=tab.url?tab:await chrome.tabs.get(tab.id);
    if(!await getConnection()) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    if(/^https?:\/\//i.test(activeTab.url||'')) await toggleAnswer(activeTab,false,presentation);
  });
}
chrome.action.onClicked.addListener(toggleFromTab);
chrome.commands.onCommand.addListener((command,tab)=>{
  if(command==='analyze-visible') void toggleFromTab(tab);
  if(command==='analyze-in-notifications') void toggleFromTab(tab,'notification');
});

chrome.runtime.onMessage.addListener((message,sender)=>{
  const tabId=sender.tab?.id;
  if(tabId==null || sender.frameId!==0 || !sender.documentId ||
    !['study-task-changed','study-answer-closed'].includes(message?.type)) return;
  void enqueue(tabId,async()=>{
    const key=followKey(tabId);
    const previous=(await chrome.storage.session.get(key))[key];
    if(previous?.documentId!==sender.documentId) return;
    if(message.type==='study-answer-closed') {
      await chrome.storage.session.remove(key);
      return;
    }
    const tab=await chrome.tabs.get(tabId);
    if(tab.active) await toggleAnswer(tab,true,previous.presentations);
  });
});

chrome.tabs.onUpdated.addListener((tabId,change,tab)=>{
  if(change.status!=='complete' || !tab.active || !/^https?:\/\//i.test(tab.url||'')) return;
  void enqueue(tabId,async()=>{
    const key=followKey(tabId);
    const previous=(await chrome.storage.session.get(key))[key];
    if(!previous) return;
    if(new URL(tab.url).origin!==new URL(previous.url).origin) {
      await chrome.storage.session.remove(key);
      return;
    }
    const [frame]=await chrome.scripting.executeScript({target:{tabId},func:showOverlay,args:['','inspect',null]}).catch(()=>[]);
    if(!frame || frame.documentId===previous.documentId) return;
    if(!frame.result?.taskKey || frame.result.taskKey===previous.taskKey) {
      await chrome.storage.session.remove(key);
      return;
    }
    await toggleAnswer(tab,true,previous.presentations);
  });
});

function shortAnswerNumber(answer,optionOrder=[]) {
  const value=answer.trim();
  if(!value || /[\r\n]/.test(value)) return '';
  const numbered=value.match(/^([A-Za-zА-Яа-яЁё]|\d{1,3})[.):–—-]\s+(.+)$/u);
  const markerOnly=value.match(/^([A-Za-zА-Яа-яЁё]|\d{1,3})[.)]?$/u);
  const marker=(numbered?.[1] || markerOnly?.[1] || '').toUpperCase();
  const normalized=(numbered?.[2] || value).trim().toLowerCase();
  const byMarker=optionOrder.filter(option=>option.identifier.toUpperCase()===marker);
  const byText=(byMarker.length?byMarker:optionOrder).filter(option=>option.text.trim().toLowerCase()===normalized);
  const matching=byText.length?byText:byMarker;
  const positions=new Set(matching.map(option=>option.position));
  if(positions.size===1) return String([...positions][0]);
  if(positions.size>1) return '';
  if(numbered && /^\d+$/.test(marker)) return marker;
  return /^[+−-]?\d{1,4}(?:[.,]\d{1,2})?$/.test(value) && value.length<=6?value:'';
}

async function toggleAnswer(tab,automatic=false,presentation='frame') {
  const target={tabId:tab.id};
  const show=(text,action='error',revision=null,badgeNumber='',modes=presentation)=>chrome.scripting.executeScript({target,func:showOverlay,args:[text,action,revision,modes,badgeNumber]});
  try {
    const [frame]=await show('',automatic?'refresh':'toggle');
    const follow=followKey(tab.id);
    const setFollow=display=>{
      const {taskKey,presentations}=display;
      if(!presentations?.length) return chrome.storage.session.remove(follow);
      return chrome.storage.session.set({[follow]:{url:tab.url,documentId:frame.documentId,taskKey,presentations}});
    };
    if(frame.result?.handled) {
      await setFollow(frame.result);
      return;
    }
    // On a new question only the frame follows automatically. The notification
    // display is enabled by an explicit shortcut for that question.
    const presentations=new Set(automatic
      ? (Array.isArray(presentation)?presentation:[presentation]).filter(mode=>mode==='frame')
      : [presentation]);
    const revision=frame.result?.revision ?? null;
    if(frame.documentId) target.documentIds=[frame.documentId];

    const previous=running.get(tab.id);
    if(previous) {
      if(previous.documentId===frame.documentId && presentations.size) {
        if(automatic) return;
        if(!previous.automatic || !previous.presentations.has(presentation)) {
          previous.presentations.add(presentation);
          if(presentation==='frame') await showPendingIndicator(tab.id,previous.automatic);
          return;
        }
        previous.presentations.delete(presentation);
        if(previous.presentations.size) return;
        previous.controller.abort();
        running.delete(tab.id);
        await Promise.all([
          chrome.storage.session.remove(follow),
          clearPendingIndicator(tab.id)
        ]);
        return;
      }
      previous.controller.abort();
      running.delete(tab.id);
      await clearPendingIndicator(tab.id);
    }

    if(!presentations.size) {
      await chrome.storage.session.remove(follow);
      return;
    }

    const key=answerKey(tab.id);
    const [[{result}],saved]=await Promise.all([
      chrome.scripting.executeScript({target,func:capture}),
      chrome.storage.session.get(key)
    ]);
    const text=result?.text.trim().slice(0,20000)||'';
    const isActive=async()=>{
      const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
      return active?.id===tab.id && active.url===tab.url;
    };
    if(!await isActive()) return;
    let image='';
    if(!text || result?.needsImage) {
      // Let Chrome paint the page after the previous overlay is removed.
      await chrome.scripting.executeScript({target,func:()=>new Promise(resolve=>{
        const fallback=setTimeout(resolve,150);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          clearTimeout(fallback);
          resolve();
        }));
      })});
      // Chrome allows at most two viewport captures per second.
      const slot=Math.max(Date.now(),nextScreenshotAt);
      nextScreenshotAt=slot+550;
      if(slot>Date.now()) await new Promise(resolve=>setTimeout(resolve,slot-Date.now()));
      if(!await isActive()) return;
      image=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'jpeg',quality:70});
      if(!await isActive()) return;
    }

    const body=JSON.stringify({text,image});
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body));
    const fingerprint=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
    const cached=saved[key];
    if(frame.documentId && cached?.documentId===frame.documentId && cached.fingerprint===fingerprint) {
      const [display]=await show(cached.answer,'answer',revision,shortAnswerNumber(cached.answer,result?.optionOrder),[...presentations]);
      await setFollow(display.result||{});
      return;
    }

    const controller=new AbortController();
    const request={controller,documentId:frame.documentId,automatic,presentations};
    running.set(tab.id,request);
    if(presentations.has('frame')) await showPendingIndicator(tab.id,automatic);
    void requestAnswer(body,controller.signal).then(
      answer=>finish(tab.id,controller,async()=>{
        const [current]=await show('','inspect');
        if(frame.result?.taskKey && current.result?.taskKey && frame.result.taskKey!==current.result.taskKey) {
          const active=await chrome.tabs.get(tab.id);
          if(active.active) await toggleAnswer(active,true,[...request.presentations]);
          return;
        }
        if(frame.documentId) {
          await chrome.storage.session.set({[key]:{documentId:frame.documentId,fingerprint,answer}}).catch(()=>{});
        }
        const [display]=await show(answer,'answer',revision,shortAnswerNumber(answer,result?.optionOrder),[...request.presentations]);
        await setFollow(display.result||{});
      }),
      error=>finish(tab.id,controller,async()=>{
        await chrome.storage.session.remove(follow);
        if(error.status===401 && !automatic) await chrome.runtime.openOptionsPage();
        if(request.presentations.has('frame')) await show(error.message,'error',null,'','frame');
      })
    );
  } catch(e) {
    if([presentation].flat().includes('frame')) await show(e.message,'error',null,'','frame').catch(()=>{});
  }
}

function showPendingIndicator(tabId,automatic) {
  return Promise.allSettled([
    chrome.action.setBadgeText({tabId,text:'…'}),
    chrome.action.setTitle({tabId,title:automatic?'Остановить автообновление Study Assistant':'Study Assistant: получаем ответ'})
  ]);
}

function clearPendingIndicator(tabId) {
  return Promise.allSettled([
    chrome.action.setBadgeText({tabId,text:''}),
    chrome.action.setTitle({tabId,title:'Показать или скрыть подсказку'})
  ]);
}

function finish(tabId,controller,showResult) {
  return enqueue(tabId,async()=>{
    if(running.get(tabId)?.controller!==controller) return;
    running.delete(tabId);
    await clearPendingIndicator(tabId);
    await showResult();
  });
}

async function requestAnswer(body,signal) {
  const connection=await getConnection();
  if(!connection) throw Error('Подключите расширение в настройках.');
  const response=await apiRequest(connection.origin,'/analyze',{
    token:connection.token,body,signal:AbortSignal.any([signal,AbortSignal.timeout(180000)])
  }).catch(async error=>{
    if(error.status===401) {
      await chrome.storage.session.set({rejectedConnectionToken:connection.token});
    }
    throw error;
  });
  let answer='',done=false,pending='';
  for await(const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending+=chunk;
    let end;
    while((end=pending.indexOf('\n'))!==-1) {
      const event=JSON.parse(pending.slice(0,end));
      pending=pending.slice(end+1);
      if(event.error) throw Error(event.error);
      if(event.delta) answer+=event.delta;
      if(event.done) done=true;
    }
  }
  if(!done || !answer.trim()) throw Error('Соединение прервалось до получения ответа.');
  return answer.trim();
}
